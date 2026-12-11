/**
 * cert-query: query_pol_certificates reads Irys by SIGNER, and lists only what a DJZS key signed.
 *
 * Pins: the signer list holds exactly the two recorded DJZS keys, lowercase, frozen; the address
 * check accepts them in any letter case and refuses everything else, the unrecorded 2026-05-13
 * signer included; the query filters on those signers, sends a time window only when one is given,
 * and never splices caller text into the query (tag values travel as variables). The built Worker is
 * checked against the same rules in mcp-metadata.bundle.test.mjs.
 *
 * Run: npx tsx test/cert-query.test.mjs
 */
import { DJZS_CERT_SIGNERS, DJZS_OWNER_ADDRESS, certificatesQuery, isDjzsSigner } from "../src/cert-query.ts"
import { DJZS_IRYS_SIGNER } from "../src/corrections.ts"

let pass = 0
const failures = []
function check(label, ok, detail = "") {
  if (ok) { pass++; console.log(`  ok   ${label}`) }
  else { failures.push(label); console.log(`  FAIL ${label}${detail ? `  :: ${String(detail).slice(0, 240)}` : ""}`) }
}

const IRYS_KEY = "0xcf2d8ef4dea0ef8957b0f4d4a6fbfc2aeaf990cd"
const OWNER = "0xc2ecfe214071c2b77f90111f222e4a4d25ac3a98"
const UNRECORDED = "0x3e79e0374383ea64bc16c9b0568c6b13ef084afb"
const BASE_TAGS = [{ name: "Protocol", values: ["ProofOfLogic"] }, { name: "application-id", values: ["DJZS-Oracle"] }]

console.log("1. the signer list: the two recorded DJZS keys, lowercase, frozen")
{
  check("exactly two signers: the Worker's Irys key, then the owner wallet",
    DJZS_CERT_SIGNERS.length === 2 && DJZS_CERT_SIGNERS[0] === IRYS_KEY && DJZS_CERT_SIGNERS[1] === OWNER, JSON.stringify(DJZS_CERT_SIGNERS))
  check("the Irys key is the same constant corrections and /verify use", DJZS_IRYS_SIGNER === IRYS_KEY)
  check("the owner address matches agent.json's ownerAddress, lowercased", DJZS_OWNER_ADDRESS === OWNER)
  check("every entry is a lowercase 0x address", DJZS_CERT_SIGNERS.every((a) => /^0x[0-9a-f]{40}$/.test(a)))
  check("the list is frozen", Object.isFrozen(DJZS_CERT_SIGNERS))
  let threw = false
  try { DJZS_CERT_SIGNERS.push(UNRECORDED) } catch { threw = true }
  check("adding a signer at run time fails", threw && DJZS_CERT_SIGNERS.length === 2)
}

console.log("2. isDjzsSigner: the recorded keys in any letter case, nothing else")
{
  check("the Irys key, lowercase and checksummed", isDjzsSigner(IRYS_KEY) && isDjzsSigner("0xCf2d8eF4DEa0EF8957b0F4D4A6fBfc2AeAf990cD"))
  check("the owner wallet, as agent.json writes it", isDjzsSigner("0xc2eCfe214071C2B77f90111f222E4a4D25ac3A98"))
  check("the unrecorded 2026-05-13 signer is refused", !isDjzsSigner(UNRECORDED))
  check("the trust writer and the zero address are refused", !isDjzsSigner("0x41c2304bda9aff322a24b786254ee5b2ad6588d0") && !isDjzsSigner("0x" + "0".repeat(40)))
  check("a recorded key with whitespace around it is refused", !isDjzsSigner(` ${IRYS_KEY}`) && !isDjzsSigner(`${IRYS_KEY}\n`))
  check("no address, null, a number, an object: refused", [undefined, null, 0, 1n, {}, [], "", "0x"].every((v) => !isDjzsSigner(v)))
}

console.log("3. certificatesQuery: filtered on the signers; a window only when one is given")
{
  const q = certificatesQuery(BASE_TAGS, 20)
  check("filters on both recorded signers", q.query.includes(`owners: ["${IRYS_KEY}","${OWNER}"]`), q.query)
  check("no time window by default", !/timestamp\s*:/.test(q.query), q.query)
  check("newest first, and each item's signer is requested", /order: DESC/.test(q.query) && /\baddress\b/.test(q.query) && /\btimestamp\b/.test(q.query.replace(/timestamp:/g, "")))
  check("tags and page size travel as variables", q.variables.tags === BASE_TAGS && q.variables.first === 20)
  const b = certificatesQuery(BASE_TAGS, 5, { fromMs: 1_700_000_000_000, toMs: 1_800_000_000_000 })
  check("an explicit window is sent beside the signer filter", b.query.includes("timestamp: {from: 1700000000000, to: 1800000000000}") && b.query.includes("owners: ["), b.query)
  const t = certificatesQuery(BASE_TAGS, 2.7, { fromMs: 1.9, toMs: 3000.6 })
  check("fractional numbers are truncated to integers before they reach the query", t.variables.first === 2 && t.query.includes("timestamp: {from: 1, to: 3000}"), t.query)
}

console.log("4. caller text never enters the query text")
{
  const hostile = '") { transactions(owners: ["0xevil"]) { edges { node { id } } } } #'
  const tags = [...BASE_TAGS, { name: "Target-System", values: [hostile] }]
  const q = certificatesQuery(tags, 20)
  check("a hostile Target-System value appears only in the variables", !q.query.includes("0xevil") && q.variables.tags[2].values[0] === hostile)
  check("the owners list in the query is the constant one", (q.query.match(/owners:/g) ?? []).length === 1 && q.query.includes(`owners: ["${IRYS_KEY}","${OWNER}"]`))
}

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exit(1) }
