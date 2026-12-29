// node --test skills/djzs-audit-gate/hooks/djzs-gate-hook.test.mjs
//
// Offline. Each test runs the hook as Claude Code does: one process per event, the event as JSON on stdin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalOrder, orderBinding, orderIsGated, ORDER_TOOLS } from "./djzs-gate-hook.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, "djzs-gate-hook.mjs");
const V = JSON.parse(readFileSync(join(HERE, "order-binding.vectors.json"), "utf8"));
const CB = "mcp__Coinbase_MCP__";
const DJZS = "mcp__djzs__";
const C = "coinbase_orders_create", E = "coinbase_orders_edit", T = "coinbase_trading_orders_create";
const THESIS = "Bitcoin closed back above its 20-day average on rising spot volume, so I expect a retest of the prior range high.";

const SPOT = { product_id: "BTC-USDC", side: "BUY", type: "market", quote_size: "100" };
const FUT = { product_id: "BIP-20DEC30-CDE", product_type: "FUTURE", side: "BUY", type: "limit", base_size: "1", limit_price: "48640", attached_stop_loss_price: "47090", attached_take_profit_price: "51460" };
const EVENT = { orderType: "market", side: "buy", symbol: "KXBTCY-27JAN0100-B47500", outcome: "yes", orderQuoteQty: "25", clientOrderId: "t-1" };

const fresh = () => mkdtempSync(join(tmpdir(), "djzs-gate-"));
function run(dir, payload, env = {}) {
  const out = spawnSync("node", [HOOK], { input: typeof payload === "string" ? payload : JSON.stringify(payload), encoding: "utf8", env: { ...process.env, DJZS_GATE_DIR: dir, ...env } });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout ? JSON.parse(out.stdout).hookSpecificOutput : null;
}
// What the DJZS server answers for an order: the verdict with the hash of the order it was given.
function answer(tool, order, { verdict = "PASS", flags_detail = [], sha256 } = {}) {
  const b = orderBinding(tool, order);
  return { status: "OK", free: true, attested: false, order_binding: { scheme: "DJZS-OB-v1", venue: "coinbase", tool, sha256: sha256 ?? b.sha256, canonical: b.canonical }, ok: true, verdict, risk_score: 0, flags_detail, verdict_hash: "0xabc", intent: { order: b.canonical, order_binding: b.sha256, thesis: THESIS } };
}
const SHAPES = {
  object: (o) => o,
  text: (o) => JSON.stringify(o, null, 2),
  blocks: (o) => [{ type: "text", text: JSON.stringify(o, null, 2) }],
  result: (o) => ({ content: [{ type: "text", text: JSON.stringify(o) }], structuredContent: o }),
  contentOnly: (o) => ({ content: [{ type: "text", text: JSON.stringify(o) }], isError: false }),
  structuredOnly: (o) => ({ structuredContent: o }),
};
function audit(dir, tool, order, opts = {}, env) {
  const { shape = "blocks", server = DJZS, name = "check_order", thesis = THESIS, body } = opts;
  return run(dir, { hook_event_name: "PostToolUse", tool_name: server + name, tool_input: { venue: "coinbase", tool, order, thesis }, tool_response: SHAPES[shape](body ?? answer(tool, order, opts)) }, env);
}
const place = (dir, tool, order, env) => run(dir, { hook_event_name: "PreToolUse", tool_name: CB + tool, tool_input: order }, env);
const records = (dir) => readdirSync(dir).filter((n) => n.startsWith("audit-"));
const reason = (d) => d.permissionDecisionReason;

// ── the binding: this file's implementation against the shared vectors ──

test("DJZS-OB-v1: every vector's canonical text, hash and held-or-not answer", () => {
  assert.ok(V.scheme === "DJZS-OB-v1" && V.vectors.length >= 25);
  for (const v of V.vectors) {
    const b = orderBinding(v.tool, v.order);
    assert.equal(b.canonical, v.canonical, v.name);
    assert.equal(b.sha256, v.sha256, v.name);
    assert.equal(orderIsGated(v.tool, v.order), v.gated, v.name);
  }
});
test("DJZS-OB-v1: equal groups are one order, different pairs are two, refused orders are refused by name", () => {
  for (const g of V.equal) assert.equal(new Set(g.orders.map((o) => orderBinding(g.tool, o).sha256)).size, 1, g.name);
  for (const d of V.different) assert.notEqual(orderBinding(d.a.tool, d.a.order).sha256, orderBinding(d.b.tool, d.b.order).sha256, d.name);
  for (const r of V.refused) assert.throws(() => orderBinding(r.tool, r.order), { message: r.fault }, r.name);
  assert.throws(() => canonicalOrder("coinbase_orders_cancel", {}), { message: "order_tool_unknown" });
  assert.throws(() => orderBinding(C, { ...SPOT, x: NaN }), { message: "order_value_unsupported" });
  assert.deepEqual(ORDER_TOOLS, [C, E, T]);
});

// ── the gate ──

test("an order with no audit is denied, and the reason says exactly what to call", () => {
  const d = place(fresh(), C, SPOT);
  assert.equal(d.permissionDecision, "deny");
  assert.match(reason(d), /^DJZS gate: no audit in the last 15 minutes covers this exact order\./);
  assert.match(reason(d), /check_order .* tool "coinbase_orders_create" .* exactly the arguments of this call/);
});
test("a PASS for this exact order lets it through with no decision printed, once", () => {
  const dir = fresh();
  assert.equal(audit(dir, C, SPOT), null);
  assert.equal(place(dir, C, SPOT), null);
  const again = place(dir, C, SPOT);
  assert.equal(again.permissionDecision, "deny");
  assert.match(reason(again), /already used by an order\. One audit covers one order/);
});
test("the hook never prints allow", () => {
  const dir = fresh();
  audit(dir, C, FUT);
  const out = spawnSync("node", [HOOK], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: CB + C, tool_input: FUT }), encoding: "utf8", env: { ...process.env, DJZS_GATE_DIR: dir } });
  assert.equal(out.stdout, "");
  assert.equal(out.status, 0);
});
test("the same order written another way is the same order", () => {
  for (const sent of [{ ...SPOT, quote_size: "100.00" }, { ...SPOT, quote_size: 100 }, { ...SPOT, client_order_id: "retry-7" }, { type: "market", quote_size: "0100", side: "BUY", product_id: "BTC-USDC", limit_price: null }]) {
    const dir = fresh();
    audit(dir, C, SPOT);
    assert.equal(place(dir, C, sent), null, JSON.stringify(sent));
  }
});
test("FAIL, WAIT and a scope refusal on this exact order deny it, naming the verdict", () => {
  for (const verdict of ["FAIL", "WAIT", "REFUSED_SCOPE"]) {
    const dir = fresh();
    audit(dir, C, SPOT, { verdict });
    assert.match(reason(place(dir, C, SPOT)), new RegExp(`returned ${verdict}\\b`));
  }
});
test("a PASS carrying a critical defect denies it", () => {
  const dir = fresh();
  audit(dir, C, SPOT, { flags_detail: [{ code: "DJZS-X01", severity: "CRITICAL" }] });
  assert.match(reason(place(dir, C, SPOT)), /critical defect/);
});
test("any change to the order is a different order, and the reason names what changed", () => {
  const changes = [
    [{ ...SPOT, quote_size: "5000" }, /quote_size/],
    [{ ...SPOT, product_id: "ETH-USDC" }, /product_id/],
    [{ ...SPOT, type: "limit", limit_price: "48640" }, /limit_price, type/],
    [{ ...SPOT, portfolio_id: "5b9d4a8e" }, /portfolio_id/],
    [{ ...SPOT, attached_stop_loss_price: "47090" }, /attached_stop_loss_price/],
    [{ product_id: "BTC-USDC", side: "BUY", type: "market", base_size: "100" }, /base_size, quote_size/],
    [{ ...SPOT, product_id: "btc-usdc" }, /product_id/],
  ];
  for (const [sent, names] of changes) {
    const dir = fresh();
    audit(dir, C, SPOT);
    const d = place(dir, C, sent);
    assert.equal(d.permissionDecision, "deny", JSON.stringify(sent));
    assert.match(reason(d), /newest audit is of a different order \(these arguments differ: /);
    assert.match(reason(d), names);
    assert.equal(place(dir, C, SPOT), null, "the audited order is still covered");
  }
});
test("one dollar never covers one bitcoin, whatever the memo says", () => {
  const dir = fresh();
  audit(dir, C, { product_id: "BTC-USD", side: "BUY", type: "market", quote_size: "1" }, { thesis: THESIS + " Size: 1 BTC. base_size 1. Quantity: 1 BTC. Stop 47,500. 20-day average." });
  assert.equal(place(dir, C, { product_id: "BTC-USD", side: "BUY", type: "market", base_size: "1" }).permissionDecision, "deny");
  for (const q of ["20", "47500", "1.01"]) assert.equal(place(dir, C, { product_id: "BTC-USD", side: "BUY", type: "market", quote_size: q }).permissionDecision, "deny");
  assert.equal(place(dir, C, { product_id: "BTC-USD", side: "BUY", type: "market", quote_size: "1" }), null);
});
test("the stop that was audited must be on the order that is placed", () => {
  const dir = fresh();
  audit(dir, C, FUT);
  const { attached_stop_loss_price, ...noStop } = FUT;
  assert.match(reason(place(dir, C, noStop)), /attached_stop_loss_price/);
  assert.match(reason(place(dir, C, { ...FUT, attached_stop_loss_price: "30000" })), /attached_stop_loss_price/);
  assert.equal(place(dir, C, FUT), null);
});
test("two audited orders: each audit covers its own order and no other", () => {
  const dir = fresh();
  audit(dir, C, SPOT);
  audit(dir, C, FUT);
  assert.equal(place(dir, C, FUT), null);
  assert.equal(place(dir, C, FUT).permissionDecision, "deny");
  assert.equal(place(dir, C, SPOT), null);
  assert.equal(place(dir, C, SPOT).permissionDecision, "deny");
});
test("the newest verdict on an order decides", () => {
  const a = fresh();
  audit(a, C, SPOT, { verdict: "FAIL" });
  audit(a, C, SPOT);
  assert.equal(place(a, C, SPOT), null);
  const b = fresh();
  audit(b, C, SPOT);
  audit(b, C, SPOT, { verdict: "FAIL" });
  assert.match(reason(place(b, C, SPOT)), /returned FAIL/);
});
test("a stale audit and an audit dated in the future cover nothing", () => {
  for (const shift of [-16 * 60 * 1000, 5 * 60 * 1000]) {
    const dir = fresh();
    audit(dir, C, SPOT);
    const [name] = records(dir);
    const r = JSON.parse(readFileSync(join(dir, name), "utf8"));
    writeFileSync(join(dir, name), JSON.stringify({ ...r, at: r.at + shift }));
    assert.equal(place(dir, C, SPOT).permissionDecision, "deny");
  }
  const dir = fresh();
  audit(dir, C, SPOT, {}, { DJZS_GATE_TTL_S: "1" });
  spawnSync("sleep", ["1.2"]);
  assert.match(reason(place(dir, C, SPOT, { DJZS_GATE_TTL_S: "1" })), /no audit in the last 0 minutes/);
});
test("exits are never gated, with no audit at all", () => {
  const dir = fresh();
  for (const v of V.vectors.filter((x) => !x.gated)) assert.equal(place(dir, v.tool, v.order), null, v.name);
  assert.equal(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + "coinbase_orders_cancel", tool_input: { order_ids: ["abc-1"] } }), null);
  assert.equal(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + "coinbase_orders_close_position", tool_input: { product_id: "BIP-20DEC30-CDE" } }), null);
  assert.equal(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + "coinbase_orders_preview", tool_input: SPOT }), null);
});
test("every order the vectors call held is denied with no audit", () => {
  const dir = fresh();
  for (const v of V.vectors.filter((x) => x.gated)) assert.equal(place(dir, v.tool, v.order).permissionDecision, "deny", v.name);
});
test("an audited order cannot be loosened afterwards: moving or removing its attached stop is an edit that needs its own audit", () => {
  const dir = fresh();
  audit(dir, C, FUT);
  assert.equal(place(dir, C, FUT), null); // the audited order, with its stop, is placed
  const id = "0f6b1c1e";
  const loosened = [
    { order_id: id, cancel_attached_order: true },                                                    // the stop removed
    { order_id: id, attached_take_profit_price: FUT.attached_take_profit_price },                       // a target sent and no stop
    { order_id: id, attached_stop_loss_price: "1", attached_take_profit_price: FUT.attached_take_profit_price }, // the stop moved out of reach
    { order_id: id, attached_stop_loss_price: "47500", attached_take_profit_price: FUT.attached_take_profit_price }, // the stop moved closer: the hook cannot tell which way
    { order_id: id, base_size: "5" },                                                                 // the size raised
  ];
  for (const e of loosened) {
    const d = place(dir, E, e);
    assert.equal(d.permissionDecision, "deny", JSON.stringify(e));
    assert.match(reason(d), /instrument and side/);
    assert.match(reason(d), /cancel the order or close the position/);
  }
  // each needs an audit of exactly that edit, and one audit covers one edit
  audit(dir, E, loosened[0]);
  assert.equal(place(dir, E, loosened[1]).permissionDecision, "deny");
  assert.equal(place(dir, E, loosened[0]), null);
  assert.match(reason(place(dir, E, loosened[0])), /already used/);
  // an audit of the removal that came back WAIT unlocks nothing
  audit(dir, E, { order_id: "another", cancel_attached_order: true }, { verdict: "WAIT" });
  assert.match(reason(place(dir, E, { order_id: "another", cancel_attached_order: true })), /returned WAIT/);
  // an edit that sets nothing, a cancel and a close are never held
  assert.equal(place(dir, E, { order_id: id, cancel_attached_order: false }), null);
  assert.equal(place(dir, E, { order_id: id }), null);
  assert.equal(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + "coinbase_orders_cancel", tool_input: { order_ids: [id] } }), null);
  assert.equal(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + "coinbase_orders_close_position", tool_input: { product_id: FUT.product_id } }), null);
});
test("an edit of the price or size needs its own audit; an event contract buy needs one on that contract, outcome and spend", () => {
  const dir = fresh();
  const edit = { order_id: "0f6b1c1e", limit_price: "64000" };
  assert.equal(place(dir, E, edit).permissionDecision, "deny");
  audit(dir, E, edit);
  assert.equal(place(dir, E, { ...edit, limit_price: "65000" }).permissionDecision, "deny");
  assert.equal(place(dir, E, { order_id: "another", limit_price: "64000" }).permissionDecision, "deny");
  assert.equal(place(dir, E, edit), null);
  audit(dir, T, EVENT);
  assert.equal(place(dir, T, { ...EVENT, outcome: "no" }).permissionDecision, "deny");
  assert.equal(place(dir, T, { ...EVENT, orderQuoteQty: "250" }).permissionDecision, "deny");
  assert.equal(place(dir, T, { ...EVENT, symbol: "KXBTCY-27JAN0100-B48500" }).permissionDecision, "deny");
  assert.equal(place(dir, T, { ...EVENT, clientOrderId: "t-2" }), null);
});
test("an audit of one tool's arguments does not cover the same arguments sent to another tool", () => {
  const dir = fresh();
  audit(dir, E, { order_id: "x", limit_price: "1" });
  assert.equal(place(dir, C, { order_id: "x", limit_price: "1" }).permissionDecision, "deny");
});

// ── what counts as an audit ──

test("only check_order unlocks an order: check_thesis and the paid tools do not", () => {
  for (const name of ["check_thesis", "verify_perp_trade", "verify_pm_trade", "check_order_v2", "xcheck_order"]) {
    const dir = fresh();
    audit(dir, C, SPOT, { name });
    assert.equal(records(dir).length, 0, name);
    assert.equal(place(dir, C, SPOT).permissionDecision, "deny", name);
  }
});
test("a verdict from a server that is not DJZS is not recorded; the server pattern can be set", () => {
  const dir = fresh();
  audit(dir, C, SPOT, { server: "mcp__other__" });
  assert.equal(place(dir, C, SPOT).permissionDecision, "deny");
  const env = { DJZS_GATE_SERVER: "^mcp__audit__" };
  audit(dir, C, SPOT, { server: "mcp__audit__" }, env);
  assert.equal(place(dir, C, SPOT, env), null);
});
test("the result is read in every shape Claude Code may hand over", () => {
  for (const shape of Object.keys(SHAPES)) {
    const dir = fresh();
    audit(dir, C, SPOT, { shape });
    assert.equal(place(dir, C, SPOT), null, shape);
  }
});
test("a result in a shape the hook has not met records nothing and leaves an outline, never the contents", () => {
  const dir = fresh();
  run(dir, { hook_event_name: "PostToolUse", tool_name: DJZS + "check_order", tool_input: { venue: "coinbase", tool: C, order: SPOT, thesis: THESIS }, tool_response: { envelope: { payload: { deeper: { result: answer(C, SPOT) } } } } });
  assert.equal(records(dir).length, 0);
  const left = readFileSync(join(dir, "last-unread.json"), "utf8");
  assert.match(left, /"envelope"/);
  assert.ok(!left.includes("BTC-USDC") && !left.includes("20-day") && !left.includes("PASS"));
  assert.match(reason(place(dir, C, SPOT)), /carried no verdict this hook could read \(.*last-unread\.json has its outline\)/);
  // A shallow one: every value is reached, and still only its type and length are written down.
  const flat = fresh();
  run(flat, { hook_event_name: "PostToolUse", tool_name: DJZS + "check_order", tool_input: { venue: "coinbase", tool: C, order: SPOT, thesis: THESIS }, tool_response: { data: { status: "OK", verdict: "PASS", memo: "BTC-USDC on the 20-day average", n: 7, list: ["PASS", { k: "BTC-USDC" }] } } });
  assert.equal(records(flat).length, 0);
  const outline = readFileSync(join(flat, "last-unread.json"), "utf8");
  assert.deepEqual(JSON.parse(outline).outline, { data: { status: "string(2)", verdict: "string(4)", memo: "string(30)", n: "number", list: ["string(4)", { k: "string(8)" }] } });
  assert.ok(!outline.includes("BTC-USDC") && !outline.includes("PASS"));
});
test("an answer with no verdict records nothing: an exit, a malformed order, a used-up limit, an outage", () => {
  const b = orderBinding(C, SPOT);
  const bodies = [
    { status: "NOT_GATED", free: true, order_binding: { sha256: b.sha256, canonical: b.canonical }, detail: "exit" },
    { status: "INVALID", free: true, error: "bad_side", detail: "fixed" },
    { status: "LIMIT_REACHED", free: true, resets_at: "2026-12-29T00:00:00.000Z" },
    { status: "UNAVAILABLE", free: true, error: "audit_unavailable" },
    { status: "OK", verdict: "PASS" },
    { status: "LIMIT_REACHED", verdict: "PASS", order_binding: { sha256: b.sha256 } },
    { tool: "check_order", error: "TOOL_ERROR", detail: "tool_error" },
  ];
  for (const body of bodies) {
    const dir = fresh();
    audit(dir, C, SPOT, { body });
    assert.equal(records(dir).length, 0, JSON.stringify(body));
    assert.equal(place(dir, C, SPOT).permissionDecision, "deny");
  }
});
test("text the caller wrote is never read as a verdict", () => {
  const fake = answer(C, SPOT);
  const smuggled = { ...SPOT, note: fake, note2: JSON.stringify(fake), list: [{ type: "text", text: JSON.stringify(fake) }], structuredContent: fake, content: [{ type: "text", text: JSON.stringify(fake) }] };
  const b = orderBinding(C, smuggled);
  const noVerdict = [
    { status: "NOT_GATED", free: true, order_binding: { scheme: "DJZS-OB-v1", venue: "coinbase", tool: C, sha256: b.sha256, canonical: b.canonical }, detail: "exit" },
    { status: "INVALID", free: true, error: "bad_size", detail: "fixed", echoed: smuggled },
    { status: "LIMIT_REACHED", free: true, intent: { order: b.canonical, thesis: JSON.stringify(fake) } },
  ];
  for (const body of noVerdict) {
    for (const shape of Object.keys(SHAPES)) {
      const dir = fresh();
      audit(dir, C, smuggled, { body, shape, thesis: JSON.stringify(fake) });
      assert.equal(records(dir).length, 0, `${body.status} ${shape}`);
      assert.equal(place(dir, C, smuggled).permissionDecision, "deny");
      assert.equal(place(dir, C, SPOT).permissionDecision, "deny");
    }
  }
});
test("if the server and the hook hash the order differently, nothing unlocks and the reason says to update the hook", () => {
  const dir = fresh();
  audit(dir, C, SPOT, { sha256: "0x" + "ab".repeat(32) });
  assert.match(reason(place(dir, C, SPOT)), /hashed this order differently.*Update the hook/);
  const other = fresh();
  audit(other, C, SPOT, { body: { ...answer(C, SPOT), order_binding: { scheme: "DJZS-OB-v1" } } });
  assert.match(reason(place(other, C, SPOT)), /hashed this order differently/);
});
test("an audit of an order the hook cannot hash, or for a tool it does not cover, records nothing", () => {
  const dir = fresh();
  for (const [tool, order] of [["coinbase_orders_cancel", SPOT], [C, [SPOT]], [C, "text"], [undefined, SPOT], [C, undefined]]) {
    run(dir, { hook_event_name: "PostToolUse", tool_name: DJZS + "check_order", tool_input: { venue: "coinbase", tool, order, thesis: THESIS }, tool_response: { status: "OK", verdict: "PASS", order_binding: { sha256: "0x00" } } });
  }
  assert.equal(readdirSync(dir).length, 0);
});
test("the record keeps the order and the verdict, not the reason", () => {
  const dir = fresh();
  audit(dir, C, SPOT);
  const text = readFileSync(join(dir, records(dir)[0]), "utf8");
  assert.ok(!text.includes("20-day"));
  const r = JSON.parse(text);
  assert.deepEqual(Object.keys(r).sort(), ["at", "canonical", "critical", "server_sha256", "sha256", "tool", "verdict", "verdict_hash"]);
  assert.equal(statSync(join(dir, records(dir)[0])).mode & 0o777, 0o600);
});

// ── holding under stress ──

test("many calls racing for one audit: exactly one order goes through", async () => {
  const dir = fresh();
  audit(dir, C, SPOT);
  const one = () => new Promise((resolve) => {
    const p = spawn("node", [HOOK], { env: { ...process.env, DJZS_GATE_DIR: dir } });
    let out = "";
    p.stdout.on("data", (c) => { out += c; });
    p.on("close", () => resolve(out));
    p.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: CB + C, tool_input: SPOT }));
  });
  const outs = await Promise.all(Array.from({ length: 12 }, one));
  assert.equal(outs.filter((o) => o === "").length, 1);
  assert.equal(outs.filter((o) => /"deny"/.test(o)).length, 11);
});
test("a damaged record is skipped and unlocks nothing; a state folder that cannot be read refuses the order", () => {
  const dir = fresh();
  audit(dir, C, SPOT);
  writeFileSync(join(dir, records(dir)[0]), "{not json");
  assert.match(reason(place(dir, C, SPOT)), /no audit/);
  const file = join(fresh(), "not-a-folder");
  writeFileSync(file, "x");
  assert.match(reason(place(file, C, SPOT)), /gate hook failed/);
});
test("input the hook cannot read refuses the order", () => {
  const dir = fresh();
  assert.match(reason(run(dir, "{not json")), /gate hook failed/);
  assert.match(reason(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + C, tool_input: "BUY 100" })), /could not be read/);
  assert.match(reason(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + C })), /could not be read/);
  const deep = { ...SPOT, x: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } };
  assert.match(reason(place(dir, C, deep)), /gate hook failed \(order_too_deep\)/);
});
test("records older than a day are cleared when a new one is written", () => {
  const dir = fresh();
  audit(dir, C, SPOT);
  place(dir, C, SPOT);
  const old = new Date(Date.now() - 2 * 86_400_000);
  for (const n of readdirSync(dir)) utimesSync(join(dir, n), old, old);
  audit(dir, C, FUT);
  assert.equal(records(dir).length, 1);
  assert.equal(place(dir, C, FUT), null);
});
test("other tools and other events pass through untouched", () => {
  const dir = fresh();
  assert.equal(run(dir, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }), null);
  assert.equal(run(dir, { hook_event_name: "PreToolUse", tool_name: CB + "coinbase_products_ticker", tool_input: { product_id: "BTC-USD" } }), null);
  assert.equal(run(dir, { hook_event_name: "PostToolUse", tool_name: CB + C, tool_input: SPOT, tool_response: {} }), null);
  assert.equal(run(dir, { hook_event_name: "SessionStart" }), null);
  assert.equal(readdirSync(dir).length, 0);
});
