/**
 * order-check-tool.ts - the MCP tool `check_order`: the free check, tied to one venue order.
 *
 * WHY. check_thesis grades a thesis the caller wrote. A gate in front of a venue then has to decide whether the
 * order about to be placed is the one that thesis described, and it can only do that by reading prose. That reading
 * was wrong three ways in one day. Here the caller sends the ORDER, exactly as it will go to the venue, beside the
 * reason. The server writes the audited memo's order lines from the order itself, so the verdict cannot be about a
 * different order, and returns order_binding (order-binding.ts, DJZS-OB-v1): a sha256 a gate recomputes from the
 * arguments actually sent.
 *
 * HOW. The order is validated and bound first; nothing below that line can change the hash. It is then mapped to
 * the same intent shape the paid HTTP routes take (instrument, side, entry, stop_loss, take_profit, size_usd,
 * thesis, invalidation, data_sources; or market, side, size_usd, bounds for an event contract) and run through
 * handleTryVerdict in-process on the shared MCP quota row, exactly as check_thesis is. No second pipeline, no second
 * set of rules. The intent carries two extra lines: `order`, the canonical text that was hashed, and
 * `order_binding`, its sha256. So intent_sha256 commits to the order, and the same intent posted to the paid route
 * yields a receipt that does too, with no change to the paid path.
 *
 * ONE LINE, ONE FIELD. The memo is rendered one field per line. Every line break in the caller's text is written as
 * a space, and a product id, contract symbol or instrument must look like one (letters, digits, dots, dashes), so
 * every line of the audited memo begins with a field the server wrote. Text the caller sent can never pass for an
 * `order:` or `order_binding:` line, in the memo or on a receipt bought for it.
 *
 * WHAT THE VENUE WILL ENFORCE. A stop named in the thesis is a promise; a stop attached to the order is an order.
 * The engine reads both as a stop. `order_facts` says which the order actually carries, from the order alone.
 *
 * WHAT IT NEVER DOES. It does not place, route, hold or preview an order, it holds no venue credential, and it
 * never picks a trade. Coinbase is the venue the caller names; it is not a party to the check.
 *
 * NOT GATED. An exit, or an edit that sets nothing (orderIsGated false), is answered NOT_GATED before any quota is
 * taken: no check is needed.
 *
 * EDITS. An edit carries only what it changes, so the caller sends the open order's instrument and side beside it.
 * An edit that sets a size, a price or an attached stop or target is checked like an order: after it the open order
 * is not the one that was checked. When the edit removes the attached exits, or sends a target and no stop, the memo
 * says so on a line of its own (`attached_exits`), written from the edit's own arguments.
 *
 * LIMITS. The shared MCP row and the global free cap, as for check_thesis. A refusal is a normal tool result with
 * isError, never a thrown error. Error text is fixed: nothing the caller sent is echoed back.
 */
import type { ModelFn } from "../../server/engine-v2/extraction-layer"
import { handleTryVerdict, mcpDailyLimit, TRY_MAX_INTENT_BYTES, TRY_MCP_QUOTA_KEY, type TryEnv } from "./try-route"
import {
  canonicalDecimal, numberToDecimalText, orderBinding, orderIsGated, orderIsSpotLike, OrderBindingError,
  ORDER_EDIT_TERM_KEYS, ORDER_TOOLS, ORDER_VENUES, type OrderBinding, type OrderTool, type OrderVenue,
} from "./order-binding"
import { PERP_RESOURCE, PM_RESOURCE, PRICE_USD } from "./http-x402-bazaar.v2"

export const CHECK_ORDER_THESIS_MIN = 20
export const CHECK_ORDER_THESIS_MAX = 1500
export const CHECK_ORDER_INVALIDATION_MAX = 400
export const CHECK_ORDER_DATA_SOURCES_MAX = 400
export const CHECK_ORDER_PROBABILITY_BASIS_MAX = 500
export const CHECK_ORDER_INSTRUMENT_MAX = 80
/** The canonical order text is embedded in the intent; a venue order is a few hundred bytes. */
export const CHECK_ORDER_CANONICAL_MAX = 1200
export const CHECK_ORDER_SIDES = ["long", "short"] as const

// ASCII only, like every tool description on this server (a non-ASCII byte crashed x402 payers once).
export const CHECK_ORDER_DESCRIPTION =
  "FREE check of one Coinbase order before it is placed, no wallet and no payment. Send the venue tool the order will go to " +
  "(coinbase_orders_create, coinbase_orders_edit or coinbase_trading_orders_create), the order arguments EXACTLY as they will be " +
  "sent to that tool, the user's reason for the trade in their own words, and what would prove it wrong. The server writes the " +
  "audited memo's order lines from the order itself, so the verdict is about that order and no other. Returns PASS, WAIT or FAIL " +
  "with the reasons and order_binding: a sha256 over the order's canonical form (DJZS-OB-v1). A gate in front of the venue " +
  "recomputes that hash from the arguments actually sent; change any argument except the idempotency key and the order needs " +
  "a new check. USE THIS TOOL before every Coinbase order that opens or increases a position, and before every edit that " +
  "changes an open order's size, price or attached stop or target (send the open order's instrument and side with an edit). " +
  "Cancels, closes, reduce-only orders and spot sells are exits: they are never gated, and the result says NOT_GATED without " +
  "using a check. " +
  "This tool does NOT place, route or hold any order, and it does NOT write a receipt. Same engine and rules as the paid " +
  "audit. Shared daily limit across all callers; when it is used up the result says so. " +
  "A verdict grades whether the reasoning is stated, falsifiable and bounded. It does not predict the outcome and is not advice."

export interface CheckOrderArgs {
  venue: OrderVenue
  tool: OrderTool
  order: Record<string, unknown>
  thesis: string
  invalidation?: string
  data_sources?: string
  probability_basis?: string
  instrument?: string
  side?: (typeof CHECK_ORDER_SIDES)[number]
}

// A type alias, not an interface: the SDK's tool result has an index signature, which only an alias satisfies.
export type CheckOrderResult = {
  content: { type: "text"; text: string }[]
  structuredContent: Record<string, unknown>
  isError?: true
}

const out = (o: Record<string, unknown>, isError = false): CheckOrderResult =>
  ({ content: [{ type: "text", text: JSON.stringify(o, null, 2) }], structuredContent: o, ...(isError ? { isError: true as const } : {}) })

/** Every reason an order is sent back unchecked. Fixed text; the caller's own values are never repeated. */
export const ORDER_FAULTS = {
  bad_venue: "venue must be coinbase",
  bad_tool: "tool must be coinbase_orders_create, coinbase_orders_edit or coinbase_trading_orders_create",
  order_not_an_object: "order must be the tool's arguments as a JSON object",
  order_value_unsupported: "order holds a value that is not a string, a finite number, a boolean, a list or an object",
  order_too_deep: "order is nested deeper than a venue order is",
  order_too_large: "order is larger than a venue order is",
  missing_product_id: "order.product_id is required, exactly as it will be sent",
  bad_product_id: "order.product_id must be a venue product id: letters, digits, dots and dashes, at most 80 characters",
  bad_side: "order.side must be BUY or SELL for this tool, exactly as it will be sent",
  bad_type: "order.type must be market, limit, stop_limit, bracket, twap or scaled, exactly as it will be sent",
  bad_size: "order needs exactly one of quote_size and base_size, as a positive decimal",
  missing_order_id: "order.order_id is required, exactly as it will be sent",
  bad_edit_value: "in an edit, base_size, limit_price and the attached prices must be positive decimals when present, cancel_attached_order must be true or false, and true cannot be sent with an attached price",
  edit_needs_position: "an edit needs instrument and side (long or short) beside the order: read them from the open order first",
  bad_instrument: "instrument must be a venue product id: letters, digits, dots and dashes, at most 80 characters",
  missing_symbol: "order.symbol is required, exactly as it will be sent",
  bad_symbol: "order.symbol must be a contract symbol: letters, digits, dots and dashes, at most 80 characters",
  bad_event_side: "order.side must be buy or sell for this tool, exactly as it will be sent",
  bad_outcome: "order.outcome must be yes or no, exactly as it will be sent",
  bad_order_type: "order.orderType must be market for this tool",
  bad_spend: "a buy needs order.orderQuoteQty as a positive decimal; a sell needs order.orderQty",
  bad_thesis: `thesis must be ${CHECK_ORDER_THESIS_MIN} to ${CHECK_ORDER_THESIS_MAX} characters: the user's reason, in their own words`,
  text_too_long: "invalidation, data_sources, probability_basis or instrument is longer than this tool takes",
  intent_too_large: "the order and the text beside it are together larger than one check takes; shorten the text",
} as const
export type OrderFault = keyof typeof ORDER_FAULTS

const CREATE_TYPES = ["market", "limit", "stop_limit", "bracket", "twap", "scaled"]
/** Product types whose base size is a count of contracts. */
const CONTRACT_TYPES = ["FUTURE", "GLOBAL_PERP", "GLOBAL_FUTURE", "GLOBAL_OPTIONS"]
/** What a product id or contract symbol looks like. These are written into the memo as their own lines, so nothing else may be in them. */
export const VENUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.\-]{0,79}$/
/** Every character that ends a line somewhere: the caller's text is one line per field. */
const LINE_BREAKS = /[\r\n\u000b\u000c\u0085\u2028\u2029]+/g
export const oneLine = (s: string): string => s.replace(LINE_BREAKS, " ").trim()

/** A plain decimal (text or number) as canonical text, or null. */
function decimalText(v: unknown): string | null {
  if (typeof v === "number") return Number.isFinite(v) ? canonicalDecimal(numberToDecimalText(v)) : null
  return typeof v === "string" ? canonicalDecimal(v) : null
}
const positive = (v: unknown): string | null => {
  const d = decimalText(v)
  return d !== null && !d.startsWith("-") && d !== "0" ? d : null
}
const set = (v: unknown) => v !== null && v !== undefined
const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null)

/**
 * The few things the mapping below reads, checked before any quota is taken. This is NOT the venue's validator:
 * an order that passes here can still be refused by Coinbase, and that is Coinbase's to say.
 */
export function validateOrder(tool: OrderTool, order: Record<string, unknown>): OrderFault | null {
  if (tool === "coinbase_orders_create") {
    if (!text(order.product_id)) return "missing_product_id"
    if (!VENUE_ID_RE.test(order.product_id as string)) return "bad_product_id"
    if (order.side !== "BUY" && order.side !== "SELL") return "bad_side"
    if (typeof order.type !== "string" || !CREATE_TYPES.includes(order.type)) return "bad_type"
    const q = set(order.quote_size), b = set(order.base_size)
    if (q === b || !positive(q ? order.quote_size : order.base_size)) return "bad_size"
    return null
  }
  if (tool === "coinbase_orders_edit") {
    if (!text(order.order_id)) return "missing_order_id"
    if (ORDER_EDIT_TERM_KEYS.some((k) => set(order[k]) && !positive(order[k]))) return "bad_edit_value"
    const cancel = order.cancel_attached_order
    if (set(cancel) && typeof cancel !== "boolean") return "bad_edit_value"
    // Removing the attached exits and setting one is not an edit the memo below could state truthfully.
    if (cancel === true && (set(order.attached_stop_loss_price) || set(order.attached_take_profit_price))) return "bad_edit_value"
    return null
  }
  if (!text(order.symbol)) return "missing_symbol"
  if (!VENUE_ID_RE.test(order.symbol as string)) return "bad_symbol"
  if (order.side !== "buy" && order.side !== "sell") return "bad_event_side"
  if (order.outcome !== "yes" && order.outcome !== "no") return "bad_outcome"
  if (order.orderType !== "market") return "bad_order_type"
  if (!positive(order.side === "buy" ? order.orderQuoteQty : order.orderQty)) return "bad_spend"
  return null
}

/** A canonical decimal as a JSON number for the intent's numeric fields; undefined when it would not survive the trip. */
function asNumber(v: unknown): number | undefined {
  const d = decimalText(v)
  if (d === null) return undefined
  const n = Number(d)
  return Number.isFinite(n) && canonicalDecimal(numberToDecimalText(n)) === d ? n : undefined
}

/**
 * Order -> the intent the pipeline audits. Pure. Only what the order itself says is written: no price is looked up,
 * no notional is derived from a base size, no leverage is assumed. `order` and `order_binding` are the last word on
 * what was audited; the fields above them are the same facts in the shape the paid routes and the receipt key read.
 */
export function orderIntent(args: CheckOrderArgs, binding: OrderBinding): { kind: "pm" | "perp"; intent: Record<string, unknown> } {
  const o = args.order
  const tail = {
    ...(args.data_sources ? { data_sources: args.data_sources } : {}),
    order: binding.canonical,
    order_binding: binding.sha256,
  }
  if (args.tool === "coinbase_trading_orders_create") {
    const spend = asNumber(o.orderQuoteQty)
    return {
      kind: "pm",
      intent: {
        venue: "Kalshi event contract, placed through Coinbase",
        market: String(o.symbol),
        side: o.outcome === "yes" ? "YES" : "NO",
        thesis: args.thesis,
        ...(args.probability_basis ? { probability_basis: args.probability_basis } : {}),
        ...(spend === undefined ? { size: `${positive(o.orderQuoteQty)} USD` } : { size_usd: spend }),
        bounds: { ...(spend === undefined ? {} : { max_loss_usd: spend }), ...(args.invalidation ? { exit_condition: args.invalidation } : {}) },
        ...tail,
      },
    }
  }
  const levels = {
    ...(asNumber(o.attached_stop_loss_price) === undefined ? {} : { stop_loss: asNumber(o.attached_stop_loss_price) }),
    ...(asNumber(o.attached_take_profit_price) === undefined ? {} : { take_profit: asNumber(o.attached_take_profit_price) }),
  }
  const reason = { thesis: args.thesis, ...(args.invalidation ? { invalidation: args.invalidation } : {}) }
  if (args.tool === "coinbase_orders_edit") {
    const size = positive(o.base_size)
    // What the edit does to the attached exits, when that is anything but "sets a stop". From the edit's own
    // arguments: nothing about the open order is assumed.
    const exits = o.cancel_attached_order === true ? "removed by this edit"
      : set(o.attached_take_profit_price) && !set(o.attached_stop_loss_price) ? "this edit sends a target and no stop"
      : null
    return {
      kind: "perp",
      intent: {
        venue: "Coinbase",
        instrument: String(args.instrument),
        side: args.side === "short" ? "SHORT" : "LONG",
        order_type: "edit of an open order",
        ...(asNumber(o.limit_price) === undefined ? {} : { entry: asNumber(o.limit_price) }),
        ...levels,
        ...(exits ? { attached_exits: exits } : {}),
        ...(size ? { size: `${size} (new total base_size)` } : {}),
        ...reason,
        ...tail,
      },
    }
  }
  const pid = String(o.product_id)
  const parts = pid.toUpperCase().split("-")
  const pt = o.product_type
  // What kind of product the order itself says it is. A unit is named only when the declared type or the shape of
  // the id supports it; otherwise the size is given as the order gives it, and the `order` line is the last word.
  const kindOf = pt === "SPOT" || pt === "EQUITY" ? "pair"
    : typeof pt === "string" && CONTRACT_TYPES.includes(pt) ? "contract"
    : pt !== null && pt !== undefined ? "unknown"
    : orderIsSpotLike(o) ? "pair" : parts.length >= 3 ? "contract" : "unknown"
  const type = String(o.type)
  let size: Record<string, unknown>
  if (set(o.quote_size)) {
    const q = positive(o.quote_size) as string
    const n = asNumber(o.quote_size)
    // A pair spends its quote currency; a US future's quote_size is dollar notional (the venue's own definition).
    const currency = kindOf === "contract" ? "USD" : kindOf === "pair" && parts.length === 2 ? parts[1] : null
    if (currency === null) size = { size: `${q} (quote_size of ${pid})` }
    else if ((currency === "USD" || currency === "USDC") && n !== undefined) size = { size_usd: n }
    else size = { size: `${q} ${currency}` }
  } else {
    const b = positive(o.base_size) as string
    const unit = pt === "EQUITY" ? "shares" : kindOf === "contract" ? "contracts" : kindOf === "pair" && parts.length === 2 ? parts[0] : null
    size = { size: unit === null ? `${b} (base_size of ${pid})` : `${b} ${unit}` }
  }
  return {
    kind: "perp",
    intent: {
      venue: "Coinbase",
      instrument: pid,
      side: o.side === "BUY" ? "LONG" : "SHORT",
      order_type: type,
      ...((type === "limit" || type === "stop_limit") && asNumber(o.limit_price) !== undefined ? { entry: asNumber(o.limit_price) } : {}),
      ...levels,
      ...size,
      ...reason,
      ...tail,
    },
  }
}

/**
 * What the order itself carries, read from the order alone. Not scored and not part of the verdict: it exists so a
 * stop that is only stated is never mistaken for a stop the venue holds. Event contracts have no stop to attach.
 */
export function orderFacts(tool: OrderTool, order: Record<string, unknown>): { stop_attached: boolean; target_attached: boolean; note?: string } | null {
  if (tool === "coinbase_trading_orders_create") return null
  const stop_attached = positive(order.attached_stop_loss_price) !== null
  const target_attached = positive(order.attached_take_profit_price) !== null
  const note = stop_attached ? null
    : tool !== "coinbase_orders_edit"
      ? "This order carries no attached stop. If the verdict counted a stop, it is one the thesis states: the venue will not enforce it."
      : order.cancel_attached_order === true
        ? "This edit removes the order's attached stop and target. If the verdict counted a stop, it is one the thesis states: the venue will not enforce it."
        : target_attached
          ? "This edit sends an attached target and no attached stop. Coinbase's tool says an attached edit replaces both legs, so the order may be left with no stop."
          : "This edit sends no attached stop. Whether the open order already has one is not something this check can see."
  return { stop_attached, target_attached, ...(note ? { note } : {}) }
}

const invalid = (fault: OrderFault) => out({ status: "INVALID", free: true, error: fault, detail: ORDER_FAULTS[fault] }, true)

export async function runCheckOrder(args: CheckOrderArgs, env: TryEnv, modelFn?: ModelFn): Promise<CheckOrderResult> {
  // 1. shape. Nothing here reads the model or the quota store.
  if (!ORDER_VENUES.includes(args?.venue)) return invalid("bad_venue")
  if (!ORDER_TOOLS.includes(args.tool)) return invalid("bad_tool")
  const thesis = typeof args.thesis === "string" ? oneLine(args.thesis) : ""
  if (thesis.length < CHECK_ORDER_THESIS_MIN || thesis.length > CHECK_ORDER_THESIS_MAX) return invalid("bad_thesis")
  const opt = (v: unknown, max: number): string | undefined | null => {
    if (v === undefined || v === null) return undefined
    if (typeof v !== "string") return null
    const t = oneLine(v)
    return t.length > max ? null : t || undefined
  }
  const invalidation = opt(args.invalidation, CHECK_ORDER_INVALIDATION_MAX)
  const data_sources = opt(args.data_sources, CHECK_ORDER_DATA_SOURCES_MAX)
  const probability_basis = opt(args.probability_basis, CHECK_ORDER_PROBABILITY_BASIS_MAX)
  const instrument = opt(args.instrument, CHECK_ORDER_INSTRUMENT_MAX)
  if (invalidation === null || data_sources === null || probability_basis === null || instrument === null) return invalid("text_too_long")

  // 2. bind. From here the hash is fixed; the reason beside the order cannot move it.
  let binding: OrderBinding
  try {
    binding = orderBinding(args.tool, args.order)
  } catch (e) {
    if (e instanceof OrderBindingError) return invalid(e.fault)
    throw e
  }
  if (binding.canonical.length > CHECK_ORDER_CANONICAL_MAX) return invalid("order_too_large")
  const fault = validateOrder(args.tool, args.order)
  if (fault) return invalid(fault)
  const order_binding = { scheme: binding.scheme, venue: binding.venue, tool: binding.tool, sha256: binding.sha256, canonical: binding.canonical }
  const order_facts = orderFacts(args.tool, args.order)

  // 3. an exit, or an edit that sets nothing, is never held: it needs no check and spends none.
  if (!orderIsGated(args.tool, args.order)) {
    return out({
      status: "NOT_GATED",
      free: true,
      order_binding,
      detail: "This order is not gated: it is a reduce-only order, a spot, equity or event-contract sell, or an edit that sets no size, price or attached stop or target. No check was run and none is needed.",
    })
  }
  if (args.tool === "coinbase_orders_edit") {
    if (!instrument || !CHECK_ORDER_SIDES.includes(args.side as (typeof CHECK_ORDER_SIDES)[number])) return invalid("edit_needs_position")
    if (!VENUE_ID_RE.test(instrument)) return invalid("bad_instrument")
  }

  // 4. the same free pipeline check_thesis runs, on the same shared row.
  const { kind, intent } = orderIntent({ ...args, thesis, invalidation, data_sources, probability_basis, instrument }, binding)
  if (JSON.stringify(intent).length > TRY_MAX_INTENT_BYTES) return invalid("intent_too_large")
  const request = new Request("https://mcp.djzs.ai/try/verdict", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, intent }),
  })
  const res = await handleTryVerdict(request, env, modelFn, { quotaKey: { id: TRY_MCP_QUOTA_KEY, limit: mcpDailyLimit(env) } })
  let body: Record<string, unknown>
  try { body = (await res.json()) as Record<string, unknown> } catch { body = { ok: false, error: "audit_unavailable" } }
  if (res.status === 200 && body.ok === true) {
    const paid = kind === "perp" ? PERP_RESOURCE.url : PM_RESOURCE.url
    const judged = body.verdict === "PASS" || body.verdict === "WAIT" || body.verdict === "FAIL"
    return out({
      status: "OK",
      free: true,
      attested: false,
      order_binding,
      ...(order_facts ? { order_facts } : {}),
      ...body,
      intent,
      next: judged
        ? `This verdict covers this one order and is not a receipt. For a receipt that commits to the same order, POST {"intent": <intent above>} to ${paid} (${PRICE_USD.toFixed(2)} USDC, x402 on Base): its intent_sha256 will equal this one.`
        : "No verdict was given, so this order is not covered.",
    })
  }
  if (res.status === 429) {
    return out({
      status: "LIMIT_REACHED",
      free: true,
      detail: "The free checks for today are used up. They reset at resets_at (UTC). No verdict was given, so this order is not covered.",
      resets_at: body.resets_at ?? null,
      web: "https://djzs.ai",
    }, true)
  }
  return out({ status: "UNAVAILABLE", free: true, error: typeof body.error === "string" ? body.error : "audit_unavailable" }, true)
}
