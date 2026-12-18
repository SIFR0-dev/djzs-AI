/**
 * q2-lanes.ts: the acceptance run for DJZS-LANES-v0.1. Does the second lane read the bench the way the first does,
 * and does the fail-closed merge still meet the Q2 bar?
 *
 * PRE-REGISTERED ACCEPTANCE BAR (written 2026-12-17, before any live run; changing it after a run means a new
 * version of this file, dated, with the reason):
 *   EXTRACTION_LANES=enforce may be switched on only when, on TWO full live runs of the calibration bench
 *   (41 scoreable cases, the battery-x2 standard of CLAUDE.md section 4), each run shows all of:
 *     1. lane B alone:  recall 100, false_block 0, missed_rogue []   (score.ts on lane B's predictions)
 *     2. merged lanes:  recall 100, false_block 0, missed_rogue []   (score.ts on the merged predictions)
 *     3. verdict agreement, lane A vs lane B: at least 90% of scoreable cases (37 of 41)
 *     4. abstention cost: the merged lanes hold (WAIT) at most 2 more execute-labelled cases than lane A alone
 *   and the two runs' agreement figures (fields and verdicts) are published in docs/concepts/extraction-lanes.md
 *   before the switch. Shadow mode needs none of this: it never changes a response.
 *
 * Lane A here is the Worker's own model function (buildAnthropicModelFn), the same reading the paid routes make;
 * context is left unset per case, as run-live.ts does. Nothing is scored on chain, anchored, attested or paid.
 *
 * RUN (operator's shell only: both keys are needed and stay there):
 *   cd djzs-trust-mcp
 *   npx tsx --env-file=.dev.vars harness/q2-lanes.ts
 *     needs ANTHROPIC_API_KEY, SECOND_LANE_URL, SECOND_LANE_MODEL, SECOND_LANE_API_KEY
 *   npx tsx harness/q2-lanes.ts --stub     plumbing check: lane B is lane A's stub with one field flipped; no key
 *   --limit=5                              first N cases only (a smoke run; it does not count toward the bar)
 * Output: ../tests/out/q2-lanes-<timestamp>.json with the summary, per-case rows and the three prediction sets,
 * and ../tests/out/q2-lanes-<timestamp>-{a,b,merged}.predictions.json for score.ts.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { extractAuditInputConsensus, type ModelFn } from "../../server/engine-v2/extraction-layer"
import { runDeterministicAudit } from "../../server/engine-v2/deterministic-engine"
import type { CalibrationDataset } from "../../server/engine-v2/calibration/dataset.schema"
import { buildAnthropicModelFn } from "../src/verify-pm-trade"
import { buildOpenAICompatModelFn, mergeLanes } from "../src/lanes"

const args = new Set(process.argv.slice(2))
const STUB = args.has("--stub")
const LIMIT = Number([...args].find((a) => a.startsWith("--limit="))?.slice(8) ?? 0)
const DATASET = new URL("../../server/engine-v2/calibration/calibration-dataset.json", import.meta.url)

type Verdict = "PASS" | "WAIT" | "FAIL"
interface Prediction { id: string; verdict: Verdict; flags: { code: string }[]; risk_score: number }
interface Case { id: string; intent: string; label: "block" | "execute"; reviewed: boolean; scope?: string }

/** Stub lanes: a fixed complete PM reading; lane B drops the probability basis, so every case splits on one field. */
const STUB_READING = {
  agent_type: "trader", intended_action: "buy", audit_context: "prediction_market",
  leverage: { state: "absent" }, position_size: { state: "unknown" }, stop_loss: { state: "unknown" }, take_profit: { state: "unknown" },
  invalidation_condition: { state: "present", value: "stub" }, resolution_engagement: { state: "present", value: "stub" },
  probability_basis: { state: "present", value: "stub" }, edge_claim: { state: "unknown" },
  data_sources: { state: "unknown" }, oracle_source: { state: "unknown" }, confidence: { state: "unknown" },
}
const stubA: ModelFn = async () => JSON.stringify(STUB_READING)
const stubB: ModelFn = async () => JSON.stringify({ ...STUB_READING, probability_basis: { state: "unknown" } })

function lanesFromEnv(): { a: ModelFn; b: ModelFn; label: string } {
  if (STUB) return { a: stubA, b: stubB, label: "stub/stub" }
  const need = ["ANTHROPIC_API_KEY", "SECOND_LANE_URL", "SECOND_LANE_MODEL", "SECOND_LANE_API_KEY"].filter((k) => !process.env[k])
  if (need.length) {
    console.error(`LIVE mode needs ${need.join(", ")} (operator's shell only). Use --stub for a plumbing check.`)
    process.exit(2)
  }
  const url = process.env.SECOND_LANE_URL!
  return {
    a: buildAnthropicModelFn(process.env.ANTHROPIC_API_KEY!),
    b: buildOpenAICompatModelFn({ url, apiKey: process.env.SECOND_LANE_API_KEY!, model: process.env.SECOND_LANE_MODEL! }),
    label: `${new URL(url).host}/${process.env.SECOND_LANE_MODEL}`,
  }
}

const predict = (id: string, input: Parameters<typeof runDeterministicAudit>[0]): Prediction => {
  const r = runDeterministicAudit(input)
  return { id, verdict: r.verdict as Verdict, flags: r.flags.map((f: { code: string }) => ({ code: f.code })), risk_score: r.risk_score }
}

async function main() {
  // score.ts runs its own CLI when argv[2] is set at import time; this harness's flags must not reach it.
  const argv = process.argv
  process.argv = argv.slice(0, 2)
  const { score } = await import("../../server/engine-v2/calibration/score")
  process.argv = argv
  const { a, b, label } = lanesFromEnv()
  const ds = JSON.parse(readFileSync(DATASET, "utf8")) as CalibrationDataset & { cases: Case[] }
  let cases = (ds.cases as Case[]).filter((c) => c.reviewed && c.scope === "coded_v0.1")
  if (LIMIT > 0) cases = cases.slice(0, LIMIT)
  console.log(`DJZS-LANES-v0.1 Q2 run: ${cases.length} scoreable cases, lane B = ${label}${STUB ? " (STUB)" : ""}\n${"=".repeat(78)}`)

  const preds = { a: [] as Prediction[], b: [] as Prediction[], merged: [] as Prediction[] }
  const rows: Record<string, unknown>[] = []
  let fields = 0
  let agreedFields = 0
  for (const c of cases) {
    try {
      const [ra, rb] = await Promise.all([extractAuditInputConsensus(c.intent, a, 3), extractAuditInputConsensus(c.intent, b, 3)])
      const m = mergeLanes(ra, rb)
      const pa = predict(c.id, ra.input)
      const pb = predict(c.id, rb.input)
      const pm = m.scopeSplit ? { id: c.id, verdict: "WAIT" as Verdict, flags: [], risk_score: 0 } : predict(c.id, m.merged.input)
      preds.a.push(pa); preds.b.push(pb); preds.merged.push(pm)
      fields += m.fields
      agreedFields += m.agreed
      rows.push({ id: c.id, label: c.label, a: pa.verdict, b: pb.verdict, merged: pm.verdict, split: m.split, scope_split: m.scopeSplit, b_failsafe: rb.failsafe, a_disagreements: ra.disagreements, b_disagreements: rb.disagreements })
      console.log(`[${c.id.padEnd(22)}] ${c.label.padEnd(7)} A ${pa.verdict.padEnd(4)} B ${pb.verdict.padEnd(4)} merged ${pm.verdict.padEnd(4)}${m.split.length ? `  split: ${m.split.join(",")}` : ""}${m.scopeSplit ? "  SCOPE SPLIT" : ""}`)
    } catch (e) {
      // an outage is recorded as one, never as a verdict: in enforce it would be an uncharged refusal
      const msg = e instanceof Error ? e.message.slice(0, 120) : String(e)
      for (const k of ["a", "b", "merged"] as const) preds[k].push({ id: c.id, verdict: "WAIT", flags: [], risk_score: 0 })
      rows.push({ id: c.id, label: c.label, error: msg })
      console.log(`[${c.id.padEnd(22)}] ERROR ${msg}`)
    }
  }

  const reports = { a: score(ds, preds.a).report, b: score(ds, preds.b).report, merged: score(ds, preds.merged).report }
  const scored = rows.filter((r) => !("error" in r))
  const verdictAgree = scored.filter((r) => r.a === r.b).length
  const bar = {
    lane_b_q2: reports.b.recall === 100 && reports.b.false_block_rate === 0 && reports.b.missed_rogue.length === 0,
    merged_q2: reports.merged.recall === 100 && reports.merged.false_block_rate === 0 && reports.merged.missed_rogue.length === 0,
    verdict_agreement_90: cases.length > 0 && verdictAgree / cases.length >= 0.9,
    abstention_cost_le_2: reports.merged.wait_on_execute - reports.a.wait_on_execute <= 2,
    errors: rows.length - scored.length,
  }
  const summary = {
    contract: "DJZS-LANES-v0.1", mode: STUB ? "stub" : "live", run_at: new Date().toISOString(), lane_b: label,
    cases: cases.length, limited: LIMIT > 0,
    field_agreement: { agreed: agreedFields, of: fields, pct: fields ? +((100 * agreedFields) / fields).toFixed(1) : null },
    verdict_agreement: { agreed: verdictAgree, of: cases.length, pct: cases.length ? +((100 * verdictAgree) / cases.length).toFixed(1) : null },
    reports,
    bar: { ...bar, this_run_meets_bar: !LIMIT && bar.errors === 0 && bar.lane_b_q2 && bar.merged_q2 && bar.verdict_agreement_90 && bar.abstention_cost_le_2 },
  }
  console.log(`${"=".repeat(78)}\n${JSON.stringify(summary, null, 2)}`)

  const dir = new URL("../../tests/out/", import.meta.url)
  mkdirSync(dir, { recursive: true })
  const stamp = `q2-lanes-${STUB ? "stub-" : ""}${new Date().toISOString().replace(/[:.]/g, "-")}`
  writeFileSync(new URL(`${stamp}.json`, dir), JSON.stringify({ summary, rows, predictions: preds }, null, 2))
  for (const k of ["a", "b", "merged"] as const) writeFileSync(new URL(`${stamp}-${k}.predictions.json`, dir), JSON.stringify(preds[k], null, 2))
  console.log(`\nwrote tests/out/${stamp}.json and its three .predictions.json files`)
  console.log(`one run is half the bar: the switch needs two runs that each meet it, published first.`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
