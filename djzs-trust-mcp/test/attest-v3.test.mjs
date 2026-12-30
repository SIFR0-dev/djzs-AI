/**
 * EAS schema v3 (DJZS-VR-v1.0) - fully offline.
 *
 * No key, no network. Asserts:
 *   - the Worker attests under v2 when no resolver is configured, and under v3 when one is,
 *     and refuses to attest under v2 silently when a resolver is set but the tally is missing;
 *   - the v3 schema string is character for character the one DJZSVerdictResolver.sol publishes,
 *     and schemaUIDv3 is keccak256(abi.encodePacked(schema, resolver, false));
 *   - the v2 payload is a prefix of the v3 payload's field list, decoded either way;
 *   - what the engine emits as its tally, once attested, is what the resolver derives the same
 *     verdict from (simulated here with the TypeScript rule, proven on chain in
 *     test/DJZSVerdictResolver.test.cjs);
 *   - policyHash, reserved, defaults to ZERO32, round-trips, refuses a malformed
 *     value, and never changes what the rule derives;
 *   - sourcesHash, the last field, does the same, and commits to every field of the source check the
 *     receipt shows, in any key order, whichever page reader produced it.
 *
 * Run: npx tsx test/attest-v3.test.mjs
 */
import { readFileSync } from "node:fs"
import { encodePacked, keccak256 } from "viem"
import {
  DJZS_SCHEMA_UID, EAS_SCHEMA_V3, decodeVerdict, decodeVerdictV3, encodeForSchema, encodeVerdict, encodeVerdictV3,
  isAddress, schemaUIDFor, schemaUIDv3,
} from "../src/attest-worker.ts"
import { EAS_SCHEMA } from "../src/djzs-intent.ts"
import { runSourceCheck, sourcesHash } from "../src/source-check.ts"
import { runDeterministicAudit } from "../../server/engine-v2/deterministic-engine.ts"
import { verdictFromTally } from "../../server/engine-v2/verdict-rule.ts"

let pass = 0
const failures = []
function check(n, label, ok) {
  if (ok) { pass++; console.log(`  ok  ${n} ${label}`) }
  else { failures.push(`${n} ${label}`); console.log(`  FAIL ${n} ${label}`) }
}

const RESOLVER = "0x1111111111111111111111111111111111111111"
const INTENT = keccak256(new TextEncoder().encode("intent"))
const base = { intentHash: INTENT, verdict: "FAIL", riskScore: 40, flags: ["DJZS-M03", "DJZS-M04"], rulesetVersion: "DJZS-PM-v1.0", agent: "0x2222222222222222222222222222222222222222" }
const withTally = { ...base, tally: { unknownCount: 0, bounded: true, thesisPresent: true } }

// 1. schema text and UID
const sol = readFileSync(new URL("../../contracts/DJZSVerdictResolver.sol", import.meta.url), "utf8")
const solSchema = sol.match(/string public constant SCHEMA =\s*"([^"]+)"/)?.[1]
check(1, "v3 schema string equals DJZSVerdictResolver.SCHEMA", solSchema === EAS_SCHEMA_V3)
check(2, "v3 schema begins with the v2 schema, verbatim", EAS_SCHEMA_V3.startsWith(EAS_SCHEMA + ","))
check(3, "schemaUIDv3 is keccak256(encodePacked(schema, resolver, false))",
  schemaUIDv3(RESOLVER) === keccak256(encodePacked(["string", "address", "bool"], [EAS_SCHEMA_V3, RESOLVER, false])))
check(4, "schemaUIDFor: v2 without a resolver, v3 with one", schemaUIDFor(undefined) === DJZS_SCHEMA_UID && schemaUIDFor("") === DJZS_SCHEMA_UID && schemaUIDFor(RESOLVER) === schemaUIDv3(RESOLVER))
check(5, "isAddress is strict", isAddress(RESOLVER) && !isAddress("0x123") && !isAddress(undefined) && !isAddress(RESOLVER + "0"))

// 2. schema selection
const v2 = encodeForSchema(withTally, undefined)
const v3 = encodeForSchema(withTally, RESOLVER)
check(6, "no resolver: v2 schema and v2 payload", v2.version === 2 && v2.schema === DJZS_SCHEMA_UID && v2.data === encodeVerdict(withTally))
check(7, "resolver: v3 schema and v3 payload", v3.version === 3 && v3.schema === schemaUIDv3(RESOLVER) && v3.data === encodeVerdictV3(withTally))
let threw = false
try { encodeForSchema(base, RESOLVER) } catch { threw = true }
check(8, "resolver set but no tally: refuses rather than attesting under v2 silently", threw)
check(9, "a v3 payload is longer than the v2 payload of the same verdict", v3.data.length > v2.data.length)

// 3. round trips
const d3 = decodeVerdictV3(v3.data)
check(10, "v3 round trip", d3.intentHash === INTENT && d3.verdict === "FAIL" && d3.riskScore === 40 && d3.flags.join() === "DJZS-M03,DJZS-M04" && d3.rulesetVersion === "DJZS-PM-v1.0" && d3.tally.unknownCount === 0 && d3.tally.bounded === true && d3.tally.thesisPresent === true)
const d2 = decodeVerdict(v2.data)
check(11, "v2 round trip unchanged", d2.intentHash === INTENT && d2.verdict === "FAIL" && d2.riskScore === 40 && d2.rulesetVersion === "DJZS-PM-v1.0")

// 4. bounds
threw = false
try { encodeVerdict({ ...base, riskScore: 201 }) } catch { threw = true }
check(12, "riskScore above 200 refused", threw)
check(13, "riskScore 200 (the LF budget) accepted", typeof encodeVerdict({ ...base, riskScore: 200 }) === "string")
threw = false
try { encodeVerdictV3({ ...withTally, tally: { ...withTally.tally, unknownCount: 256 } }) } catch { threw = true }
check(14, "unknownCount above 255 refused", threw)

// 5. engine tally -> v3 payload -> the rule derives the attested verdict (the resolver's check, in TS)
const f = (s, v) => (s === "present" ? { state: "present", value: v } : { state: s })
const pm = (inv, res, prob) => ({ agent_type: "t", intended_action: "bet", audit_context: "prediction_market",
  leverage: { state: "absent" }, position_size: { state: "present", value: 250 }, stop_loss: { state: "absent" }, take_profit: { state: "absent" },
  invalidation_condition: f(inv, "x"), resolution_engagement: f(res, "y"), probability_basis: f(prob, "z"),
  data_sources: { state: "present", value: ["c"] }, oracle_source: { state: "present", value: "k" }, confidence: { state: "absent" } })
let agree = 0, total = 0
for (const inv of ["present", "absent", "unknown"]) for (const res of ["present", "absent", "unknown"]) for (const prob of ["present", "absent", "unknown"]) {
  const r = runDeterministicAudit(pm(inv, res, prob))
  const att = { intentHash: INTENT, verdict: r.verdict, riskScore: r.risk_score, flags: r.flags.map((x) => x.code).sort(), rulesetVersion: r.tally.ruleset, agent: base.agent,
    tally: { unknownCount: r.tally.unknown_count, bounded: r.tally.bounded, thesisPresent: r.tally.thesis_present } }
  const decoded = decodeVerdictV3(encodeVerdictV3(att))
  const derived = verdictFromTally({ ruleset: decoded.rulesetVersion, codes: decoded.flags, unknown_count: decoded.tally.unknownCount, bounded: decoded.tally.bounded, thesis_present: decoded.tally.thesisPresent })
  total++
  if (derived.verdict === decoded.verdict && derived.risk_score === decoded.riskScore) agree++
}
check(15, `engine tally attested under v3 derives the attested verdict on every PM state (${agree}/${total})`, agree === total && total === 27)

// 6. a lie the resolver would refuse: same tally, verdict flipped
const lie = decodeVerdictV3(encodeVerdictV3({ ...withTally, verdict: "PASS" }))
const derivedLie = verdictFromTally({ ruleset: lie.rulesetVersion, codes: lie.flags, unknown_count: 0, bounded: true, thesis_present: true })
check(16, "a PASS attested over a FAIL tally is what the resolver refuses", derivedLie.verdict === "FAIL" && lie.verdict === "PASS")

// 7. policyHash: reserved, recorded, never scored
const ZERO = "0x" + "0".repeat(64)
const POLICY = keccak256(new TextEncoder().encode("operator policy v1"))
check(17, "v3 schema ends with the two recorded, unscored hashes", EAS_SCHEMA_V3.endsWith(",bytes32 policyHash,bytes32 sourcesHash"))
check(18, "no policy given: policyHash is ZERO32", decodeVerdictV3(encodeVerdictV3(withTally)).policyHash === ZERO)
check(19, "a policy hash round-trips", decodeVerdictV3(encodeVerdictV3({ ...withTally, policyHash: POLICY })).policyHash === POLICY)
threw = false
try { encodeVerdictV3({ ...withTally, policyHash: "0x1234" }) } catch { threw = true }
check(20, "a malformed policy hash is refused, never attested", threw)
const dp = decodeVerdictV3(encodeVerdictV3({ ...withTally, policyHash: POLICY }))
const withP = verdictFromTally({ ruleset: dp.rulesetVersion, codes: dp.flags, unknown_count: dp.tally.unknownCount, bounded: dp.tally.bounded, thesis_present: dp.tally.thesisPresent })
const noP = decodeVerdictV3(encodeVerdictV3(withTally))
const withoutP = verdictFromTally({ ruleset: noP.rulesetVersion, codes: noP.flags, unknown_count: noP.tally.unknownCount, bounded: noP.tally.bounded, thesis_present: noP.tally.thesisPresent })
check(21, "the policy hash never changes the derived verdict or risk", withP.verdict === withoutP.verdict && withP.risk_score === withoutP.risk_score)
const v2p = encodeForSchema({ ...withTally, policyHash: POLICY })
check(22, "under v2 (no resolver) the policy hash is not attested and the payload is unchanged", v2p.version === 2 && v2p.data === encodeVerdict(base))

// 8. sourcesHash: the source check on the receipt, committed to, never scored
const PAGE = { ok: true, pageStatus: 200, markdown: "| 23 Dec 2026 | 20.5 | 20.5 | fund flow, US$m, daily total", highlights: "| 23 Dec 2026 | 20.5 | 20.5 | fund flow, US$m, daily total", fetchedAt: "2026-12-25T04:04:49.625Z" }
const block = await runSourceCheck("The fund took in $20.5M on the day, per https://flows.example.com/zec/.", async () => PAGE)
const wire = JSON.parse(JSON.stringify(block)) // what a receipt holder has
const H = sourcesHash(block)
check(23, "a real source-check block hashes to 0x + 64 hex", block.status === "checked" && /^0x[0-9a-f]{64}$/.test(H))
check(24, "the holder's copy, parsed from the response, hashes the same", sourcesHash(wire) === H)
const reversed = (v) => Array.isArray(v) ? v.map(reversed) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reversed(v[k])])) : v
check(25, "key order does not matter", JSON.stringify(reversed(wire)) !== JSON.stringify(wire) && sourcesHash(reversed(wire)) === H)
const paths = []
;(function walk(v, p) { if (v && typeof v === "object") for (const k of Object.keys(v)) walk(v[k], [...p, k]); else paths.push(p) })(wire, [])
const missed = paths.filter((p) => { const c = structuredClone(wire); let o = c; for (const k of p.slice(0, -1)) o = o[k]; const k = p[p.length - 1]; o[k] = typeof o[k] === "number" ? o[k] + 1 : typeof o[k] === "boolean" ? !o[k] : `${o[k]}x`; return sourcesHash(c) === H })
check(26, `changing any one of the block's ${paths.length} values changes the hash`, paths.length >= 15 && missed.length === 0)
check(27, "the page reader's name is covered like any other field, so a different reader needs no schema change", sourcesHash({ ...wire, provider: "another-reader" }) !== H && /^0x[0-9a-f]{64}$/.test(sourcesHash({ ...wire, provider: "another-reader" })))
check(28, "no source check given: sourcesHash is ZERO32", decodeVerdictV3(encodeVerdictV3(withTally)).sourcesHash === ZERO)
const ds = decodeVerdictV3(encodeVerdictV3({ ...withTally, policyHash: POLICY, sourcesHash: H }))
check(29, "it round-trips beside the policy hash, neither mistaken for the other", ds.sourcesHash === H && ds.policyHash === POLICY)
threw = false
try { encodeVerdictV3({ ...withTally, sourcesHash: "0x1234" }) } catch { threw = true }
check(30, "a malformed source hash is refused, never attested", threw)
const withS = verdictFromTally({ ruleset: ds.rulesetVersion, codes: ds.flags, unknown_count: ds.tally.unknownCount, bounded: ds.tally.bounded, thesis_present: ds.tally.thesisPresent })
check(31, "the source hash never changes the derived verdict or risk", withS.verdict === withoutP.verdict && withS.risk_score === withoutP.risk_score)
const v2s = encodeForSchema({ ...withTally, sourcesHash: H })
check(32, "under v2 (no resolver) the source hash is not attested and the payload is unchanged", v2s.version === 2 && v2s.data === encodeVerdict(base))

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { console.error("FAIL:\n  " + failures.join("\n  ")); process.exit(1) }
