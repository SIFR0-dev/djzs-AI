/**
 * advisory-hash.ts: what a v3 attestation records about the two unscored checks a receipt shows.
 *
 * `sources` (DJZS-SRC, source-check.ts) and `settlement_check` (DJZS-SET, settlement-check.ts) lead the response and
 * never enter the verdict, risk_score or verdict_hash. Under schema v2 nothing on the public record speaks about them,
 * so either block can be edited or cut out of a copied receipt and nothing contradicts the copy. Schema v3 carries one
 * hash per block (sourcesHash, settlementCheckHash): a record of what was reported, never a score. The second name is the
 * block's own, never "settlementHash": on a receipt `settlement_tx` is the PAYMENT, and a schema cannot be renamed.
 *
 * THE RULE: sha256 over {"block": the block, "intent": the intent as the caller sent it} as JSON, keys sorted at every
 * level, no whitespace. Every field counts. That includes the name of whatever read the pages, so nothing here depends on
 * which reader the gate uses. site/verify.html recomputes it in the reader's browser (BEGIN advisory-hash);
 * test/verify-page.test.mjs holds the two copies together.
 *
 * WHY THE INTENT IS IN IT. The record is public, permanent, and names the paying wallet. When a thesis states no terms to
 * compare, its market-rules block quotes nothing of it: public market data and a time, and nothing else. Hashed alone that
 * can be guessed. Measured 2026-12-30: one core recovered the market from the hash in six seconds, from a list of 200.
 * With the intent in the preimage a stranger must first guess the whole thesis, and intentHash has always let him confirm
 * that guess, so these two hashes tell him nothing the record did not. Not intent_sha256 in its place: the certificate of
 * the same intent paid over MCP publishes it.
 */
import { sha256Hex } from "../../server/engine-v2/hash"

/**
 * Not the engine's canonicalize: that one rebuilds objects, and JavaScript lists number-like keys first whatever order
 * they are added in, so "sorted" would stop being true the day a block carried one.
 */
function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]"
  const o = v as Record<string, unknown>
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}"
}

/** Both are hashed exactly as the receipt holder will have them: after the JSON round trip that drops undefined fields. */
export function advisoryHash(block: unknown, intent: unknown): `0x${string}` {
  return sha256Hex(canonical(JSON.parse(JSON.stringify({ block, intent })))) as `0x${string}`
}
