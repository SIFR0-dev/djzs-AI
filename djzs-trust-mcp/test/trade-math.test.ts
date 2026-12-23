/**
 * trade-math.ts: the unscored numbers beside a free perp verdict. Offline, no model, no network.
 * The route-level half (nothing scored or hashed moves, bad brackets refused before a slot) is in try-route.test.mjs.
 *
 * Run: npx tsx test/trade-math.test.ts
 */
import { TRY_BRACKET_INPUT, readPerpVenue, tradeMath, type PerpVenueFacts, type TryBracket } from "../src/trade-math"

let ok = true
function check(name: string, pass: boolean, detail: unknown = ""): void {
  if (!pass) ok = false
  console.log(`${pass ? "  ok  " : "  FAIL"} ${name}${pass || detail === "" ? "" : ` :: ${JSON.stringify(detail)}`}`)
}
const near = (a: unknown, b: number, tol: number) => typeof a === "number" && Math.abs(a - b) <= tol

const BTC: PerpVenueFacts = { market: "BTC", mark: 50_000, max_leverage: 40, read_at: "2026-12-23T00:00:00.000Z" }
const SHORT: TryBracket = { side: "short", entry: 48_500, stop: 50_435, target: 47_478 }
const LONG: TryBracket = { side: "long", entry: 100, stop: 90, target: 120, leverage: 40, margin_mode: "isolated" }

{
  const m = tradeMath(SHORT, null)
  check("proving case: levels ok, R 0.5281, break-even 65.44% without fees", m.levels.status === "ok" && near(m.breakeven.r, 0.5281, 1e-4) && near(m.breakeven.pstar_pct, 65.44, 0.01) && m.breakeven.fees_included === false, m)
  const f = tradeMath({ ...SHORT, taker_fee_bps: 4.5 }, null)
  check("proving case at 4.5 bps: break-even 66.92%", near(f.breakeven.pstar_pct, 66.92, 0.01) && f.breakeven.fees_included === true, f.breakeven)
}
{
  const m = tradeMath({ ...SHORT, stop: 47_478, target: 50_435, leverage: 10, margin_mode: "isolated" }, BTC)
  check("an inverted short is invalid, with the order it needs", m.levels.status === "invalid" && m.levels.reason === "a short needs target < entry < stop" && m.breakeven.status === "invalid", m)
  check("an inverted bracket makes no claim about its stop and liquidation", m.liquidation.stop_beyond_liquidation === null)
  check("an inverted long is invalid too", tradeMath({ ...LONG, stop: 120, target: 90 }, BTC).levels.reason === "a long needs stop < entry < target")
}
{
  // Independent check: at the liquidation price, equity equals the maintenance margin on the notional there.
  let worst = 0
  for (const side of ["long", "short"] as const) for (const max of [3, 10, 25, 40]) for (const lev of [2, 3, 5, 10, 25, 40]) {
    if (lev > max) continue
    const L = tradeMath({ ...LONG, side, entry: 100, leverage: lev }, { ...BTC, max_leverage: max }).liquidation
    const p = L.price as number, s = side === "long" ? 1 : -1
    worst = Math.max(worst, Math.abs(100 / lev + s * (p - 100) - p / (2 * max)))
  }
  check("equity equals maintenance at every computed liquidation price", worst < 1e-4, worst)
  const s = tradeMath({ ...SHORT, leverage: 40, margin_mode: "isolated" }, BTC).liquidation
  check("a 40x BTC short is liquidated about 1.23% away, not 2.5%", near(s.distance_pct, 1.23, 0.01), s)
  check("a 40x long with a stop 10% away: the stop is beyond liquidation", tradeMath(LONG, BTC).liquidation.stop_beyond_liquidation === true)
  check("the same stop at 5x is reached first", tradeMath({ ...LONG, leverage: 5 }, BTC).liquidation.stop_beyond_liquidation === false)
  const one = tradeMath({ ...LONG, leverage: 1 }, BTC).liquidation
  check("a 1x long has no liquidation price above zero", one.status === "computed" && one.price === null && one.stop_beyond_liquidation === false, one)
}
{
  const status = (b: TryBracket, v: PerpVenueFacts | null) => tradeMath(b, v).liquidation.status
  check("cross margin: cannot tell", status({ ...LONG, margin_mode: "cross" }, BTC) === "cannot_tell")
  check("no margin mode, no leverage, or no venue maximum: not computed", status({ ...LONG, margin_mode: undefined }, BTC) === "not_computed" && status({ ...LONG, leverage: undefined }, BTC) === "not_computed" && status(LONG, null) === "not_computed" && status(LONG, { ...BTC, max_leverage: null }) === "not_computed")
  check("leverage over the venue's maximum: not offered", status({ ...LONG, leverage: 50 }, BTC) === "not_offered")
}
{
  const m = tradeMath({ ...LONG, position: "open", stop: 105 }, BTC)
  check("an open long with a trailing stop past entry is ok", m.levels.status === "ok" && m.breakeven.status === "not_applicable" && m.liquidation.status === "cannot_tell" && m.entry_vs_mark.status === "not_applicable", m)
  check("an open long with its stop above its target is not", tradeMath({ ...LONG, position: "open", stop: 125 }, BTC).levels.status === "invalid")
}
{
  const m = tradeMath(SHORT, BTC).entry_vs_mark
  check("the entry gap is measured against the live mark, with its time", m.entry_gap_pct === -3 && m.read_at === BTC.read_at, m)
  check("no mark is said, not guessed", tradeMath(SHORT, null).entry_vs_mark.status === "not_read")
}
{
  const bad = [{ ...SHORT, entry: 0 }, { ...SHORT, side: "flat" }, { ...SHORT, entry: "48500" }, { ...SHORT, extra: 1 }, { side: "long" }, null, []]
  check("bad brackets are refused", bad.every((b) => !TRY_BRACKET_INPUT.safeParse(b).success))
}

readPerpVenue("https://app.hyperliquid.xyz/trade/BTC", async () => { throw new Error("down") })
  .then((v) => check("a venue read that throws is null", v === null), () => check("a venue read that throws is null", false))
  .then(() => {
    console.log(ok ? "\nALL OK" : "\nFAILURES")
    process.exit(ok ? 0 : 1)
  })
