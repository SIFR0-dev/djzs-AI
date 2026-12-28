// node --test skills/djzs-audit-gate/hooks/djzs-gate-hook.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "djzs-gate-hook.mjs");
const CB = "mcp__Coinbase_MCP__coinbase_";
const DJZS = "mcp__djzs__";
const MEMO = "Venue: Coinbase spot. Instrument: BTC-USD. Side: buy. Entry: market. Size: 100 USD. Stop: 47,500. Target: 53,000. Reason: closed back above its 20-day average on rising volume. Wrong if it closes below 47,500.";

function fresh() { return join(mkdtempSync(join(tmpdir(), "djzs-gate-")), "passes.json"); }
function run(state, payload, env = {}) {
  const out = spawnSync("node", [HOOK], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, DJZS_GATE_STATE: state, ...env } });
  assert.equal(out.status, 0);
  return out.stdout ? JSON.parse(out.stdout).hookSpecificOutput : null;
}
function audit(state, { verdict = "PASS", memo = MEMO, kind = "perp", tool = "check_thesis", flags_detail = [], wrap = true } = {}) {
  const body = { status: "OK", free: true, attested: false, kind, verdict, risk_score: 0, flags_detail, verdict_hash: "0xabc", fields_read: [{ field: "position_size", state: "present", value: 100 }] };
  const tool_response = wrap ? [{ type: "text", text: JSON.stringify(body) }] : body;
  return run(state, { hook_event_name: "PostToolUse", tool_name: DJZS + tool, tool_input: { kind, thesis: memo }, tool_response });
}
function order(state, tool, tool_input, env) { return run(state, { hook_event_name: "PreToolUse", tool_name: CB + tool, tool_input }, env); }
const BUY = { product_id: "BTC-USD", side: "BUY", type: "market", quote_size: "100.00" };

test("an order with no audit is denied", () => {
  const d = order(fresh(), "orders_create", BUY);
  assert.equal(d.permissionDecision, "deny");
  assert.match(d.permissionDecisionReason, /no audit/);
});
test("a matching PASS lets the order through with no decision printed, once", () => {
  const s = fresh();
  audit(s);
  assert.equal(order(s, "orders_create", BUY), null);
  assert.equal(order(s, "orders_create", BUY).permissionDecision, "deny");
});
test("the hook never prints allow", () => {
  const s = fresh();
  audit(s);
  assert.equal(order(s, "orders_create", BUY), null);
});
test("a FAIL on the same order denies it", () => {
  const s = fresh();
  audit(s, { verdict: "FAIL" });
  assert.match(order(s, "orders_create", BUY).permissionDecisionReason, /returned FAIL/);
});
test("a WAIT denies it", () => {
  const s = fresh();
  audit(s, { verdict: "WAIT" });
  assert.equal(order(s, "orders_create", BUY).permissionDecision, "deny");
});
test("a PASS carrying a critical defect denies it", () => {
  const s = fresh();
  audit(s, { flags_detail: [{ code: "DJZS-X01", severity: "CRITICAL" }] });
  assert.equal(order(s, "orders_create", BUY).permissionDecision, "deny");
});
test("a PASS for another product, side or size does not cover the order", () => {
  const s = fresh();
  audit(s);
  assert.match(order(s, "orders_create", { ...BUY, product_id: "ETH-USD" }).permissionDecisionReason, /names the product ETH-USD/);
  assert.match(order(s, "orders_create", { ...BUY, quote_size: "5000" }).permissionDecisionReason, /labels the size as "Size: 5000 USD"/);
  assert.match(order(s, "orders_create", { product_id: "BTC-USD", side: "SELL", type: "market", base_size: "1", product_type: "FUTURE" }).permissionDecisionReason, /states the side SELL/);
});
test("a bare number in the memo is not the size", () => {
  const s = fresh();
  const memo = "Venue: Coinbase spot. Instrument: BTC-USD. Side: buy. Entry: market. Size: 1 USD. Stop: 47,500. Target: 53,000. Reason: closed back above its 20-day average. Wrong if it closes below 47,500.";
  const noField = (state) => run(state, { hook_event_name: "PostToolUse", tool_name: DJZS + "check_thesis", tool_input: { kind: "perp", thesis: memo }, tool_response: { verdict: "PASS", kind: "perp", flags_detail: [] } });
  noField(s);
  for (const q of ["20", "47500", "53000"]) assert.equal(order(s, "orders_create", { ...BUY, quote_size: q }).permissionDecision, "deny");
  assert.equal(order(s, "orders_create", { ...BUY, quote_size: "1.00" }), null);
});
test("a memo with no labelled size and no size from the verdict is denied", () => {
  const s = fresh();
  run(s, { hook_event_name: "PostToolUse", tool_name: DJZS + "check_thesis", tool_input: { kind: "perp", thesis: "BTC-USD buy 100 because it reclaimed its average. Wrong below 47,500." }, tool_response: { verdict: "PASS", kind: "perp", flags_detail: [] } });
  assert.equal(order(s, "orders_create", BUY).permissionDecision, "deny");
});
test("a memo that labels two different sizes covers neither", () => {
  const s = fresh();
  audit(s, { memo: "Venue: Coinbase spot. Instrument: BTC-USD. Side: buy. Size: 1 USD. Position size: 20 after adds. Stop: 47,500. Reason: reclaimed its average. Wrong below 47,500." });
  assert.match(order(s, "orders_create", { ...BUY, quote_size: "20" }).permissionDecisionReason, /labels no other size or unit/);
  assert.equal(order(s, "orders_create", { ...BUY, quote_size: "1" }).permissionDecision, "deny");
});
test("the same size labelled twice is still one size", () => {
  const s = fresh();
  audit(s, { memo: "BTC-USD, buy. Size: 100 USD. Stop 47,500. Reason: reclaimed its average. Notional: 100. Wrong below 47,500." });
  assert.equal(order(s, "orders_create", BUY), null);
});
const one = (unit) => `Venue: Coinbase. Instrument: BTC-USD. Side: buy. Size: 1${unit}. Stop: 47,500. Reason: reclaimed its average. Wrong below 47,500.`;
test("a size in dollars does not cover a size in the asset", () => {
  for (const unit of [" USD", "", " dollars", " USDC"]) {
    const s = fresh();
    audit(s, { memo: one(unit) });
    assert.match(order(s, "orders_create", { product_id: "BTC-USD", side: "BUY", type: "limit", limit_price: "50000", base_size: "1" }).permissionDecisionReason, /Size: 1 BTC/);
  }
  const s = fresh();
  run(s, { hook_event_name: "PostToolUse", tool_name: DJZS + "check_thesis", tool_input: { thesis: "BTC-USD buy, reclaimed its average, wrong below 47,500." }, tool_response: { verdict: "PASS", kind: "perp", fields_read: [{ field: "position_size", state: "present", value: 1 }] } });
  assert.equal(order(s, "orders_create", { product_id: "BTC-USD", side: "BUY", type: "market", base_size: "1" }).permissionDecision, "deny");
});
test("a size in the asset does not cover a size in dollars", () => {
  const s = fresh();
  audit(s, { memo: one(" BTC") });
  assert.equal(order(s, "orders_create", { ...BUY, quote_size: "1" }).permissionDecision, "deny");
  assert.equal(order(s, "orders_create", { product_id: "BTC-USD", side: "BUY", type: "market", base_size: "1" }), null);
});
test("a lower-case ticker is still a unit", () => {
  const s = fresh();
  audit(s, { memo: one(" btc") });
  assert.equal(order(s, "orders_create", { ...BUY, quote_size: "1" }).permissionDecision, "deny");
  assert.equal(order(s, "orders_create", { product_id: "BTC-USD", side: "BUY", type: "market", base_size: "1" }), null);
});
test("a size naming another asset does not cover the order", () => {
  const s = fresh();
  audit(s, { memo: one(" ETH") });
  assert.equal(order(s, "orders_create", { product_id: "BTC-USD", side: "BUY", type: "market", base_size: "1" }).permissionDecision, "deny");
});
test("futures are sized in contracts, spot is not", () => {
  const memo = "Venue: Coinbase futures. Instrument: BIT-30JAN27-CDE. Side: buy. Contracts: 2. Stop: 47,500. Reason: reclaimed its average. Wrong below 47,500.";
  const s = fresh();
  audit(s, { memo });
  assert.equal(order(s, "orders_create", { product_id: "BIT-30JAN27-CDE", side: "BUY", type: "market", base_size: "2", product_type: "FUTURE" }), null);
  const s2 = fresh();
  audit(s2, { memo: "BTC-USD buy. Size: 2 contracts. Reason: reclaimed its average. Wrong below 47,500." });
  assert.equal(order(s2, "orders_create", { product_id: "BTC-USD", side: "BUY", type: "market", base_size: "2" }).permissionDecision, "deny");
});
test("two units on one figure cover nothing; an ordinary trailing word is not a unit", () => {
  const s = fresh();
  audit(s, { memo: "BTC-USD buy. Size: 1 USD. Quantity: 1 BTC. Reason: reclaimed its average. Wrong below 47,500." });
  assert.equal(order(s, "orders_create", { ...BUY, quote_size: "1" }).permissionDecision, "deny");
  const s2 = fresh();
  audit(s2, { memo: "BTC-USD buy. Size: $100 after fees. Reason: reclaimed its average. Wrong below 47,500." });
  assert.equal(order(s2, "orders_create", BUY), null);
});
test("an event-contract spend labelled in contracts is not a dollar spend", () => {
  const s = fresh();
  const buy = { orderType: "market", side: "buy", symbol: "KXBTCY-27JAN0100-B47500", outcome: "yes", orderQuoteQty: "25", clientOrderId: "x3" };
  audit(s, { kind: "pm", tool: "verify_pm_trade", memo: "Kalshi KXBTCY-27JAN0100-B47500, buy Yes. Contracts: 25. Basis: the venue's settlement rule. Wrong if the index prints outside the band." });
  assert.equal(order(s, "trading_orders_create", buy).permissionDecision, "deny");
});
test("a stale PASS does not cover the order", () => {
  const s = fresh();
  audit(s);
  const rows = JSON.parse(readFileSync(s, "utf8"));
  rows[0].at -= 16 * 60 * 1000;
  writeFileSync(s, JSON.stringify(rows));
  assert.equal(order(s, "orders_create", BUY).permissionDecision, "deny");
});
test("exits are never gated", () => {
  const s = fresh();
  assert.equal(order(s, "orders_create", { product_id: "BTC-USD", side: "SELL", type: "market", base_size: "0.001" }), null);
  assert.equal(order(s, "orders_create", { product_id: "BIT-30JAN27-CDE", side: "SELL", type: "market", base_size: "1", reduce_only: true }), null);
  assert.equal(order(s, "orders_edit", { order_id: "abc-1", attached_stop_loss_price: "47000", attached_take_profit_price: "53000" }), null);
  assert.equal(order(s, "trading_orders_create", { orderType: "market", side: "sell", symbol: "KXBTCY-27JAN0100-B47500", outcome: "yes", orderQty: "3", clientOrderId: "x1" }), null);
  assert.equal(run(s, { hook_event_name: "PreToolUse", tool_name: CB + "orders_cancel", tool_input: { order_ids: ["abc-1"] } }), null);
  assert.equal(run(s, { hook_event_name: "PreToolUse", tool_name: CB + "orders_close_position", tool_input: { product_id: "BTC-USD" } }), null);
});
test("an edit that changes price or size needs a PASS naming the order", () => {
  const s = fresh();
  assert.equal(order(s, "orders_edit", { order_id: "abc-1", limit_price: "64000" }).permissionDecision, "deny");
  audit(s, { memo: MEMO + " This edits open order abc-1 to a limit of 64000." });
  assert.equal(order(s, "orders_edit", { order_id: "abc-1", limit_price: "64000" }), null);
});
test("an event-contract buy needs a prediction-market PASS on that ticker, outcome and spend", () => {
  const s = fresh();
  const buy = { orderType: "market", side: "buy", symbol: "KXBTCY-27JAN0100-B47500", outcome: "yes", orderQuoteQty: "25", clientOrderId: "x2" };
  audit(s);
  assert.equal(order(s, "trading_orders_create", buy).permissionDecision, "deny");
  audit(s, { kind: "pm", tool: "verify_pm_trade", wrap: false, memo: "Kalshi KXBTCY-27JAN0100-B47500, buy Yes, spend 25 USD. Basis: the venue's own settlement rule and a dated source. Wrong if the index prints outside the band at close." });
  assert.equal(order(s, "trading_orders_create", buy), null);
});
test("a verdict from a server that is not DJZS is not recorded", () => {
  const s = fresh();
  run(s, { hook_event_name: "PostToolUse", tool_name: "mcp__other__check_thesis", tool_input: { thesis: MEMO }, tool_response: { verdict: "PASS", kind: "perp" } });
  assert.equal(order(s, "orders_create", BUY).permissionDecision, "deny");
});
test("a quota or error reply records nothing", () => {
  const s = fresh();
  run(s, { hook_event_name: "PostToolUse", tool_name: DJZS + "check_thesis", tool_input: { thesis: MEMO }, tool_response: [{ type: "text", text: "{\"status\":\"QUOTA_EXHAUSTED\"}" }] });
  assert.equal(order(s, "orders_create", BUY).permissionDecision, "deny");
});
test("a broken state file refuses the order", () => {
  const s = fresh();
  writeFileSync(s, "{not json");
  assert.match(order(s, "orders_create", BUY).permissionDecisionReason, /hook failed/);
});
