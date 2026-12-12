const enc = new TextEncoder();

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const byteLength = (s: string): number => enc.encode(s).length;

/**
 * Canonical JSON: object keys sorted at every depth, array order kept, undefined dropped exactly as
 * JSON.stringify drops it. The same rule as tests/q3/tape/trending.ts, so a hash computed here can be
 * recomputed by any tool in the repo.
 */
export function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]]))
      : x,
  );
}

/**
 * Remove the CryptoPanic auth token from any text before it is stored, hashed, logged or returned.
 *
 * The token travels in the query string, and the API echoes the full request URL (token included) in
 * the `next` and `previous` fields of every page. So every response body carries the secret, and so
 * does every URL this Worker builds. Two passes:
 *   1. any `auth_token=<value>` (also URL-encoded as `auth_token%3D`) loses its value;
 *   2. the literal secret, wherever else it appears (an error message, an echoed header), is replaced.
 * Pass 2 runs only for a secret of 8+ characters, so a short test value cannot blank ordinary text.
 */
const TOKEN_PARAM = /(auth_token(?:=|%3D))[A-Za-z0-9._~-]+/gi;
export function redact(text: string, secret?: string): string {
  let out = text.replace(TOKEN_PARAM, "$1REDACTED");
  if (secret && secret.length >= 8) out = out.split(secret).join("REDACTED");
  return out;
}

/** redact() for every secret this Worker holds: the CryptoPanic token and the Surf key. */
export const redactSecrets = (text: string, env: { CRYPTOPANIC_TOKEN?: string; SURF_API_KEY?: string }): string =>
  redact(redact(text, env.CRYPTOPANIC_TOKEN?.trim()), env.SURF_API_KEY?.trim());

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Parse anything Date accepts into ISO-8601 UTC, or null. */
export function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export const minutesBetween = (fromIso: string, toIso: string): number => (Date.parse(toIso) - Date.parse(fromIso)) / 60_000;

/** Constant-time string compare for the admin token. Length is not secret. */
export function safeEqual(a: string, b: string): boolean {
  const ea = enc.encode(a);
  const eb = enc.encode(b);
  if (ea.length !== eb.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (x: ArrayBufferView, y: ArrayBufferView) => boolean };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(ea, eb);
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

/** Linear-interpolated quantile of an unsorted list; null for an empty list. */
export function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export const round = (x: number | null, d = 2): number | null => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);
