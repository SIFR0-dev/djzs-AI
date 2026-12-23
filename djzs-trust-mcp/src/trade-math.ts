/**
 * trade-math.ts: level order, break-even, liquidation distance and entry gap for a perp bracket on the free check.
 *
 * WHY. The perp ruleset scores the reasoning, not the numbers: an inverted bracket, a stop past liquidation and a
 * stale entry all PASS with the same verdict_hash. This block says so beside the verdict.
 *
 * NOT SCORED (DJ's ruling, 2026-12-22). It is computed from the numbers sent in `bracket`, which are not part of the
 * intent: they are not extracted, not signed, not hashed, and not compared with the thesis text. The verdict,
 * risk_score and verdict_hash are the same with or without it.
 *
 * IT DECLINES RATHER THAN GUESSES. Liquidation is worked out only for a NEW position on ISOLATED margin with a stated
 * leverage and the venue's own maximum leverage. Cross margin depends on the whole account, and an open position's
 * margin may have changed, so both answer `cannot_tell`.
 */
import { z } from "zod"
import { PERP_BRACKET_INPUT, breakevenMechanics } from "./verify-perp-trade"
import { lookupMarket, type Getter } from "./try-market-lookup"

export const TRY_BRACKET_INPUT = PERP_BRACKET_INPUT.extend({
  taker_fee_bps: PERP_BRACKET_INPUT.shape.taker_fee_bps.optional()
    .describe("The venue's taker fee in basis points, charged on entry and on exit. Omitted: fees are left out of the break-even, and fees_included says so"),
  leverage: z.number().min(1).max(1000).optional()
    .describe("Leverage as a multiple (10 = 10x). Needed for a liquidation price"),
  margin_mode: z.enum(["isolated", "cross"]).optional()
    .describe("Margin mode. Only isolated has a liquidation price that one trade decides"),
  position: z.enum(["new", "open"]).optional()
    .describe("new (default) for a trade not placed yet. open for one already on, where a trailing stop may sit past the entry"),
}).strict()
export type TryBracket = z.infer<typeof TRY_BRACKET_INPUT>

export interface PerpVenueFacts { market: string; mark: number | null; max_leverage: number | null; read_at: string }

export interface TradeMath {
  scored: false
  basis: string
  position: "new" | "open"
  levels: { status: "ok" | "invalid"; reason: string | null }
  breakeven: Record<string, unknown>
  liquidation: Record<string, unknown>
  entry_vs_mark: Record<string, unknown>
}

const BASIS = "From the numbers in bracket. Not scored, not compared with the thesis text, and not in the verdict or verdict_hash."
const LIQUIDATION_RULE =
  "Hyperliquid isolated margin, first margin tier: maintenance is half the initial margin at the coin's maximum leverage. " +
  "Fees, funding and margin added later are left out, and a large position can sit in a tier that liquidates sooner."

/** Eight significant digits: past any venue's tick, short of float noise. */
const price = (x: number) => Number(x.toPrecision(8))
const pct = (x: number) => Math.round(x * 10_000) / 100

function levels(b: TryBracket): TradeMath["levels"] {
  const long = b.side === "long"
  if (b.position === "open") {
    // A trailing stop can pass the entry and a target can be moved behind it. Only the stop and target order still binds.
    const ok = long ? b.stop < b.target : b.target < b.stop
    return ok ? { status: "ok", reason: null } : { status: "invalid", reason: long ? "an open long needs stop < target" : "an open short needs target < stop" }
  }
  const ok = long ? b.stop < b.entry && b.entry < b.target : b.target < b.entry && b.entry < b.stop
  return ok ? { status: "ok", reason: null } : { status: "invalid", reason: long ? "a long needs stop < entry < target" : "a short needs target < entry < stop" }
}

function liquidation(b: TryBracket, levelsOk: boolean, venue: PerpVenueFacts | null): Record<string, unknown> {
  if (b.position === "open") return { status: "cannot_tell", reason: "margin on an open position may have changed since entry; use the venue's own liquidation price" }
  if (b.margin_mode === "cross") return { status: "cannot_tell", reason: "cross margin depends on the whole account, not on this trade alone" }
  if (b.margin_mode === undefined) return { status: "not_computed", reason: "margin_mode not given" }
  if (b.leverage === undefined) return { status: "not_computed", reason: "leverage not given" }
  const max = venue?.max_leverage ?? null
  if (!venue || max === null || max <= 0) return { status: "not_computed", reason: "the coin's maximum leverage was not read; send its app.hyperliquid.xyz/trade/<COIN> link as market_url" }
  if (b.leverage > max) return { status: "not_offered", reason: `the venue offers at most ${max}x on this market`, max_leverage: max }
  // Hyperliquid's formula with margin = entry / leverage and maintenance rate l:
  // liq = entry - side * entry * (1/leverage - l) / (1 - l * side)
  const side = b.side === "long" ? 1 : -1
  const l = 1 / (2 * max)
  const liq = b.entry - (side * b.entry * (1 / b.leverage - l)) / (1 - l * side)
  const common = { max_leverage: max, maintenance_margin_pct: pct(l), rule: LIQUIDATION_RULE }
  // A 1x long is liquidated only at zero.
  if (liq <= b.entry * 1e-9) return { status: "computed", price: null, distance_pct: null, stop_beyond_liquidation: levelsOk ? false : null, ...common }
  return {
    status: "computed",
    price: price(liq),
    distance_pct: pct(Math.abs(liq - b.entry) / b.entry),
    // The position is gone before the stop is reached, so the stop does not cap the loss.
    stop_beyond_liquidation: levelsOk ? (side === 1 ? b.stop <= liq : b.stop >= liq) : null,
    ...common,
  }
}

function entryVsMark(b: TryBracket, venue: PerpVenueFacts | null): Record<string, unknown> {
  if (b.position === "open") return { status: "not_applicable", reason: "the entry of an open position is in the past" }
  if (!venue || venue.mark === null || venue.mark <= 0) return { status: "not_read", reason: "no live mark price was read; send the coin's app.hyperliquid.xyz/trade/<COIN> link as market_url" }
  return { status: "read", market: venue.market, mark: venue.mark, entry_gap_pct: pct(b.entry / venue.mark - 1), read_at: venue.read_at }
}

/** Pure: same bracket and venue facts, same block. */
export function tradeMath(b: TryBracket, venue: PerpVenueFacts | null): TradeMath {
  const position = b.position ?? "new"
  const lv = levels(b)
  const { leverage: _l, margin_mode: _m, position: _p, ...rest } = b
  return {
    scored: false,
    basis: BASIS,
    position,
    levels: lv,
    breakeven: position === "open"
      ? { status: "not_applicable", scored: false, reason: "break-even is for a trade not placed yet" }
      : { ...breakevenMechanics({ ...rest, taker_fee_bps: b.taker_fee_bps ?? 0 }), fees_included: b.taker_fee_bps !== undefined },
    liquidation: liquidation(b, lv.status === "ok", venue),
    entry_vs_mark: entryVsMark(b, venue),
  }
}

/** The coin's mark and maximum leverage from a Hyperliquid link. Never throws: anything unread is null. */
export async function readPerpVenue(url: string, get?: Getter): Promise<PerpVenueFacts | null> {
  try {
    const { market } = await lookupMarket(url, get)
    if (!market?.perp) return null
    return { market: market.id, mark: market.perp.mark, max_leverage: market.perp.max_leverage, read_at: market.perp.read_at }
  } catch {
    return null
  }
}
