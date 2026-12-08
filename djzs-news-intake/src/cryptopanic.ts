/**
 * CryptoPanic v2 posts client. One function makes one HTTP request and classifies the answer; retry and
 * budget live in pull.ts, because every attempt is a ledgered call.
 *
 * Contract, as read from https://cryptopanic.com/developers/api/ on 2026-11-28:
 *   GET {base}/{plan}/v2/posts/?auth_token=…&public=true&regions=en[&page=N]
 *   200 → { next, previous, results: Item[] }   (next/previous echo the request URL, token included)
 *   401 bad token · 403 rate limit OR an endpoint/parameter the plan lacks · 429 rate limited · 500
 */
import type { Config } from "./config";
import type { CpItem, Instrument } from "./types";
import { byteLength, isoOrNull, redact, sha256Hex } from "./util";

export const USER_AGENT = "djzs-news-intake/1.0 (+https://djzs.ai)";

/**
 * Only parameters every plan accepts. `size`, `search`, `last_pull`, `panic_period`, `panic_sort` and
 * `with_content` are Enterprise-only: sent on a Growth key they return 403, which is indistinguishable
 * from a rate limit at the status line. They are never sent. `public=true` keeps the feed independent
 * of whatever the account's own source settings happen to be.
 */
export function postsUrl(cfg: Config, token: string, page: number): string {
  const q = new URLSearchParams({ auth_token: token, public: "true", regions: cfg.regions });
  if (page > 1) q.set("page", String(page));
  return `${cfg.base}/${cfg.plan}/v2/posts/?${q}`;
}

export type FailOutcome = "http_error" | "blocked_html" | "parse_error" | "schema_error" | "network_error";

export type Attempt =
  | { ok: true; status: number; body: string; sha256: string; bytes: number; ms: number; items: CpItem[] }
  | {
      ok: false;
      outcome: FailOutcome;
      status: number | null;
      detail: string;
      /** First 300 characters of the (redacted) body, for diagnosis. */
      excerpt: string;
      sha256: string | null;
      bytes: number;
      ms: number;
      retryAfterMs: number | null;
      /** 429, or a 403 that came back as JSON from the API (not an HTML edge block). */
      retryable: boolean;
    };

export function parseRetryAfter(h: string | null, nowMs = Date.now()): number | null {
  if (!h) return null;
  const s = Number(h);
  if (Number.isFinite(s) && s >= 0) return Math.round(s * 1000);
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - nowMs) : null;
}

const looksLikeHtml = (contentType: string, body: string) => /text\/html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(body);

export async function fetchPage(url: string, secret: string, fetcher: typeof fetch = fetch): Promise<Attempt> {
  const t0 = Date.now();
  let res: Response;
  let raw: string;
  try {
    // redirect: manual. A redirect would re-send the token-bearing URL wherever the Location points.
    res = await fetcher(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, redirect: "manual" });
    raw = await res.text();
  } catch (e) {
    return { ok: false, outcome: "network_error", status: null, detail: redact(String(e), secret).slice(0, 300), excerpt: "", sha256: null, bytes: 0, ms: Date.now() - t0, retryAfterMs: null, retryable: false };
  }
  const ms = Date.now() - t0;
  const body = redact(raw, secret);
  const sha256 = await sha256Hex(body);
  const bytes = byteLength(raw);
  const contentType = res.headers.get("content-type") ?? "";

  if (res.status !== 200) {
    const html = looksLikeHtml(contentType, body);
    const location = res.headers.get("location");
    return {
      ok: false,
      outcome: html ? "blocked_html" : "http_error",
      status: res.status,
      detail: `HTTP ${res.status}${location ? ` location=${redact(location, secret)}` : ""}`,
      excerpt: body.slice(0, 300),
      sha256,
      bytes,
      ms,
      retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
      retryable: res.status === 429 || (res.status === 403 && !html),
    };
  }

  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, outcome: looksLikeHtml(contentType, body) ? "blocked_html" : "parse_error", status: 200, detail: "body is not JSON", excerpt: body.slice(0, 300), sha256, bytes, ms, retryAfterMs: null, retryable: false };
  }
  const parsed = parseEnvelope(json);
  if ("error" in parsed) return { ok: false, outcome: "schema_error", status: 200, detail: parsed.error, excerpt: body.slice(0, 300), sha256, bytes, ms, retryAfterMs: null, retryable: false };
  return { ok: true, status: 200, body, sha256, bytes, ms, items: parsed.items };
}

/**
 * Strict on the fields the trial measures (id, title, published_at) and lenient on the rest. A page
 * with one item missing a required field is rejected whole: an API change should stop the intake
 * loudly, not thin it out silently.
 */
export function parseEnvelope(json: unknown): { items: CpItem[] } | { error: string } {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "envelope is not an object" };
  const results = (json as Record<string, unknown>).results;
  if (!Array.isArray(results)) return { error: "envelope has no results array" };
  const items: CpItem[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < results.length; i++) {
    const r = normalizeItem(results[i]);
    if (typeof r === "string") return { error: `results[${i}]: ${r}` };
    if (seen.has(r.id)) continue; // the same post twice on one page: keep the first position
    seen.add(r.id);
    items.push(r);
  }
  return { items };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

export function normalizeItem(x: unknown): CpItem | string {
  if (!x || typeof x !== "object" || Array.isArray(x)) return "not an object";
  const o = x as Record<string, unknown>;
  if (!Number.isSafeInteger(o.id) || (o.id as number) <= 0) return "id is not a positive integer";
  const title = str(o.title);
  if (!title) return "title missing";
  const published = isoOrNull(o.published_at);
  if (!published) return "published_at missing or unparseable";
  let created: string | null = null;
  if (o.created_at != null) {
    created = isoOrNull(o.created_at);
    if (!created) return "created_at unparseable";
  }
  const src = o.source && typeof o.source === "object" ? (o.source as Record<string, unknown>) : {};
  // v2 calls them `instruments`; v1 called them `currencies`. Accept either.
  const rawInstr = Array.isArray(o.instruments) ? o.instruments : Array.isArray(o.currencies) ? o.currencies : [];
  const instruments: Instrument[] = [];
  for (const it of rawInstr) {
    if (!it || typeof it !== "object") continue;
    const r = it as Record<string, unknown>;
    const code = str(r.code);
    if (code) instruments.push({ code, title: str(r.title), slug: str(r.slug) });
  }
  return {
    id: o.id as number,
    title,
    description: str(o.description),
    published_at: published,
    created_at: created,
    kind: str(o.kind),
    source_title: str(src.title),
    source_domain: str(src.domain),
    source_type: str(src.type),
    source_region: str(src.region),
    original_url: str(o.original_url),
    cp_url: str(o.url),
    author: str(o.author),
    instruments,
    votes: o.votes ?? null,
    panic_score: typeof o.panic_score === "number" && Number.isFinite(o.panic_score) ? o.panic_score : null,
    raw: o,
  };
}
