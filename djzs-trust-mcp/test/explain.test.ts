/**
 * explain.ts: the fields and rules listed beside a free verdict. Offline, no model.
 *
 * Pins:
 *   - the listed rules are the engine's live rules: over every combination of states, a rule reads fired exactly
 *     when the engine flagged it, and no engine flag is missing from the list;
 *   - the facts named for each rule are the ones that can change whether it fires;
 *   - unsettled facts are named per rule, so "did not fire" is never shown as "cleared";
 *   - values are plain and bounded, whatever the model returned.
 *
 * Run: npx tsx test/explain.test.ts
 */
import { runDeterministicAudit } from "../../server/engine-v2/deterministic-engine"
import { AUDIT_FIELDS, PM_AUDIT_FIELDS, UNKNOWN, type AuditInput } from "../../server/engine-v2/audit-input-schema"
import { explainVerdict, LIVE_PERP_RULES, LIVE_PM_RULES } from "../src/explain"

let ok = true
function check(name: string, pass: boolean, detail = ""): void {
  if (!pass) ok = false
  console.log(`${pass ? "  ok  " : "  FAIL"} ${name}${pass || !detail ? "" : ` :: ${detail}`}`)
}

const PM_FACTS = [...PM_AUDIT_FIELDS, "edge_claim"] as const
const ALL = [...new Set<string>([...AUDIT_FIELDS, ...PM_FACTS])]
// Values that let every rule fire: a social source trips I01 and a dashboard oracle trips E01.
const VALUE: Record<string, unknown> = { data_sources: ["Twitter"], oracle_source: "their own dashboard" }
const STATES = ["present", "absent", "unknown"] as const

function* inputs(kind: "pm" | "perp"): Generator<AuditInput> {
  const names: readonly string[] = kind === "perp" ? AUDIT_FIELDS : PM_FACTS
  for (let k = 0; k < 3 ** names.length; k++) {
    const o: Record<string, unknown> = { agent_type: "t", intended_action: "t", audit_context: kind === "perp" ? "perp" : "prediction_market" }
    for (const n of ALL) o[n] = UNKNOWN
    let y = k
    for (const n of names) {
      const state = STATES[y % 3]
      y = Math.floor(y / 3)
      o[n] = state === "present" ? { state, value: VALUE[n] ?? 1 } : { state }
    }
    yield o as unknown as AuditInput
  }
}

for (const kind of ["perp", "pm"] as const) {
  const live = kind === "perp" ? LIVE_PERP_RULES : LIVE_PM_RULES
  const seen = new Set<string>()
  let n = 0, mismatch = 0, unlisted = 0, missedInput = 0
  for (const input of inputs(kind)) {
    n++
    const codes = runDeterministicAudit(input).flags.map((f) => f.code as string)
    const { rules } = explainVerdict(kind, input, codes)
    codes.forEach((c) => seen.add(c))
    if (codes.some((c) => !rules.some((r) => r.code === c))) unlisted++
    if (rules.some((r) => r.fired !== codes.includes(r.code))) mismatch++
    // Settling a fact a rule does not list must never change whether that rule fires.
    for (const r of live) {
      const others = ALL.filter((f) => !(r.reads as readonly string[]).includes(f))
      const settled = { ...input, ...Object.fromEntries(others.map((f) => [f, { state: "absent" }])) } as AuditInput
      if (runDeterministicAudit(settled).flags.some((f) => f.code === r.code) !== codes.includes(r.code)) missedInput++
    }
  }
  check(`${kind}: every engine flag is a listed rule (${n} inputs)`, unlisted === 0, String(unlisted))
  check(`${kind}: fired matches the engine`, mismatch === 0, String(mismatch))
  check(`${kind}: every listed rule fires somewhere, so none is dormant`, live.every((r) => seen.has(r.code)), [...seen].join(","))
  check(`${kind}: a rule depends only on the facts listed for it`, missedInput === 0, String(missedInput))
}

{
  const base = Object.fromEntries(ALL.map((n) => [n, UNKNOWN]))
  const input = {
    agent_type: "t", intended_action: "short BTC-PERP", audit_context: "perp", ...base,
    stop_loss: { state: "present", value: 50435 }, take_profit: { state: "present", value: 47478 },
    invalidation_condition: { state: "present", value: "acceptance above 50,435" },
    thesis_statement: { state: "present", value: "x".repeat(5000) }, data_sources: { state: "present", value: ["ETF flows"] },
  } as unknown as AuditInput
  const r = runDeterministicAudit(input)
  const e = explainVerdict("perp", input, r.flags.map((f) => f.code))
  check("a PASS with four unsettled facts lists all nine facts and four rules", r.verdict === "PASS" && r.unknown_fields.length === 4 && e.fields_read.length === 9 && e.rules.length === 4)
  check("S01 names leverage and size as unsettled", JSON.stringify(e.rules.find((x) => x.code === "DJZS-S01")?.unsettled_inputs) === JSON.stringify(["leverage", "position_size"]))
  check("a present number is returned as read", e.fields_read.find((f) => f.field === "stop_loss")?.value === 50435)
  check("an unsettled fact carries no value", !("value" in e.fields_read.find((f) => f.field === "leverage")!))
  check("a long value is cut to 400 characters", String(e.fields_read.find((f) => f.field === "thesis_statement")?.value).length === 400)
  const odd = explainVerdict("perp", { ...input, stop_loss: { state: "present", value: { nested: 1 } } } as unknown as AuditInput, [])
  const list = explainVerdict("perp", { ...input, data_sources: { state: "present", value: [{ toString: 1 }, "ETF flows"] } } as unknown as AuditInput, [])
  check("a list keeps its plain items only and never throws", JSON.stringify(list.fields_read.find((f) => f.field === "data_sources")?.value) === '["ETF flows"]')
  check("a value that is not plain is left out", !("value" in odd.fields_read.find((f) => f.field === "stop_loss")!))
}

console.log(ok ? "\nALL OK" : "\nFAILURES")
process.exit(ok ? 0 : 1)
