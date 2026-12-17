/**
 * Recompute a Proof-of-Logic certificate's verdict_hash from the certificate itself. No key, no DJZS server.
 *
 * A certificate on Irys carries the verdict, the risk score, the flags and the unknown fields. The engine's
 * verdict_hash is sha256(canonicalize({ verdict, risk_score, flags: codes sorted, unknown_fields })), computed
 * by shared/hash.ts, the module the engine itself imports. This script fetches the item from the public Irys
 * gateway, recomputes the hash and compares it with the one the certificate states. A match shows that the
 * certificate's verdict fields and its hash agree. It does not re-read the thesis; nothing can without a model.
 *
 *   npx tsx tests/recompute-cert-hash.ts <irys-id> [<irys-id> ...]
 * Exit 0 when every certificate matches; 1 on any mismatch or unreadable item.
 */
import { canonicalize, sha256Hex } from "../shared/hash"

const GATEWAY = "https://gateway.irys.xyz"
const ID = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/

async function one(id: string): Promise<boolean> {
  if (!ID.test(id)) {
    console.log(`BAD  ${id}: not an Irys id (43 or 44 base58 characters)`)
    return false
  }
  let cert: Record<string, unknown>
  try {
    const r = await fetch(`${GATEWAY}/${id}`, { redirect: "follow" })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    cert = (await r.json()) as Record<string, unknown>
  } catch (e) {
    console.log(`BAD  ${id}: could not read the item (${e instanceof Error ? e.message : String(e)})`)
    return false
  }
  const flags = Array.isArray(cert.flags) ? cert.flags.map((f) => (typeof f === "string" ? f : String((f as { code?: unknown }).code))) : []
  const recomputed = sha256Hex(
    canonicalize({ verdict: cert.verdict, risk_score: cert.risk_score, flags: [...flags].sort(), unknown_fields: cert.unknown_fields ?? [] }),
  )
  const stated = String(cert.verdict_hash ?? "")
  const ok = recomputed.toLowerCase() === stated.toLowerCase()
  console.log(`${ok ? "OK  " : "BAD "} ${id}  ${cert.verdict} risk ${cert.risk_score} [${flags.join(",")}]`)
  console.log(`      stated     ${stated}\n      recomputed ${recomputed}`)
  return ok
}

const ids = process.argv.slice(2)
if (ids.length === 0) {
  console.error("usage: npx tsx tests/recompute-cert-hash.ts <irys-id> [<irys-id> ...]")
  process.exit(2)
}
let all = true
for (const id of ids) all = (await one(id)) && all
console.log(all ? "\nPASS: every certificate's verdict_hash recomputes from its own fields" : "\nFAIL: see the lines marked BAD")
process.exit(all ? 0 : 1)
