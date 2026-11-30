/**
 * Packets: the seat files a candidate claim it found in the feed; TypeScript decides whether the filing
 * stands. LLM detects, TypeScript decides.
 *
 * The gate, in order:
 *   1. the post exists in this Worker's store;
 *   2. every quote (claim, falsifier, horizon) is verbatim in the source: the feed text this Worker
 *      stored (title + description), or, for quote_source "article", the passage the seat supplies from
 *      the post's own original URL (same host). Typographic quotes and whitespace are folded; nothing else;
 *   3. state: GRADEABLE when a verbatim falsifier is present, VENUE_TIED when a venue is named, else WAIT.
 *      A claim with no falsifier is WAIT, never FAIL (2026-09-17 pre-screen ruling): incomplete, not broken;
 *   4. it COUNTS toward the trial only if it is GRADEABLE or VENUE_TIED and every comparison source was
 *      checked and did not have it. An unchecked source is never read as a miss.
 * Packets are append-only. A wrong one is withdrawn with a reason; its row and hash stay.
 */
import type { Config } from "./config";
import { NEWS_RULE_VERSION, normText } from "./rules";
import { canonical, isoOrNull, sha256Hex } from "./util";

export const PACKET_RULE_VERSION = "DJZS-NEWS-PKT-v1.1";

/** Allowed disagreement between the filer's clock and the Worker's when a check time is bounded. */
export const CHECK_CLOCK_SKEW_MS = 2 * 60_000;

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
        const checkedAt = o.checked_at == null ? now.toISOString() : isoOrNull(o.checked_at);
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

export function packetState(input: Pick<PacketInput, "falsifier_quote" | "venue_ref">): PacketState {
  return input.falsifier_quote ? "GRADEABLE" : input.venue_ref ? "VENUE_TIED" : "WAIT";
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

export async function createPacket(db: D1Database, cfg: Config, body: unknown, now: Date): Promise<{ status: number; body: Record<string, unknown> }> {
  const v = validatePacket(body, cfg, now);
  if (!v.ok) return { status: 400, body: { error: "invalid", details: v.errors } };
  const input = v.input;
  const post = await db.prepare(`SELECT id, title, description, original_url, item_sha256, first_seen_at FROM posts WHERE id = ?1`).bind(input.post_id).first<PostForPacket>();
  if (!post) return { status: 404, body: { error: "post not found in this intake", post_id: input.post_id } };
  const ev = evaluatePacket(input, post, cfg.compareSources, now);
  if (!ev.ok) return { status: 422, body: { error: "packet gate refused", details: ev.errors } };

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
        `INSERT INTO packets (post_id, filed_at, rule_version, claim_quote, falsifier_quote, horizon_quote, venue_ref, quote_source, source_url, source_text, source_text_sha256, checks, state, missed_by_all, counted, note, packet_sha256)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17) RETURNING id`,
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
      )
      .first<{ id: number }>();
    return { status: 201, body: { id: row?.id, state: ev.state, missed_by_all: ev.missed_by_all, counted: ev.counted, packet_sha256: packetSha, preimage } };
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
