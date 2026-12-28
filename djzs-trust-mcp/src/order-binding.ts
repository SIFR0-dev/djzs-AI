/**
 * order-binding.ts - DJZS-OB-v1: one hash for one venue order.
 *
 * WHY. A verdict is about a thesis. A gate in front of a venue needs more: that the order about to be placed is the
 * order the verdict was given for. Matching the two by reading the memo's prose ("Size: 1 USD") is guesswork: it took
 * three corrections in one day (a bare number read as the size, two labelled sizes, a dollar size covering an asset
 * size). This file replaces the reading with arithmetic. The order's own arguments are put in one canonical form and
 * hashed. The check commits to that hash; whoever places the order recomputes it from the arguments actually sent.
 * Equal hashes, same order. Nothing is inferred.
 *
 * THE RULE, in full (a second implementation must reproduce it exactly; the gate hook does, in plain JavaScript,
 * and skills/djzs-audit-gate/hooks/order-binding.vectors.json holds both to the same answers):
 *
 *   1. `tool` is the venue tool the order goes to, by its bare name. `order` is that tool's arguments object.
 *   2. Top-level keys that are idempotency keys (ORDER_IGNORED_KEYS) are dropped: they differ on every send.
 *   3. A key whose value is null or undefined is dropped at any depth: null and absent are the same order. Inside
 *      an array a null keeps its place and is written as null.
 *   4. A value under a top-level key in ORDER_DECIMAL_KEYS that is a plain decimal (a finite number, or a string of
 *      digits with an optional minus sign and fraction) is written as one canonical decimal string: no leading zeros,
 *      no trailing fraction zeros, no "-0". So 100, "100" and "100.00" are one value. A string there that is not a
 *      plain decimal ("1e3", " 100") stays exactly as it was given.
 *   5. Every other value is exact: strings byte for byte (no trimming, no case folding), booleans, finite numbers,
 *      and nested arrays and objects by the same rules. `false` is not the same as absent.
 *   6. Keys are sorted by code unit at every depth and the whole is written as compact JSON:
 *      {"order":{...},"scheme":"DJZS-OB-v1","tool":"<tool>","venue":"coinbase"}
 *   7. The binding is sha256 over the UTF-8 bytes of that text, as 0x-prefixed lowercase hex.
 *
 * WHAT IT IS NOT. It does not validate the order for the venue, and it says nothing about the thesis. Two orders that
 * differ in any argument but the idempotency key are different orders, by design: a changed price, size, stop,
 * target, type or portfolio needs its own check.
 *
 * WHICH ORDERS A GATE HOLDS (orderIsGated). An order that opens or increases exposure, and an edit that changes any
 * term of an open order: its size, its price, or its attached stop and target. An edit is held whichever way it
 * moves, because the order being edited is not in the arguments: a size raised, a stop moved away and a stop removed
 * each leave an order that was never checked, and from the arguments alone none can be told from its opposite. A
 * cancel, a close, a reduce-only order, a spot or equity sell and an event-contract sell are never held: a gate must
 * not stand between a trader and an exit.
 */
import { sha256Hex } from "../../server/engine-v2/hash"

export const ORDER_BINDING_SCHEME = "DJZS-OB-v1" as const
export const ORDER_VENUES = ["coinbase"] as const
export type OrderVenue = (typeof ORDER_VENUES)[number]
export const ORDER_TOOLS = ["coinbase_orders_create", "coinbase_orders_edit", "coinbase_trading_orders_create"] as const
export type OrderTool = (typeof ORDER_TOOLS)[number]

/** Unique per send, so outside the binding. Top level only. */
export const ORDER_IGNORED_KEYS: readonly string[] = ["client_order_id", "clientOrderId"]
/** The venue's decimal fields. Top level only. */
export const ORDER_DECIMAL_KEYS: readonly string[] = [
  "quote_size", "base_size", "limit_price", "stop_price", "attached_stop_loss_price", "attached_take_profit_price",
  "min_price", "max_price", "allocated_margin", "orderQty", "orderQuoteQty",
]
/** The terms of an open order that an edit can set. Top level only. An edit that sets one is held. */
export const ORDER_EDIT_TERM_KEYS: readonly string[] = ["base_size", "limit_price", "attached_stop_loss_price", "attached_take_profit_price"]
/** A spot pair id: BASE-QUOTE with a quote currency Coinbase lists spot pairs in. Futures ids have three parts. */
export const SPOT_PAIR_RE = /^[A-Z0-9]+-(USD|USDC|USDT|EUR|GBP|BTC|ETH)$/
/** Deeper nesting than any venue order has. Past it the order is refused rather than hashed in part. */
export const ORDER_MAX_DEPTH = 6

export type OrderBindingFault = "order_not_an_object" | "order_value_unsupported" | "order_too_deep"
export class OrderBindingError extends Error {
  readonly fault: OrderBindingFault
  constructor(fault: OrderBindingFault) {
    super(fault)
    this.name = "OrderBindingError"
    this.fault = fault
  }
}

const PLAIN_DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/
const EXPONENT = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i

/** "0100.50" -> "100.5"; "-0.0" -> "0". null when the text is not a plain decimal. */
export function canonicalDecimal(text: string): string | null {
  const m = PLAIN_DECIMAL.exec(text)
  if (!m) return null
  const int = m[2].replace(/^0+(?=\d)/, "")
  const frac = (m[3] ?? "").replace(/0+$/, "")
  const body = frac ? `${int}.${frac}` : int
  return body === "0" ? "0" : `${m[1]}${body}`
}

/** A finite number as plain decimal text. String(n) is the shortest text that reads back as n; an exponent is expanded. */
export function numberToDecimalText(n: number): string {
  const s = String(n)
  const m = EXPONENT.exec(s)
  if (!m) return s
  const digits = m[2] + (m[3] ?? "")
  const point = m[2].length + Number(m[4])
  if (point <= 0) return `${m[1]}0.${"0".repeat(-point)}${digits}`
  if (point >= digits.length) return `${m[1]}${digits}${"0".repeat(point - digits.length)}`
  return `${m[1]}${digits.slice(0, point)}.${digits.slice(point)}`
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Canonical JSON text of one value. Built as text, never as an intermediate object, so a "__proto__" key is just a key. */
function canon(v: unknown, depth: number, decimal: boolean): string {
  if (depth > ORDER_MAX_DEPTH) throw new OrderBindingError("order_too_deep")
  if (typeof v === "string") {
    const d = decimal ? canonicalDecimal(v) : null
    return JSON.stringify(d ?? v)
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new OrderBindingError("order_value_unsupported")
    if (decimal) {
      const d = canonicalDecimal(numberToDecimalText(v))
      if (d !== null) return JSON.stringify(d)
    }
    return JSON.stringify(v)
  }
  if (typeof v === "boolean") return v ? "true" : "false"
  if (Array.isArray(v)) return `[${v.map((x) => (x === null || x === undefined ? "null" : canon(x, depth + 1, false))).join(",")}]`
  if (isPlainObject(v)) {
    const keys = Object.keys(v).filter((k) => v[k] !== null && v[k] !== undefined).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(v[k], depth + 1, false)}`).join(",")}}`
  }
  throw new OrderBindingError("order_value_unsupported")
}

/** Rule steps 2 to 6: the canonical text the binding is the sha256 of. */
export function canonicalOrder(tool: OrderTool, order: unknown): string {
  if (!isPlainObject(order)) throw new OrderBindingError("order_not_an_object")
  const keys = Object.keys(order)
    .filter((k) => !ORDER_IGNORED_KEYS.includes(k) && order[k] !== null && order[k] !== undefined)
    .sort()
  const body = keys.map((k) => `${JSON.stringify(k)}:${canon(order[k], 1, ORDER_DECIMAL_KEYS.includes(k))}`).join(",")
  return `{"order":{${body}},"scheme":${JSON.stringify(ORDER_BINDING_SCHEME)},"tool":${JSON.stringify(tool)},"venue":"coinbase"}`
}

export interface OrderBinding {
  scheme: typeof ORDER_BINDING_SCHEME
  venue: OrderVenue
  tool: OrderTool
  /** sha256 over the UTF-8 bytes of `canonical`, 0x-prefixed. */
  sha256: string
  /** The exact text that was hashed, so anyone can recompute the hash. */
  canonical: string
}

export function orderBinding(tool: OrderTool, order: unknown): OrderBinding {
  const canonical = canonicalOrder(tool, order)
  return { scheme: ORDER_BINDING_SCHEME, venue: "coinbase", tool, sha256: sha256Hex(canonical), canonical }
}

/** A spot pair or an equity: an account that holds the asset and cannot be short it, so a sell is an exit. */
export function orderIsSpotLike(order: Record<string, unknown>): boolean {
  const type = order.product_type
  if (type === "SPOT" || type === "EQUITY") return true
  if (type !== null && type !== undefined) return false
  return SPOT_PAIR_RE.test(String(order.product_id ?? "").toUpperCase())
}

/**
 * Does a gate hold this order until a check covers it? Only values exactly as the venue takes them count as an
 * exit ("SELL", "sell", true): anything else is held. An edit is held when it sets any term of the open order, or
 * says anything but `false` about removing the attached exits; an edit that sets none changes nothing.
 */
export function orderIsGated(tool: OrderTool, order: Record<string, unknown>): boolean {
  if (tool === "coinbase_orders_create") {
    if (order.reduce_only === true) return false
    if (order.side === "SELL" && orderIsSpotLike(order)) return false
    return true
  }
  if (tool === "coinbase_orders_edit") {
    const set = (k: string) => order[k] !== null && order[k] !== undefined
    return ORDER_EDIT_TERM_KEYS.some(set) || (set("cancel_attached_order") && order.cancel_attached_order !== false)
  }
  return order.side !== "sell"
}
