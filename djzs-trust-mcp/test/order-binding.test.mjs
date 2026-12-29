/**
 * DJZS-OB-v1, the order binding: the server's implementation against the shared vectors. Offline, pure.
 *
 * The vectors file sits beside the gate hook (skills/djzs-audit-gate/hooks/order-binding.vectors.json) because
 * the hook is the second implementation and reads the same file in its own test. Two implementations, one file:
 * if either drifts, its test fails, and until it is fixed a live verdict cannot unlock an order (the hook refuses
 * a record whose server hash differs from its own).
 *
 * Pins:
 *   - every vector's canonical text, hash and held-or-not answer (the answers are written by hand in
 *     harness/order-binding-vectors.ts, and the file on disk is exactly what those cases produce);
 *   - every `equal` group is one order, every `different` pair is two, every `refused` order is refused by name;
 *   - the hash is sha256 over the UTF-8 bytes of the canonical text, checked against node:crypto;
 *   - values JSON cannot carry (NaN, Infinity, a Date, a function, a class instance) are refused, never hashed;
 *   - the input object is not changed;
 *   - an edit that sets a size, a price or an attached stop or target is held, whichever way it moves;
 *   - the gate hook's own implementation gives the same text, hash and held-or-not answer on 4,000 generated orders.
 *
 * Run: npx tsx test/order-binding.test.mjs
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  canonicalDecimal, canonicalOrder, numberToDecimalText, orderBinding, orderIsGated, orderIsSpotLike, OrderBindingError,
  ORDER_BINDING_SCHEME, ORDER_DECIMAL_KEYS, ORDER_EDIT_TERM_KEYS, ORDER_IGNORED_KEYS, ORDER_TOOLS, ORDER_VENUES,
} from "../src/order-binding.ts"
import { buildVectors, VECTORS_PATH } from "../harness/order-binding-vectors.ts"
import * as hook from "../../skills/djzs-audit-gate/hooks/djzs-gate-hook.mjs"

let pass = 0
const failures = []
function check(n, label, ok, detail) {
  if (ok) { pass++; console.log(`  ok  ${n} ${label}`) }
  else { failures.push(`${n} ${label}${detail ? ` :: ${detail}` : ""}`); console.log(`  FAIL ${n} ${label}${detail ? ` :: ${detail}` : ""}`) }
}

const V = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../skills/djzs-audit-gate/hooks/order-binding.vectors.json"), "utf8"))
const nodeSha = (s) => "0x" + createHash("sha256").update(s, "utf8").digest("hex")
const fault = (fn) => { try { fn(); return null } catch (e) { return e instanceof OrderBindingError ? e.fault : `threw ${e?.name}` } }

check(1, "the vectors are for this scheme", V.scheme === ORDER_BINDING_SCHEME && ORDER_BINDING_SCHEME === "DJZS-OB-v1")
check(2, "there are vectors to hold to, on both sides of the held-or-not line for every tool",
  V.vectors.length >= 30 && V.equal.length >= 5 && V.different.length >= 15 && V.refused.length >= 4
  && ORDER_TOOLS.every((t) => V.vectors.some((v) => v.tool === t && v.gated === true) && V.vectors.some((v) => v.tool === t && v.gated === false)))
check("2a", "the vectors file on disk is exactly what the hand-written cases produce", readFileSync(VECTORS_PATH, "utf8") === buildVectors())

{
  const bad = []
  for (const v of V.vectors) {
    const b = orderBinding(v.tool, v.order)
    if (b.canonical !== v.canonical) bad.push(`${v.name}: canonical ${b.canonical}`)
    else if (b.sha256 !== v.sha256) bad.push(`${v.name}: sha256 ${b.sha256}`)
    else if (nodeSha(b.canonical) !== b.sha256) bad.push(`${v.name}: not sha256 of the UTF-8 bytes`)
    else if (orderIsGated(v.tool, v.order) !== v.gated) bad.push(`${v.name}: gated ${!v.gated}`)
    else if (b.scheme !== "DJZS-OB-v1" || b.venue !== "coinbase" || b.tool !== v.tool) bad.push(`${v.name}: envelope`)
  }
  check(3, `all ${V.vectors.length} vectors: canonical text, hash (sha256 of the UTF-8 bytes) and held-or-not`, bad.length === 0, bad.join(" | "))
}
{
  const bad = V.equal.filter((g) => new Set(g.orders.map((o) => orderBinding(g.tool, o).sha256)).size !== 1).map((g) => g.name)
  check(4, `all ${V.equal.length} equal groups hash to one value`, bad.length === 0, bad.join(" | "))
}
{
  const bad = V.different.filter((d) => orderBinding(d.a.tool, d.a.order).sha256 === orderBinding(d.b.tool, d.b.order).sha256).map((d) => d.name)
  check(5, `all ${V.different.length} different pairs hash apart`, bad.length === 0, bad.join(" | "))
}
{
  const bad = V.refused.filter((r) => fault(() => orderBinding(r.tool, r.order)) !== r.fault).map((r) => r.name)
  check(6, `all ${V.refused.length} refused orders are refused with the fault named`, bad.length === 0, bad.join(" | "))
}

// What JSON cannot carry, so the vectors file cannot hold.
const base = { product_id: "BTC-USDC", side: "BUY", type: "market", quote_size: "100" }
check(7, "NaN and Infinity are refused, in a decimal field and outside one",
  [{ ...base, quote_size: NaN }, { ...base, quote_size: Infinity }, { ...base, num_orders: NaN }, { ...base, num_orders: -Infinity }]
    .every((o) => fault(() => orderBinding("coinbase_orders_create", o)) === "order_value_unsupported"))
check(8, "a Date, a function, a symbol, a bigint and a class instance are refused, never hashed",
  [{ ...base, x: new Date(0) }, { ...base, x: () => 1 }, { ...base, x: Symbol("s") }, { ...base, x: 10n }, { ...base, x: new (class A {})() }, { ...base, x: new Map() }]
    .every((o) => fault(() => orderBinding("coinbase_orders_create", o)) === "order_value_unsupported"))
check(9, "an order that is itself a class instance or a Map is not an order", fault(() => orderBinding("coinbase_orders_create", new Map())) === "order_not_an_object" && fault(() => orderBinding("coinbase_orders_create", new (class A {})())) === "order_not_an_object")
check(10, "undefined is the same as absent", orderBinding("coinbase_orders_create", { ...base, limit_price: undefined }).sha256 === orderBinding("coinbase_orders_create", base).sha256)
check(11, "an object with no prototype is an order like any other", orderBinding("coinbase_orders_create", Object.assign(Object.create(null), base)).sha256 === orderBinding("coinbase_orders_create", base).sha256)
{
  const o = { quote_size: "0100.00", client_order_id: "k", nested: { b: null, a: [null] }, side: "BUY", type: "market", product_id: "BTC-USDC" }
  const before = JSON.stringify(o)
  orderBinding("coinbase_orders_create", o)
  check(12, "the order passed in is not changed", JSON.stringify(o) === before)
}
check(13, "canonicalDecimal: zeros, sign, and what is not a plain decimal",
  canonicalDecimal("0100.50") === "100.5" && canonicalDecimal("000") === "0" && canonicalDecimal("-0.0") === "0" && canonicalDecimal("-00.10") === "-0.1" && canonicalDecimal("7") === "7" && canonicalDecimal(".5") === null && canonicalDecimal("5.") === null && canonicalDecimal("+5") === null && canonicalDecimal("1e3") === null && canonicalDecimal(" 1") === null && canonicalDecimal("1\n") === null && canonicalDecimal("") === null && canonicalDecimal("0x10") === null && canonicalDecimal("1,000") === null)
check(14, "numberToDecimalText: no exponent ever, and it reads back as the same number",
  numberToDecimalText(1e-7) === "0.0000001" && numberToDecimalText(1.5e-7) === "0.00000015" && numberToDecimalText(-2.5e-9) === "-0.0000000025" && numberToDecimalText(1e21) === "1000000000000000000000" && numberToDecimalText(1.2345e22) === "12345000000000000000000" && numberToDecimalText(0.1) === "0.1" && numberToDecimalText(100) === "100" && numberToDecimalText(-0) === "0"
  && [1e-7, 1.5e-7, 123456789.123, 1e21, 5e-324, 1.7976931348623157e308, 0.30000000000000004].every((n) => Number(numberToDecimalText(n)) === n && !/e/i.test(numberToDecimalText(n))))
check(15, "the hash covers the tool: one set of arguments, three tools, three hashes", new Set(ORDER_TOOLS.map((t) => orderBinding(t, { order_id: "x" }).sha256)).size === 3)
check(16, "the idempotency keys are ignored at the top level only", ORDER_IGNORED_KEYS.join() === "client_order_id,clientOrderId" && orderBinding("coinbase_orders_create", { ...base, x: { client_order_id: "1" } }).sha256 !== orderBinding("coinbase_orders_create", { ...base, x: {} }).sha256)
check(17, "every decimal field is normalized, and only those",
  ORDER_DECIMAL_KEYS.every((k) => orderBinding("coinbase_orders_create", { [k]: "1.0" }).sha256 === orderBinding("coinbase_orders_create", { [k]: 1 }).sha256)
  && ["product_id", "order_id", "portfolio_id", "symbol", "num_orders", "end_time"].every((k) => orderBinding("coinbase_orders_create", { [k]: "1.0" }).sha256 !== orderBinding("coinbase_orders_create", { [k]: "1" }).sha256))
check(18, "spot-like: SPOT and EQUITY by declaration, a two-part pair by its id, never a declared future",
  orderIsSpotLike({ product_type: "SPOT", product_id: "anything" }) && orderIsSpotLike({ product_type: "EQUITY", product_id: "AAPL-USD" }) && orderIsSpotLike({ product_id: "ETH-BTC" }) && orderIsSpotLike({ product_id: "eth-usdc" })
  && !orderIsSpotLike({ product_type: "FUTURE", product_id: "BTC-USD" }) && !orderIsSpotLike({ product_type: "GLOBAL_PERP", product_id: "BTC-USD" }) && !orderIsSpotLike({ product_id: "BIP-20DEC30-CDE" }) && !orderIsSpotLike({ product_id: "BTC-PERP" }) && !orderIsSpotLike({}) && !orderIsSpotLike({ product_type: "spot", product_id: "BTC-USD" }))
check(19, "one venue, three tools", ORDER_VENUES.join() === "coinbase" && ORDER_TOOLS.join() === "coinbase_orders_create,coinbase_orders_edit,coinbase_trading_orders_create")
check(20, "canonicalOrder is the text orderBinding hashes", (() => { const b = orderBinding("coinbase_orders_edit", { order_id: "x", limit_price: "1.50" }); return b.canonical === canonicalOrder("coinbase_orders_edit", { limit_price: 1.5, order_id: "x" }) && b.canonical === '{"order":{"limit_price":"1.5","order_id":"x"},"scheme":"DJZS-OB-v1","tool":"coinbase_orders_edit","venue":"coinbase"}' })())

// An edit carries only what it changes. The open order is not in the arguments, so the gate cannot tell a stop moved
// closer from one moved away, or a size cut from a size raised: every edit that sets a term is held.
{
  const E = "coinbase_orders_edit", id = { order_id: "x" }
  const held = [
    { ...id, base_size: "1" }, { ...id, limit_price: "1" }, { ...id, attached_stop_loss_price: "1" }, { ...id, attached_take_profit_price: "1" },
    { ...id, attached_stop_loss_price: "47000", attached_take_profit_price: "52000" },
    { ...id, cancel_attached_order: true }, { ...id, cancel_attached_order: "false" }, { ...id, cancel_attached_order: 0 }, { ...id, cancel_attached_order: "" },
    { ...id, limit_price: "" }, { ...id, base_size: 0 }, { ...id, attached_stop_loss_price: false },
    { ...id, cancel_attached_order: false, attached_stop_loss_price: "1" },
  ]
  const free = [id, { ...id, cancel_attached_order: false }, { ...id, cancel_attached_order: null }, { ...id, limit_price: null, base_size: undefined }, { ...id, product_type: "FUTURE", isolated: true, global_portfolio_id: "p" }, {}]
  check("20a", "an edit that sets a size, a price or an attached stop or target is held; so is one that says anything but false about removing the exits",
    held.every((o) => orderIsGated(E, o) === true), held.filter((o) => !orderIsGated(E, o)).map((o) => JSON.stringify(o)).join(" | "))
  check("20b", "an edit that sets none of them changes nothing and is not held", free.every((o) => orderIsGated(E, o) === false), free.filter((o) => orderIsGated(E, o)).map((o) => JSON.stringify(o)).join(" | "))
  check("20c", "the edit terms are the four the venue's edit tool takes", ORDER_EDIT_TERM_KEYS.join() === "base_size,limit_price,attached_stop_loss_price,attached_take_profit_price" && ORDER_EDIT_TERM_KEYS.every((k) => ORDER_DECIMAL_KEYS.includes(k)))
}

// The second implementation, side by side. The vectors are worked cases; this is the space between them.
{
  let seed = 0x0b1d1e55
  const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const digits = (n) => Array.from({ length: n }, () => Math.floor(rnd() * 10)).join("")
  const decimalText = () => `${pick(["", "", "", "-", "0", "00"])}${digits(1 + Math.floor(rnd() * 6))}${pick(["", "", ".", ".0", ".00", `.${digits(1 + Math.floor(rnd() * 8))}`, `.${digits(2)}0`])}`
  const number = () => pick([0, -0, 1, 100, 100.5, 0.1, 0.30000000000000004, 1e-7, 2.5e-9, 1e21, 1.2345e22, 5e-324, 123456789.123, -3.75, Math.floor(rnd() * 1e9), rnd(), rnd() * 1e-9, rnd() * 1e24])
  const word = () => pick(["BUY", "SELL", "buy", "sell", "yes", "no", "market", "limit", "BTC-USDC", "btc-usd", "BIP-20DEC30-CDE", "BTC-PERP-INTX", "AAPL-USD", "SPOT", "EQUITY", "FUTURE", "GLOBAL_PERP", "", " ", "1e3", " 100", "+5", "Ünï-コード", "a\"b\\c\nd", "\u2028", "true", "null"])
  const value = (depth) => {
    const r = rnd()
    if (r < 0.28) return decimalText()
    if (r < 0.46) return number()
    if (r < 0.66) return word()
    if (r < 0.74) return rnd() < 0.5
    if (r < 0.80) return null
    if (depth >= 3) return word()
    if (r < 0.90) return Array.from({ length: Math.floor(rnd() * 4) }, () => value(depth + 1))
    return Object.fromEntries(Array.from({ length: Math.floor(rnd() * 4) }, () => [pick(KEYS), value(depth + 1)]))
  }
  const KEYS = [...ORDER_DECIMAL_KEYS, ...ORDER_IGNORED_KEYS, "product_id", "product_type", "side", "type", "reduce_only", "order_id", "symbol", "outcome", "orderType", "post_only", "num_orders", "portfolio_id", "cancel_attached_order", "__proto__", "constructor", "z", "a", "Ω"]
  const maybe = (k, v) => (rnd() < 0.5 ? { [k]: v() } : {})
  const shaped = (tool) => tool === "coinbase_orders_create"
    ? { product_id: pick(["BTC-USDC", "btc-usd", "ETH-BTC", "AAPL-USD", "BIP-20DEC30-CDE", "BTC-PERP-INTX", "BTC-PERP", "BTCUSD", "BTC-DAI", ""]), side: pick(["BUY", "SELL", "buy", "sell", "Sell"]), type: pick(["market", "limit"]), [pick(["quote_size", "base_size"])]: decimalText(), ...maybe("product_type", () => pick(["SPOT", "EQUITY", "FUTURE", "GLOBAL_PERP", "spot", null])), ...maybe("reduce_only", () => pick([true, false, "true", 1, null])), ...maybe("client_order_id", () => digits(6)) }
    : tool === "coinbase_orders_edit"
      ? { order_id: digits(8), ...maybe("base_size", () => pick([decimalText(), null, 0, ""])), ...maybe("limit_price", () => pick([decimalText(), null, number()])), ...maybe("attached_stop_loss_price", () => pick([decimalText(), null, "", false])), ...maybe("attached_take_profit_price", () => pick([decimalText(), null, 0])), ...maybe("cancel_attached_order", () => pick([true, false, "true", "false", 0, 1, "", null])) }
      : { orderType: "market", side: pick(["buy", "sell", "BUY", "SELL", "", null]), symbol: "KXBTCY-27JAN0100-B47500", outcome: pick(["yes", "no"]), [pick(["orderQty", "orderQuoteQty"])]: decimalText(), ...maybe("clientOrderId", () => digits(6)) }
  const N = 4000
  const bad = []
  for (let i = 0; i < N && bad.length < 3; i++) {
    const tool = pick(ORDER_TOOLS)
    // Half are loose objects (anything a caller might send); half are shaped like the tool's own arguments, so the
    // held-or-not rule is exercised on every side, product kind and exit flag.
    const order = JSON.parse(JSON.stringify(i % 2 ? Object.fromEntries(Array.from({ length: 1 + Math.floor(rnd() * 9) }, () => [pick(KEYS), value(0)])) : shaped(tool)))
    const a = orderBinding(tool, order), b = hook.orderBinding(tool, order)
    if (a.canonical !== b.canonical || a.sha256 !== b.sha256 || orderIsGated(tool, order) !== hook.orderIsGated(tool, order)) bad.push(JSON.stringify({ tool, order }))
  }
  check(21, `the gate hook's implementation agrees on ${N} generated orders: canonical text, hash, held or not`, bad.length === 0, bad.join(" | ").slice(0, 600))
  check(22, "the hook names the same scheme, tools, ignored keys, decimal fields and edit terms", hook.ORDER_BINDING_SCHEME === ORDER_BINDING_SCHEME && hook.ORDER_TOOLS.join() === ORDER_TOOLS.join() && hook.ORDER_IGNORED_KEYS.join() === ORDER_IGNORED_KEYS.join() && hook.ORDER_DECIMAL_KEYS.join() === ORDER_DECIMAL_KEYS.join() && hook.ORDER_EDIT_TERM_KEYS.join() === ORDER_EDIT_TERM_KEYS.join())
}

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { for (const f of failures) console.log("  - " + f); process.exit(1) }
