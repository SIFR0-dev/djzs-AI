/**
 * DJZS-SET-v0.1 — offline test. Stub venue getter built from the recorded venue fixtures; no network, no model.
 *
 * Pins: market discovery from the intent (venue URL, Kalshi ticker, `market:` line), sentence classification
 * (settlement vs invalidation), date parsing, the price/odds strip, every comparison and status and their
 * precedence, fail-soft on any venue failure, and NON-SCORING: the settlement block never enters the verdict,
 * risk_score, flags, verdict_hash, intent_sha256 or tally on the x402 adapter.
 */
import { readFileSync } from "node:fs"
import {
  marketRefs, sentences, datesIn, settlementFigureText, compareWithRules, runSettlementCheck, buildVenueGetter,
  fromKalshiMarketRecord, fromKalshiEventRecord, fromPolymarketRecord, SETTLEMENT_CHECK_CONTRACT, type VenueGetter,
} from "../src/settlement-check"
import { createEngineAdapter } from "../src/engine-adapter"
import { sha256Hex } from "../../server/engine-v2/hash"

let ok = true
const check = (label: string, got: unknown, want: unknown) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(`${pass ? "ok " : "BAD"} ${label}${pass ? "" : `\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`)
}

const FX = JSON.parse(readFileSync(new URL("./fixtures-try-market-lookup.json", import.meta.url), "utf8"))
const KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
const POLY = "https://gamma-api.polymarket.com"

/** A getter answering from the recorded fixtures by URL; anything else is a 404. */
function fixtureGetter(map: Record<string, unknown>): VenueGetter {
  return async (url) => (url in map ? { status: 200, data: map[url] } : { status: 404, data: null })
}
const fedOpen = fixtureGetter({ [`${KALSHI}/markets/KXFEDDECISION-26DEC-H0`]: FX.kalshi_market_open })
const NOW = new Date("2026-11-30T12:00:00Z")

// ── finding the market ─────────────────────────────────────────────────────
check("Kalshi ticker in prose is found",
  marketRefs("Buying YES on KXFEDDECISION-26DEC-H0 because the Fed holds.").map((r) => [r.venue, r.id, r.found_by]),
  [["kalshi", "KXFEDDECISION-26DEC-H0", "ticker"]])
check("venue URL is found and tried first, path segments last-first",
  marketRefs("See https://polymarket.com/event/fed-decision-in-december then KXFEDDECISION-26DEC-H0.").map((r) => [r.venue, r.id, r.found_by]),
  [["polymarket", "fed-decision-in-december", "url"], ["kalshi", "KXFEDDECISION-26DEC-H0", "ticker"]])
check("a `market:` line of a rendered intent object is found (a slug tries Polymarket first)",
  marketRefs("market: fed-decision-in-december\nside: NO\nthesis: the Fed holds")[0],
  { venue: "polymarket", id: "fed-decision-in-december", found_by: "market_line" })
check("other hosts and words are not markets", marketRefs("Per https://news.example.com/fed the Fed holds. BTC-USD looks strong."), [])

// ── sentences, dates, figures ──────────────────────────────────────────────
check("sentences split on . ! ? ; and newlines, never inside 4.25 or a URL",
  sentences("Rates hold at 4.25%. Resolves YES per https://kalshi.com/x.y; wrong if CPI > 3.1%\nDone"),
  ["Rates hold at 4.25%.", "Resolves YES per https://kalshi.com/x.y;", "wrong if CPI > 3.1%", "Done"])
check("dates: ISO, Month D YYYY, D Month YYYY, and a year inferred from the market",
  datesIn("on 2026-12-09, or December 9, 2026, or 9 Dec 2026, or Dec 17", 2026).map((d) => [d.iso, d.year_inferred]),
  [["2026-12-09", false], ["2026-12-17", true]])
check("impossible dates are not dates", datesIn("February 30, 2026", 2026), [])
check("prices, odds and dates are stripped; thresholds stay",
  settlementFigureText("Resolves YES if the upper bound is 4.25% on December 17, 2026; buying at 62c with 70% odds per CME."),
  "Resolves YES if the upper bound is 4.25% on  ; buying at   with   per CME.")
check("a dollar threshold stays; a stake size goes",
  settlementFigureText("Resolves YES if BTC settles above $100,000. Position size $500 on YES."),
  "Resolves YES if BTC settles above $100,000. Position  on YES.")

// ── reading venue records ──────────────────────────────────────────────────
const kRec = fromKalshiMarketRecord(FX.kalshi_market_open)!
check("Kalshi market record: id, state, close, rules", [kRec.market.id, kRec.market.state, kRec.market.closes, kRec.rules.startsWith("If the Federal Reserve")], ["KXFEDDECISION-26DEC-H0", "open", "2026-12-09", true])
const eRec = fromKalshiEventRecord(FX.kalshi_event)!
check("Kalshi event record: level event, rules from its markets", [eRec.market.level, eRec.rules.includes("25bps")], ["event", true])
const pRec = fromPolymarketRecord(FX.polymarket_market, "market")!
check("Polymarket record: settled market reads as settled", [pRec.market.state, pRec.market.closes], ["settled", "2025-12-10"])

// ── comparisons ────────────────────────────────────────────────────────────
const ALIGNED = "Buying YES on KXFEDDECISION-26DEC-H0 at 4 cents. The market resolves YES if the Fed holds (0bps) at the December 9, 2026 meeting. Wrong if the December 2 jobs report prints above 250,000."
const a = await runSettlementCheck(ALIGNED, fedOpen, NOW)
check("aligned: date and threshold match the venue, the invalidation is dated before the close",
  [a.status, a.comparisons.map((c) => [c.check, c.result])],
  ["aligned", [["resolution_date", "match"], ["threshold", "match"], ["invalidation_date", "match"]]])
check("block carries the venue's id, the excerpt and the sha256 of exactly the question and rules compared",
  [a.contract, a.scored, a.found_by, a.market?.id, a.rules_sha256 === sha256Hex([FX.kalshi_market_open.market.title, FX.kalshi_market_open.market.yes_sub_title, FX.kalshi_market_open.market.rules_primary].join("\n")), a.read_at],
  [SETTLEMENT_CHECK_CONTRACT, false, "ticker", "KXFEDDECISION-26DEC-H0", true, "2026-11-30T12:00:00.000Z"])

const WRONG = "Buying YES on KXFEDDECISION-26DEC-H0. It resolves YES if the upper bound is cut to 4.25% on December 17, 2026. Wrong if the January 15, 2027 CPI print is above 3.1%."
const w = await runSettlementCheck(WRONG, fedOpen, NOW)
check("conflict: wrong date, a threshold the rules never state, an invalidation after the close",
  [w.status, w.comparisons.map((c) => [c.check, c.result])],
  ["conflict", [["resolution_date", "conflict"], ["threshold", "conflict"], ["invalidation_date", "conflict"]]])

const TAUT = "YES on KXFEDDECISION-26DEC-H0 because the Fed holds. I'm wrong if it resolves NO."
const t = await runSettlementCheck(TAUT, fedOpen, NOW)
check("an invalidation that is just losing the bet is a conflict",
  [t.status, t.comparisons.map((c) => [c.check, c.result])], ["conflict", [["invalidation_is_resolution", "conflict"]]])

const QUIET = "YES on KXFEDDECISION-26DEC-H0 because inflation keeps falling and the committee says so."
const q = await runSettlementCheck(QUIET, fedOpen, NOW)
check("not_engaged: rules read, nothing stated about settlement to compare", [q.status, q.comparisons.length, typeof q.rule_excerpt], ["not_engaged", 0, "string"])

// ── statuses that are not comparisons ──────────────────────────────────────
check("no_market", (await runSettlementCheck("The Fed holds in December, I think.", fedOpen, NOW)).status, "no_market")
check("not_checked when venue reads are off", (await runSettlementCheck(ALIGNED, null, NOW)).status, "not_checked")
check("not_found when the venue answers 404 for every try", (await runSettlementCheck("YES on KXNOSUCHMARKET-26DEC-H0 resolves YES.", fixtureGetter({}), NOW)).status, "not_found")
check("unreachable when no venue answers", (await runSettlementCheck(ALIGNED, async () => null, NOW)).status, "unreachable")
const settled = fixtureGetter({ [`${KALSHI}/markets/KXNVDACEO-29JAN-JENS`]: FX.kalshi_market_settled })
check("market_not_open outranks every comparison", (await runSettlementCheck("YES on KXNVDACEO-29JAN-JENS. Resolves YES if Jensen Huang is named CEO.", settled, NOW)).status, "market_not_open")
const event = fixtureGetter({ [`${KALSHI}/events/KXFEDDECISION-26DEC`]: FX.kalshi_event })
const ev = await runSettlementCheck("YES on KXFEDDECISION-26DEC-C25: resolves YES on a 25bps cut on December 9, 2026.", fixtureGetter({ ...{ [`${KALSHI}/events/KXFEDDECISION-26DEC-C25`]: FX.kalshi_event } }), NOW)
check("a market id the venue lists only as an event still reads the event's rules", [ev.market?.level, ev.status], ["event", "aligned"])
void event
const poly = fixtureGetter({ [`${POLY}/events?slug=fed-decision-in-december&limit=1`]: FX.polymarket_event })
check("Polymarket event URL: settled event is market_not_open",
  (await runSettlementCheck("NO per https://polymarket.com/event/fed-decision-in-december: resolves on the December 10 decision.", poly, NOW)).status, "market_not_open")
check("a getter that throws is error, never a thrown audit",
  (await runSettlementCheck(ALIGNED, async () => { throw new Error("boom") }, NOW)).status, "error")

// ── a Polymarket question carries the figure its rules point to ("the price specified in the title") ──
const btcQ = [{ slug: "will-bitcoin-reach-95000-by-december-31-2026", question: "Will Bitcoin reach $95,000 by December 31, 2026?", closed: false, active: true,
  endDate: "2027-01-01T00:00:00Z", description: "This market will resolve to \"Yes\" if any Binance 1 minute candle for BTC/USDT has a final High price equal to or greater than the price specified in the title." }]
const btc = fixtureGetter({ [`${POLY}/markets?slug=will-bitcoin-reach-95000-by-december-31-2026&limit=1`]: btcQ })
const bq = await runSettlementCheck("YES per https://polymarket.com/market/will-bitcoin-reach-95000-by-december-31-2026: it resolves YES at $95,000 on December 31, 2026.", btc, NOW)
check("a threshold stated only in the market's question matches", [bq.status, bq.comparisons.map((c) => [c.check, c.result])], ["aligned", [["resolution_date", "match"], ["threshold", "match"]]])
check("the excerpt is the rule, not the question", bq.rule_excerpt?.startsWith("This market will resolve"), true)

// ── the production getter: non-JSON and a thrown fetch are fail-soft ──────
const g1 = buildVenueGetter((async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch)
check("non-JSON body is no record", await g1("https://x.example/a"), { status: 200, data: null })
const g2 = buildVenueGetter((async () => { throw new Error("net") }) as unknown as typeof fetch)
check("a thrown fetch is null (could not reach)", await g2("https://x.example/a"), null)

// ── NON-SCORING through the x402 adapter ───────────────────────────────────
const extraction = {
  agent_type: "trading", intended_action: "buy YES", audit_context: "prediction_market", market_type: "binary",
  resolution_engagement: { state: "present", value: "resolves YES if the Fed holds" },
  invalidation_condition: { state: "present", value: "jobs report above 250,000" },
  probability_basis: { state: "present", value: "Kalshi price" },
}
const model = async () => JSON.stringify(extraction)
const origFetch = globalThis.fetch
globalThis.fetch = (async (url: string) => {
  if (String(url).startsWith(`${KALSHI}/markets/KXFEDDECISION-26DEC-H0`)) return new Response(JSON.stringify(FX.kalshi_market_open), { status: 200 })
  return new Response("{}", { status: 404 })
}) as unknown as typeof fetch
const withCheck = await createEngineAdapter({ ANTHROPIC_API_KEY: "x" }, model).audit(WRONG)
const withoutCheck = await createEngineAdapter({ ANTHROPIC_API_KEY: "x", SETTLEMENT_CHECK: "off" }, model).audit(WRONG)
globalThis.fetch = origFetch
const core = (r: Record<string, unknown>) => ({ v: r.verdict, s: r.risk_score, f: r.flags, h: r.verdict_hash, i: r.intent_sha256, t: r.tally })
check("adapter: verdict, risk, flags, verdict_hash, intent_sha256, tally identical with and without the settlement check",
  core(withCheck as unknown as Record<string, unknown>), core(withoutCheck as unknown as Record<string, unknown>))
check("adapter: the checks lead the wire object, ahead of the verdict",
  Object.keys(withCheck).slice(0, 3), ["sources", "settlement_check", "verdict"])
check("adapter: a conflict rides beside the verdict, and the switch turns venue reads off",
  [(withCheck as { settlement_check?: { status: string } }).settlement_check?.status, (withoutCheck as { settlement_check?: { status: string } }).settlement_check?.status],
  ["conflict", "not_checked"])

console.log(ok ? "\nALL OK" : "\nFAILURES")
process.exit(ok ? 0 : 1)
