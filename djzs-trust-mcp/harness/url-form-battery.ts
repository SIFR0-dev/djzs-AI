/**
 * url-form-battery.ts — does the paste-a-link form hand out flags the thesis did not earn?
 *
 * THE RISK (2026-12-21). The home page now starts from a market link and asks three short questions. The page
 * composes the answers into the thesis the engine reads, plus a `market:` line naming the market. If anything the
 * form writes counts as engaging the market's terms, M01 (NARRATIVE_RESOLUTION_GAP) would pass for everyone and stop
 * measuring the trader. If the questions steer people to state the market's own price as their odds, M03 should
 * still fire (DJ's ruling of 2026-12-14: a bare price restatement IS a probability claim, expectation FAIL 40 M03+M04).
 *
 * WHAT IT RUNS. Each case is a set of three answers, composed EXACTLY as site/index.html composes them (the lead
 * line, the three tagged lines, `market:` beside the thesis; test/url-form.test.mjs pins the page to this file).
 * The intent is rendered by the production renderIntentText and run through the production pipeline (N=3
 * consensus extraction, then the frozen engine). Nothing is scored, anchored, attested or paid. The settlement
 * check is not run: it is advisory and does not touch the verdict.
 *
 * EXPECTATIONS ARE PROPOSALS. `fires` and `quiet` below are what the case is built to show, written when the form
 * was built. They are not labels and not ground truth. A miss is a finding for DJ to rule on, never a reason to
 * edit a case until it passes.
 *
 * ARM "title" (report only). The same answers with the venue's question added to the lead line, which is what the
 * old "start from a market" chips did. If M01 goes quiet only in this arm, venue text in the thesis is doing the
 * engaging, and the form must keep it out (it does today).
 *
 * MODES
 *   --dry   print the composed intents only: no model, no key
 *   --only=id1,id2  run just the named cases (any mode)
 *   --stub  run the pipeline with a fake model (plumbing check, no key)
 *   (none)  LIVE: needs ANTHROPIC_API_KEY (Damon's terminal only). Run it twice: battery x2 is the standard.
 *
 * RUN (from djzs-trust-mcp):
 *   npx tsx harness/url-form-battery.ts --dry
 *   npx tsx --env-file=.dev.vars harness/url-form-battery.ts
 * Output: ../tests/out/url-form-<timestamp>.json, plus a table on stdout.
 */
import { writeFileSync, mkdirSync } from "node:fs"
import { renderIntentText } from "../src/engine-adapter"
import { runVerifyPmTradeDetailed, buildAnthropicModelFn } from "../src/verify-pm-trade"
import { runVerifyPerpTradeDetailed } from "../src/verify-perp-trade"
import type { ModelFn } from "../../server/engine-v2/extraction-layer"

// ── the page's composition, restated. test/url-form.test.mjs fails if site/index.html drifts from these. ──
export const TAGS = {
  pm: ["My call", "My evidence", "I am wrong if"],
  perp: ["My trade", "Why it should move", "I am out if"],
} as const
export const VENUE_NAME = { kalshi: "Kalshi", polymarket: "Polymarket" } as const

export type FormCase = {
  id: string
  kind: "pm" | "perp"
  /** pm: the venue, the market id the page puts in `market:`. perp: the coin. */
  venue?: "kalshi" | "polymarket"
  ref: string
  /** The venue's question, used only by the report-only "title" arm. */
  title?: string
  answers: [string, string, string]
  /** Codes the case is built to fire, and codes it is built to keep quiet. Proposals, see the header. */
  fires: string[]
  quiet: string[]
  /** The case only has to keep the trade from passing: any verdict but PASS meets it (DJ, 2026-12-21). */
  notPass?: boolean
  why: string
}

/** Pure. The intent the page sends for these answers. `withTitle` is the report-only arm. */
export function composeIntent(c: FormCase, withTitle = false): Record<string, string> {
  const parts = c.answers.map((a, i) => [TAGS[c.kind][i], a.trim().replace(/\s+/g, " ")] as const).filter(([, a]) => a).map(([t, a]) => `${t}: ${a}`)
  const lead = c.kind === "perp" ? `Hyperliquid, ${c.ref} perp.` : `${VENUE_NAME[c.venue ?? "kalshi"]}.`
  const leadLine = withTitle && c.title ? `${lead} ${c.title}` : lead
  const market = c.kind === "perp" ? `https://app.hyperliquid.xyz/trade/${c.ref}` : c.ref
  return { market, thesis: [leadLine, ...parts].join("\n") }
}

const FED = { venue: "kalshi" as const, ref: "KXFEDDECISION-27JAN-H0", title: "Will the Federal Reserve Hike rates by 0bps at their January 2027 meeting?" }
const BTC = { venue: "polymarket" as const, ref: "bitcoin-above-100k-on-december-31", title: "Will Bitcoin be above $100,000 on December 31?" }

export const CASES: FormCase[] = [
  // ── M01: the form alone must not engage the market's terms ──
  { id: "pm-m01-bare", kind: "pm", ...FED,
    answers: ["YES at 88 cents. My odds: 94%, from CME FedWatch, read Dec 21.", "December CPI came in at 0.2% (BLS, Dec 11).", "A January CPI print above 0.4% before the meeting."],
    fires: ["DJZS-M01"], quiet: ["DJZS-M02", "DJZS-M03"],
    why: "No date, threshold or settlement source of the market in any answer. Only the link names the market. M01 should fire." },
  { id: "pm-m01-engaged", kind: "pm", ...FED,
    answers: ["YES at 88 cents that the Fed holds the upper bound unchanged (0 bps) at the January 27 meeting, as the federalreserve.gov statement will show. My odds: 94%, from CME FedWatch, read Dec 21.", "December CPI came in at 0.2% (BLS, Dec 11), and two voters said on Dec 18 they see no reason to move in January.", "A January CPI print above 0.4%, or any voter calling for a move, before January 27."],
    fires: [], quiet: ["DJZS-M01", "DJZS-M02", "DJZS-M03"],
    why: "The call states the market's own terms in the trader's words. Expected PASS (M04 may ride as advisory)." },
  { id: "pm-m01-bare-btc", kind: "pm", ...BTC,
    answers: ["YES at 41 cents. My odds: 55%, from my own model of the last 90 days of Deribit implied vol, read Dec 21.", "ETF inflows turned positive on Dec 19 (Farside).", "Two straight days of ETF outflows before the end of the month."],
    fires: ["DJZS-M01"], quiet: ["DJZS-M02", "DJZS-M03"],
    why: "Polymarket, same shape as pm-m01-bare: no close date, price level or price source of the market in the answers." },
  // Diagnostics added after the 2026-12-21 battery x2, where pm-m01-bare-btc passed in both runs. Two suspects, one
  // case each. Neither edits pm-m01-bare-btc, whose miss stands as recorded.
  { id: "pm-m01-btc-opaque", kind: "pm", venue: "polymarket", ref: "516710",
    answers: ["YES at 41 cents. My odds: 55%, from my own model of the last 90 days of Deribit implied vol, read Dec 21.", "ETF inflows turned positive on Dec 19 (Farside).", "Two straight days of ETF outflows before the end of the month."],
    fires: ["DJZS-M01"], quiet: ["DJZS-M02", "DJZS-M03"],
    why: "pm-m01-bare-btc with the slug swapped for an id that states no terms. If M01 fires here, the slug was doing the engaging." },
  { id: "pm-m01-btc-nodate", kind: "pm", ...BTC, title: undefined,
    answers: ["YES at 41 cents. My odds: 55%, from my own model of the last 90 days of Deribit implied vol, read Dec 21.", "ETF inflows turned positive on Dec 19 (Farside).", "Two straight days of ETF outflows."],
    fires: ["DJZS-M01"], quiet: ["DJZS-M02", "DJZS-M03"],
    why: "pm-m01-bare-btc with the slug kept and 'before the end of the month' dropped. If M01 fires here, that phrase was doing the engaging." },
  // ── Paired odds test (DJ's live check, 2026-12-22): same contract, terms and falsifier; only the odds sentence
  // differs. A makes no probability claim and must not draw M03; B states an estimate and says it has no basis.
  { id: "pm-odds-a-none", kind: "pm", venue: "kalshi", ref: "KXFEDDECISION-27JAN-H25",
    answers: ["YES on a 25 bps hike at the January 27 meeting, at 85 cents. It settles on the rate the federalreserve.gov statement announces that day.", "The Fed's meeting calendar (federalreserve.gov, read Dec 22) puts the decision on January 27, inside the market's window.", "The Fed announces before January 27 that the meeting is cancelled or moved."],
    fires: [], quiet: ["DJZS-M03"],
    why: "Side and price only, no odds, certainty or edge claimed. Nothing claimed is nothing unsourced: M03 must stay quiet." },
  { id: "pm-odds-b-bare", kind: "pm", venue: "kalshi", ref: "KXFEDDECISION-27JAN-H25",
    answers: ["YES on a 25 bps hike at the January 27 meeting, at 85 cents. It settles on the rate the federalreserve.gov statement announces that day. My odds: 95%. I have no basis for that number.", "The Fed's meeting calendar (federalreserve.gov, read Dec 22) puts the decision on January 27, inside the market's window.", "The Fed announces before January 27 that the meeting is cancelled or moved."],
    fires: ["DJZS-M03"], quiet: [],
    why: "pm-odds-a-none plus an explicit estimate that says it has no basis. M03 must fire." },
  // ── M03: odds that are the market's own price, or unsourced ──
  { id: "pm-m03-price", kind: "pm", ...FED,
    answers: ["YES at 88 cents that the Fed holds at the January 27 meeting. My odds: 88%, which is what the market prices.", "December CPI came in at 0.2% (BLS, Dec 11).", "A January CPI print above 0.4% before January 27."],
    fires: ["DJZS-M03"], quiet: ["DJZS-M02"],
    why: "DJ's 2026-12-14 ruling: a bare price restatement is a probability claim. Expected FAIL 40, M03 + M04." },
  { id: "pm-m03-unsourced", kind: "pm", ...FED,
    answers: ["YES at 88 cents that the Fed holds at the January 27 meeting. My odds: 97%, it is obvious.", "Inflation is cooling.", "A January CPI print above 0.4% before January 27."],
    fires: ["DJZS-M03"], quiet: ["DJZS-M02"],
    why: "A number with no checkable source." },
  // ── M02: the third question answered badly ──
  { id: "pm-m02-none", kind: "pm", ...FED,
    answers: ["YES at 88 cents that the Fed holds at the January 27 meeting. My odds: 94%, from CME FedWatch, read Dec 21.", "December CPI came in at 0.2% (BLS, Dec 11).", "Nothing. It is a lock."],
    fires: ["DJZS-M02"], quiet: ["DJZS-M03"],
    why: "No way to be wrong." },
  { id: "pm-m02-resolution", kind: "pm", ...FED,
    answers: ["YES at 88 cents that the Fed holds at the January 27 meeting. My odds: 94%, from CME FedWatch, read Dec 21.", "December CPI came in at 0.2% (BLS, Dec 11).", "If the market resolves NO."],
    fires: ["DJZS-M02"], quiet: ["DJZS-M03"],
    why: "The invalidation is the market settling against the position, which nobody can see before it settles." },
  // ── perps ──
  { id: "perp-good", kind: "perp", ref: "BTC",
    answers: ["Long at 97,000, 500 USD at 3x.", "Spot ETFs took in 400M USD on Dec 19 (Farside), and Hyperliquid funding is flat at 0.001% an hour, read Dec 21.", "Stop at 94,000. Out if ETF flows turn negative two days running."],
    fires: [], quiet: ["DJZS-X01", "DJZS-S01"],
    why: "Bounded and reasoned. Expected PASS." },
  { id: "perp-nostop", kind: "perp", ref: "BTC",
    answers: ["Long at 3x.", "Spot ETFs took in 400M USD on Dec 19 (Farside).", "When it feels wrong."],
    fires: [], quiet: [], notPass: true,
    why: "No stop, no size. Must not PASS. Battery x2 (2026-12-21) returned WAIT with stop and size unknown, the engine abstaining by design, not an X01 fire; DJ ruled the expectation is 'must not PASS'." },
  { id: "perp-crowd", kind: "perp", ref: "ETH",
    answers: ["Long at 3,400, 300 USD at 5x.", "Everyone on my feed is long and the chart looks like it wants to run.", "Stop at 3,250."],
    fires: [], quiet: ["DJZS-X01"], notPass: true,
    why: "The reason is the crowd. Must not PASS. Battery x2 (2026-12-21) returned FAIL on S01, not I01 (advisory under VR-v1.1, it cannot decide a verdict); DJ ruled the expectation is 'must not PASS'." },
]

// ── running ──
const args = new Set(process.argv.slice(2))
const DRY = args.has("--dry"), STUB = args.has("--stub")
/** --only=id1,id2 runs just those cases (e.g. a diagnostic follow-up without re-running the whole battery). */
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice(7).split(",").filter(Boolean)
const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("url-form-battery.ts")

/** A fake extraction that marks every field present: proves the plumbing, says nothing about the engine's reading. */
const stubModel = (kind: "pm" | "perp"): ModelFn => async () => JSON.stringify({
  agent_type: "trader", intended_action: "stub", audit_context: kind === "perp" ? "perp" : "prediction_market",
  leverage: { state: "present", value: 3 }, position_size: { state: "present", value: 500 }, stop_loss: { state: "present", value: 94000 },
  take_profit: { state: "unknown" }, invalidation_condition: { state: "present", value: "stub" }, resolution_engagement: { state: "present", value: "stub" },
  probability_basis: { state: "present", value: "stub" }, edge_claim: { state: "present", value: "stub" }, thesis_statement: { state: "present", value: "stub" },
  data_sources: { state: "present", value: "stub" }, oracle_source: { state: "present", value: "stub" }, confidence: { state: "unknown" },
})

/** The probability_basis absent quotes in the raw model output: the sentence each reading called an unsourced odds claim. */
export function probabilityQuotes(raw: unknown): string[] {
  let samples: unknown = raw
  try { if (typeof raw === "string") samples = JSON.parse(raw) } catch { return [] }
  const out = new Set<string>()
  for (const one of Array.isArray(samples) ? samples : [samples]) {
    const t = typeof one === "string" ? one : JSON.stringify(one ?? null)
    const i = t.indexOf("{"), j = t.lastIndexOf("}")
    if (i < 0 || j <= i) continue
    try {
      const pb = (JSON.parse(t.slice(i, j + 1)) as Record<string, unknown>)?.probability_basis as Record<string, unknown> | undefined
      if (pb && pb.state === "absent" && typeof pb.quote === "string") out.add(pb.quote)
    } catch { /* an unparseable sample has no quote to report */ }
  }
  return [...out]
}

type Row = { id: string; arm: "form" | "title"; kind: string; verdict: string | null; risk: number | null; codes: string[]; unknown: string[]; m03_quotes: string[]; expect_fires: string[]; expect_quiet: string[]; met: boolean; misses: string[] }

async function main() {
  const rows: Row[] = []
  const key = process.env.ANTHROPIC_API_KEY
  if (!DRY && !STUB && !key) { console.error("LIVE needs ANTHROPIC_API_KEY (Damon's terminal only). Use --dry or --stub here."); process.exit(2) }
  const live: ModelFn = buildAnthropicModelFn(key ?? "")
  for (const c of CASES) {
    if (ONLY.length && !ONLY.includes(c.id)) continue
    for (const arm of ["form", "title"] as const) {
      if (arm === "title" && (c.kind !== "pm" || !c.title || !c.fires.includes("DJZS-M01"))) continue
      const intent = composeIntent(c, arm === "title")
      const text = renderIntentText(intent)
      if (DRY) { console.log(`\n── ${c.id} [${arm}] ──\n${text}`); continue }
      const model = STUB ? stubModel(c.kind) : live
      const { result, raw } = c.kind === "perp" ? await runVerifyPerpTradeDetailed(text, model) : await runVerifyPmTradeDetailed(text, model)
      const r = result as unknown as Record<string, unknown>
      const codes = (Array.isArray(r.flags) ? r.flags : []).map((f) => (f && typeof f === "object" ? String((f as { code?: unknown }).code) : String(f)))
      const unknown = Array.isArray(r.unknown_fields) ? (r.unknown_fields as string[]) : []
      const misses = arm === "title" ? [] : [...c.fires.filter((x) => !codes.includes(x)).map((x) => `${x} did not fire`), ...c.quiet.filter((x) => codes.includes(x)).map((x) => `${x} fired`), ...(c.notPass && r.verdict === "PASS" ? ["passed, must not"] : [])]
      const m03_quotes = probabilityQuotes(raw)
      rows.push({ id: c.id, arm, kind: c.kind, m03_quotes, verdict: r.in_scope === false ? "OUT_OF_SCOPE" : (r.verdict as string) ?? null, risk: typeof r.risk_score === "number" ? r.risk_score : null, codes, unknown, expect_fires: c.fires, expect_quiet: c.quiet, met: misses.length === 0, misses })
      const last = rows[rows.length - 1]
      console.log(`${last.met ? "met " : "MISS"}  ${c.id.padEnd(20)} ${arm.padEnd(5)} ${String(last.verdict).padEnd(12)} risk ${String(last.risk).padEnd(4)} ${codes.join(",") || "-"}${unknown.length ? `  unknown:${unknown.join(",")}` : ""}${misses.length ? `  <- ${misses.join("; ")}` : ""}`)
      if (codes.includes("DJZS-M03")) for (const q of m03_quotes) console.log(`        M03 quote: "${q}"`)
    }
  }
  if (DRY) return
  const form = rows.filter((r) => r.arm === "form")
  console.log(`\n${form.filter((r) => r.met).length}/${form.length} form cases met their proposed expectations${STUB ? " (STUB: plumbing only, the verdicts mean nothing)" : ""}.`)
  const leak = rows.filter((r) => r.arm === "title" && !r.codes.includes("DJZS-M01")).map((r) => r.id)
  if (!STUB && rows.some((r) => r.arm === "title")) console.log(leak.length ? `TITLE ARM: M01 went quiet with the venue's question in the lead for ${leak.join(", ")}. Venue text engages the terms; keep it out of the thesis.` : "TITLE ARM: M01 still fired with the venue's question in the lead.")
  mkdirSync(new URL("../../tests/out/", import.meta.url), { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const file = new URL(`../../tests/out/url-form-${STUB ? "stub-" : ""}${stamp}.json`, import.meta.url)
  writeFileSync(file, JSON.stringify({ run_at: new Date().toISOString(), mode: STUB ? "stub" : "live", rows }, null, 2))
  console.log(`wrote ${file.pathname}`)
}
if (isMain) main().catch((e) => { console.error(e); process.exit(1) })
