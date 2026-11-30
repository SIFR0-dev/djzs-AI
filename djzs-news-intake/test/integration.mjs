#!/usr/bin/env node
/**
 * End-to-end test in the real workerd runtime: `npm run test:integration`.
 *
 * Runs the Worker under `wrangler dev --local` against test/mock-cryptopanic.mjs, drives the cron through
 * /__scheduled, and checks what lands in local D1: paging and gaps, retry and block handling, the budget
 * refusing calls, receipts that re-hash, packets through the quote gate, the trial report, a derive
 * rebuild that reproduces the incremental stories, and that the API token appears in NO stored byte and
 * NO log line. Random test tokens only; no network beyond 127.0.0.1; nothing is written to this folder
 * (the Worker runs from a temporary copy, so a real .dev.vars here is never read or touched).
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-cryptopanic.mjs";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const MOCK_PORT = 8788;
const DEV_PORT = 8787;
const CP_TOKEN = randomBytes(20).toString("hex");
const INTAKE = randomBytes(24).toString("hex");
const W = `http://127.0.0.1:${DEV_PORT}`;
const M = `http://127.0.0.1:${MOCK_PORT}`;
const childEnv = { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", WRANGLER_SEND_METRICS: "false" };

let passed = 0;
const failures = [];
const check = (name, cond, detail = "") => (cond ? passed++ : failures.push(`${name}${detail ? `: ${detail}` : ""}`));
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── isolated copy of the Worker ──────────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), "djzs-news-intake-it-"));
const state = join(work, "state");
for (const f of ["src", "migrations", "node_modules", "package.json"]) symlinkSync(join(HERE, f), join(work, f));
const toml = readFileSync(join(HERE, "wrangler.toml"), "utf8").replace(/\n\[build\][\s\S]*$/, "\n"); // the repo guard path does not resolve from a temp dir
writeFileSync(join(work, "wrangler.toml"), toml);
writeFileSync(join(work, ".dev.vars"), `CRYPTOPANIC_TOKEN=${CP_TOKEN}\nINTAKE_TOKEN=${INTAKE}\n`);
const wrangler = join(HERE, "node_modules", ".bin", "wrangler");

const mig = spawnSync(wrangler, ["d1", "migrations", "apply", "djzs-news-intake", "--local", "--persist-to", state], { cwd: work, env: { ...childEnv, CI: "1" }, encoding: "utf8" });
if (mig.status !== 0) {
  console.error(mig.stdout, mig.stderr);
  process.exit(1);
}

const mock = await startMock(MOCK_PORT);
let devLog = "";
const dev = spawn(
  wrangler,
  ["dev", "--local", "--test-scheduled", "--ip", "127.0.0.1", "--port", String(DEV_PORT), "--persist-to", state, "--show-interactive-dev-session=false",
    "--var", `CP_BASE:${M}/api`, "--var", `KALSHI_BASE:${M}/kalshi`, "--var", `POLYMARKET_BASE:${M}/gamma`, "--var", "PAGE_DELAY_MS:0", "--var", "RETRY_DELAY_MS:0", "--var", "DAILY_CALL_CAP:12", "--var", "COMPARE_SOURCES:surf_news,youtube_intake"],
  { cwd: work, env: childEnv },
);
dev.stdout.on("data", (d) => (devLog += d));
dev.stderr.on("data", (d) => (devLog += d));

const api = async (path, { method = "GET", body, token = INTAKE } = {}) => {
  const r = await fetch(`${W}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
};
const scenario = (s) => fetch(`${M}/__scenario`, { method: "POST", body: JSON.stringify({ token: CP_TOKEN, plan: "growth_weekly", pages: {}, ...s }) });
const mockCount = async () => (await (await fetch(`${M}/__stats`)).json()).requests;
async function cron() {
  const before = (await api("/api/runs?limit=1")).json?.runs?.[0]?.id;
  await fetch(`${W}/__scheduled?cron=${encodeURIComponent("7,27,47 * * * *")}`);
  for (let i = 0; i < 100; i++) {
    const r = (await api("/api/runs?limit=1")).json?.runs?.[0];
    if (r && r.id !== before && r.finished_at) return r;
    await sleep(100);
  }
  throw new Error("cron run did not finish");
}

const T0 = Date.now();
const item = (id, over = {}) => {
  const pub = new Date(T0 - (1000 - (id % 1000)) * 60_000);
  return {
    id,
    slug: `synthetic-${id}`,
    // Filler posts share one word and no more, so they never group; only the planted echo should.
    title: over.title ?? `Bitcoin k${id.toString(36)} r${(id + 7919).toString(36)} m${(id + 104729).toString(36)}`,
    description: over.description ?? null,
    published_at: pub.toISOString(),
    created_at: new Date(pub.getTime() + 3 * 60_000).toISOString(),
    kind: "news",
    source: { title: `Wire ${id % 7}`, domain: `wire${id % 7}.example`, type: "feed", region: "en" },
    original_url: `https://wire${id % 7}.example/${id}`,
    url: `https://cryptopanic.com/news/${id}/synthetic`,
    instruments: [{ code: "BTC", title: "Bitcoin", slug: "bitcoin" }, { code: "IN", title: "Infinit", slug: "infinit" }],
    votes: { positive: 0, negative: 0 },
    panic_score: null,
  };
};
const range = (hi, lo, over = {}) => Array.from({ length: hi - lo + 1 }, (_, i) => item(hi - i, over[hi - i] ?? {}));
const special = {
  118: { title: "$BTC analyst: if this low holds then 41K should not be revisited, an easy invalidation going forward" },
  119: { description: `stray debug line ${CP_TOKEN} that must never be stored` },
  140: { title: "Crypto exchange founder weighs lawsuit against streaming drama over portrayal" },
  141: { title: "JUST IN: Crypto exchange founder considers lawsuit over streaming drama portrayal" },
  142: { title: "Streaming drama portrayal angers crypto exchange founder, lawyers consulted" },
  133: { title: "Analyst says Bitcoin will reclaim $90K by Friday" },
  134: { title: "Report: Bitcoin could hit $150K before year-end" },
  145: { title: "Regional water utility reports pipe repairs downtown" },
};

try {
  for (let i = 0; i < 300; i++) {
    const r = await fetch(`${W}/api/health`).catch(() => null);
    if (r && r.status === 401) break;
    if (i === 299) throw new Error(`wrangler dev did not come up:\n${devLog.slice(-2000)}`);
    await sleep(300);
  }

  // auth
  check("no token → 401", (await api("/api/health", { token: null })).status === 401);
  check("wrong token → 401", (await api("/api/health", { token: "x".repeat(48) })).status === 401);
  const h = await api("/api/health");
  check("health → 200, token set, trial rule pinned", h.status === 200 && h.json.cryptopanic_token_set === true && h.json.rule_versions.trial === "DJZS-NEWS-TRIAL-v1.1", h.text);
  check("unknown path → 404", (await api("/nope")).status === 404);

  // seed
  await scenario({ pages: { 1: range(120, 101, special) } });
  let n0 = await mockCount();
  let run = await cron();
  check("seed: page 1 only, 20 new", run.status === "seed" && run.pages_fetched === 1 && run.new_posts === 20 && (await mockCount()) - n0 === 1, JSON.stringify(run));
  const seenParams = (await (await fetch(`${M}/__stats`)).json()).log.at(-1).params;
  check("request carries only auth_token, public, regions", JSON.stringify(seenParams) === JSON.stringify(["auth_token", "public", "regions"]), JSON.stringify(seenParams));

  // overlap on page 1
  await scenario({ pages: { 1: range(125, 106, special) } });
  n0 = await mockCount();
  run = await cron();
  check("overlap: one page, 5 new", run.status === "ok" && run.pages_fetched === 1 && run.new_posts === 5 && !run.gap_open && (await mockCount()) - n0 === 1, JSON.stringify(run));

  // gap closed on page 2
  await scenario({ pages: { 1: range(150, 131, special), 2: range(130, 111, special) } });
  n0 = await mockCount();
  run = await cron();
  check("gap: page 2 reaches known posts, 25 new, gap closed", run.pages_fetched === 2 && run.new_posts === 25 && !run.gap_open && (await mockCount()) - n0 === 2, JSON.stringify(run));

  // gap still open after max pages
  await scenario({ pages: { 1: range(300, 281), 2: range(280, 261), 3: range(260, 241) } });
  n0 = await mockCount();
  run = await cron();
  check("gap beyond 3 pages: gap_open recorded", run.pages_fetched === 3 && run.new_posts === 60 && run.gap_open === 1 && (await mockCount()) - n0 === 3, JSON.stringify(run));

  // 429 then success
  await scenario({ pages: { 1: range(305, 286) }, queue: [{ status: 429, retryAfter: 0, body: '{"detail":"Request was throttled."}' }] });
  n0 = await mockCount();
  run = await cron();
  check("429: one retry, then accepted", run.status === "ok" && run.new_posts === 5 && (await mockCount()) - n0 === 2, JSON.stringify(run));

  // 403 HTML edge block: no retry, nothing stored
  const postsBefore = (await api("/api/health")).json.posts_total;
  await scenario({ pages: { 1: range(330, 311) }, queue: [{ status: 403, contentType: "text/html", body: "<!DOCTYPE html><html><title>Just a moment...</title></html>" }] });
  n0 = await mockCount();
  run = await cron();
  check("403 HTML: error, no retry, nothing stored", run.status === "error" && (await mockCount()) - n0 === 1 && (await api("/api/health")).json.posts_total === postsBefore, JSON.stringify(run));
  const lastCall = (await api("/api/calls?limit=1")).json.calls[0];
  check("403 HTML recorded as blocked_html with an excerpt", lastCall.outcome === "blocked_html" && lastCall.status === 403 && /Just a moment/.test(lastCall.excerpt), JSON.stringify(lastCall));

  // schema change: page refused whole
  await scenario({ queue: [{ status: 200, body: '{"next":null,"results":[{"id":"not-a-number","title":"x"}]}' }] });
  run = await cron();
  check("schema error: page refused, nothing stored", run.status === "error" && (await api("/api/health")).json.posts_total === postsBefore, JSON.stringify(run));

  // budget: DAILY_CALL_CAP=12, 11 calls used so far
  await scenario({ pages: { 1: range(400, 381), 2: range(380, 361) } });
  n0 = await mockCount();
  run = await cron();
  check("budget: page 1 is call 12, page 2 refused, gap left open", run.pages_fetched === 1 && run.gap_open === 1 && /budget refused page 2/.test(run.note ?? "") && (await mockCount()) - n0 === 1, JSON.stringify(run));
  n0 = await mockCount();
  const manual = await api("/api/pull", { method: "POST" });
  check("budget: next run refused before any request", manual.json.status === "budget_refused" && (await mockCount()) - n0 === 0, manual.text);
  const hb = (await api("/api/health")).json;
  check("budget state reports 12/12 today", hb.budget.today_used === 12 && hb.budget.today_cap === 12, JSON.stringify(hb.budget));
  check("every stored post derived", hb.posts_underived === 0 && hb.posts_total === 135, `total=${hb.posts_total} underived=${hb.posts_underived}`);

  // receipts
  const okCall = (await api("/api/calls?limit=50")).json.calls.find((c) => c.outcome === "ok" && c.page === 2);
  const pull = (await api(`/api/pulls/${okCall.id}`)).json;
  check("receipt: stored body re-hashes to its sha256", sha256(pull.body) === pull.sha256 && okCall.body_sha256 === pull.sha256);
  check("receipt: next/previous kept, token replaced", pull.body.includes("auth_token=REDACTED") && !pull.body.includes(CP_TOKEN));

  // queue, export
  const q = (await api(`/api/queue?since=${encodeURIComponent(new Date(T0 - 3600_000).toISOString())}`)).json;
  const echo = q.stories.find((s) => s.members.some((m) => m.id === 140));
  check("queue: the echo story groups its three posts", echo && echo.posts === 3 && echo.distinct_sources === 3 && echo.story_key === 140, JSON.stringify(echo ? { key: echo.story_key, posts: echo.posts, src: echo.distinct_sources, ids: echo.members.map((m) => m.id) } : { shown: q.shown, total: q.total_stories }));
  check("queue: filler posts stay one story each", q.total_stories === 135 - 2, `total_stories=${q.total_stories}`);
  const qAll = (await api(`/api/queue?all=1&limit=200&since=${encodeURIComponent(new Date(T0 - 3600_000).toISOString())}`)).json;
  const offTopic = (qq) => qq.stories.some((st) => st.members.some((m) => m.id === 145));
  check("queue: an off-topic post is hidden by default and shown with all=1", !offTopic(q) && offTopic(qAll));
  check("queue: the falsifier post ranks first", q.stories[0].members.some((m) => m.id === 118) && q.stories[0].flags.falsifier, JSON.stringify(q.stories[0]?.members?.map((m) => m.id)));
  const ex = (await api(`/api/export?from=${encodeURIComponent(new Date(T0 - 3600_000).toISOString())}`)).json;
  const planted = new Set([140, 141, 142, 145]); // never mention Bitcoin, so their BTC tag must drop too
  check("export: every post; IN always dropped; BTC kept only where the text supports it", ex.count === 135 && ex.posts.every((p) => p.dropped_tags.includes("IN") && (planted.has(p.id) ? p.dropped_tags.includes("BTC") : p.tickers.includes("BTC"))), `count=${ex.count}`);
  const csv = await api(`/api/export?format=csv&from=${encodeURIComponent(new Date(T0 - 3600_000).toISOString())}`);
  check("export: CSV has a header and one line per post", csv.text.trim().split("\n").length === 136 && csv.text.startsWith("id,first_seen_at,"));
  check("redaction pass 2: a token inside a description is stored as REDACTED", ex.posts.length > 0 && JSON.stringify((await api("/api/pulls/1")).json).includes("stray debug line REDACTED"));

  // packets
  const checkedAt = new Date().toISOString();
  const both = [{ source: "surf_news", found: false, query: "btc 41k invalidation", ref: `tests/q3/tape/ledger/synthetic.json@${checkedAt}`, checked_at: checkedAt }, { source: "youtube_intake", found: false, query: "scan channel list, last 24h", ref: "channel list, uploads since the post", checked_at: checkedAt }];
  const p1 = await api("/api/packets", { method: "POST", body: { post_id: 118, claim_quote: "if this low holds then 41K should not be revisited", falsifier_quote: "should not be revisited", checks: both } });
  check("packet: verbatim falsifier, both sources missed → counted", p1.status === 201 && p1.json.state === "GRADEABLE" && p1.json.counted === true && /^[0-9a-f]{64}$/.test(p1.json.packet_sha256), p1.text);
  check("packet: duplicate → 409", (await api("/api/packets", { method: "POST", body: { post_id: 118, claim_quote: "if this low holds then 41K should not be revisited" } })).status === 409);
  check("packet: words not in the source → 422", (await api("/api/packets", { method: "POST", body: { post_id: 118, claim_quote: "41K will hold for the rest of the year" } })).status === 422);
  check("packet: unknown post → 404", (await api("/api/packets", { method: "POST", body: { post_id: 999999, claim_quote: "anything at all here" } })).status === 404);
  await scenario({ kalshi: ["KXTEST-26DEC"], polymarket: ["synthetic-fed-cut"] });
  const p2 = await api("/api/packets", { method: "POST", body: { post_id: 141, claim_quote: "Crypto exchange founder considers lawsuit", venue_ref: "kalshi:KXTEST-26DEC", checks: [both[0]] } });
  check("packet: venue named but the claim carries no level or date → WAIT", p2.status === 201 && p2.json.state === "WAIT" && p2.json.counted === false && p2.json.venue_check?.venue === "kalshi", p2.text);
  check("packet: withdraw once", (await api(`/api/packets/${p2.json.id}/withdraw`, { method: "POST", body: { reason: "test withdrawal" } })).status === 200);
  check("packet: withdraw twice → 404", (await api(`/api/packets/${p2.json.id}/withdraw`, { method: "POST", body: { reason: "again" } })).status === 404);
  const p3 = await api("/api/packets", { method: "POST", body: { post_id: 133, claim_quote: "Bitcoin will reclaim $90K by Friday", venue_ref: "kalshi:KXTEST-26DEC", checks: both } });
  check("packet: a resolved Kalshi tie on a claim with a level and a date → VENUE_TIED, counted", p3.status === 201 && p3.json.state === "VENUE_TIED" && p3.json.counted === true && p3.json.venue_check?.title === "Synthetic KXTEST-26DEC", p3.text);
  const nope = await api("/api/packets", { method: "POST", body: { post_id: 142, claim_quote: "crypto exchange founder", venue_ref: "kalshi:KXNOPE-26DEC", checks: both } });
  check("packet: a Kalshi ticker the venue does not know → 422, nothing filed", nope.status === 422 && /does not resolve on Kalshi/.test(nope.text), nope.text);
  check("packet: a Polymarket slug with no open market → 422", (await api("/api/packets", { method: "POST", body: { post_id: 134, claim_quote: "Bitcoin could hit $150K before year-end", venue_ref: "polymarket:no-such-market", checks: both } })).status === 422);
  const p4 = await api("/api/packets", { method: "POST", body: { post_id: 134, claim_quote: "Bitcoin could hit $150K before year-end", venue_ref: "polymarket:synthetic-fed-cut", checks: [both[0]] } });
  check("packet: a resolved Polymarket tie with one source unchecked → VENUE_TIED, not counted", p4.status === 201 && p4.json.state === "VENUE_TIED" && p4.json.counted === false && p4.json.venue_check?.venue === "polymarket", p4.text);

  // report
  const rep = (await api("/api/report")).json;
  check("report: window open, verdict INCOMPLETE", rep.window.complete === false && rep.verdict.result === "INCOMPLETE", JSON.stringify(rep.verdict));
  check("report: median ingest lag 3 min from the mock's created_at", rep.verdict.latency.median_minutes === 3, JSON.stringify(rep.latency_minutes.ingest_lag));
  check("report: two counted claims, one per story, withdrawn packet excluded", rep.packets.counted === 2 && rep.packets.withdrawn === 1 && rep.verdict.claims.counted === 2, JSON.stringify(rep.packets));
  check("report: 12 calls, 2 runs left a gap open", rep.calls.total === 12 && rep.coverage.runs_with_gap_open === 2, JSON.stringify({ calls: rep.calls, cov: rep.coverage }));
  const future = (await api(`/api/report?from=${encodeURIComponent(new Date(T0 - 10 * 86_400_000).toISOString())}&to=${encodeURIComponent(new Date(T0 - 25 * 3_600_000).toISOString())}`)).json;
  check("report: a window whose filing has closed grades PASS/FAIL, never INCOMPLETE", future.window.complete === true && ["PASS", "FAIL"].includes(future.verdict.result), JSON.stringify(future.verdict));

  // the admin client against the same Worker (its own env file, never this folder's)
  const envFile = join(work, "intake.env");
  writeFileSync(envFile, `INTAKE_URL=${W}\nINTAKE_TOKEN=${INTAKE}\n`);
  const cli = (...args) => spawnSync(process.execPath, [join(HERE, "scripts", "intake.mjs"), ...args], { cwd: HERE, env: { ...childEnv, INTAKE_ENV_FILE: envFile }, encoding: "utf8" });
  const ch = cli("health");
  check("cli health", ch.status === 0 && JSON.parse(ch.stdout).ok === true, ch.stderr);
  const cv = cli("verify-pull", String(okCall.id));
  check("cli verify-pull re-hashes the receipt", cv.status === 0 && cv.stdout.startsWith("OK"), cv.stdout + cv.stderr);
  const cr = cli("report");
  check("cli report leads with the plain verdict", cr.status === 0 && cr.stdout.startsWith("INCOMPLETE: So far: 2 counted claims"), cr.stdout.slice(0, 200));
  const csvOut = join(work, "out.csv");
  const ce = cli("export", "--csv", "--out", csvOut);
  check("cli export writes the CSV it was asked for", ce.status === 0 && readFileSync(csvOut, "utf8").trim().split("\n").length === 136, ce.stderr);
  const cb = cli("withdraw", "999999", "--reason", "no such packet");
  check("cli exits non-zero on an API error", cb.status === 1);
  check("cli output never carries the token", ![ch, cv, cr, ce, cb].some((r) => (r.stdout + r.stderr).includes(CP_TOKEN) || (r.stdout + r.stderr).includes(INTAKE)));

  // rebuild reproduces the incremental stories
  const keysBefore = ex.posts.map((p) => `${p.id}:${p.story_key}`).join(",");
  const rb = (await api("/api/derive", { method: "POST", body: { rebuild: true, limit: 500 } })).json;
  const ex2 = (await api(`/api/export?from=${encodeURIComponent(new Date(T0 - 3600_000).toISOString())}`)).json;
  check("rebuild: every post re-derived, same story keys as the incremental runs", rb.cleared === 135 && rb.processed === 135 && rb.remaining === 0 && ex2.posts.map((p) => `${p.id}:${p.story_key}`).join(",") === keysBefore, JSON.stringify(rb));
} catch (e) {
  failures.push(`exception: ${e.stack ?? e}`);
} finally {
  dev.kill("SIGTERM");
  await sleep(1500);
  mock.close();
}

// the token in no stored byte and no log line
const files = [];
const walk = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    statSync(p).isDirectory() ? walk(p) : files.push(p);
  }
};
walk(state);
const leaks = files.filter((f) => readFileSync(f).includes(Buffer.from(CP_TOKEN)));
check(`token absent from all ${files.length} local D1/state files`, files.length > 0 && leaks.length === 0, leaks.join(", "));
check("token absent from the wrangler dev log", !devLog.includes(CP_TOKEN) && devLog.length > 0);

rmSync(work, { recursive: true, force: true });
console.log(`integration: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
