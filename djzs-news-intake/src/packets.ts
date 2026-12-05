/**
 * Packets: the seat files a candidate claim it found in the feed; TypeScript decides whether the filing
 * stands. LLM detects, TypeScript decides.
 *
 * The gate, in order:
 *   1. the post exists in this Worker's store;
 *   2. every quote (claim, falsifier, horizon) is verbatim in the source: the feed text this Worker
 *      stored (title + description), or, for quote_source "article", the passage the seat supplies from
 *      the post's own original URL (same host). Typographic quotes and whitespace are folded; nothing else;
 *   3. every check names its query and states when it ran (never defaulted); a miss names its record, and a
 *      record ending in @<ISO time> (a Surf ledger row) must agree with that time; no check predates the
 *      post or the filing. A check that cites this Worker's own Surf search (surf_searches/<id>@<time>) is
 *      held to that stored row (PKT-v1.3): answered, run at the stated time, the stated words, and made for
 *      this post or a post in its story. And a Surf miss is refused outright when one of this Worker's own
 *      Surf answers for the post or its story already lists the post's own article: Surf had it (PKT-v1.3);
 *   4. state: GRADEABLE when a verbatim falsifier is present; VENUE_TIED when a venue is named AND the claim
 *      itself carries a level or a date a venue can settle; else WAIT. A claim with neither is WAIT, never
 *      FAIL (2026-09-17 pre-screen ruling): incomplete, not broken;
 *   5. a kalshi: or polymarket: venue_ref must resolve on the venue when filed, the lookup Q3's Phase A runs
 *      (tests/q3/q3-log.ts). A ref the venue does not know is refused; a venue that does not answer files
 *      nothing. A series: ref is not looked up: the claim's own level or date is what binds it;
 *   6. it COUNTS toward the trial only if it is GRADEABLE or VENUE_TIED and every comparison source was
 *      checked and did not have it. An unchecked source is never read as a miss.
 * Packets are append-only. A wrong one is withdrawn with a reason; its row and hash stay.
 */
import type { Config } from "./config";
import { USER_AGENT } from "./cryptopanic";
import { DEADLINE, LEVEL, NEWS_RULE_VERSION, normText } from "./rules";
import { canonicalUrl, checkQueryLabel } from "./surf";
import { canonical, isoOrNull, sha256Hex } from "./util";

// v1.3 (2026-12-01, before any packet was filed): a check citing this Worker's own Surf search is verified
// against the stored row, and a Surf miss is refused where this Worker's Surf answers already list the post's
// own article. Nothing else that passed v1.2 is refused.
export const PACKET_RULE_VERSION = "DJZS-NEWS-PKT-v1.3";

/** Allowed disagreement between the filer's clock and the Worker's when a check time is bounded. */
export const CHECK_CLOCK_SKEW_MS = 2 * 60_000;

/** A record pointer may end in @<ISO time>, as a Surf ledger row does with its `at`: that is when the search ran. */
const REF_TIME = /@(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))$/;

export interface PacketCheck {
  source: string;
  found: boolean;
  query: string | null;
  ref: string | null;
  checked_at: string;
}

export interface PacketInput {
  post_id: number;
  claim_quote: string;
  falsifier_quote: string | null;
  horizon_quote: string | null;
  venue_ref: string | null;
  quote_source: "feed" | "article";
  source_url: string | null;
  source_text: string | null;
  checks: PacketCheck[];
  note: string | null;
}

export const foldForQuote = (s: string): string => normText(s).replace(/\s+/g, " ").trim();
export function quoteIn(quote: string, haystack: string): boolean {
  const q = foldForQuote(quote);
  return q.length > 0 && foldForQuote(haystack).includes(q);
}

/** kalshi:<market ticker> · polymarket:<slug or condition id> · series:<publisher>:<series>:<rule>, e.g. series:coinbase:BTC-USD:weekly-close */
export const VENUE_REF = /^(kalshi|polymarket|series):[A-Za-z0-9._:/-]{2,200}$/;

const optStr = (v: unknown, name: string, min: number, max: number, errors: string[]): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") {
    errors.push(`${name} must be a string`);
    return null;
  }
  const f = foldForQuote(v);
  if (f.length < min || f.length > max) {
    errors.push(`${name} must be ${min}-${max} characters`);
    return null;
  }
  return v;
};

function hostOf(u: string): string | null {
  try {
    const h = new URL(u).hostname.toLowerCase().replace(/^www\./, "");
    return h === "twitter.com" ? "x.com" : h;
  } catch {
    return null;
  }
}

export function validatePacket(body: unknown, cfg: Config, now: Date): { ok: true; input: PacketInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, errors: ["body must be a JSON object"] };
  const b = body as Record<string, unknown>;
  if (!Number.isSafeInteger(b.post_id) || (b.post_id as number) <= 0) errors.push("post_id must be a positive integer");
  const claim = typeof b.claim_quote === "string" ? b.claim_quote : null;
  if (!claim || foldForQuote(claim).length < 8 || foldForQuote(claim).length > 1000) errors.push("claim_quote must be 8-1000 characters");
  const falsifier = optStr(b.falsifier_quote, "falsifier_quote", 4, 1000, errors);
  const horizon = optStr(b.horizon_quote, "horizon_quote", 2, 300, errors);
  let venue: string | null = null;
  if (b.venue_ref != null) {
    if (typeof b.venue_ref !== "string" || !VENUE_REF.test(b.venue_ref)) errors.push("venue_ref must look like kalshi:<ticker>, polymarket:<slug> or series:<publisher>:<series>:<rule>");
    else venue = b.venue_ref;
  }
  const qs = b.quote_source ?? "feed";
  if (qs !== "feed" && qs !== "article") errors.push('quote_source must be "feed" or "article"');
  let sourceUrl: string | null = null;
  let sourceText: string | null = null;
  if (qs === "article") {
    if (typeof b.source_url !== "string" || !/^https?:\/\//.test(b.source_url) || !hostOf(b.source_url)) errors.push("source_url (http/https) is required when quote_source is article");
    else sourceUrl = b.source_url;
    if (typeof b.source_text !== "string" || b.source_text.trim().length < 20 || b.source_text.length > 20_000) errors.push("source_text (20-20000 characters) is required when quote_source is article");
    else sourceText = b.source_text;
  }
  const checks: PacketCheck[] = [];
  if (b.checks !== undefined) {
    if (!Array.isArray(b.checks) || b.checks.length > 10) errors.push("checks must be an array of at most 10");
    else
      for (const [i, c] of (b.checks as unknown[]).entries()) {
        const o = (c ?? {}) as Record<string, unknown>;
        if (typeof o.source !== "string" || !cfg.compareSources.includes(o.source)) {
          errors.push(`checks[${i}].source must be one of ${cfg.compareSources.join(", ")}`);
          continue;
        }
        if (checks.some((x) => x.source === o.source)) {
          errors.push(`checks[${i}].source ${o.source} is listed twice`);
          continue;
        }
        if (typeof o.found !== "boolean") {
          errors.push(`checks[${i}].found must be true or false`);
          continue;
        }
        // When the search ran is stated, never assumed. Until PKT-v1.2 a missing time defaulted to the filing
        // time, which stamped a search made before the post existed as made after it, past the bounds check.
        if (o.checked_at == null) {
          errors.push(`checks[${i}].checked_at is required: when the search ran (an ISO time; for Surf, the ledger row's at)`);
          continue;
        }
        const checkedAt = isoOrNull(o.checked_at);
        if (!checkedAt) {
          errors.push(`checks[${i}].checked_at is not a date`);
          continue;
        }
        // A check is evidence only if it says what was searched; a miss also says where the record of that
        // search lives (the Surf ledger row, a search URL), so a later reader can follow it. A bare boolean
        // is an assertion, not a check.
        if (typeof o.query !== "string" || o.query.trim().length < 3 || o.query.length > 300) {
          errors.push(`checks[${i}].query (3-300 characters) is required: what was searched`);
          continue;
        }
        if (o.found === false && (typeof o.ref !== "string" || o.ref.trim().length < 3 || o.ref.length > 500)) {
          errors.push(`checks[${i}].ref (3-500 characters) is required for a miss: where the record of the search is (a Surf ledger row, a search URL)`);
          continue;
        }
        const ref = typeof o.ref === "string" ? o.ref.slice(0, 500) : null;
        const refAt = ref ? REF_TIME.exec(ref)?.[1] : undefined;
        if (refAt && !(Math.abs(Date.parse(refAt) - Date.parse(checkedAt)) <= CHECK_CLOCK_SKEW_MS)) {
          errors.push(`checks[${i}].ref says the search ran at ${refAt}, but checked_at says ${checkedAt}`);
          continue;
        }
        checks.push({ source: o.source, found: o.found, query: o.query, ref, checked_at: checkedAt });
      }
  }
  const note = optStr(b.note, "note", 1, 1000, errors);
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    input: { post_id: b.post_id as number, claim_quote: claim!, falsifier_quote: falsifier, horizon_quote: horizon, venue_ref: venue, quote_source: qs as "feed" | "article", source_url: sourceUrl, source_text: sourceText, checks, note },
  };
}

export type PacketState = "GRADEABLE" | "VENUE_TIED" | "WAIT";

/** A venue can only settle a claim that states terms: a level ($70K, 5%) or a date (by Friday, before Q2). */
export function claimHasTerms(claim: string): boolean {
  const t = normText(claim);
  return LEVEL.test(t) || DEADLINE.test(t);
}

export function packetState(input: Pick<PacketInput, "falsifier_quote" | "venue_ref" | "claim_quote">): PacketState {
  if (input.falsifier_quote) return "GRADEABLE";
  return input.venue_ref && claimHasTerms(input.claim_quote) ? "VENUE_TIED" : "WAIT";
}

export interface VenueCheck {
  venue: "kalshi" | "polymarket";
  id: string;
  http_status: number;
  title: string | null;
  market_status: string | null;
  checked_at: string;
}

const POLY_CONDITION_ID = /^0x[0-9a-f]{64}$/i;

/**
 * Look a kalshi: or polymarket: venue_ref up on the venue, as Q3's Phase A does. null for a series: ref,
 * which is not looked up. A venue that does not know the ref refuses the packet (422); a venue that does
 * not answer files nothing (503), because an unchecked ref must never count.
 */
export async function resolveVenue(ref: string, cfg: Config, now: Date, fetcher: typeof fetch = fetch): Promise<{ ok: true; check: VenueCheck } | { ok: false; status: 422 | 503; error: string } | null> {
  const m = /^(kalshi|polymarket):(.+)$/.exec(ref);
  if (!m) return null;
  const venue = m[1] as "kalshi" | "polymarket";
  const id = m[2];
  const url =
    venue === "kalshi"
      ? `${cfg.kalshiBase}/markets/${encodeURIComponent(id)}`
      : `${cfg.polymarketBase}/markets?${POLY_CONDITION_ID.test(id) ? "condition_ids" : "slug"}=${encodeURIComponent(id)}`;
  const name = venue === "kalshi" ? "Kalshi" : "Polymarket";
  const unavailable = (why: string) => ({ ok: false as const, status: 503 as const, error: `${name} lookup ${why}; nothing was filed, file again` });
  let res: Response;
  let body: unknown;
  try {
    res = await fetcher(url, { headers: { accept: "application/json", "user-agent": USER_AGENT }, signal: AbortSignal.timeout(8000) });
    body = res.ok ? await res.json() : null;
  } catch (e) {
    return unavailable(`failed (${String(e).slice(0, 120)})`);
  }
  const checked = (title: unknown, status: unknown): { ok: true; check: VenueCheck } => ({
    ok: true,
    check: { venue, id, http_status: res.status, title: typeof title === "string" ? title : null, market_status: typeof status === "string" ? status : null, checked_at: now.toISOString() },
  });
  if (venue === "kalshi") {
    if (res.status === 404) return { ok: false, status: 422, error: `venue_ref ${ref} does not resolve on Kalshi (check the strike suffix, e.g. -H25)` };
    if (!res.ok) return unavailable(`answered HTTP ${res.status}`);
    const mk = (body as { market?: { ticker?: unknown; title?: unknown; status?: unknown } } | null)?.market;
    if (typeof mk?.ticker !== "string" || mk.ticker.toUpperCase() !== id.toUpperCase()) return unavailable("answered without naming the market");
    return checked(mk.title, mk.status);
  }
  if (!res.ok) return unavailable(`answered HTTP ${res.status}`);
  if (!Array.isArray(body)) return unavailable("answered with something other than a list");
  if (!body.length) return { ok: false, status: 422, error: `venue_ref ${ref} does not resolve on Polymarket (no open market has that slug or condition id)` };
  const first = body[0] as { question?: unknown; active?: unknown };
  return checked(first?.question, first?.active === true ? "active" : null);
}

/** surf_searches/<id>@<requested_at>: the pointer this Worker hands out for one of its own Surf searches. */
const WORKER_SURF_REF = /^surf_searches\/(\d+)@(.+)$/;

/**
 * A check citing this Worker's own Surf search is held to the row it cites (PKT-v1.3). The row, not the filer,
 * says when the search ran and what it searched, and it must be a search for this post or a post in its story.
 * A ref to a record kept elsewhere (the terminal's tape ledger) is read as before: its time must agree with
 * checked_at (validatePacket). Whether Surf "had" the claim stays the filer's call: `found` is not checked.
 */
export async function verifyWorkerRefs(db: D1Database, input: Pick<PacketInput, "post_id" | "checks">, postStoryKey: number | null): Promise<string[]> {
  const errors: string[] = [];
  for (const [i, c] of input.checks.entries()) {
    const m = c.ref ? WORKER_SURF_REF.exec(c.ref) : null;
    if (!m) continue;
    if (c.source !== "surf_news") {
      errors.push(`checks[${i}] cites a Surf search, so its source must be surf_news`);
      continue;
    }
    const row = await db
      .prepare(`SELECT s.id, s.post_id, s.query, s.from_date, s.requested_at, s.outcome, d.story_key FROM surf_searches s LEFT JOIN derived d ON d.post_id = s.post_id AND d.rule_version = ?2 WHERE s.id = ?1`)
      .bind(Number(m[1]), NEWS_RULE_VERSION)
      .first<{ id: number; post_id: number; query: string; from_date: string; requested_at: string; outcome: string; story_key: number | null }>();
    if (!row) {
      errors.push(`checks[${i}].ref: this intake has no Surf search ${m[1]}`);
      continue;
    }
    if (row.outcome !== "ok") errors.push(`checks[${i}].ref: Surf search ${row.id} did not complete (${row.outcome}), so it checked nothing`);
    if (m[2] !== row.requested_at || c.checked_at !== row.requested_at) errors.push(`checks[${i}]: Surf search ${row.id} ran at ${row.requested_at}; its ref and checked_at must both say so`);
    const label = checkQueryLabel(row.query, row.from_date);
    if (c.query !== label) errors.push(`checks[${i}].query must be the search's own words, as the Worker states them: ${label}`);
    if (row.post_id !== input.post_id && !(postStoryKey != null && row.story_key === postStoryKey)) errors.push(`checks[${i}].ref: Surf search ${row.id} was made for post ${row.post_id}, which is neither this post nor in its story`);
  }
  return errors;
}

/**
 * The one "found" the Worker can establish without judgment: one of its own Surf answers for this post, or for a
 * post in its story, lists this post's own article (same link, tracking parameters aside). Then Surf had it, and a
 * miss cannot be filed, whichever search the filer cites (PKT-v1.3). Null when no answer lists it.
 */
export async function surfListedThePost(db: D1Database, post: { id: number; original_url: string | null; story_key: number | null }): Promise<{ search_id: number; rank: number } | null> {
  const own = canonicalUrl(post.original_url);
  if (!own) return null;
  const rows = (
    await db
      .prepare(
        `SELECT h.search_id, h.rank, h.url FROM surf_hits h JOIN surf_searches s ON s.id = h.search_id
         LEFT JOIN derived d ON d.post_id = s.post_id AND d.rule_version = ?3
         WHERE s.outcome = 'ok' AND h.url IS NOT NULL AND (s.post_id = ?1 OR (?2 IS NOT NULL AND d.story_key = ?2))
         ORDER BY h.search_id, h.rank LIMIT 5000`,
      )
      .bind(post.id, post.story_key, NEWS_RULE_VERSION)
      .all<{ search_id: number; rank: number; url: string }>()
  ).results;
  const hit = rows.find((r) => canonicalUrl(r.url) === own);
  return hit ? { search_id: hit.search_id, rank: hit.rank } : null;
}

export function missedByAll(checks: PacketCheck[], compareSources: string[]): boolean {
  return compareSources.every((s) => checks.some((c) => c.source === s && c.found === false));
}

interface PostForPacket {
  id: number;
  title: string;
  description: string | null;
  original_url: string | null;
  item_sha256: string;
  first_seen_at: string;
}

/** Run the gate against a stored post. Pure: the caller does the I/O. */
export function evaluatePacket(input: PacketInput, post: PostForPacket, compareSources: string[], filedAt: Date): { ok: true; state: PacketState; missed_by_all: boolean; counted: boolean } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  // A check made before this intake saw the post says nothing about whether the other source had it.
  const seenMs = Date.parse(post.first_seen_at);
  for (const c of input.checks) {
    const at = Date.parse(c.checked_at);
    if (at < seenMs - CHECK_CLOCK_SKEW_MS) errors.push(`the ${c.source} check (${c.checked_at}) is older than this intake's first sight of the post (${post.first_seen_at})`);
    else if (at > filedAt.getTime() + CHECK_CLOCK_SKEW_MS) errors.push(`the ${c.source} check (${c.checked_at}) is later than the filing (${filedAt.toISOString()})`);
  }
  let haystack: string;
  if (input.quote_source === "article") {
    if (!post.original_url) return { ok: false, errors: ["post has no original_url, so an article quote cannot be tied to it"] };
    if (hostOf(input.source_url!) !== hostOf(post.original_url)) errors.push(`source_url host must match the post's original_url host (${hostOf(post.original_url)})`);
    haystack = input.source_text!;
  } else {
    haystack = `${post.title}\n${post.description ?? ""}`;
  }
  const where = input.quote_source === "article" ? "source_text" : "the stored feed text (title + description)";
  if (!quoteIn(input.claim_quote, haystack)) errors.push(`claim_quote is not verbatim in ${where}`);
  if (input.falsifier_quote && !quoteIn(input.falsifier_quote, haystack)) errors.push(`falsifier_quote is not verbatim in ${where}`);
  if (input.horizon_quote && !quoteIn(input.horizon_quote, haystack)) errors.push(`horizon_quote is not verbatim in ${where}`);
  if (errors.length) return { ok: false, errors };
  const state = packetState(input);
  const missed = missedByAll(input.checks, compareSources);
  return { ok: true, state, missed_by_all: missed, counted: state !== "WAIT" && missed };
}

export async function createPacket(db: D1Database, cfg: Config, body: unknown, now: Date, fetcher: typeof fetch = fetch): Promise<{ status: number; body: Record<string, unknown> }> {
  const v = validatePacket(body, cfg, now);
  if (!v.ok) return { status: 400, body: { error: "invalid", details: v.errors } };
  const input = v.input;
  const post = await db
    .prepare(`SELECT p.id, p.title, p.description, p.original_url, p.item_sha256, p.first_seen_at, d.story_key FROM posts p LEFT JOIN derived d ON d.post_id = p.id AND d.rule_version = ?2 WHERE p.id = ?1`)
    .bind(input.post_id, NEWS_RULE_VERSION)
    .first<PostForPacket & { story_key: number | null }>();
  if (!post) return { status: 404, body: { error: "post not found in this intake", post_id: input.post_id } };
  const ev = evaluatePacket(input, post, cfg.compareSources, now);
  if (!ev.ok) return { status: 422, body: { error: "packet gate refused", details: ev.errors } };
  const refErrors = await verifyWorkerRefs(db, input, post.story_key);
  if (refErrors.length) return { status: 422, body: { error: "packet gate refused", details: refErrors } };
  if (input.checks.some((c) => c.source === "surf_news" && c.found === false)) {
    const had = await surfListedThePost(db, post);
    if (had) return { status: 422, body: { error: "packet gate refused", details: [`Surf search ${had.search_id} lists this post's own article at rank ${had.rank}: Surf had it, so the surf_news check is found, not a miss`] } };
  }
  let venueCheck: VenueCheck | null = null;
  if (input.venue_ref) {
    const vr = await resolveVenue(input.venue_ref, cfg, now, fetcher);
    if (vr && !vr.ok) return { status: vr.status, body: { error: vr.error } };
    venueCheck = vr?.check ?? null;
  }

  const filedAt = now.toISOString();
  const sourceTextSha = input.source_text ? await sha256Hex(input.source_text) : null;
  const preimage = {
    rule_version: PACKET_RULE_VERSION,
    news_rule_version: NEWS_RULE_VERSION,
    post_id: input.post_id,
    item_sha256: post.item_sha256,
    claim_quote: input.claim_quote,
    falsifier_quote: input.falsifier_quote,
    horizon_quote: input.horizon_quote,
    venue_ref: input.venue_ref,
    venue_check: venueCheck,
    quote_source: input.quote_source,
    source_url: input.source_url,
    source_text_sha256: sourceTextSha,
    checks: input.checks,
    note: input.note,
    filed_at: filedAt,
  };
  const packetSha = await sha256Hex(canonical(preimage));
  try {
    const row = await db
      .prepare(
        `INSERT INTO packets (post_id, filed_at, rule_version, claim_quote, falsifier_quote, horizon_quote, venue_ref, quote_source, source_url, source_text, source_text_sha256, checks, state, missed_by_all, counted, note, packet_sha256, venue_check)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18) RETURNING id`,
      )
      .bind(
        input.post_id,
        filedAt,
        PACKET_RULE_VERSION,
        input.claim_quote,
        input.falsifier_quote,
        input.horizon_quote,
        input.venue_ref,
        input.quote_source,
        input.source_url,
        input.source_text,
        sourceTextSha,
        JSON.stringify(input.checks),
        ev.state,
        ev.missed_by_all ? 1 : 0,
        ev.counted ? 1 : 0,
        input.note,
        packetSha,
        venueCheck ? JSON.stringify(venueCheck) : null,
      )
      .first<{ id: number }>();
    return { status: 201, body: { id: row?.id, state: ev.state, missed_by_all: ev.missed_by_all, counted: ev.counted, venue_check: venueCheck, packet_sha256: packetSha, preimage } };
  } catch (e) {
    if (/UNIQUE/i.test(String(e))) return { status: 409, body: { error: "a packet with this post_id and claim_quote already exists" } };
    throw e;
  }
}

export async function withdrawPacket(db: D1Database, id: number, reason: unknown, now: Date): Promise<{ status: number; body: Record<string, unknown> }> {
  if (typeof reason !== "string" || reason.trim().length < 4 || reason.length > 500) return { status: 400, body: { error: "reason (4-500 characters) is required" } };
  const r = await db.prepare(`UPDATE packets SET withdrawn_at = ?1, withdrawn_reason = ?2 WHERE id = ?3 AND withdrawn_at IS NULL`).bind(now.toISOString(), reason, id).run();
  if (!r.meta.changes) return { status: 404, body: { error: "no open packet with that id" } };
  return { status: 200, body: { id, withdrawn_at: now.toISOString() } };
}
