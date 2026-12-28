#!/usr/bin/env node
// DJZS audit gate hook for Claude Code. One rule: no fresh PASS for this exact order, no order.
//
// Registered twice in .claude/settings.json (see hooks/README.md):
//   PostToolUse on the DJZS `check_order` tool: records the verdict under the hash of the order it was given for.
//   PreToolUse  on the Coinbase order tools: hashes the order about to be sent and looks for that hash.
//
// The match is arithmetic, not reading. Both sides hash the order's own arguments in one canonical form
// (DJZS-OB-v1, below). Same arguments, same hash; change a size, a price, a stop or the product and it is a
// different order with no audit. Nothing in a memo's wording can make one order stand in for another.
//
// It only ever subtracts permission. It never prints "allow", so Claude Code's own permission prompt and
// Coinbase's preview, limits and confirmation still apply. Exits and cancels are never gated.
// Any internal error refuses the order.
//
// No dependencies, no network, no keys. Node 18+.

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// ── DJZS-OB-v1: one hash for one venue order ─────────────────────────────────────────────────────────────
// This block must give the same answers as djzs-trust-mcp/src/order-binding.ts in SIFR0-dev/djzs-AI, which
// states the rule in full. order-binding.vectors.json, beside this file, holds both to them.

export const ORDER_BINDING_SCHEME = "DJZS-OB-v1";
export const ORDER_TOOLS = ["coinbase_orders_create", "coinbase_orders_edit", "coinbase_trading_orders_create"];
export const ORDER_IGNORED_KEYS = ["client_order_id", "clientOrderId"];
export const ORDER_DECIMAL_KEYS = [
  "quote_size", "base_size", "limit_price", "stop_price", "attached_stop_loss_price", "attached_take_profit_price",
  "min_price", "max_price", "allocated_margin", "orderQty", "orderQuoteQty",
];
export const ORDER_EDIT_TERM_KEYS = ["base_size", "limit_price", "attached_stop_loss_price", "attached_take_profit_price"];
const SPOT_PAIR_RE = /^[A-Z0-9]+-(USD|USDC|USDT|EUR|GBP|BTC|ETH)$/;
const ORDER_MAX_DEPTH = 6;
const PLAIN_DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;
const EXPONENT = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i;

export function canonicalDecimal(text) {
  const m = PLAIN_DECIMAL.exec(text);
  if (!m) return null;
  const int = m[2].replace(/^0+(?=\d)/, "");
  const frac = (m[3] ?? "").replace(/0+$/, "");
  const body = frac ? `${int}.${frac}` : int;
  return body === "0" ? "0" : `${m[1]}${body}`;
}

export function numberToDecimalText(n) {
  const s = String(n);
  const m = EXPONENT.exec(s);
  if (!m) return s;
  const digits = m[2] + (m[3] ?? "");
  const point = m[2].length + Number(m[4]);
  if (point <= 0) return `${m[1]}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${m[1]}${digits}${"0".repeat(point - digits.length)}`;
  return `${m[1]}${digits.slice(0, point)}.${digits.slice(point)}`;
}

function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function canon(v, depth, decimal) {
  if (depth > ORDER_MAX_DEPTH) throw new Error("order_too_deep");
  if (typeof v === "string") {
    const d = decimal ? canonicalDecimal(v) : null;
    return JSON.stringify(d ?? v);
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("order_value_unsupported");
    if (decimal) {
      const d = canonicalDecimal(numberToDecimalText(v));
      if (d !== null) return JSON.stringify(d);
    }
    return JSON.stringify(v);
  }
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v)) return `[${v.map((x) => (x === null || x === undefined ? "null" : canon(x, depth + 1, false))).join(",")}]`;
  if (isPlainObject(v)) {
    const keys = Object.keys(v).filter((k) => v[k] !== null && v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(v[k], depth + 1, false)}`).join(",")}}`;
  }
  throw new Error("order_value_unsupported");
}

export function canonicalOrder(tool, order) {
  if (!ORDER_TOOLS.includes(tool)) throw new Error("order_tool_unknown");
  if (!isPlainObject(order)) throw new Error("order_not_an_object");
  const keys = Object.keys(order)
    .filter((k) => !ORDER_IGNORED_KEYS.includes(k) && order[k] !== null && order[k] !== undefined)
    .sort();
  const body = keys.map((k) => `${JSON.stringify(k)}:${canon(order[k], 1, ORDER_DECIMAL_KEYS.includes(k))}`).join(",");
  return `{"order":{${body}},"scheme":${JSON.stringify(ORDER_BINDING_SCHEME)},"tool":${JSON.stringify(tool)},"venue":"coinbase"}`;
}

export function orderBinding(tool, order) {
  const canonical = canonicalOrder(tool, order);
  return { sha256: "0x" + createHash("sha256").update(canonical, "utf8").digest("hex"), canonical };
}

function orderIsSpotLike(order) {
  const type = order.product_type;
  if (type === "SPOT" || type === "EQUITY") return true;
  if (type !== null && type !== undefined) return false;
  return SPOT_PAIR_RE.test(String(order.product_id ?? "").toUpperCase());
}

// Does the gate hold this order? An order that opens or increases exposure, and an edit that changes any term
// of an open order: size, price, or the attached stop and target. The order being edited is not in the
// arguments, so a stop moved away or removed cannot be told from one moved closer: every such edit is held.
// A gate must not stand between a trader and an exit: a cancel and a close never reach this function.
export function orderIsGated(tool, order) {
  if (tool === "coinbase_orders_create") {
    if (order.reduce_only === true) return false;
    if (order.side === "SELL" && orderIsSpotLike(order)) return false;
    return true;
  }
  if (tool === "coinbase_orders_edit") {
    const set = (k) => order[k] !== null && order[k] !== undefined;
    return ORDER_EDIT_TERM_KEYS.some(set) || (set("cancel_attached_order") && order.cancel_attached_order !== false);
  }
  return order.side !== "sell";
}

// ── the hook ─────────────────────────────────────────────────────────────────────────────────────────────

const DIR = process.env.DJZS_GATE_DIR || join(homedir(), ".djzs-gate");
const TTL_S = Number.isFinite(Number(process.env.DJZS_GATE_TTL_S)) && Number(process.env.DJZS_GATE_TTL_S) > 0 ? Number(process.env.DJZS_GATE_TTL_S) : 900;
const DJZS_SERVER = new RegExp(process.env.DJZS_GATE_SERVER || "djzs", "i");

const AUDIT_TOOL = /(?:^|__)check_order$/;
const ORDER_TOOL = /(?:^|__)(coinbase_(?:orders_create|orders_edit|trading_orders_create))$/;
const RECORD = /^audit-\d+-[0-9a-f]+\.json$/;
const UNREAD = "last-unread.json";
const DAY_MS = 86_400_000;

// Where a check_order result can sit in what Claude Code hands this hook: the result object itself, its
// structuredContent, or JSON text in its content blocks. Only those places are read. The result also carries
// text the caller wrote (the order, the thesis); none of it is searched for a verdict.
function verdictObject(response) {
  const tried = new Set();
  const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
  const visit = (node, depth) => {
    if (depth > 3 || node === null || node === undefined) return null;
    if (typeof node === "string") return node.trimStart().startsWith("{") || node.trimStart().startsWith("[") ? visit(parse(node), depth + 1) : null;
    if (typeof node !== "object" || tried.has(node)) return null;
    tried.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = item && typeof item === "object" && typeof item.text === "string" ? visit(item.text, depth + 1) : null;
        if (hit) return hit;
      }
      return null;
    }
    if (node.status === "OK" && typeof node.verdict === "string" && isPlainObject(node.order_binding)) return node;
    return visit(node.structuredContent, depth + 1) ?? visit(node.content, depth + 1);
  };
  return visit(response, 0);
}

// The outline of a value: types and key names only, never contents. Written when a result cannot be read.
function outline(v, depth = 0) {
  if (v === null) return "null";
  if (Array.isArray(v)) return depth > 3 ? "array" : v.slice(0, 5).map((x) => outline(x, depth + 1));
  if (typeof v === "object") return depth > 3 ? "object" : Object.fromEntries(Object.keys(v).slice(0, 30).map((k) => [k, outline(v[k], depth + 1)]));
  return typeof v === "string" ? `string(${v.length})` : typeof v;
}

function ensureDir() {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
}

function writeAtomic(name, data) {
  ensureDir();
  const tmp = join(DIR, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, join(DIR, name));
}

function prune(now) {
  let names = [];
  try { names = readdirSync(DIR); } catch { return; }
  for (const name of names) {
    if (!name.startsWith("audit-") && !name.startsWith(".tmp-")) continue;
    try { if (now - statSync(join(DIR, name)).mtimeMs > DAY_MS) unlinkSync(join(DIR, name)); } catch { /* best effort */ }
  }
}

function record(input) {
  const tool = String(input.tool_name || "");
  if (!AUDIT_TOOL.test(tool) || !DJZS_SERVER.test(tool)) return;
  const args = isPlainObject(input.tool_input) ? input.tool_input : {};
  const now = Date.now();
  let local;
  try { local = orderBinding(args.tool, args.order); } catch { return; } // an order the server also refused
  const v = verdictObject(input.tool_response);
  if (!v) {
    // No verdict in a shape this hook knows: an INVALID, NOT_GATED or LIMIT_REACHED answer, or a result
    // format it has not met. Nothing is recorded, so nothing unlocks. The outline says which, for a human.
    try { writeAtomic(UNREAD, { at: now, tool: args.tool, outline: outline(input.tool_response) }); } catch { /* best effort */ }
    return;
  }
  const detail = Array.isArray(v.flags_detail) ? v.flags_detail : [];
  writeAtomic(`audit-${now}-${randomBytes(6).toString("hex")}.json`, {
    at: now,
    tool: args.tool,
    sha256: local.sha256,
    canonical: local.canonical,
    // The server hashed the order too. If the two disagree, this record can never unlock an order.
    server_sha256: typeof v.order_binding.sha256 === "string" ? v.order_binding.sha256.toLowerCase() : null,
    verdict: v.verdict,
    critical: detail.some((f) => String((f && (f.severity || f.level)) || "").toUpperCase() === "CRITICAL"),
    verdict_hash: typeof v.verdict_hash === "string" ? v.verdict_hash : null,
  });
  prune(now);
}

function loadRecords(now) {
  let names = [];
  try { names = readdirSync(DIR); } catch (e) { if (e && e.code === "ENOENT") return { fresh: [], used: [] }; throw e; }
  const fresh = [], used = [];
  for (const name of names) {
    const isUsed = name.endsWith(".used");
    if (!RECORD.test(isUsed ? name.slice(0, -5) : name)) continue;
    let r;
    try { r = JSON.parse(readFileSync(join(DIR, name), "utf8")); } catch { continue; } // unreadable: it cannot unlock anything
    if (!r || typeof r.at !== "number" || typeof r.sha256 !== "string" || now - r.at > TTL_S * 1000 || r.at > now + 60_000) continue;
    (isUsed ? used : fresh).push({ ...r, name });
  }
  const newest = (a, b) => b.at - a.at;
  return { fresh: fresh.sort(newest), used: used.sort(newest) };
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

function differingKeys(auditedCanonical, sentCanonical) {
  try {
    const a = JSON.parse(auditedCanonical).order, b = JSON.parse(sentCanonical).order;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
  } catch { return []; }
}

const HOW = (tool) => `Call check_order on the DJZS server with venue "coinbase", tool "${tool}" and order set to exactly the arguments of this call, plus the user's reason and what would prove it wrong.${tool === "coinbase_orders_edit" ? " For an edit, also send the open order's instrument and side (long or short). To get out instead, cancel the order or close the position: neither is held." : ""}`;

function gate(input) {
  const m = ORDER_TOOL.exec(String(input.tool_name || ""));
  if (!m) return;
  const tool = m[1];
  const order = input.tool_input;
  if (!isPlainObject(order)) return deny("the order's arguments could not be read, so the order is refused.");
  if (!orderIsGated(tool, order)) return; // an exit, or an edit that sets nothing: never held
  const sent = orderBinding(tool, order);
  const now = Date.now();
  const { fresh, used } = loadRecords(now);
  const minutes = Math.round(TTL_S / 60);

  let raced = false;
  for (const r of fresh.filter((x) => x.sha256 === sent.sha256 && x.tool === tool)) {
    if (r.server_sha256 !== r.sha256) {
      return deny("the DJZS server and this hook hashed this order differently, so the audit cannot be trusted to be about it. Update the hook from the djzs-audit-gate repository; do not place this order.");
    }
    if (r.verdict !== "PASS" || r.critical) {
      return deny(`the audit of this exact order returned ${r.verdict}${r.critical ? " with a critical defect" : ""}. Fix what it named and run check_order again; do not place this order.`);
    }
    // Claim it. A rename happens once: if two calls race for one audit, exactly one gets it.
    try { renameSync(join(DIR, r.name), join(DIR, `${r.name}.used`)); } catch (e) { if (e && e.code === "ENOENT") { raced = true; continue; } throw e; }
    return; // no output: the normal permission flow and Coinbase's own checks continue
  }

  if (raced || used.some((x) => x.sha256 === sent.sha256 && x.tool === tool)) {
    return deny(`the audit of this order was already used by an order. One audit covers one order. ${HOW(tool)}`);
  }
  const near = fresh.find((x) => x.tool === tool);
  if (near) {
    const keys = differingKeys(near.canonical, sent.canonical);
    return deny(`the newest audit is of a different order${keys.length ? ` (these arguments differ: ${keys.slice(0, 8).join(", ")})` : ""}. An audit covers the order exactly as it was checked. ${HOW(tool)}`);
  }
  let unread = "";
  try {
    const u = JSON.parse(readFileSync(join(DIR, UNREAD), "utf8"));
    if (u && typeof u.at === "number" && now - u.at <= TTL_S * 1000) unread = ` A check_order answer arrived ${Math.round((now - u.at) / 1000)} seconds ago that carried no verdict this hook could read (${join(DIR, UNREAD)} has its outline).`;
  } catch { /* none */ }
  deny(`no audit in the last ${minutes} minutes covers this exact order. ${HOW(tool)} One audit covers one order.${unread}`);
}

function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    let event = "";
    try {
      const input = JSON.parse(raw || "{}");
      event = String(input.hook_event_name || "");
      if (event === "PostToolUse") record(input);
      else if (event === "PreToolUse") gate(input);
    } catch (err) {
      if (event !== "PostToolUse") deny(`the gate hook failed (${String((err && err.message) || err).slice(0, 120)}), so the order is refused.`);
    }
  });
}

// Run as the hook unless this file was imported (the tests import the hashing above). If that cannot be told,
// run: a hook that does nothing is a hook that lets every order through.
function invokedDirectly() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return true; }
}
if (invokedDirectly()) main();
