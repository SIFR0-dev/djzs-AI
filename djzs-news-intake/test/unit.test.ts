/**
 * Offline unit tests: no network, no D1, no secrets. `npm test`.
 * Fixtures are synthetic. They copy the SHAPE of real feed items (mis-tagged words, all-caps posts,
 * echo clusters) and none of their text: third-party feed content stays out of this public repo.
 */
import assert from "node:assert/strict";
import { ConfigError, readConfig } from "../src/config";
import { fetchPage, normalizeItem, parseEnvelope, parseRetryAfter, postsUrl } from "../src/cryptopanic";
import { readdirSync, readFileSync } from "node:fs";
import { claimHasTerms, evaluatePacket, missedByAll, packetState, quoteIn, resolveVenue, validatePacket, verifyWorkerRefs } from "../src/packets";
import { canonicalUrl, checkQueryLabel, fromDateFor, newsUrl, parseNews, searchNews, SURF_NEWS_PATH, surfQuery, surfRef, titleOverlap } from "../src/surf";
import { rankStories, tierOf, type CandRow } from "../src/surfcheck";
import { afterPage } from "../src/pull";
import { gradePackets, latencyForGrade, TRIAL_RULE, type GradePacket } from "../src/report";
import { features, filterTickers, isShouty, NEWS_RULE_VERSION, StoryWindow, tokenize } from "../src/rules";
import type { Env, Instrument } from "../src/types";
import { canonical, quantile, redact, safeEqual, sha256Hex } from "../src/util";

let passed = 0;
const failures: string[] = [];
async function t(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
  } catch (e) {
    failures.push(`${name}: ${(e as Error).message}`);
  }
}

const TOKEN = "0123456789abcdef0123456789abcdef01234567";
const env = (over: Partial<Env> = {}): Env => ({ DB: {} as D1Database, ...over });
const cfg = readConfig(env());
const ins = (code: string, title: string): Instrument => ({ code, title, slug: title.toLowerCase().replace(/\W+/g, "-") });

// ── redaction ────────────────────────────────────────────────────────────────
await t("redact: query value, encoded value, and the literal secret anywhere", () => {
  const url = `https://cryptopanic.com/api/growth_weekly/v2/posts/?auth_token=${TOKEN}&public=true&page=2`;
  assert.equal(redact(url, TOKEN), "https://cryptopanic.com/api/growth_weekly/v2/posts/?auth_token=REDACTED&public=true&page=2");
  assert.ok(!redact(`next=x%3Fauth_token%3D${TOKEN}%26page%3D3`, TOKEN).includes(TOKEN));
  assert.equal(redact(`error: bad key ${TOKEN}.`, TOKEN), "error: bad key REDACTED.");
  const body = JSON.stringify({ next: url, previous: url.replace("page=2", "page=1"), results: [] });
  const red = redact(body, TOKEN);
  assert.ok(!red.includes(TOKEN));
  assert.deepEqual(JSON.parse(red).results, []);
});
await t("redact: a short secret never blanks ordinary text", () => {
  assert.equal(redact("the growth plan", "growth"), "the growth plan");
});

// ── config ───────────────────────────────────────────────────────────────────
await t("config: trial-safe defaults", () => {
  assert.equal(cfg.plan, "growth_weekly");
  assert.equal(cfg.quotaCalls, 590);
  assert.equal(cfg.quotaWindowDays, 7);
  assert.equal(cfg.dailyCap, 90);
  assert.equal(cfg.maxPages, 3);
  assert.equal(cfg.paused, false);
  assert.deepEqual(cfg.compareSources, ["surf_news", "youtube_intake"]);
  assert.equal(cfg.kalshiBase, "https://api.elections.kalshi.com/trade-api/v2");
  assert.equal(cfg.polymarketBase, "https://gamma-api.polymarket.com");
});
await t("config: malformed values stop the Worker instead of falling back", () => {
  for (const bad of [{ QUOTA_CALLS: "lots" }, { QUOTA_WINDOW_DAYS: "0" }, { CP_PLAN: "pro" }, { CP_PLAN: "developer" }, { PAUSED: "yes" }, { CP_BASE: "http://cryptopanic.com/api" }, { KALSHI_BASE: "http://api.elections.kalshi.com/trade-api/v2" }, { COMPARE_SOURCES: "Surf News" }]) {
    assert.throws(() => readConfig(env(bad)), ConfigError, JSON.stringify(bad));
  }
  assert.equal(readConfig(env({ CP_BASE: "http://127.0.0.1:8788/api" })).base, "http://127.0.0.1:8788/api");
});

// ── request shape ────────────────────────────────────────────────────────────
await t("postsUrl: only parameters every plan accepts", () => {
  const u = new URL(postsUrl(cfg, TOKEN, 1));
  assert.equal(u.pathname, "/api/growth_weekly/v2/posts/");
  assert.deepEqual([...u.searchParams.keys()].sort(), ["auth_token", "public", "regions"]);
  assert.equal(new URL(postsUrl(cfg, TOKEN, 3)).searchParams.get("page"), "3");
  for (const enterpriseOnly of ["size", "search", "last_pull", "panic_period", "panic_sort", "with_content"]) assert.ok(!u.searchParams.has(enterpriseOnly));
});

// ── response parsing ─────────────────────────────────────────────────────────
const item = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  title: `Synthetic post ${id}`,
  published_at: "2026-11-29T06:00:00Z",
  created_at: "2026-11-29T06:03:00Z",
  kind: "news",
  source: { title: "Example Wire", domain: "example.com", type: "feed", region: "en" },
  original_url: `https://example.com/${id}`,
  url: `https://cryptopanic.com/news/${id}/x`,
  instruments: [{ code: "BTC", title: "Bitcoin", slug: "bitcoin" }],
  votes: { positive: 1 },
  ...over,
});
await t("parse: a good page, v1 `currencies` accepted, duplicates keep their first position", () => {
  const r = parseEnvelope({ next: null, results: [item(1), item(2, { instruments: undefined, currencies: [{ code: "ETH", title: "Ethereum" }] }), item(1)] });
  assert.ok("items" in r);
  if (!("items" in r)) return;
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].published_at, "2026-11-29T06:00:00.000Z");
  assert.deepEqual(r.items[1].instruments, [{ code: "ETH", title: "Ethereum", slug: null }]);
});
await t("parse: missing required fields reject the whole page", () => {
  assert.ok("error" in parseEnvelope({ next: null }));
  assert.ok("error" in parseEnvelope([]));
  assert.match((parseEnvelope({ results: [item(1), item(0)] }) as { error: string }).error, /results\[1\]: id/);
  assert.equal(normalizeItem(item(5, { title: "  " })), "title missing");
  assert.equal(normalizeItem(item(5, { published_at: "soon" })), "published_at missing or unparseable");
  assert.equal(normalizeItem(item(5, { created_at: "later" })), "created_at unparseable");
  assert.equal(typeof normalizeItem(item(5, { created_at: null })), "object");
});
await t("parseRetryAfter: seconds and HTTP dates", () => {
  assert.equal(parseRetryAfter("7"), 7000);
  assert.equal(parseRetryAfter(new Date(Date.parse("2026-11-29T00:00:10Z")).toUTCString(), Date.parse("2026-11-29T00:00:00Z")), 10_000);
  assert.equal(parseRetryAfter(null), null);
});

const fake = (status: number, body: string, headers: Record<string, string> = {}): typeof fetch =>
  (async () => new Response(body, { status, headers: { "content-type": "application/json", ...headers } })) as typeof fetch;

await t("fetchPage: 200 is redacted before it is hashed, and the hash is of what is stored", async () => {
  const url = postsUrl(cfg, TOKEN, 1);
  const raw = JSON.stringify({ next: url.replace("?", "?page=2&"), previous: null, results: [item(9)] });
  const a = await fetchPage(url, TOKEN, fake(200, raw));
  assert.ok(a.ok);
  if (!a.ok) return;
  assert.ok(!a.body.includes(TOKEN));
  assert.equal(a.sha256, await sha256Hex(a.body));
  assert.equal(a.items[0].id, 9);
});
await t("fetchPage: classification and retryability", async () => {
  const url = postsUrl(cfg, TOKEN, 1);
  const j403 = await fetchPage(url, TOKEN, fake(403, '{"detail":"Rate limit"}'));
  assert.ok(!j403.ok && j403.outcome === "http_error" && j403.retryable);
  const h403 = await fetchPage(url, TOKEN, fake(403, "<!DOCTYPE html><title>Just a moment</title>", { "content-type": "text/html" }));
  assert.ok(!h403.ok && h403.outcome === "blocked_html" && !h403.retryable);
  const r429 = await fetchPage(url, TOKEN, fake(429, "{}", { "retry-after": "3" }));
  assert.ok(!r429.ok && r429.retryable && r429.retryAfterMs === 3000);
  const e500 = await fetchPage(url, TOKEN, fake(500, "{}"));
  assert.ok(!e500.ok && !e500.retryable);
  const e401 = await fetchPage(url, TOKEN, fake(401, `{"detail":"bad token ${TOKEN}"}`));
  assert.ok(!e401.ok && !e401.retryable && !e401.excerpt.includes(TOKEN));
  const notJson = await fetchPage(url, TOKEN, fake(200, "hello"));
  assert.ok(!notJson.ok && notJson.outcome === "parse_error");
  const bad = await fetchPage(url, TOKEN, fake(200, '{"results":[{"id":"x"}]}'));
  assert.ok(!bad.ok && bad.outcome === "schema_error");
  const redirect = await fetchPage(url, TOKEN, fake(302, "", { location: url }));
  assert.ok(!redirect.ok && !redirect.detail.includes(TOKEN));
  const thrower = (async () => {
    throw new TypeError(`Fetch failed for ${url}`);
  }) as typeof fetch;
  const net = await fetchPage(url, TOKEN, thrower);
  assert.ok(!net.ok && net.outcome === "network_error" && !net.detail.includes(TOKEN));
});

// ── paging decision ──────────────────────────────────────────────────────────
await t("afterPage: seed stops, overlap stops, an all-new page pages on, the last page leaves the gap open", () => {
  const base = { page: 1, maxPages: 3, seed: false, itemCount: 20, overlapCount: 0 };
  assert.equal(afterPage({ ...base, seed: true }), "stop");
  assert.equal(afterPage({ ...base, overlapCount: 4 }), "stop");
  assert.equal(afterPage({ ...base, itemCount: 0 }), "stop");
  assert.equal(afterPage(base), "next");
  assert.equal(afterPage({ ...base, page: 3 }), "stop_gap_open");
});

// ── rules ────────────────────────────────────────────────────────────────────
await t("tickers: ordinary words and shouting are dropped, cashtags and names kept", () => {
  const a = filterTickers("JUST IN: Bitcoin funding flips negative across venues", null, [ins("IN", "Infinit"), ins("BTC", "Bitcoin")]);
  assert.deepEqual(a, { kept: ["BTC"], dropped: ["IN"] });
  const b = filterTickers("INTEL: OFFICIALS SAY BITCOIN PURCHASE PLAN MOVES FORWARD FOR THE US", null, [ins("BITCOIN", "SomeMemeInu"), ins("US", "Talus"), ins("THE", "Thena")]);
  assert.deepEqual(b.kept, []);
  const c = filterTickers("Analysts weigh $ABCD after listing, and XYZW volume climbs", null, [ins("ABCD", "Abcd Protocol"), ins("XYZW", "Xyzw Network")]);
  assert.deepEqual(c.kept, ["ABCD", "XYZW"]);
  const d = filterTickers("Could QRS Settle Tokenized US Stocks?", null, [ins("QRS", "Qrs Ledger"), ins("US", "Talus"), ins("4", "Four")]);
  assert.deepEqual(d, { kept: ["QRS"], dropped: ["US", "4"] });
  const e = filterTickers("Treasury firm adds to its Bitcoin pile", null, [ins("BTC", "Bitcoin"), ins("USDT", "Tether")]);
  assert.deepEqual(e, { kept: ["BTC"], dropped: ["USDT"] });
  assert.ok(isShouty("INTEL: OFFICIALS SAY THE PLAN MOVES FORWARD"));
  assert.ok(!isShouty("Analysts weigh ABCD after listing"));
});
const fx = (title: string, over: Partial<Parameters<typeof features>[0]> = {}) =>
  features({ id: 1, title, description: null, kind: "news", source_type: "feed", source_domain: "example.com", instruments: [], ...over });
await t("topic and promotion", () => {
  assert.equal(fx("Regional water utility reports pipe repairs downtown").on_topic, false);
  assert.equal(fx("Stablecoin issuer files for a bank charter").on_topic, true);
  assert.equal(fx("Rate cut odds slip after the jobs report").on_topic, true);
  const promo = fx("Our holiday merch sale is live, shop now");
  assert.ok(promo.promo && !promo.on_topic && promo.signals.includes("promo"));
  assert.ok(fx("If you had $5,000 to put in crypto today, what would you do?").promo);
  assert.ok(fx("Update").signals.includes("low_info"));
  assert.equal(fx("A crypto video titled Bitcoin Is On Sale Because Of Rates?!").promo, false);
});
await t("claim, falsifier and venue wording; questions are never claims", () => {
  const f = fx("$ABC held the .618 retracement; if this low holds then 41K should not be revisited, an easy invalidation");
  assert.ok(f.falsifier_shape && f.signals.includes("falsifier:invalidation") && f.signals.includes("falsifier:should_not"));
  const u = fx("Unless buyers step in over the next 24 hours, $BTC will print a fifth red weekly candle");
  assert.ok(u.falsifier_shape && u.claim_shape && u.signals.includes("venue:series_close") && u.signals.includes("deadline"));
  const q = fx("Can it reclaim $90K by Friday?");
  assert.ok(q.is_question && !q.claim_shape && !q.falsifier_shape);
  const g = fx("Desk says a bear case could take the index to $20K before the FOMC");
  assert.ok(g.claim_shape && !g.falsifier_shape && g.venue_tie);
  assert.equal(fx("Founder calls for exchanges to delist the token").claim_shape, false);
});
await t("tokenize: money normalised, hype prefixes and stop words out", () => {
  assert.deepEqual(tokenize("BREAKING: Asset loses $60,000"), tokenize("Asset loses $60K"));
  const t1 = tokenize("🚨 JUST IN: Exchange halts withdrawals after 40% drop");
  assert.ok(t1.includes("40pct") && t1.includes("halt") && !t1.includes("just") && !t1.includes("in"));
  const t2 = tokenize("web3 and L2 fees fall in 2026 while 1,500 validators exit");
  assert.ok(t2.includes("web3") && t2.includes("l2") && t2.includes("2026") && t2.includes("1.5k"), JSON.stringify(t2));
  assert.deepEqual(tokenize("Bitcoin k2v m28w0"), ["bitcoin", "k2v", "m28w0"], "digits inside a word are not a number");
});
await t("stories: an echo groups across sources, unrelated posts do not, a bridge merges to the lowest id", () => {
  const sw = new StoryWindow();
  const h = 3_600_000;
  const T = Date.parse("2026-11-29T00:00:00Z");
  const add = (id: number, title: string, at = T) => sw.add({ id, seenMs: at, tokens: tokenize(title) });
  const a = add(100, "Exchange founder weighs lawsuit against streaming drama over portrayal");
  const b = add(101, "JUST IN: Exchange founder considers lawsuit over streaming drama portrayal", T + h);
  const c = add(102, "Validator count on sidechain hits record after upgrade", T + h);
  const d = add(103, "Streaming drama portrayal angers exchange founder, lawyers consulted", T + 2 * h);
  assert.equal(a.key, 100);
  assert.equal(b.key, 100);
  assert.equal(c.key, 102);
  assert.equal(d.key, 100);
  const late = add(104, "Exchange founder weighs lawsuit against streaming drama over portrayal", T + 60 * h);
  assert.equal(late.key, 104, "posts older than the 48h window cannot link");
  const sw2 = new StoryWindow();
  sw2.add({ id: 50, seenMs: T, tokens: tokenize("Token issuer freezes wallets linked to bridge exploit") });
  sw2.add({ id: 40, seenMs: T + h, tokens: tokenize("Bridge exploit drains reserves of lending pool") });
  const bridge = sw2.add({ id: 60, seenMs: T + 2 * h, tokens: tokenize("Issuer freezes wallets after bridge exploit drains lending pool reserves") });
  assert.equal(bridge.key, 40);
  assert.deepEqual(bridge.merged.sort(), [50]);
});
await t("rule version is pinned in code", () => assert.equal(NEWS_RULE_VERSION, "DJZS-NEWS-v1.0"));

// ── packets ──────────────────────────────────────────────────────────────────
const post = { id: 7, title: "$ABC: if this low holds then 41K should not be revisited, an easy invalidation going forward", description: "Analyst’s view, posted Sunday.", original_url: "https://x.com/analyst/status/1", item_sha256: "a".repeat(64), first_seen_at: "2026-11-29T23:00:00.000Z" };
const now = new Date("2026-11-30T00:00:00Z");
await t("packet validation: shapes, venue refs, comparison sources", () => {
  const ok = validatePacket({ post_id: 7, claim_quote: "if this low holds", checks: [{ source: "surf_news", found: false, query: "btc 41k higher low", ref: "tests/q3/tape/ledger/2026-11-30.json@2026-11-30T00:00:00.000Z", checked_at: now.toISOString() }] }, cfg, now);
  assert.ok(ok.ok);
  const bad = validatePacket({ post_id: -1, claim_quote: "short", venue_ref: "binance:BTC", checks: [{ source: "google", found: false }, { source: "surf_news", found: "no" }] }, cfg, now);
  assert.ok(!bad.ok && bad.errors.length >= 4);
  assert.ok(validatePacket({ post_id: 7, claim_quote: "if this low holds", venue_ref: "series:coinbase:BTC-USD:weekly-close" }, cfg, now).ok);
  assert.ok(!validatePacket({ post_id: 7, claim_quote: "if this low holds", quote_source: "article" }, cfg, now).ok);
});
await t("packet gate: verbatim only, typographic quotes folded, article host must match", () => {
  assert.ok(quoteIn("Analyst's view", post.description));
  assert.ok(!quoteIn("Analysts view", post.description));
  const both = [{ source: "surf_news", found: false, query: null, ref: null, checked_at: now.toISOString() }, { source: "youtube_intake", found: false, query: null, ref: null, checked_at: now.toISOString() }];
  const base = { post_id: 7, horizon_quote: null, venue_ref: null, quote_source: "feed" as const, source_url: null, source_text: null, checks: both, note: null };
  const g = evaluatePacket({ ...base, claim_quote: "if this low holds then 41K should not be revisited", falsifier_quote: "should not be revisited" }, post, cfg.compareSources, now);
  assert.ok(g.ok && g.state === "GRADEABLE" && g.counted);
  const w = evaluatePacket({ ...base, claim_quote: "if this low holds then 41K should not be revisited", falsifier_quote: null }, post, cfg.compareSources, now);
  assert.ok(w.ok && w.state === "WAIT" && !w.counted);
  const made = evaluatePacket({ ...base, claim_quote: "41K will hold all month", falsifier_quote: null }, post, cfg.compareSources, now);
  assert.ok(!made.ok);
  const art = evaluatePacket({ ...base, quote_source: "article", source_url: "https://twitter.com/analyst/status/1", source_text: "Full thread: if this low holds then 41K should not be revisited.", claim_quote: "if this low holds then 41K should not be revisited", falsifier_quote: null }, post, cfg.compareSources, now);
  assert.ok(art.ok, "x.com and twitter.com are one host");
  const wrongHost = evaluatePacket({ ...base, quote_source: "article", source_url: "https://example.org/a", source_text: "if this low holds then 41K should not be revisited", claim_quote: "if this low holds then 41K should not be revisited", falsifier_quote: null }, post, cfg.compareSources, now);
  assert.ok(!wrongHost.ok);
});
await t("packet evidence: every check names its query, a miss names its record", () => {
  const base = { post_id: 7, claim_quote: "if this low holds" };
  const at = now.toISOString();
  const bare = validatePacket({ ...base, checks: [{ source: "surf_news", found: false, checked_at: at }] }, cfg, now);
  assert.ok(!bare.ok && bare.errors.some((e) => /query/.test(e)), "a bare boolean is not a check");
  const noRef = validatePacket({ ...base, checks: [{ source: "surf_news", found: false, query: "btc 41k", checked_at: at }] }, cfg, now);
  assert.ok(!noRef.ok && noRef.errors.some((e) => /ref/.test(e)), "a miss needs its record");
  assert.ok(validatePacket({ ...base, checks: [{ source: "surf_news", found: true, query: "btc 41k", checked_at: at }] }, cfg, now).ok, "a hit needs no ref");
});
await t("packet evidence: when the search ran is stated, never assumed (PKT-v1.2)", () => {
  // The gap PKT-v1.1 left: post first seen 12:00, Surf searched 09:00, packet filed 13:00.
  const seen = { ...post, first_seen_at: "2026-11-30T12:00:00.000Z" };
  const filedAt = new Date("2026-11-30T13:00:00.000Z");
  const ledger = "tests/q3/tape/ledger/2026-11-30.json@2026-11-30T09:00:00.000Z";
  const yt = { source: "youtube_intake", found: false, query: "scan channel list", ref: "uploads since the post", checked_at: "2026-11-30T12:30:00.000Z" };
  const body = (surf: Record<string, unknown>) => ({ post_id: 7, claim_quote: "if this low holds then 41K should not be revisited", falsifier_quote: "should not be revisited", checks: [{ source: "surf_news", found: false, query: "btc 41k", ref: ledger, ...surf }, yt] });
  const omitted = validatePacket(body({}), cfg, filedAt);
  assert.ok(!omitted.ok && omitted.errors.some((e) => /checked_at is required/.test(e)), "a missing time is refused, not stamped with the filing time");
  const relabeled = validatePacket(body({ checked_at: "2026-11-30T13:00:00.000Z" }), cfg, filedAt);
  assert.ok(!relabeled.ok && relabeled.errors.some((e) => /ref says the search ran at/.test(e)), "a time that disagrees with its own ledger row is refused");
  const honest = validatePacket(body({ checked_at: "2026-11-30T09:00:00.000Z" }), cfg, filedAt);
  assert.ok(honest.ok, "the true time passes validation");
  const ev = evaluatePacket(honest.input, seen, cfg.compareSources, filedAt);
  assert.ok(!ev.ok && ev.errors.some((e) => /older than/.test(e)), "and the true time is older than the post, so the packet is refused");
});
await t("packet evidence: a check older than the post, or later than the filing, is refused", () => {
  const c = (checked_at: string) => [{ source: "surf_news", found: false, query: "q", ref: "r", checked_at }, { source: "youtube_intake", found: false, query: "q", ref: "r", checked_at: now.toISOString() }];
  const base = { post_id: 7, horizon_quote: null, venue_ref: null, quote_source: "feed" as const, source_url: null, source_text: null, note: null, claim_quote: "if this low holds then 41K should not be revisited", falsifier_quote: "should not be revisited" };
  const old = evaluatePacket({ ...base, checks: c("2020-01-01T00:00:00.000Z") }, post, cfg.compareSources, now);
  assert.ok(!old.ok && old.errors.some((e) => /older than/.test(e)));
  const late = evaluatePacket({ ...base, checks: c("2026-12-01T00:00:00.000Z") }, post, cfg.compareSources, now);
  assert.ok(!late.ok && late.errors.some((e) => /later than the filing/.test(e)));
  const skew = evaluatePacket({ ...base, checks: c("2026-11-29T22:59:00.000Z") }, post, cfg.compareSources, now);
  assert.ok(skew.ok && skew.counted, "a minute of clock skew is allowed");
});
await t("packet counting: an unchecked source is never a miss", () => {
  const c = (source: string, found: boolean) => ({ source, found, query: null, ref: null, checked_at: now.toISOString() });
  assert.equal(missedByAll([c("surf_news", false)], cfg.compareSources), false);
  assert.equal(missedByAll([c("surf_news", false), c("youtube_intake", true)], cfg.compareSources), false);
  assert.equal(missedByAll([c("surf_news", false), c("youtube_intake", false)], cfg.compareSources), true);
  assert.equal(packetState({ falsifier_quote: null, venue_ref: "kalshi:KXFOO-26DEC", claim_quote: "BTC will close the year above $100K" }), "VENUE_TIED");
});
await t("venue tie: the claim must carry a level or a date a venue can settle", () => {
  assert.ok(claimHasTerms("Bitcoin will reclaim $70K by Friday") && claimHasTerms("odds of a cut rise to 40%") && claimHasTerms("approval before Q2"));
  assert.ok(!claimHasTerms("founder considers lawsuit over portrayal"));
  assert.equal(packetState({ falsifier_quote: null, venue_ref: "series:coinbase:BTC-USD:daily-close", claim_quote: "founder considers lawsuit over portrayal" }), "WAIT");
  assert.equal(packetState({ falsifier_quote: "should not be revisited", venue_ref: null, claim_quote: "41K should not be revisited" }), "GRADEABLE");
});
await t("venue lookup: Kalshi and Polymarket refs resolve or refuse; series refs are not looked up", async () => {
  const respond = (status: number, body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const urls: string[] = [];
  const spy = (f: typeof fetch): typeof fetch => async (u, i) => (urls.push(String(u)), f(u, i));
  const ok = await resolveVenue("kalshi:KXFEDDECISION-26DEC-H25", cfg, now, spy(respond(200, { market: { ticker: "KXFEDDECISION-26DEC-H25", title: "Fed hikes 25", status: "active" } })));
  assert.ok(ok?.ok && ok.check.title === "Fed hikes 25" && ok.check.market_status === "active");
  assert.equal(urls.at(-1), "https://api.elections.kalshi.com/trade-api/v2/markets/KXFEDDECISION-26DEC-H25");
  const unknown = await resolveVenue("kalshi:KXFEDDECISION-26DEC", cfg, now, respond(404, { error: "not found" }));
  assert.ok(unknown && !unknown.ok && unknown.status === 422);
  const down = await resolveVenue("kalshi:KXA-26DEC", cfg, now, respond(502, {}));
  assert.ok(down && !down.ok && down.status === 503, "a venue that does not answer files nothing");
  const thrown = await resolveVenue("kalshi:KXA-26DEC", cfg, now, async () => { throw new Error("connect ECONNREFUSED"); });
  assert.ok(thrown && !thrown.ok && thrown.status === 503);
  const wrong = await resolveVenue("kalshi:KXA-26DEC", cfg, now, respond(200, { market: { ticker: "KXB-26DEC" } }));
  assert.ok(wrong && !wrong.ok && wrong.status === 503, "an answer about another market is not a lookup");
  const poly = await resolveVenue("polymarket:fed-cut-in-december", cfg, now, spy(respond(200, [{ question: "Fed cut in December?", active: true }])));
  assert.ok(poly?.ok && poly.check.title === "Fed cut in December?");
  assert.equal(urls.at(-1), "https://gamma-api.polymarket.com/markets?slug=fed-cut-in-december");
  const cid = `0x${"ab".repeat(32)}`;
  await resolveVenue(`polymarket:${cid}`, cfg, now, spy(respond(200, [{ question: "q" }])));
  assert.equal(urls.at(-1), `https://gamma-api.polymarket.com/markets?condition_ids=${cid}`);
  const none = await resolveVenue("polymarket:no-such-market", cfg, now, respond(200, []));
  assert.ok(none && !none.ok && none.status === 422);
  assert.equal(await resolveVenue("series:coinbase:BTC-USD:daily-close", cfg, now, respond(500, {})), null);
});

// ── the trial grade (DJZS-NEWS-TRIAL-v1.1) ──────────────────────────────────────
const miss = JSON.stringify([
  { source: "surf_news", found: false, query: "q", ref: "r", checked_at: now.toISOString() },
  { source: "youtube_intake", found: false, query: "q", ref: "r", checked_at: now.toISOString() },
]);
const closes = "2026-12-07T00:00:00.000Z";
const gp = (id: number, story_key: number | null, over: Partial<GradePacket> = {}): GradePacket => ({
  id, post_id: 100 + id, state: "VENUE_TIED", checks: miss, withdrawn_at: null, filed_at: now.toISOString(), story_key, ...over,
});
await t("grade: seven outlets carrying one story are one claim", () => {
  const echo = [1, 2, 3, 4, 5, 6, 7].map((i) => gp(i, 101));
  const g = gradePackets(echo, cfg.compareSources, closes);
  assert.equal(g.qualifying_packets, 7);
  assert.equal(g.counted, 1);
  assert.equal(gradePackets([...echo, gp(8, 108)], cfg.compareSources, closes).counted, 2);
});
await t("grade: a packet on an underived post waits; WAIT, withdrawn and unchecked never count", () => {
  const g = gradePackets(
    [gp(1, null), gp(2, 102, { state: "WAIT" }), gp(3, 103, { withdrawn_at: now.toISOString() }), gp(4, 104, { checks: JSON.stringify([JSON.parse(miss)[0]]) })],
    cfg.compareSources,
    closes,
  );
  assert.equal(g.awaiting_derive, 1);
  assert.equal(g.counted, 0);
  assert.equal(g.withdrawn, 1);
  assert.equal(g.missing_a_comparison_check, 1);
});
await t("grade: a packet filed when filing has closed does not count; one filed just before does", () => {
  const g = gradePackets([gp(1, 101, { filed_at: closes }), gp(2, 102, { filed_at: "2026-12-06T23:59:59.999Z" })], cfg.compareSources, closes);
  assert.equal(g.filed_after_filing_closed, 1);
  assert.equal(g.counted, 1);
  assert.deepEqual(g.counted_story_keys, [102]);
});
await t("grade: zero and negative lags are left out of the latency median", () => {
  const l = latencyForGrade([...Array(12).fill(0), ...Array(8).fill(45), -3]);
  assert.equal(l.median, 45, "twelve zero-lag rows no longer carry a 45-minute feed to a 0 median");
  assert.equal(l.rows_used, 8);
  assert.equal(l.rows_left_out, 13);
  assert.equal(latencyForGrade([0, 0]).median, null);
});
await t("trial rule version is pinned in code", () => assert.equal(TRIAL_RULE.version, "DJZS-NEWS-TRIAL-v1.1"));

// ── surf ─────────────────────────────────────────────────────────────────────
const SURF_KEY = "sk-test-0123456789abcdefghij";
await t("surf config: the trial defaults, a pinned host, and the protocol ceiling", () => {
  assert.equal(cfg.surfBase, "https://api.asksurf.ai/gateway");
  assert.deepEqual([cfg.surfDailyCredits, cfg.surfMaxPerRun, cfg.surfMinAgeMinutes, cfg.surfMaxAgeHours, cfg.surfResults, cfg.surfPaused], [50, 3, 15, 6, 50, false]);
  for (const bad of [{ SURF_DAILY_CREDITS: "101" }, { SURF_DAILY_CREDITS: "-1" }, { SURF_BASE: "https://evil.example/gateway" }, { SURF_BASE: "http://api.asksurf.ai/gateway" }, { SURF_PAUSED: "yes" }, { SURF_RESULTS: "500" }, { SURF_MIN_AGE_MINUTES: "360", SURF_MAX_AGE_HOURS: "6" }]) {
    assert.throws(() => readConfig(env(bad)), ConfigError, JSON.stringify(bad));
  }
  assert.equal(readConfig(env({ SURF_BASE: "http://127.0.0.1:8788/gateway" })).surfBase, "http://127.0.0.1:8788/gateway");
  assert.equal(readConfig(env({ SURF_DAILY_CREDITS: "0" })).surfDailyCredits, 0);
});
await t("surf request: one Data API path, four parameters, spaces as %20", () => {
  const u = newsUrl(cfg.surfBase, "Analyst $BTC $95,000 C++", "2026-11-29", 50);
  assert.ok(u.startsWith(`https://api.asksurf.ai/gateway${SURF_NEWS_PATH}?`));
  const p = new URL(u).searchParams;
  assert.deepEqual([...p.keys()].sort(), ["from", "limit", "q", "sort_by"]);
  assert.deepEqual([p.get("q"), p.get("from"), p.get("sort_by"), p.get("limit")], ["Analyst $BTC $95,000 C++", "2026-11-29", "relevance", "50"]);
  assert.ok(!u.includes("+") && u.includes("%20") && u.includes("C%2B%2B"));
  assert.equal(fromDateFor("2026-12-01T00:30:00.000Z"), "2026-11-30");
});
await t("surf: Data API only, never Chat (PROTOCOL v1.4 rule 2): no other Surf path anywhere in src", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of readdirSync(dir)) {
    const text = readFileSync(new URL(f, dir), "utf8");
    assert.ok(!/\/v1\/responses|\/chat\b|surf-2\.0/i.test(text), `${f} names a Chat API path or model`);
    for (const m of text.matchAll(/["'`](\/v1\/[a-z/-]+)/g)) assert.equal(m[1], SURF_NEWS_PATH, `${f} names ${m[1]}`);
  }
});
await t("surf query: a few distinctive words in headline order, never the headline", () => {
  const cases: [string, string | null][] = [
    ["JUST IN: Analyst says $BTC could reach $95,000 by March", "Analyst $BTC reach $95,000 March"],
    ["Why Ethereum Could Rally 40% Before The Merge Anniversary, Trader Warns", "Ethereum Rally 40% Merge Anniversary Trader"],
    ["Jane Doe: Bitcoin Will Hit $1M By 2030", "Jane Doe Bitcoin Hit $1M 2030"],
    ["LATEST: @jane_doe says $ETH will flip $BTC by Q4.\n\nMore below", "jane doe $ETH flip $BTC Q4"],
    ["$BTC analyst: if this low holds then 41K should not be revisited, an easy invalidation going forward", "$BTC analyst 41K revisited invalidation forward"],
    ["Report: Bitcoin could hit $150K before year-end", "Bitcoin hit $150K year-end"],
    ["Wow.", null],
    ["Bitcoin?", null],
  ];
  for (const [title, want] of cases) assert.equal(surfQuery(title), want, title);
  for (const [title] of cases) assert.ok((surfQuery(title)?.split(" ").length ?? 0) <= 6);
});
await t("surf answer: parsed strictly where it is read, unix seconds to ISO", () => {
  const ok = parseNews({ data: [{ id: "a1", title: "Synthetic headline one", source: "WIRE", url: "https://wire.example/1", published_at: 1796094190, summary: "s", highlights: {} }, { title: "Synthetic two", url: "javascript:alert(1)" }], meta: { total: 101, credits_used: 1, cached: false } });
  assert.ok(!("error" in ok));
  if ("error" in ok) return;
  assert.equal(ok.hits.length, 2);
  assert.deepEqual(ok.hits[0], { rank: 1, article_id: "a1", title: "Synthetic headline one", source: "WIRE", url: "https://wire.example/1", published_at: "2026-12-01T03:03:10.000Z" });
  assert.equal(ok.hits[1].url, null, "a non-http link is dropped");
  assert.deepEqual(ok.meta, { total: 101, credits_used: 1, cached: false, empty_reason: null });
  assert.deepEqual(parseNews({ meta: { empty_reason: "upstream gap" } }), { hits: [], meta: { total: null, credits_used: null, cached: null, empty_reason: "upstream gap" } });
  assert.ok("error" in parseNews({ data: { title: "x" } }));
  assert.ok("error" in parseNews({ data: [{ title: "ok" }, { url: "https://x.example" }] }), "one item without a title rejects the answer");
  assert.ok("error" in parseNews([]));
});
await t("surf request: Bearer key, no redirects followed, every failure classified, the key never kept", async () => {
  let seen: RequestInit | undefined;
  const reply = (status: number, body: string, headers: Record<string, string> = {}) => (async (_u: unknown, init?: RequestInit) => ((seen = init), new Response(body, { status, headers }))) as typeof fetch;
  const ok = await searchNews("https://api.asksurf.ai/gateway/v1/search/news?q=x", SURF_KEY, reply(200, JSON.stringify({ data: [{ title: "Synthetic" }], meta: { credits_used: 1 } })));
  assert.ok(ok.ok && ok.hits.length === 1 && ok.meta.credits_used === 1);
  assert.equal(new Headers(seen?.headers).get("authorization"), `Bearer ${SURF_KEY}`);
  assert.equal(seen?.redirect, "manual");
  const unauth = await searchNews("u", SURF_KEY, reply(401, JSON.stringify({ error: { code: "UNAUTHORIZED", message: `bad key ${SURF_KEY}` } })));
  assert.ok(!unauth.ok && unauth.outcome === "http_error" && unauth.errorCode === "UNAUTHORIZED" && unauth.stopPass);
  assert.ok(!unauth.ok && !unauth.excerpt.includes(SURF_KEY) && unauth.excerpt.includes("REDACTED"), "an echoed key is redacted before anything is kept");
  const broke = await searchNews("u", SURF_KEY, reply(402, JSON.stringify({ error: { code: "PAID_BALANCE_ZERO" } })));
  assert.ok(!broke.ok && broke.errorCode === "PAID_BALANCE_ZERO" && broke.stopPass, "out of credits stops the pass");
  const bad = await searchNews("u", SURF_KEY, reply(422, JSON.stringify({ error: { code: "INVALID_REQUEST" } })));
  assert.ok(!bad.ok && !bad.stopPass, "a refusal of this one request lets the pass go on");
  const moved = await searchNews("u", SURF_KEY, reply(302, "", { location: "https://elsewhere.example/" }));
  assert.ok(!moved.ok && moved.outcome === "http_error" && /redirect not followed/.test(moved.detail));
  const html = await searchNews("u", SURF_KEY, reply(200, "<html>maintenance</html>"));
  assert.ok(!html.ok && html.outcome === "parse_error");
  const shape = await searchNews("u", SURF_KEY, reply(200, JSON.stringify({ data: "nope" })));
  assert.ok(!shape.ok && shape.outcome === "schema_error");
  const down = await searchNews("u", SURF_KEY, (async () => { throw new Error(`connect failed for ${SURF_KEY}`); }) as typeof fetch);
  assert.ok(!down.ok && down.outcome === "network_error" && !down.detail.includes(SURF_KEY));
});
await t("surf hints: headline overlap orders a list; a link match names the post's own article", () => {
  assert.equal(titleOverlap("Analyst says Bitcoin will reclaim $90K by Friday", "Bitcoin to reclaim $90,000 by Friday, analyst says"), 1);
  assert.equal(titleOverlap("Analyst says Bitcoin will reclaim $90K by Friday", "Solana ETF approved"), 0);
  assert.equal(canonicalUrl("https://www.Wire.example/news/x/?utm_source=tw&id=3"), "wire.example/news/x?id=3");
  assert.equal(canonicalUrl("http://wire.example/news/x?id=3"), "wire.example/news/x?id=3");
  assert.equal(canonicalUrl("https://twitter.com/a/status/1"), canonicalUrl("https://x.com/a/status/1"));
  assert.equal(canonicalUrl("ftp://wire.example/x"), null);
});
await t("surf pass order: falsifier first, one post per story, weak tiers last", () => {
  const row = (id: number, story: number, f: number, v: number, c: number, signals: string[], seen = "2026-12-01T00:00:00.000Z"): CandRow => ({ id, title: `t${id}`, published_at: seen, first_seen_at: seen, original_url: null, story_key: story, falsifier_shape: f, venue_tie: v, claim_shape: c, signals: JSON.stringify(signals) });
  assert.deepEqual([tierOf(row(1, 1, 1, 0, 0, [])), tierOf(row(2, 2, 0, 1, 0, ["deadline"])), tierOf(row(3, 3, 0, 0, 1, ["level"])), tierOf(row(4, 4, 0, 0, 1, [])), tierOf(row(5, 5, 0, 1, 0, []))], [1, 2, 3, 4, 5]);
  const order = rankStories([row(30, 30, 0, 0, 1, []), row(10, 10, 0, 1, 0, []), row(20, 20, 0, 0, 1, ["level"]), row(21, 20, 1, 0, 0, [], "2026-12-01T00:05:00.000Z"), row(40, 40, 0, 0, 1, ["level"]), row(41, 40, 0, 0, 1, ["level"])]);
  assert.deepEqual(order.map((s) => [s.story_key, s.tier, s.post.id]), [[20, 1, 21], [40, 3, 40], [30, 4, 30], [10, 5, 10]]);
});
await t("packet gate (PKT-v1.3): a check citing a Worker Surf search is held to the stored row", async () => {
  const at = "2026-12-01T03:20:00.000Z";
  const rows: Record<number, unknown> = {
    7: { id: 7, post_id: 133, query: "Analyst Bitcoin reclaim $90K Friday", from_date: "2026-11-30", requested_at: at, outcome: "ok", story_key: 133 },
    8: { id: 8, post_id: 118, query: "btc 41k", from_date: "2026-11-30", requested_at: at, outcome: "ok", story_key: 118 },
    9: { id: 9, post_id: 133, query: "x y z", from_date: "2026-11-30", requested_at: at, outcome: "http_error", story_key: 133 },
  };
  const db = { prepare: () => ({ bind: (id: number) => ({ first: async () => rows[id] ?? null }) }) } as unknown as D1Database;
  const chk = (id: number, over: Partial<{ query: string; checked_at: string; ref: string; source: string }> = {}) => ({ source: "surf_news", found: false, query: checkQueryLabel("Analyst Bitcoin reclaim $90K Friday", "2026-11-30"), ref: surfRef(id, at), checked_at: at, ...over });
  assert.deepEqual(await verifyWorkerRefs(db, { post_id: 133, checks: [chk(7)] }, 133), []);
  assert.deepEqual(await verifyWorkerRefs(db, { post_id: 134, checks: [chk(7)] }, 133), [], "a search on another post in the same story stands");
  assert.deepEqual(await verifyWorkerRefs(db, { post_id: 133, checks: [{ ...chk(7), ref: "tests/q3/tape/ledger/2026-12-01.json@" + at }] }, 133), [], "a terminal ledger ref is not looked up here");
  const refused = async (input: Parameters<typeof verifyWorkerRefs>[1], story: number | null, re: RegExp) => {
    const e = await verifyWorkerRefs(db, input, story);
    assert.ok(e.some((x) => re.test(x)), `${re} not in ${JSON.stringify(e)}`);
  };
  await refused({ post_id: 133, checks: [chk(7, { query: "different words" })] }, 133, /search's own words/);
  await refused({ post_id: 133, checks: [chk(7, { checked_at: "2026-12-01T03:21:00.000Z", ref: surfRef(7, "2026-12-01T03:21:00.000Z") })] }, 133, /ran at 2026-12-01T03:20:00.000Z/);
  await refused({ post_id: 134, checks: [chk(8, { query: checkQueryLabel("btc 41k", "2026-11-30") })] }, 134, /neither this post nor in its story/);
  await refused({ post_id: 133, checks: [chk(9, { query: checkQueryLabel("x y z", "2026-11-30") })] }, 133, /did not complete/);
  await refused({ post_id: 133, checks: [chk(99)] }, 133, /no Surf search 99/);
  await refused({ post_id: 133, checks: [chk(7, { source: "youtube_intake" })] }, 133, /source must be surf_news/);
});

// ── util ─────────────────────────────────────────────────────────────────────
await t("canonical JSON sorts keys at every depth; quantile interpolates", () => {
  assert.equal(canonical({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } }), '{"a":{"d":[3,{"y":2,"z":1}]},"b":1}');
  assert.equal(quantile([4, 1, 3, 2], 0.5), 2.5);
  assert.equal(quantile([], 0.5), null);
  assert.ok(safeEqual("abc", "abc") && !safeEqual("abc", "abd") && !safeEqual("abc", "abcd"));
});

console.log(`unit: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
if (failures.length) process.exit(1);
