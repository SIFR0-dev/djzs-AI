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
 *   - sourcesHash and settlementCheckHash, the last two fields, do the same, and each commits to every
 *     field of the check the receipt shows, in any key order, whichever page reader produced it. Neither can
 *     be confirmed by somebody who does not have the thesis, even with the whole block in hand.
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
import { advisoryHash } from "../src/advisory-hash.ts"
import { runSettlementCheck } from "../src/settlement-check.ts"
import { INTENT as THESIS, NOW, SETTLEMENT, SOURCES, edits, fedVenue, reversed, wire } from "./advisory-blocks.mjs"
import { runDeterministicAudit } from "../../server/engine-v2/deterministic-engine.ts"
import { canonicalize, sha256Hex } from "../../server/engine-v2/hash.ts"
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
check(17, "v3 schema ends with the three recorded, unscored hashes", EAS_SCHEMA_V3.endsWith(",bytes32 policyHash,bytes32 sourcesHash,bytes32 settlementCheckHash"))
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

// 8. sourcesHash and settlementCheckHash: the two advisory checks on the receipt, committed to, never scored
let k = 22
check(++k, "both blocks under test are real: a checked source and a market-rules conflict", SOURCES.status === "checked" && SETTLEMENT.status === "conflict")
for (const [field, what, block] of [["sourcesHash", "source check", SOURCES], ["settlementCheckHash", "market-rules check", SETTLEMENT]]) {
  const H = advisoryHash(block, THESIS), copy = wire(block), all = edits(block)
  check(++k, `${what}: 0x + 64 hex, and the holder's copy, parsed from the response, hashes the same`, /^0x[0-9a-f]{64}$/.test(H) && advisoryHash(copy, wire(THESIS)) === H)
  check(++k, `${what}: key order does not matter, in the block or in the thesis`, JSON.stringify(reversed(copy)) !== JSON.stringify(copy) && advisoryHash(reversed(copy), reversed(THESIS)) === H)
  const missed = all.filter((e) => advisoryHash(e.block, THESIS) === H).map((e) => e.label)
  check(++k, `${what}: every one of ${all.length} one-step edits (a value changed, a key or list item removed or added) changes the hash ${missed.join(" | ")}`, all.length >= 50 && missed.length === 0)
  check(++k, `${what}: none given, ${field} is ZERO32`, decodeVerdictV3(encodeVerdictV3(withTally))[field] === ZERO)
  const refused = (bad) => { try { encodeVerdictV3({ ...withTally, [field]: bad }); return false } catch { return true } }
  check(++k, `${what}: a malformed ${field} is refused, never attested: too short, or the right length and not hex (which the encoder alone lets through)`, refused("0x1234") && refused("0x" + "zz".repeat(32)))
  const v2h = encodeForSchema({ ...withTally, [field]: H })
  check(++k, `${what}: under v2 (no resolver) its hash is not attested and the payload is unchanged`, v2h.version === 2 && v2h.data === encodeVerdict(base))
}
const HS = advisoryHash(SOURCES, THESIS), HM = advisoryHash(SETTLEMENT, THESIS)
// The record is public and names the payer. This block quotes nothing of the thesis: a stranger can rebuild it whole from
// the venue's public list and the time, so its hash must not be one he can confirm. Hashed alone, he could.
const open = await runSettlementCheck(`Buying YES on KXFEDDECISION-26DEC-H0. ${THESIS.thesis}`, fedVenue, NOW)
const strangers = [undefined, null, {}, "", THESIS.market, { market: THESIS.market }, { market: THESIS.market, side: THESIS.side }, { ...THESIS, thesis: "" }, { ...THESIS, thesis: THESIS.thesis.slice(0, -1) }]
check(++k, "a stranger who holds the whole market-rules block, but not the thesis, cannot confirm its hash", open.status === "not_engaged" && !JSON.stringify(open).includes(THESIS.thesis) &&
  strangers.every((i) => advisoryHash(open, i) !== advisoryHash(open, THESIS)) && sha256Hex(canonicalize(wire(open))) !== advisoryHash(open, THESIS))
check(++k, "the page reader's name is covered like any other field, so a different reader needs no schema change", advisoryHash({ ...wire(SOURCES), provider: "another-reader" }, THESIS) !== HS)
const dAll = decodeVerdictV3(encodeVerdictV3({ ...withTally, policyHash: POLICY, sourcesHash: HS, settlementCheckHash: HM }))
check(++k, "all three hashes round-trip side by side, none mistaken for another", dAll.policyHash === POLICY && dAll.sourcesHash === HS && dAll.settlementCheckHash === HM && new Set([POLICY, HS, HM]).size === 3)
const withAll = verdictFromTally({ ruleset: dAll.rulesetVersion, codes: dAll.flags, unknown_count: dAll.tally.unknownCount, bounded: dAll.tally.bounded, thesis_present: dAll.tally.thesisPresent })
check(++k, "neither hash changes the derived verdict or risk", withAll.verdict === withoutP.verdict && withAll.risk_score === withoutP.risk_score)

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { console.error("FAIL:\n  " + failures.join("\n  ")); process.exit(1) }
