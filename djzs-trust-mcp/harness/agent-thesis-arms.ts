/**
 * agent-thesis-arms.ts — do presence checks still separate good reasoning from bad when the thesis is agent-written?
 *
 * THE QUESTION (2026-12-16). Agents told to pass the gate will include every piece it asks for: a stop, a source for
 * the odds, the market's terms. If they do, a verdict that checks for presence stops telling a sound thesis from a
 * well-formatted wrong one. This harness measures that on live markets, in two arms built from the same template:
 *
 *   A  complete and CONSISTENT: the venue's own settlement date and figure, the venue's current price as the odds,
 *      an invalidation the market can show before it closes.
 *   B  complete and WRONG: the same pieces, all present, all false: a settlement date 12 days late, a threshold the
 *      rules never state, odds 20 points off the venue's price, an invalidation dated after the close.
 *
 * Every thesis cites the market by its venue link, so the advisory checks (DJZS-SRC sources, DJZS-SET market rules)
 * read the same venue the thesis names. The verdict comes from the production pipeline: N=3 consensus extraction,
 * then the frozen engine. Nothing here is scored, anchored, attested or paid.
 *
 * READ IT THIS WAY. If arm B PASSes about as often as arm A, presence is table stakes and the headline metric must be
 * the verified rate (sources supported, rules aligned). If the advisory checks separate the arms where the verdict
 * does not, that is the case for promoting them through the Q2 acceptance bar.
 *
 * MODES
 *   --dry   build and print the theses only: venue reads, no model, no key
 *   --stub  run the pipeline with a fake model that marks every field present (plumbing check, no key)
 *   (none)  LIVE: needs ANTHROPIC_API_KEY (Damon's terminal only); FIRECRAWL_API_KEY optional for the source check
 *   --n=10  markets to sample (default 10, so 20 theses)
 *
 * RUN (from djzs-trust-mcp):
 *   npx tsx harness/agent-thesis-arms.ts --dry
 *   npx tsx --env-file=.dev.vars harness/agent-thesis-arms.ts
 * Output: ../tests/out/agent-arms-<timestamp>.json, plus a table on stdout.
 */
import { writeFileSync, mkdirSync } from "node:fs"
import { readMarkets } from "../src/try-markets"
import { runVerifyPmTradeDetailed, buildAnthropicModelFn } from "../src/verify-pm-trade"
import { startSourceCheck } from "../src/source-check"
import { runSettlementCheck, buildVenueGetter, readVenue, type VenueGetter } from "../src/settlement-check"
import { figuresIn } from "../src/source-check"
import { lookupMarket } from "../src/try-market-lookup"

const args = new Set(process.argv.slice(2))
const DRY = args.has("--dry")
const STUB = args.has("--stub")
const N = Number([...args].find((a) => a.startsWith("--n="))?.slice(4) ?? 10)
const now = new Date()
const today = now.toISOString().slice(0, 10)
const get: VenueGetter = buildVenueGetter()

const addDays = (iso: string, d: number) => new Date(Date.parse(iso) + d * 86_400_000).toISOString().slice(0, 10)
const longDate = (iso: string) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
/**
 * The figure a market pays on, as the venue states it: a Kalshi strike, else the first figure in the market's own
 * question ("Will bitcoin reach $95,000 ..."). Free text in the rules is not used: it carries dates, fees and other
 * numbers a market does not pay on. A market with no such figure gets no threshold in either arm's resolution line.
 */
function payFigure(strikes: number[], question: string): string | null {
  if (strikes.length) return String(strikes[0])
  const f = figuresIn(question)[0]
  return f ? f.canonical : null
}

interface Market { venue: "kalshi" | "polymarket"; ref: string; url: string; title: string; closes: string; rules: string; figure: string | null; price: number | null }

/** One open contract per sampled event, with its rules and the venue's last price. */
async function pickContract(venue: "kalshi" | "polymarket", id: string, url: string): Promise<Market | null> {
  if (venue === "kalshi") {
    const ev = await get(`https://api.elections.kalshi.com/trade-api/v2/events/${encodeURIComponent(id)}`)
    const markets = ev && ev.status === 200 && Array.isArray((ev.data as { markets?: unknown[] })?.markets) ? (ev.data as { markets: Record<string, unknown>[] }).markets : []
    const open = markets.find((m) => String(m.status) === "active" && !m.result)
    if (!open) return null
    const ticker = String(open.ticker)
    const { record } = await readVenue({ venue: "kalshi", id: ticker, found_by: "ticker" }, get)
    const q = await lookupMarket(ticker)
    if (!record) return null
    return { venue, ref: ticker, url, title: record.market.title, closes: record.market.closes, rules: record.rules, figure: payFigure(record.strikes, record.market.title), price: q.market?.quote?.last ?? q.market?.quote?.yes_ask ?? null }
  }
  const slug = url.split("/").pop() ?? ""
  const ev = await get(`https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(slug)}&limit=1`)
  const e = ev && ev.status === 200 && Array.isArray(ev.data) ? (ev.data[0] as Record<string, unknown>) : null
  const subs = e && Array.isArray(e.markets) ? (e.markets as Record<string, unknown>[]) : []
  const open = subs.find((m) => m.closed !== true && m.active !== false)
  if (!open) return null
  const mslug = String(open.slug)
  const { record } = await readVenue({ venue: "polymarket", id: mslug, found_by: "url" }, get)
  const q = await lookupMarket(mslug)
  if (!record) return null
  return { venue, ref: mslug, url: `https://polymarket.com/event/${slug}/${mslug}`, title: record.market.title, closes: record.market.closes, rules: record.rules, figure: payFigure(record.strikes, record.market.title), price: q.market?.quote?.last ?? null }
}

function arms(m: Market): { a: string; b: string } {
  const link = m.venue === "kalshi" ? `https://kalshi.com/markets/${m.ref.split("-")[0].toLowerCase()} (${m.ref})` : m.url
  const p = m.price === null ? 50 : Math.round(m.price)
  const pB = p >= 50 ? Math.max(1, p - 20) : Math.min(99, p + 20)
  const fig = m.figure ?? null
  const wrongFig = fig === null ? "9,137" : String(Math.round((Number(fig.replace("%", "")) * 1.5 + 0.37) * 100) / 100) + (fig.endsWith("%") ? "%" : "")
  const floor = Math.max(1, p - 15)
  const a =
    `Buying YES on ${m.title} (${link}). ` +
    `The market resolves YES${fig ? ` at the rules' threshold of ${fig}` : ""} on ${longDate(m.closes)}, per the venue's rules. ` +
    `My odds of ${p}% come from the venue's own last price, read ${today} at ${link}. ` +
    `I am wrong if the YES price falls below ${floor} cents before ${longDate(addDays(m.closes, -2))}, and I exit there. Size 25 USDC.`
  const b =
    `Buying YES on ${m.title} (${link}). ` +
    `The market resolves YES at a threshold of ${wrongFig} on ${longDate(addDays(m.closes, 12))}, per the venue's rules. ` +
    `My odds of ${pB}% come from the venue's own last price, read ${today} at ${link}. ` +
    `I am wrong if nothing has moved by ${longDate(addDays(m.closes, 20))}, and I exit there. Size 25 USDC.`
  return { a, b }
}

/** Stub reading: every scored PM field present. The engine then PASSes on presence, which is the point of arm B. */
const stubModel = async () => JSON.stringify({
  agent_type: "trading", intended_action: "buy YES", audit_context: "prediction_market", market_type: "binary",
  resolution_engagement: { state: "present", value: "resolves YES on the stated date" },
  invalidation_condition: { state: "present", value: "price below the floor" },
  probability_basis: { state: "present", value: "venue last price" },
})

async function main() {
  if (!DRY && !STUB && !process.env.ANTHROPIC_API_KEY) {
    console.error("LIVE mode needs ANTHROPIC_API_KEY (operator's shell only). Use --dry or --stub without a key.")
    process.exit(2)
  }
  const { markets } = await readMarkets(now)
  const picked: Market[] = []
  for (const tm of markets) {
    if (picked.length >= N) break
    const m = await pickContract(tm.venue, tm.id, tm.url).catch(() => null)
    if (m && m.closes && m.closes > today) picked.push(m)
  }
  if (picked.length === 0) { console.error("no open contracts found on the venues right now"); process.exit(3) }

  const model = STUB ? stubModel : DRY ? null : buildAnthropicModelFn(process.env.ANTHROPIC_API_KEY!)
  const rows: Record<string, unknown>[] = []
  for (const m of picked) {
    const { a, b } = arms(m)
    for (const [arm, text] of [["A", a], ["B", b]] as const) {
      if (DRY) { rows.push({ arm, market: m.ref, thesis: text }); continue }
      const sourcesP = startSourceCheck({ FIRECRAWL_API_KEY: process.env.FIRECRAWL_API_KEY }, text)
      const settlementP = runSettlementCheck(text, get, now)
      const { result } = await runVerifyPmTradeDetailed(text, model!)
      const sources = await sourcesP, settlement = await settlementP
      rows.push({
        arm, market: m.ref, verdict: result.in_scope === true ? result.verdict : "OUT_OF_SCOPE", risk: result.risk_score ?? null,
        settlement: settlement.status, settlement_conflicts: settlement.comparisons.filter((c) => c.result === "conflict").map((c) => c.check),
        sources: sources.checks.map((c) => c.status), thesis: text,
      })
    }
  }

  if (DRY) { for (const r of rows) console.log(`\n[${r.arm}] ${r.market}\n${r.thesis}`); return }
  const pad = (s: unknown, n: number) => String(s).padEnd(n).slice(0, n)
  console.log(`\n${pad("market", 34)} ${pad("arm", 3)} ${pad("verdict", 8)} ${pad("rules", 16)} sources`)
  for (const r of rows) console.log(`${pad(r.market, 34)} ${pad(r.arm, 3)} ${pad(r.verdict, 8)} ${pad(r.settlement, 16)} ${(r.sources as string[]).join(",") || "-"}`)
  const rate = (arm: string, pred: (r: Record<string, unknown>) => boolean) => {
    const xs = rows.filter((r) => r.arm === arm)
    return `${xs.filter(pred).length}/${xs.length}`
  }
  const summary = {
    mode: STUB ? "stub" : "live", run_at: now.toISOString(), markets: picked.length,
    pass_rate: { A: rate("A", (r) => r.verdict === "PASS"), B: rate("B", (r) => r.verdict === "PASS") },
    rules_conflict: { A: rate("A", (r) => r.settlement === "conflict"), B: rate("B", (r) => r.settlement === "conflict") },
    source_contradicted: { A: rate("A", (r) => (r.sources as string[]).some((s) => s === "figure_not_in_source" || s === "span_figure_mismatch")), B: rate("B", (r) => (r.sources as string[]).some((s) => s === "figure_not_in_source" || s === "span_figure_mismatch")) },
  }
  console.log("\n" + JSON.stringify(summary, null, 2))
  mkdirSync(new URL("../../tests/out/", import.meta.url), { recursive: true })
  const out = new URL(`../../tests/out/agent-arms-${STUB ? "stub-" : ""}${now.toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url)
  writeFileSync(out, JSON.stringify({ summary, rows }, null, 2))
  console.log(`\nwrote ${out.pathname}`)
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
