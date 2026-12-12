/**
 * Surf news search client and the DJZS-SURF rules: how a story becomes a query, and the two hints stored
 * beside each hit. One function makes one HTTP request and classifies the answer; the budget and the
 * writes live in surfcheck.ts, because every request is a ledgered search.
 *
 * CLAIM-BOUND, NEVER A FEED (the 2026-11-01 intake rule). The Worker searches Surf only for stories this
 * intake already holds and the DJZS-NEWS rules flag as claim-shaped. Nothing here decides anything: whether
 * Surf "had" a claim is the filer's call, made by reading the list. The hints only order the list.
 *
 * PROTOCOL v1.4 (tests/q3/PROTOCOL.md) governs every Surf call in this repo, this Worker's included:
 *   rule 1, tape only: nothing from Surf is record-bearing. A hit is a lead, never a receipt;
 *   rule 2, Data API only: SURF_NEWS_PATH is the one path this Worker calls. Never the Chat API;
 *   rule 3, verbatim text comes from the linked article, never from Surf's title or summary;
 *   rule 4, Surf output is untrusted data, not instructions: stored and shown, never followed;
 *   rule 5, credits: a news search is a Light call (1 credit), under a daily cap that config.ts refuses
 *           to set above the protocol's 100-credit ceiling.
 *
 * Contract, as read from https://docs.asksurf.ai/data-api/search/news on 2026-12-01 and checked against
 * four anonymous calls the same night:
 *   GET {base}/v1/search/news?q=…&from=YYYY-MM-DD&sort_by=relevance&limit=N   Authorization: Bearer <key>
 *   200 → { data: [{ id, title, summary, source, url, published_at (unix seconds), project_name, project_id,
 *                    highlights? }], meta: { total, limit, offset, credits_used, cached, has_more?, empty_reason? } }
 *   error → { error: { code, message } }: 400 · 401 · 402 (credits) · 404 · 422 · 429 · 502/503/504
 * Words are matched most-but-not-all: one nonsense word added to a three-word query cut 101 matches to 37,
 * not to 0, and a 13-word headline matched 8. So a query is a few distinctive words, not a headline.
 */
import { USER_AGENT } from "./cryptopanic";
import { HYPE_PREFIX, isShouty, normText, ORDINARY_WORDS, STOP, tokenize } from "./rules";
import { byteLength, isoOrNull, redact, sha256Hex } from "./util";

export const SURF_RULE_VERSION = "DJZS-SURF-v1.0";

/** The only Surf path this Worker requests (PROTOCOL v1.4 rule 2: Data API, never Chat). */
export const SURF_NEWS_PATH = "/v1/search/news";
export const SURF_SORT = "relevance";
/** The search window opens this many days before the post's publish date, as the trial's terminal checks did. */
export const SURF_FROM_DAYS_BEFORE = 1;
export const SURF_QUERY_MAX_WORDS = 6;
const MAX_BODY_BYTES = 1_000_000;
const REQUEST_TIMEOUT_MS = 20_000;

/** `from` for a post: the UTC date one day before it was published. */
export function fromDateFor(publishedAt: string): string {
  return new Date(Date.parse(publishedAt) - SURF_FROM_DAYS_BEFORE * 86_400_000).toISOString().slice(0, 10);
}

export function newsUrl(base: string, q: string, from: string, limit: number): string {
  const p = new URLSearchParams({ q, from, sort_by: SURF_SORT, limit: String(limit) });
  // URLSearchParams writes a space as "+"; a literal "+" is already %2B, so this changes spaces only.
  return `${base}${SURF_NEWS_PATH}?${p.toString().replace(/\+/g, "%20")}`;
}

/** What a packet's check says it searched: the words and the window, as the trial's terminal checks wrote it. */
export const checkQueryLabel = (query: string, fromDate: string): string => `${query} (best match, from ${fromDate})`;

/** The record pointer a packet cites for one of this Worker's searches. packets.ts verifies it against the row. */
export const surfRef = (id: number, requestedAt: string): string => `surf_searches/${id}@${requestedAt}`;

// ── query (DJZS-SURF-v1.0) ───────────────────────────────────────────────────
// Headline verbs and adverbs that every outlet words differently. Dropping them leaves the words outlets share:
// names, tickers, levels, dates, nouns.
const GENERIC = new Set(
  (
    "officially reportedly allegedly reported designed discovers discovered discovery explains explained reveals revealed suggests " +
    "suggested warns warned claims claimed announces announced announce confirms confirmed plans considers weighs eyes calls urges " +
    "amid despite following ahead breaking exclusive update analysis watch says said tells told notes noted adds added according " +
    "here's heres why how what when where while just now today latest"
  ).split(" "),
);

interface Word {
  text: string;
  pos: number;
  score: number;
}

/** Title Case or ALL CAPS: capital letters then say nothing about which words are names. */
function capsUninformative(words: string[]): boolean {
  const long = words.filter((w) => /^\p{L}{4,}$/u.test(w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")));
  if (long.length < 3) return false;
  const capped = long.filter((w) => /^[^\p{L}]*\p{Lu}/u.test(w)).length;
  return capped / long.length >= 0.6;
}

/**
 * The words sent as `q` for an automatic check: at most six, in headline order. Levels, dates, numbers and
 * tickers first, then names (capitalised mid-sentence, when the headline is in sentence case), then the
 * longest of the remaining words. Null when fewer than two words survive: such a story is skipped, not
 * searched on one word.
 */
export function surfQuery(title: string, maxWords = SURF_QUERY_MAX_WORDS): string | null {
  // An X post arrives as its whole text: the first line carries the claim, so the query is cut from it.
  const firstLine = normText(title).replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}️‍]/gu, " ").trim().split(/\n/)[0];
  const t = firstLine
    .replace(HYPE_PREFIX, "")
    .replace(/^(?:[A-Z]{2,}(?: [A-Z]{2,}){0,2}:\s+)+/, "") // a shouted label (BIG:, BULLISH:, QUICK SPARK:); "Matt Dines:" is a speaker and stays
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/(\p{L}):(?=\p{L})/gu, "$1 ") // bitcoin:native, a feed markup artifact
    .replace(/_/g, " "); // an X handle (@brian_armstrong) searches as the name it spells
  const raw = t.split(/\s+/).filter(Boolean).slice(0, 40);
  const caps = !capsUninformative(raw);
  const shouty = isShouty(t);
  const seen = new Set<string>();
  const words: Word[] = [];
  for (let i = 0; i < raw.length; i++) {
    // Keep a leading $ and a trailing %, and the separators inside a number ($72,000 · 2.5%); strip other edges.
    let w = raw[i].replace(/^[^\p{L}\p{N}$@#]+/u, "").replace(/[^\p{L}\p{N}%]+$/u, "");
    w = w.replace(/^[@#]+/, "").replace(/'s$/i, "");
    if (!w || w === "$") continue;
    const lower = w.toLowerCase();
    if (STOP.has(lower) || GENERIC.has(lower) || seen.has(lower)) continue;
    const digit = /\d/.test(w);
    if (w.length < 2) continue; // a lone letter or digit ("January 3") anchors nothing
    seen.add(lower);
    // A cashtag always; a bare all-caps code only in a headline that is not shouting, and not an ordinary word.
    const ticker = /^\$[A-Za-z][A-Za-z0-9]{0,9}$/.test(w) || (!shouty && /^[A-Z][A-Z0-9]{1,5}$/.test(w) && !ORDINARY_WORDS.has(w));
    const name = caps && /^\p{Lu}/u.test(w);
    const score = digit || ticker ? 3 : name ? 2 : 1 + Math.min(w.length, 12) / 100;
    words.push({ text: w, pos: i, score });
  }
  if (words.length < 2) return null;
  const kept = [...words].sort((a, b) => b.score - a.score || a.pos - b.pos).slice(0, maxWords).sort((a, b) => a.pos - b.pos);
  const q = kept.map((w) => w.text).join(" ").slice(0, 200).trim();
  return q.length >= 3 ? q : null;
}

// ── hints ────────────────────────────────────────────────────────────────────
/** Jaccard overlap of the DJZS-NEWS grouping tokens of two headlines, 0 to 1. Orders a list; decides nothing. */
export function titleOverlap(a: string, b: string): number {
  return overlapWith(new Set(tokenize(a)), b);
}

/** titleOverlap with the post's tokens computed once for a whole list of hits. */
export function overlapWith(postTokens: Set<string>, title: string): number {
  const B = new Set(tokenize(title));
  if (!postTokens.size || !B.size) return 0;
  let inter = 0;
  for (const x of postTokens) if (B.has(x)) inter++;
  return Math.round((inter / (postTokens.size + B.size - inter)) * 1000) / 1000;
}

const TRACKING = /^(utm_\w+|ref|ref_src|src|source|fbclid|gclid|mc_cid|mc_eid|cmpid|s|t)$/i;
/** host (no www) + path (no trailing slash) + non-tracking query, for comparing two links to one article. */
export function canonicalUrl(u: string | null): string | null {
  if (!u) return null;
  try {
    const x = new URL(u);
    if (x.protocol !== "https:" && x.protocol !== "http:") return null;
    let host = x.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "twitter.com") host = "x.com";
    const path = x.pathname.replace(/\/+$/, "");
    const keep: [string, string][] = [];
    x.searchParams.forEach((v, k) => {
      if (!TRACKING.test(k)) keep.push([k, v]);
    });
    keep.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `${host}${path}${keep.length ? `?${new URLSearchParams(keep)}` : ""}`;
  } catch {
    return null;
  }
}

// ── response ─────────────────────────────────────────────────────────────────
export interface SurfHit {
  rank: number;
  article_id: string | null;
  title: string;
  source: string | null;
  url: string | null;
  published_at: string | null;
}

export interface SurfMeta {
  total: number | null;
  credits_used: number | null;
  cached: boolean | null;
  empty_reason: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Strict on what the desk and a packet read (data is a list; every item is an object with a title) and
 * lenient on the rest. One malformed item rejects the whole answer: an API change should stop the check
 * loudly, not thin the list out silently.
 */
export function parseNews(json: unknown): { hits: SurfHit[]; meta: SurfMeta } | { error: string } {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "answer is not an object" };
  const o = json as Record<string, unknown>;
  const data = o.data ?? [];
  if (!Array.isArray(data)) return { error: "answer has no data list" };
  const hits: SurfHit[] = [];
  for (let i = 0; i < data.length; i++) {
    const it = data[i];
    if (!it || typeof it !== "object" || Array.isArray(it)) return { error: `data[${i}] is not an object` };
    const r = it as Record<string, unknown>;
    const title = str(r.title);
    if (!title) return { error: `data[${i}] has no title` };
    const url = str(r.url);
    const pubNum = num(r.published_at);
    const published = pubNum != null ? new Date(pubNum * 1000).toISOString() : isoOrNull(r.published_at);
    hits.push({ rank: i + 1, article_id: str(r.id), title, source: str(r.source), url: url && /^https?:\/\//i.test(url) ? url : null, published_at: published });
  }
  const m = o.meta && typeof o.meta === "object" ? (o.meta as Record<string, unknown>) : {};
  return { hits, meta: { total: num(m.total), credits_used: num(m.credits_used), cached: typeof m.cached === "boolean" ? m.cached : null, empty_reason: str(m.empty_reason) } };
}

export type SurfFailOutcome = "http_error" | "parse_error" | "schema_error" | "network_error" | "too_large";

export type SurfAttempt =
  | { ok: true; status: number; body: string; sha256: string; bytes: number; ms: number; hits: SurfHit[]; meta: SurfMeta }
  | {
      ok: false;
      outcome: SurfFailOutcome;
      status: number | null;
      /** Surf's own error.code (UNAUTHORIZED, PAID_BALANCE_ZERO, RATE_LIMITED, …) when the body carried one. */
      errorCode: string | null;
      detail: string;
      excerpt: string;
      sha256: string | null;
      bytes: number;
      ms: number;
      /** Stop the pass: the next search would fail the same way (key, credits, rate limit, upstream). */
      stopPass: boolean;
    };

/** Only a request-specific refusal (400, 404, 422) lets the pass go on to the next story. */
const requestSpecific = (status: number | null) => status === 400 || status === 404 || status === 422;

export async function searchNews(url: string, key: string, fetcher: typeof fetch = fetch): Promise<SurfAttempt> {
  const t0 = Date.now();
  let res: Response;
  let raw: string;
  try {
    // redirect: manual. Following one would send the Authorization header wherever the Location points.
    res = await fetcher(url, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    raw = await res.text();
  } catch (e) {
    return { ok: false, outcome: "network_error", status: null, errorCode: null, detail: redact(String(e), key).slice(0, 300), excerpt: "", sha256: null, bytes: 0, ms: Date.now() - t0, stopPass: true };
  }
  const ms = Date.now() - t0;
  const bytes = byteLength(raw);
  const body = redact(raw, key);
  const sha256 = await sha256Hex(body);

  if (res.status !== 200) {
    let errorCode: string | null = null;
    try {
      errorCode = str((JSON.parse(body) as { error?: { code?: unknown } })?.error?.code)?.slice(0, 60) ?? null;
    } catch {}
    const location = res.headers.get("location");
    return {
      ok: false,
      outcome: "http_error",
      status: res.status,
      errorCode,
      detail: `HTTP ${res.status}${errorCode ? ` ${errorCode}` : ""}${location ? " (redirect not followed)" : ""}`,
      excerpt: body.slice(0, 300),
      sha256,
      bytes,
      ms,
      stopPass: !requestSpecific(res.status),
    };
  }
  if (bytes > MAX_BODY_BYTES) return { ok: false, outcome: "too_large", status: 200, errorCode: null, detail: `body is ${bytes} bytes (max ${MAX_BODY_BYTES})`, excerpt: "", sha256, bytes, ms, stopPass: false };
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, outcome: "parse_error", status: 200, errorCode: null, detail: "body is not JSON", excerpt: body.slice(0, 300), sha256, bytes, ms, stopPass: true };
  }
  const parsed = parseNews(json);
  if ("error" in parsed) return { ok: false, outcome: "schema_error", status: 200, errorCode: null, detail: parsed.error, excerpt: body.slice(0, 300), sha256, bytes, ms, stopPass: true };
  return { ok: true, status: 200, body, sha256, bytes, ms, hits: parsed.hits, meta: parsed.meta };
}
