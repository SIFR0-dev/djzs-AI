/**
 * order-binding-vectors.ts - writes skills/djzs-audit-gate/hooks/order-binding.vectors.json, the worked cases the
 * two implementations of DJZS-OB-v1 are held to (src/order-binding.ts here, and the gate hook's own copy).
 *
 * WHY IT IS A FILE. The vectors pin a hash rule and a gate's policy. A pin nobody can rebuild is a snapshot: the
 * next change would be made by editing 1,000 lines of JSON by hand. Here the cases are written once, as orders,
 * and the canonical text and hash of each are computed from them.
 *
 * WHAT IS WRITTEN BY HAND AND WHAT IS COMPUTED. Each case's name, tool, order and held-or-not answer are written
 * by hand. The canonical text and sha256 are computed by src/order-binding.ts, and three other things check them:
 * the gate hook's implementation (test/order-binding.test.mjs, also on generated orders), sha256 from node:crypto
 * in that test, and any reader with `printf '%s' '<canonical>' | sha256sum`. The held-or-not answer is NOT taken
 * from the implementation: if orderIsGated disagrees with the answer written here, this script stops.
 *
 * CHANGING IT. A changed canonical text or hash is a new scheme version (DJZS-OB-v2), never an edit. A changed
 * held-or-not answer is a change of the gate's policy and must reach the server and the hook together.
 *
 * RUN (from djzs-trust-mcp):
 *   npx tsx harness/order-binding-vectors.ts            write the file
 *   npx tsx harness/order-binding-vectors.ts --check    exit 1 if the file on disk is not what the cases produce
 * test/order-binding.test.mjs makes the same comparison, so a stale file fails the test.
 */
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { orderBinding, orderIsGated, OrderBindingError, ORDER_BINDING_SCHEME, type OrderBindingFault, type OrderTool } from "../src/order-binding"

export const VECTORS_PATH = path.resolve(import.meta.dirname, "../../skills/djzs-audit-gate/hooks/order-binding.vectors.json")

const C: OrderTool = "coinbase_orders_create", E: OrderTool = "coinbase_orders_edit", T: OrderTool = "coinbase_trading_orders_create"
const spot = { product_id: "BTC-USDC", side: "BUY", type: "market", quote_size: "100" }
const fut = { product_id: "BIP-20DEC30-CDE", product_type: "FUTURE", side: "BUY", type: "limit", base_size: "1", limit_price: "48640", attached_stop_loss_price: "47090", attached_take_profit_price: "51460" }
const event = { orderType: "market", side: "buy", symbol: "KXBTCY-27JAN0100-B47500", outcome: "yes", orderQuoteQty: "25", clientOrderId: "a-1" }
/** [name, venue tool, the order, does a gate hold it]. The last answer is written by hand, never computed. */
const vectors: [string, OrderTool, unknown, boolean][] = [
  ["spot market buy, sized in the quote currency", C, spot, true],
  ["futures limit buy with attached stop and target", C, fut, true],
  ["spot sell is an exit", C, { product_id: "BTC-USDC", side: "SELL", type: "market", base_size: "0.001" }, false],
  ["spot sell named in lower case is still a spot pair", C, { product_id: "btc-usd", side: "SELL", type: "market", base_size: "0.001" }, false],
  ["equity sell is an exit", C, { product_id: "AAPL-USD", product_type: "EQUITY", side: "SELL", type: "market", base_size: "2" }, false],
  ["futures sell can open a short, so it is held", C, { product_id: "BIP-20DEC30-CDE", product_type: "FUTURE", side: "SELL", type: "market", base_size: "1" }, true],
  ["a three-part product id with no product_type is not a spot pair", C, { product_id: "BTC-PERP-INTX", side: "SELL", type: "market", base_size: "1" }, true],
  ["a spot-looking id declared a future is a future", C, { product_id: "BTC-USD", product_type: "FUTURE", side: "SELL", type: "market", base_size: "1" }, true],
  ["reduce_only true is an exit on either side", C, { product_id: "BIP-20DEC30-CDE", product_type: "FUTURE", side: "BUY", type: "market", base_size: "1", reduce_only: true }, false],
  ["reduce_only as the text \"true\" is not an exit", C, { product_id: "BIP-20DEC30-CDE", product_type: "FUTURE", side: "SELL", type: "market", base_size: "1", reduce_only: "true" }, true],
  ["a side the venue does not take is held", C, { product_id: "BTC-USDC", side: "sell", type: "market", base_size: "0.001" }, true],
  ["edit of the attached stop and target is held: the order would no longer be the one that was checked", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", attached_stop_loss_price: "47000", attached_take_profit_price: "52000" }, true],
  ["edit that removes the attached exits is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", cancel_attached_order: true }, true],
  ["edit that sends a target and no stop is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", attached_take_profit_price: "52000" }, true],
  ["edit that sends only a stop is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", attached_stop_loss_price: "47000" }, true],
  ["edit of the price is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", limit_price: "64000.00" }, true],
  ["edit of the size is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", base_size: "0.0020" }, true],
  ["edit that says to keep the attached exits and sets nothing changes nothing", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", cancel_attached_order: false }, false],
  ["edit that names the order and sets nothing changes nothing", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", product_type: "FUTURE" }, false],
  ["edit whose only term is null changes nothing", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", limit_price: null, attached_stop_loss_price: null }, false],
  ["cancel_attached_order as the text \"false\" is not false, so the edit is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", cancel_attached_order: "false" }, true],
  ["edit whose price is empty text still sets a price, so it is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", limit_price: "" }, true],
  ["edit whose size is zero still sets a size, so it is held", E, { order_id: "0f6b1c1e-7a52-4b0e-9d0c-2f2f6f6a9a11", base_size: 0 }, true],
  ["event contract buy", T, event, true],
  ["event contract sell is an exit", T, { orderType: "market", side: "sell", symbol: "KXBTCY-27JAN0100-B47500", outcome: "yes", orderQty: "3", clientOrderId: "a-2" }, false],
  ["event contract side in the wrong case is held", T, { orderType: "market", side: "SELL", symbol: "KXBTCY-27JAN0100-B47500", outcome: "yes", orderQty: "3", clientOrderId: "a-3" }, true],
  ["decimals: leading and trailing zeros go", C, { product_id: "BTC-USDC", side: "BUY", type: "limit", quote_size: "0100.50", limit_price: "048640.000" }, true],
  ["decimals: a number is written as the same text", C, { product_id: "BTC-USDC", side: "BUY", type: "limit", quote_size: 100.5, limit_price: 48640 }, true],
  ["decimals: a small number is expanded, never left with an exponent", C, { product_id: "SHIB-USDC", side: "BUY", type: "limit", base_size: 1000000, limit_price: 1e-7 }, true],
  ["decimals: a large number is expanded", C, { product_id: "SHIB-USDC", side: "BUY", type: "market", base_size: 1e21 }, true],
  ["decimals: minus zero is zero and a minus sign is kept", T, { orderType: "market", side: "sell", symbol: "KXBTCY-27JAN0100-B47500", outcome: "no", orderQty: "-0.0", orderQuoteQty: "-5.50" }, false],
  ["a decimal field holding text that is not a plain decimal is kept exactly", C, { product_id: "BTC-USDC", side: "BUY", type: "market", quote_size: "1e3", base_size: " 100" }, true],
  ["numbers outside the decimal fields stay numbers", C, { product_id: "BTC-USDC", side: "BUY", type: "scaled", quote_size: "500", min_price: "58000", max_price: "62000", num_orders: 5 }, true],
  ["false is written, not dropped", C, { product_id: "BTC-USDC", side: "BUY", type: "limit", quote_size: "100", limit_price: "48640", post_only: false }, true],
  ["nested values: keys sorted, null keys dropped, a null in a list keeps its place, decimals untouched below the top", C, { product_id: "BTC-USDC", side: "BUY", type: "market", quote_size: "100", extra: { z: [1, null, { b: "1.0", a: null }], quote_size: "1.0", client_order_id: "kept-here" } }, true],
  ["text is exact: no trimming, no case folding, any script", C, { product_id: " BTC-USDC ", side: "BUY", type: "market", quote_size: "100", portfolio_id: "Ünï-コード" }, true],
  ["a key named __proto__ is a key like any other", C, JSON.parse('{"product_id":"BTC-USDC","side":"BUY","type":"market","quote_size":"100","__proto__":{"a":1}}'), true],
]
/** Orders that are one order. */
const equal: [string, OrderTool, unknown[]][] = [
  ["the same order however the decimal is written", C, [spot, { ...spot, quote_size: "100.00" }, { ...spot, quote_size: 100 }, { ...spot, quote_size: "0100" }, { ...spot, quote_size: 100.0 }]],
  ["key order does not matter", C, [spot, { quote_size: "100", type: "market", side: "BUY", product_id: "BTC-USDC" }]],
  ["the idempotency key is outside the binding", C, [spot, { ...spot, client_order_id: "one" }, { ...spot, client_order_id: "two" }]],
  ["the event idempotency key is outside the binding", T, [event, { ...event, clientOrderId: "b-9" }, (({ clientOrderId, ...r }) => r)(event)]],
  ["null is the same as absent", C, [spot, { ...spot, limit_price: null, post_only: null }]],
  ["a number and its text are one price", C, [fut, { ...fut, limit_price: 48640, base_size: 1, attached_stop_loss_price: "47090.0", attached_take_profit_price: 51460.00 }]],
]
/** Pairs that are two orders. */
const different: [string, [OrderTool, unknown], [OrderTool, unknown]][] = [
  ["a dollar size is not an asset size", [C, spot], [C, { product_id: "BTC-USDC", side: "BUY", type: "market", base_size: "100" }]],
  ["one dollar is not one bitcoin", [C, { product_id: "BTC-USD", side: "BUY", type: "market", quote_size: "1" }], [C, { product_id: "BTC-USD", side: "BUY", type: "market", base_size: "1" }]],
  ["a different size", [C, spot], [C, { ...spot, quote_size: "100.01" }]],
  ["a different product", [C, spot], [C, { ...spot, product_id: "BTC-USD" }]],
  ["a different side", [C, spot], [C, { ...spot, side: "SELL" }]],
  ["a different order type", [C, spot], [C, { ...spot, type: "limit" }]],
  ["a different limit price", [C, fut], [C, { ...fut, limit_price: "48641" }]],
  ["the stop removed", [C, fut], [C, (({ attached_stop_loss_price, ...r }) => r)(fut)]],
  ["the stop moved", [C, fut], [C, { ...fut, attached_stop_loss_price: "40000" }]],
  ["a different portfolio", [C, spot], [C, { ...spot, portfolio_id: "5b9d4a8e-3a1f-4a0b-9c57-0d2b5d1c7e42" }]],
  ["false is not absent", [C, spot], [C, { ...spot, post_only: false }]],
  ["the same arguments sent to a different tool", [C, { order_id: "x", limit_price: "1" }], [E, { order_id: "x", limit_price: "1" }]],
  ["a number is not its text outside the decimal fields", [C, { ...spot, type: "scaled", num_orders: 5 }], [C, { ...spot, type: "scaled", num_orders: "5" }]],
  ["a different outcome", [T, event], [T, { ...event, outcome: "no" }]],
  ["a different contract", [T, event], [T, { ...event, symbol: "KXBTCY-27JAN0100-B48500" }]],
  ["a different spend", [T, event], [T, { ...event, orderQuoteQty: "250" }]],
  ["case matters", [C, spot], [C, { ...spot, product_id: "btc-usdc" }]],
  ["a space matters", [C, spot], [C, { ...spot, product_id: "BTC-USDC " }]],
  ["an edit of another order", [E, { order_id: "a", limit_price: "64000" }], [E, { order_id: "b", limit_price: "64000" }]],
]
const deep = (n: number): unknown => (n === 0 ? "x" : { d: deep(n - 1) })
/** What is not an order, and the fault it is refused with. */
const refused: [string, OrderTool, unknown, OrderBindingFault][] = [
  ["a list is not an order", C, [1, 2], "order_not_an_object"],
  ["text is not an order", C, "{\"product_id\":\"BTC-USDC\"}", "order_not_an_object"],
  ["a number is not an order", C, 5, "order_not_an_object"],
  ["null is not an order", C, null, "order_not_an_object"],
  ["nested deeper than a venue order is", C, { product_id: "BTC-USDC", x: deep(7) }, "order_too_deep"],
]

const ABOUT =
  "Shared test vectors for the order binding. Two implementations exist: djzs-trust-mcp/src/order-binding.ts (the DJZS server) and skills/djzs-audit-gate/hooks/djzs-gate-hook.mjs (the gate hook). Each must reproduce every canonical text, hash and held-or-not answer here, treat every `equal` group as one order, every `different` pair as two, and refuse every `refused` order with the fault named. sha256 is over the UTF-8 bytes of canonical. The canonical texts and hashes are the scheme: a change to one is a new scheme version. The held-or-not answers (`gated`) are written by hand, one per vector, and are the gate's policy: a change to one must reach both implementations together."

/** The file's exact text. Throws if a case does not hold. */
export function buildVectors(): string {
  const out = {
    scheme: ORDER_BINDING_SCHEME,
    about: ABOUT,
    vectors: vectors.map(([name, tool, order, held]) => {
      if (orderIsGated(tool, order as Record<string, unknown>) !== held) throw new Error(`the implementation disagrees with the written held-or-not answer: ${name}`)
      const b = orderBinding(tool, order)
      return { name, tool, order, canonical: b.canonical, sha256: b.sha256, gated: held }
    }),
    equal: equal.map(([name, tool, orders]) => {
      if (new Set(orders.map((o) => orderBinding(tool, o).sha256)).size !== 1) throw new Error(`not one order: ${name}`)
      return { name, tool, orders }
    }),
    different: different.map(([name, a, b]) => {
      if (orderBinding(a[0], a[1]).sha256 === orderBinding(b[0], b[1]).sha256) throw new Error(`not two orders: ${name}`)
      return { name, a: { tool: a[0], order: a[1] }, b: { tool: b[0], order: b[1] } }
    }),
    refused: refused.map(([name, tool, order, fault]) => {
      let got: string = "accepted"
      try { orderBinding(tool, order) } catch (e) { got = e instanceof OrderBindingError ? e.fault : `threw ${(e as Error)?.name}` }
      if (got !== fault) throw new Error(`${name}: expected ${fault}, got ${got}`)
      return { name, tool, order, fault }
    }),
  }
  return JSON.stringify(out, null, 2) + "\n"
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = buildVectors()
  if (process.argv.includes("--check")) {
    const onDisk = readFileSync(VECTORS_PATH, "utf8")
    if (onDisk !== text) { console.error(`STALE: ${VECTORS_PATH} is not what the cases produce. Run without --check to rewrite it.`); process.exit(1) }
    console.log(`ok: ${VECTORS_PATH} matches the cases`)
  } else {
    writeFileSync(VECTORS_PATH, text)
    const o = JSON.parse(text)
    console.log(`wrote ${o.vectors.length} vectors, ${o.equal.length} equal groups, ${o.different.length} different pairs, ${o.refused.length} refused orders`)
  }
}
