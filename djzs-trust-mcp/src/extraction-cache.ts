/**
 * extraction-cache.ts: the same text gets the same reading, for a while.
 *
 * WHY. Extraction is the only part of an audit that can vary: the engine is a pure function of what was
 * extracted. Without a cache, a caller can send the same thesis again and again until the readings come out
 * the way they want. Each try also costs model calls. With a cache, the same intent text, read under the same
 * extraction contract, ruleset and lane setup, returns the stored reading until it expires. The engine then
 * runs on that reading as usual, so the verdict, risk_score and verdict_hash it gives are reproduced, not stored.
 *
 * WHAT IS STORED. The consensus extraction result: the extracted facts, the raw readings and the disagreement
 * list. That is derived from the caller's text, so the key is a sha256 of the text and the entry lives only in
 * the Worker's own Cache API namespace. Nothing is stored for a reading that any sample could not parse, or one
 * whose samples disagreed: a reading the engine would abstain on is read afresh next time.
 *
 * OFF BY DEFAULT. EXTRACTION_CACHE_TTL_SECONDS unset or 0: no cache call is made at all. The Cache API works
 * only behind a custom domain (mcp.djzs.ai); on workers.dev and in local tests it does nothing, by design.
 *
 * NOT SCORED. A hit changes no rule. It returns the extraction the engine already acted on once.
 */
import { sha256Hex } from "../../server/engine-v2/hash"
import { EXTRACTION_CONTRACT_VERSION, EXTRACTION_CONTRACT_VERSION_LF } from "../../server/engine-v2/extraction-layer"
import { SCHEMA_VERSION } from "@shared/audit-schema"
import { PM_SCHEMA_VERSION } from "@shared/pm-taxonomy"
import { EXTRACTION_MODEL } from "./extraction-model"

/** Bump when the stored shape changes; an old entry then simply misses. */
export const EXTRACTION_CACHE_SCHEMA = "xc1"
const CACHE_NAME = "djzs-extraction"
/** Any valid URL works as a Cache API key; this host is never fetched. */
const KEY_HOST = "https://mcp.djzs.ai/__cache/extraction"
/** A week at most, whatever the var says. */
export const MAX_TTL_SECONDS = 7 * 24 * 3600

/** The two Cache API calls this module uses; tests pass an in-memory store. */
export interface CacheLike {
  match(key: string): Promise<Response | undefined>
  put(key: string, res: Response): Promise<void>
}

export interface CacheOptions {
  store: CacheLike
  ttlSeconds: number
}

/**
 * Everything that decides what the extraction returns: the intent text, the pipeline context, the extraction
 * contract, the ruleset version, the model, and the lane setup (a reading made by one lane is never served to two).
 */
export function extractionCacheKey(text: string, context: "pm" | "perp", laneTag: string): string {
  const contract = context === "perp" ? EXTRACTION_CONTRACT_VERSION_LF : EXTRACTION_CONTRACT_VERSION
  const ruleset = context === "perp" ? SCHEMA_VERSION : PM_SCHEMA_VERSION
  const parts = [EXTRACTION_CACHE_SCHEMA, context, contract, ruleset, EXTRACTION_MODEL, laneTag].map((p) => encodeURIComponent(p))
  return `${KEY_HOST}/${parts.join("/")}/${sha256Hex(text)}`
}

/** Only a reading every sample parsed and agreed on is kept. */
export function cacheable(r: { failsafe?: unknown; disagreements?: unknown; scopeSplit?: unknown }): boolean {
  return r.failsafe === false && Array.isArray(r.disagreements) && r.disagreements.length === 0 && r.scopeSplit !== true
}

export async function readCache<T>(opts: CacheOptions, key: string): Promise<T | null> {
  try {
    const hit = await opts.store.match(key)
    if (!hit) return null
    const body = (await hit.json()) as { schema?: unknown; value?: unknown }
    return body && body.schema === EXTRACTION_CACHE_SCHEMA && body.value ? (body.value as T) : null
  } catch {
    return null // a cache that cannot be read is a miss, never a failure
  }
}

export async function writeCache(opts: CacheOptions, key: string, value: unknown): Promise<void> {
  const ttl = Math.min(Math.floor(opts.ttlSeconds), MAX_TTL_SECONDS)
  if (!(ttl > 0)) return
  try {
    await opts.store.put(
      key,
      new Response(JSON.stringify({ schema: EXTRACTION_CACHE_SCHEMA, value }), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` },
      }),
    )
  } catch {
    // a cache that cannot be written changes nothing for the caller
  }
}

/** The Worker's own named cache, opened on first use. null where the runtime has no Cache API. */
export function workerCache(): CacheLike | null {
  const cs = (globalThis as { caches?: { open(name: string): Promise<{ match(k: string): Promise<Response | undefined>; put(k: string, r: Response): Promise<void> }> } }).caches
  if (!cs || typeof cs.open !== "function") return null
  let opened: ReturnType<typeof cs.open> | null = null
  const get = () => (opened ??= cs.open(CACHE_NAME))
  return {
    match: async (k) => (await get()).match(k),
    put: async (k, r) => (await get()).put(k, r),
  }
}

/** EXTRACTION_CACHE_TTL_SECONDS as a whole number of seconds; anything else is 0 (off). */
export function cacheTtlFromEnv(v: string | undefined): number {
  const n = Number((v ?? "").trim())
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_TTL_SECONDS) : 0
}
