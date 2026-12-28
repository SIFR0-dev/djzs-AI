#!/usr/bin/env node
// DJZS audit gate hook for Claude Code. One rule: no fresh PASS matching the order, no order.
//
// Registered twice in .claude/settings.json (see hooks/README.md):
//   PostToolUse on the DJZS tools: records each verdict the gate returned.
//   PreToolUse  on Coinbase order tools: denies an order no recorded PASS covers.
//
// It only ever subtracts permission. It never prints "allow", so Claude Code's own
// permission prompt and Coinbase's preview, limits and confirmation still apply.
// Exits and cancels are never gated. Any internal error denies the order.
//
// No dependencies, no network, no keys. Node 18+.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

const STATE = process.env.DJZS_GATE_STATE || join(homedir(), ".djzs-gate", "passes.json");
const TTL_S = Number(process.env.DJZS_GATE_TTL_S || 900);
const DJZS_SERVER = new RegExp(process.env.DJZS_GATE_SERVER || "djzs", "i");

const AUDIT_TOOL = /(?:^|__)(check_thesis|verify_perp_trade|verify_pm_trade)$/;
const ORDER_TOOL = /(?:^|__)coinbase_(orders_create|orders_edit|trading_orders_create)$/;
const SPOT_PAIR = /^[A-Z0-9]+-(USD|USDC|USDT|EUR|GBP|BTC|ETH)$/;

function load() {
  if (!existsSync(STATE)) return [];
  const rows = JSON.parse(readFileSync(STATE, "utf8"));
  return Array.isArray(rows) ? rows : [];
}
function save(rows) {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify(rows.slice(-200), null, 1));
}

// The verdict object can arrive as an object, a JSON string, or MCP content blocks.
function findVerdict(node, depth = 0) {
  if (node == null || depth > 8) return null;
  if (typeof node === "string") {
    const t = node.trim();
    if (!t.startsWith("{") && !t.startsWith("[")) return null;
    try { return findVerdict(JSON.parse(t), depth + 1); } catch { return null; }
  }
  if (Array.isArray(node)) {
    for (const item of node) { const hit = findVerdict(item, depth + 1); if (hit) return hit; }
    return null;
  }
  if (typeof node === "object") {
    if (typeof node.verdict === "string" && /^(PASS|WAIT|FAIL)$/.test(node.verdict)) return node;
    for (const value of Object.values(node)) { const hit = findVerdict(value, depth + 1); if (hit) return hit; }
  }
  return null;
}

function hasCritical(v) {
  const detail = Array.isArray(v.flags_detail) ? v.flags_detail : [];
  return detail.some((f) => String(f && (f.severity || f.level) || "").toUpperCase() === "CRITICAL");
}

// Only a number the memo labels as the size counts. A bare number does not: "20-day average",
// a stop at 47,500 or a target at 53,000 must never stand in for the order's size.
const SIZE_LABEL = /\b(size|spend|notional|amount|quantity|qty|contracts|shares)\b\s*(?:is|of|[:=])?\s*(\$)?\s*(\d[\d,]*(?:\.\d+)?)(?:[ \t]*([A-Za-z][A-Za-z0-9]{1,9}))?/gi;
const MONEY = { usd: "USD", usdc: "USDC", usdt: "USDT", dollar: "USD", dollars: "USD", eur: "EUR", gbp: "GBP" };
const COUNT = { contract: "CONTRACTS", contracts: "CONTRACTS", share: "SHARES", shares: "SHARES" };

// The unit a labelled figure carries, or "" when it carries none. A trailing ordinary word
// ("Size: 1 after adds") is not a unit; a ticker (BTC) or a known unit word is.
function unitOf(label, dollarSign, token, tickers = []) {
  const t = String(token || "").toLowerCase();
  if (MONEY[t]) return MONEY[t];
  if (COUNT[t]) return COUNT[t];
  if (token && (token === token.toUpperCase() || tickers.includes(token.toUpperCase()))) return token.toUpperCase();
  if (dollarSign) return "USD";
  return COUNT[String(label).toLowerCase()] || "";
}
function labelledSizes(text, tickers) {
  return [...String(text).matchAll(SIZE_LABEL)]
    .map((m) => ({ n: Number(m[3].replace(/,/g, "")), unit: unitOf(m[1], m[2], m[4], tickers) }))
    .filter((x) => Number.isFinite(x.n));
}

// One audit covers one size, in one unit.
//   want.units: the units the order's size may be stated in.
//   want.bare:  whether a labelled figure with no unit is acceptable (true only for sizes in
//               quote currency; a base-asset size must name the asset, or 1 USD would cover 1 BTC).
// A memo that labels two different figures, or two different units, covers nothing.
function sizeMatches(r, size, want) {
  if (!Number.isFinite(size)) return false;
  const labelled = labelledSizes(r.memo, want.tickers);
  if (labelled.length === 0) return want.bare && r.size === size;
  if (new Set(labelled.map((x) => x.n)).size > 1) return false;
  const units = [...new Set(labelled.map((x) => x.unit).filter(Boolean))];
  if (units.length > 1) return false;
  if (labelled[0].n !== size) return false;
  return units.length === 0 ? want.bare : want.units.includes(units[0]);
}
const DOLLARS = ["USD", "USDC", "USDT"];

function record(input) {
  const tool = String(input.tool_name || "");
  const m = AUDIT_TOOL.exec(tool);
  if (!m || !DJZS_SERVER.test(tool)) return;
  const v = findVerdict(input.tool_response);
  if (!v) return; // refusal, quota message or error: nothing to record, so nothing unlocks
  const args = input.tool_input || {};
  const memo = typeof args.thesis === "string" ? args.thesis
    : typeof args.intent === "string" ? args.intent
    : JSON.stringify(args.intent ?? args);
  const kindRaw = m[1] === "verify_pm_trade" ? "pm" : m[1] === "verify_perp_trade" ? "perp" : String(v.kind || args.kind || "");
  const sizeField = (Array.isArray(v.fields_read) ? v.fields_read : []).find((f) => f && f.field === "position_size" && f.state === "present");
  const rows = load();
  rows.push({
    at: Date.now(),
    tool: m[1],
    kind: /^(pm|prediction)/i.test(kindRaw) ? "pm" : "perp",
    verdict: v.verdict,
    critical: hasCritical(v),
    attested: v.attested === true || (m[1] !== "check_thesis" && v.free !== true),
    verdict_hash: typeof v.verdict_hash === "string" ? v.verdict_hash : null,
    memo,
    size: sizeField && Number.isFinite(Number(sizeField.value)) ? Number(sizeField.value) : null,
    used: false,
  });
  save(rows);
}

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `DJZS gate: ${reason}`,
    },
  }));
}

// Returns null when the order is not gated, or a list of tests a PASS must meet.
function requirements(kind, a) {
  if (kind === "orders_create") {
    if (a.reduce_only === true) return null;
    const pid = String(a.product_id || "");
    const side = String(a.side || "").toUpperCase();
    const spotLike = a.product_type === "SPOT" || a.product_type === "EQUITY" || (!a.product_type && SPOT_PAIR.test(pid.toUpperCase()));
    if (side === "SELL" && spotLike) return null; // selling a holding is an exit
    const inQuote = a.quote_size != null;
    const size = Number(inQuote ? a.quote_size : a.base_size);
    const [base, quote] = [pid.split("-")[0].toUpperCase(), (pid.split("-")[1] || "").toUpperCase()];
    const want = inQuote
      ? { bare: true, tickers: [base, quote], units: DOLLARS.includes(quote) || !SPOT_PAIR.test(pid.toUpperCase()) ? DOLLARS : [quote] }
        : { bare: false, tickers: [base, quote], units: a.product_type === "EQUITY" ? [base, "SHARES"] : spotLike ? [base] : [base, "CONTRACTS"] };
    const shown = inQuote ? `${a.quote_size} ${want.units[0]}` : `${a.base_size} ${want.units[want.units.length - 1] === "CONTRACTS" ? "contracts" : want.units[want.units.length - 1] === "SHARES" ? "shares" : base}`;
    return {
      kind: "perp", label: `${side} ${pid}`,
      tests: [
        ["names the product " + pid, (r) => pid !== "" && r.memo.toUpperCase().includes(pid.toUpperCase())],
        ["states the side " + side, (r) => (side === "BUY" ? /\b(buy|long)\b/i : /\b(sell|short)\b/i).test(r.memo)],
        [`labels the size as "Size: ${shown}" and labels no other size or unit`, (r) => sizeMatches(r, size, want)],
      ],
    };
  }
  if (kind === "orders_edit") {
    if (a.base_size == null && a.limit_price == null) return null; // exit legs only
    const id = String(a.order_id || "");
    return {
      kind: "perp", label: `edit of order ${id}`,
      tests: [["names the order id " + id, (r) => id !== "" && r.memo.includes(id)]],
    };
  }
  // trading_orders_create (event contracts)
  if (String(a.side || "").toLowerCase() !== "buy") return null; // a sell closes
  const symbol = String(a.symbol || "");
  const outcome = String(a.outcome || "").toLowerCase();
  const spend = Number(a.orderQuoteQty);
  return {
    kind: "pm", label: `buy ${outcome} ${symbol}`,
    tests: [
      ["names the contract " + symbol, (r) => symbol !== "" && r.memo.toUpperCase().includes(symbol.toUpperCase())],
      ["states the outcome " + outcome, (r) => new RegExp(`\\b${outcome}\\b`, "i").test(r.memo)],
      [`labels the spend as "Spend: ${a.orderQuoteQty} USD" and labels no other size or unit`, (r) => sizeMatches(r, spend, { bare: true, units: DOLLARS })],
    ],
  };
}

function gate(input) {
  const m = ORDER_TOOL.exec(String(input.tool_name || ""));
  if (!m) return;
  const need = requirements(m[1], input.tool_input || {});
  if (!need) return;
  const rows = load();
  const now = Date.now();
  const fresh = rows.filter((r) => !r.used && now - r.at <= TTL_S * 1000 && r.kind === need.kind);
  if (fresh.length === 0) {
    return deny(`no audit in the last ${Math.round(TTL_S / 60)} minutes covers ${need.label}. Run the DJZS check on the full memo first (check_thesis is free). One audit covers one order.`);
  }
  let closest = null;
  for (const r of fresh.slice().reverse()) {
    const missed = need.tests.filter(([, test]) => !test(r)).map(([name]) => name);
    if (missed.length === 0) {
      if (r.verdict !== "PASS" || r.critical) {
        return deny(`the audit of ${need.label} returned ${r.verdict}${r.critical ? " with a critical defect" : ""}. Fix the memo and audit again; do not place this order.`);
      }
      r.used = true;
      save(rows);
      return; // no output: the normal permission flow and Coinbase's own checks continue
    }
    if (!closest || missed.length < closest.length) closest = missed;
  }
  deny(`no recent audit matches ${need.label}. The audited memo must be one that ${closest.join(", ")}. Audit the order as it will be placed.`);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  let input = {};
  let event = "";
  try {
    input = JSON.parse(raw || "{}");
    event = String(input.hook_event_name || "");
    if (event === "PostToolUse") record(input);
    else if (event === "PreToolUse") gate(input);
  } catch (err) {
    if (event !== "PostToolUse") deny(`the gate hook failed (${String(err && err.message || err).slice(0, 120)}), so the order is refused.`);
  }
});
