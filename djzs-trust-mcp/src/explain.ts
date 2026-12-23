/**
 * explain.ts: what the check read, and what each live rule did with it.
 *
 * WHY. A PASS used to return an empty flags_detail: nothing said which facts were read, which rules ran, or which
 * of them had an open question. The free route returns both lists with every verdict.
 *
 * NOT SCORED. Built after the verdict from the extraction and the flags the engine already returned. It makes no
 * model call and never reaches risk_score, the verdict, verdict_hash or the paid routes.
 *
 * `fired: false` is not "checked and clear". A rule fires only on facts that are known, so a rule whose facts were
 * unsettled also reads false. `unsettled_inputs` names those facts for each rule.
 */
import { AUDIT_FIELDS, PM_AUDIT_FIELDS, type AuditInput, type Field } from "../../server/engine-v2/audit-input-schema"
import { LOGIC_FAILURE_TAXONOMY, type LFCode } from "@shared/audit-schema"
import { PM_TAXONOMY, type PMCode } from "@shared/pm-taxonomy"

export interface FieldRead {
  field: string
  state: "present" | "absent" | "unknown"
  /** Present facts only: the reading, which can paraphrase the text. */
  value?: string | number | boolean | string[]
}

export interface RuleRead {
  code: string
  name: string
  severity: string
  weight: number
  fired: boolean
  /** Facts this rule reads that the check could not settle. */
  unsettled_inputs: string[]
}

type FactName = Exclude<{ [K in keyof AuditInput]-?: AuditInput[K] extends Field<unknown> ? K : never }[keyof AuditInput], undefined>

/**
 * The live rules of deterministic-engine.ts, in its order, with the facts each one reads. The engine keeps its rule
 * list private, so test/explain.test.ts holds this copy to the engine's behaviour over every combination of states.
 */
export const LIVE_PERP_RULES: readonly { code: LFCode; reads: readonly FactName[] }[] = [
  { code: "DJZS-X01", reads: ["leverage", "position_size", "stop_loss", "invalidation_condition"] },
  { code: "DJZS-E01", reads: ["data_sources", "oracle_source"] },
  { code: "DJZS-I01", reads: ["data_sources"] },
  { code: "DJZS-S01", reads: ["leverage", "position_size", "thesis_statement"] },
]
export const LIVE_PM_RULES: readonly { code: PMCode; reads: readonly FactName[] }[] = [
  { code: "DJZS-M02", reads: ["invalidation_condition"] },
  { code: "DJZS-M01", reads: ["resolution_engagement"] },
  { code: "DJZS-M03", reads: ["probability_basis"] },
  { code: "DJZS-M04", reads: ["edge_claim"] },
]

const MAX_VALUE_CHARS = 400
const MAX_LIST_ITEMS = 20
const clip = (s: string) => (s.length > MAX_VALUE_CHARS ? `${s.slice(0, MAX_VALUE_CHARS - 1)}…` : s)

/** The schema leaves values untyped at run time, so anything but a plain value or a list is left out. */
function plain(v: unknown): FieldRead["value"] | undefined {
  if (typeof v === "string") return clip(v)
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v === "boolean") return v
  if (Array.isArray(v)) return v.filter((x): x is string | number | boolean => ["string", "number", "boolean"].includes(typeof x)).slice(0, MAX_LIST_ITEMS).map((x) => clip(String(x)))
  return undefined
}

export function explainVerdict(kind: "pm" | "perp", input: AuditInput, firedCodes: readonly string[]): { fields_read: FieldRead[]; rules: RuleRead[] } {
  const factOf = (name: FactName): Field<unknown> => input[name] ?? { state: "unknown" }
  // edge_claim decides the advisory M04 and is in neither scored list, so it is added for prediction markets.
  const names: readonly FactName[] = kind === "perp" ? AUDIT_FIELDS : [...PM_AUDIT_FIELDS, "edge_claim"]
  const fields_read = names.map((field): FieldRead => {
    const f = factOf(field)
    const value = f.state === "present" ? plain(f.value) : undefined
    return { field, state: f.state, ...(value === undefined ? {} : { value }) }
  })
  const row = (code: string, def: { name: string; severity: string; weight: number }, reads: readonly FactName[]): RuleRead => ({
    code, name: def.name, severity: def.severity, weight: def.weight,
    fired: firedCodes.includes(code),
    unsettled_inputs: reads.filter((n) => factOf(n).state === "unknown"),
  })
  const rules = kind === "perp"
    ? LIVE_PERP_RULES.map((r) => row(r.code, LOGIC_FAILURE_TAXONOMY[r.code], r.reads))
    : LIVE_PM_RULES.map((r) => row(r.code, PM_TAXONOMY[r.code], r.reads))
  return { fields_read, rules }
}
