// node --test skills/djzs-audit-gate/hooks/plugin.test.mjs
//
// The one-step install: this folder is a Claude Code plugin (and a one-plugin marketplace).
// These tests hold the packaging to the hook it wraps, so the plugin and the install by hand
// cannot drift apart, and they run the hook the way the plugin runs it.
//
// What they cannot do: start Claude Code. `claude plugin validate` checks the manifests, and the
// two checks in README.md ("Check that it holds") are the test inside a live session.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ORDER_TOOLS, orderBinding } from "./djzs-gate-hook.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HOOKS_DIR);
const json = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const plugin = json(".claude-plugin/plugin.json");
const market = json(".claude-plugin/marketplace.json");
const hooks = json("hooks/hooks.json");
const mcp = json(".mcp.json");
const skill = readFileSync(join(ROOT, "SKILL.md"), "utf8");
const readme = readFileSync(join(HOOKS_DIR, "README.md"), "utf8");

const PLUGIN = "djzs-audit-gate";
// Names a tool can arrive under: a server added by hand, the plugin's own server, a connector.
const CHECK_NAMES = ["mcp__djzs__check_order", `mcp__plugin_${PLUGIN}_djzs__check_order`];
const VENUE_SERVERS = ["mcp__coinbase__", "mcp__Coinbase_MCP__", "mcp__claude_ai_Coinbase__", "mcp__plugin_some-plugin_coinbase__"];
// Claude Code tests a matcher that has regex characters with RegExp.prototype.test: a match anywhere.
const matches = (matcher, name) => new RegExp(matcher).test(name);

test("one name everywhere: the manifest, the marketplace entry and the skill", () => {
  assert.equal(plugin.name, PLUGIN);
  assert.equal(market.plugins.length, 1);
  assert.equal(market.plugins[0].name, plugin.name, "the entry name is the install id, so it must equal the manifest name");
  assert.equal(market.plugins[0].source, "./", "the plugin is the repository root");
  assert.match(skill, new RegExp(`^name: ${PLUGIN}$`, "m"));
  assert.equal(market.name, "djzs");
});

test("the plugin's version is the skill's version", () => {
  const m = /^\s+version: "([^"]+)"$/m.exec(skill);
  assert.ok(m, "SKILL.md states a version");
  assert.equal(plugin.version, m[1]);
});

test("the plugin connects one server: djzs.ai's, and nothing of the venue's", () => {
  assert.deepEqual(Object.keys(mcp.mcpServers), ["djzs"]);
  assert.deepEqual(mcp.mcpServers.djzs, { type: "http", url: "https://mcp.djzs.ai/mcp" });
  assert.deepEqual(plugin.network, { hosts: ["mcp.djzs.ai"] });
  assert.doesNotMatch(JSON.stringify(mcp), /coinbase/i, "the venue's server is the user's to connect");
});

test("the gate is wired to the three held tools under any server name, and to nothing else", () => {
  const pre = hooks.hooks.PreToolUse;
  assert.equal(pre.length, 1);
  for (const server of VENUE_SERVERS) for (const tool of ORDER_TOOLS) assert.ok(matches(pre[0].matcher, server + tool), server + tool);
  for (const free of ["coinbase_orders_cancel", "coinbase_orders_close_position", "coinbase_orders_preview", "coinbase_orders_list", "coinbase_convert_execute", "coinbase_transfer"]) {
    assert.ok(!matches(pre[0].matcher, "mcp__coinbase__" + free), free + " must not start the gate");
  }
  for (const other of ["Bash", "Write", "mcp__djzs__check_order", "mcp__djzs__check_thesis"]) assert.ok(!matches(pre[0].matcher, other), other);
});

test("the record is wired to check_order from a server added by hand and from the plugin's own", () => {
  const post = hooks.hooks.PostToolUse;
  assert.equal(post.length, 1);
  for (const name of CHECK_NAMES) assert.ok(matches(post[0].matcher, name), name);
  for (const other of ["mcp__djzs__check_thesis", "mcp__djzs__verify_perp_trade", "mcp__coinbase__coinbase_orders_create"]) assert.ok(!matches(post[0].matcher, other), other);
});

test("both hooks run this hook file from the plugin's own folder, and the gate fails closed", () => {
  for (const event of ["PreToolUse", "PostToolUse"]) {
    const h = hooks.hooks[event][0].hooks;
    assert.equal(h.length, 1);
    assert.equal(h[0].type, "command");
    assert.equal(h[0].command, "node");
    assert.deepEqual(h[0].args, ["${CLAUDE_PLUGIN_ROOT}/hooks/djzs-gate-hook.mjs"]);
  }
  assert.ok(existsSync(join(ROOT, "hooks", "djzs-gate-hook.mjs")));
  assert.equal(hooks.hooks.PreToolUse[0].hooks[0].onFailure, "block", "a hook that cannot start must refuse the order");
});

test("the install by hand in hooks/README.md wires the same matchers the plugin does", () => {
  const block = /```json\n([\s\S]*?)\n\s*```/.exec(readme);
  assert.ok(block, "README.md shows the settings to merge");
  const manual = JSON.parse(block[1]);
  for (const event of ["PreToolUse", "PostToolUse"]) {
    assert.equal(manual.hooks[event][0].matcher, hooks.hooks[event][0].matcher, event);
  }
  assert.equal(manual.hooks.PreToolUse[0].hooks[0].onFailure, "block");
});

test("nothing in the folder stops a client from installing it", () => {
  // claude.ai and Cowork do not install a plugin that has a bin/ directory; a CLAUDE.md here is never loaded.
  const top = readdirSync(ROOT);
  assert.ok(!top.includes("bin"));
  assert.ok(!top.includes("CLAUDE.md"));
  assert.ok(top.includes("README.md"));
  assert.ok(existsSync(join(ROOT, plugin.icon)), "the icon the manifest names exists");
  for (const key of ["homepage", "documentationUrl", "privacyPolicyUrl", "termsOfServiceUrl"]) assert.match(plugin[key], /^https:\/\/djzs\.ai\//, key);
});

test("the hook cannot send anything: it loads only local modules and calls nothing that reaches a network or a process", () => {
  const src = readFileSync(join(HOOKS_DIR, "djzs-gate-hook.mjs"), "utf8");
  const imported = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)";?$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(imported, ["node:crypto", "node:fs", "node:os", "node:path", "node:url"]);
  // No dynamic import or require, and none of the ways to open a connection or start a program.
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  for (const word of ["import(", "require(", "fetch(", "XMLHttpRequest", "WebSocket", "child_process", "node:http", "node:https", "node:net", "node:tls", "node:dgram", "node:dns", "worker_threads", "process.binding"]) {
    assert.ok(!code.includes(word), word);
  }
  // The README says so in these words.
  assert.match(readFileSync(join(ROOT, "README.md"), "utf8"), /The hook sends nothing\./);
});

// ── the hook, run the way the plugin runs it ─────────────────────────────────────────────────────────────

const HOOK = hooks.hooks.PreToolUse[0].hooks[0].args[0].replace("${CLAUDE_PLUGIN_ROOT}", ROOT);
const run = (dir, payload) => {
  const out = spawnSync(hooks.hooks.PreToolUse[0].hooks[0].command, [HOOK], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, DJZS_GATE_DIR: dir, CLAUDE_PLUGIN_ROOT: ROOT } });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim() ? JSON.parse(out.stdout).hookSpecificOutput : null;
};
const ORDER = { product_id: "DEMO-20DEC30-CDE", product_type: "FUTURE", side: "BUY", type: "limit", base_size: "1", limit_price: "100", attached_stop_loss_price: "97" };
const answer = (verdict) => {
  const b = orderBinding("coinbase_orders_create", ORDER);
  const o = { status: "OK", free: true, attested: false, verdict, risk_score: 0, flags_detail: [], order_binding: { scheme: b.scheme, venue: b.venue, tool: b.tool, sha256: b.sha256, canonical: b.canonical } };
  return { content: [{ type: "text", text: JSON.stringify(o, null, 2) }], structuredContent: o };
};
const place = (dir, server = "mcp__Coinbase_MCP__") => run(dir, { hook_event_name: "PreToolUse", tool_name: server + "coinbase_orders_create", tool_input: ORDER });
const check = (dir, toolName, verdict = "PASS") => run(dir, { hook_event_name: "PostToolUse", tool_name: toolName, tool_input: { venue: "coinbase", tool: "coinbase_orders_create", order: ORDER, thesis: "TEST VECTOR, not a real order." }, tool_response: answer(verdict) });

test("with the plugin's own server: refused, checked, let through once, refused again", () => {
  const dir = mkdtempSync(join(tmpdir(), "djzs-plugin-"));
  const first = place(dir);
  assert.equal(first.permissionDecision, "deny");
  assert.match(first.permissionDecisionReason, /^DJZS gate: no audit in the last 15 minutes covers this exact order\./);
  assert.equal(check(dir, `mcp__plugin_${PLUGIN}_djzs__check_order`), null, "recording prints nothing");
  assert.equal(place(dir), null, "a PASS for this exact order lets it through: the hook prints nothing and never prints allow");
  assert.match(place(dir).permissionDecisionReason, /already used by an order/);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith("audit-")).map((n) => n.replace(/^audit-\d+-[0-9a-f]+/, "audit")), ["audit.json.used"]);
});

test("the venue's server can be connected under any name: each is held the same way", () => {
  for (const server of VENUE_SERVERS) {
    const dir = mkdtempSync(join(tmpdir(), "djzs-plugin-"));
    assert.equal(place(dir, server).permissionDecision, "deny", server);
    check(dir, "mcp__djzs__check_order");
    assert.equal(place(dir, server), null, server);
  }
});

test("a check from a server that is not named djzs unlocks nothing, plugin or not", () => {
  const dir = mkdtempSync(join(tmpdir(), "djzs-plugin-"));
  check(dir, "mcp__plugin_other-plugin_audit__check_order");
  check(dir, "mcp__audit__check_order");
  assert.equal(place(dir).permissionDecision, "deny");
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith("audit-")), []);
});

test("a WAIT recorded through the plugin's server still refuses the order", () => {
  const dir = mkdtempSync(join(tmpdir(), "djzs-plugin-"));
  check(dir, `mcp__plugin_${PLUGIN}_djzs__check_order`, "WAIT");
  assert.match(place(dir).permissionDecisionReason, /returned WAIT/);
});
