/**
 * MCP handshake + tool metadata, checked against the BUILT Worker bundle in Miniflare, through the
 * real /mcp transport. Holds the directory-compatibility fixes of 2026-11-20:
 *   - initialize returns serverInfo.title / description / websiteUrl / icons (SVG + >=128px) and
 *     non-empty instructions, with name/version and the tools capability unchanged;
 *   - the agent card names every one of those tools, free ones marked free (2026-12-27);
 *   - every tool declares boolean readOnlyHint / destructiveHint / idempotentHint / openWorldHint,
 *     a title, and an outputSchema;
 *   - every SUCCESSFUL call returns structuredContent that the SDK accepts against that schema
 *     (a paid result is validated after settlement, so a schema miss would cost the payer a verdict).
 *
 * ZERO keys, ZERO egress: every outbound host is stubbed or refused, like error-leak.bundle.test.mjs.
 * Run from djzs-trust-mcp/:   npx tsx test/mcp-metadata.bundle.test.mjs
 *   DJZS_BUNDLE=<path/to/index.js> to test an already-built bundle; otherwise it builds one with
 *   `wrangler deploy --dry-run` (no login, no secrets, no deploy).
 */
import { execFileSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Miniflare } from "miniflare"
import { answerTrustRead, HISTORY_13 } from "./trust-rpc-stub.mjs"

setTimeout(() => { console.error("MCP-METADATA: TIMEOUT after 180s"); process.exit(1) }, 180_000).unref()

let checks = 0
const failures = []
function check(name, cond, detail) {
  checks++
  if (cond) console.log(`  ok   ${name}`)
  else { failures.push(name); console.error(`  FAIL ${name}${detail ? ` :: ${String(detail).slice(0, 300)}` : ""}`) }
}

let bundle = process.env.DJZS_BUNDLE
if (!bundle) {
  const out = mkdtempSync(path.join(tmpdir(), "djzs-meta-"))
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", out], { stdio: "ignore", cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, DJZS_BUILD_ONLY: "1" } })
  bundle = path.join(out, "index.js")
}
if (!existsSync(bundle)) throw new Error(`bundle not found: ${bundle}`)

const F = (state, value, quote) => state === "present" ? { state, value } : state === "absent" && quote ? { state, quote } : { state }
const PM_X = { agent_type: "trader", intended_action: "buy YES", audit_context: "prediction_market", leverage: F("absent"), position_size: F("present", 250), stop_loss: F("present", "daily close below 66000"), take_profit: F("unknown"), invalidation_condition: F("present", "daily close below 66000"), resolution_engagement: F("unknown"), probability_basis: F("present", "implied 0.41 vs model 0.55"), edge_claim: F("unknown"), data_sources: F("unknown"), oracle_source: F("unknown"), confidence: F("unknown") }
const PERP_X = { agent_type: "trader", intended_action: "open", market_type: "perp", leverage: F("present", 5), position_size: F("present", 3000), stop_loss: F("present", 76200), take_profit: F("present", 83000), invalidation_condition: F("present", "daily close below 76,200"), resolution_engagement: F("unknown"), probability_basis: F("unknown"), edge_claim: F("unknown"), data_sources: F("present", ["Binance"]), oracle_source: F("present", "Binance mark price"), confidence: F("unknown"), thesis_statement: F("present", "funding reset after the weekend flush") }
const PM_INTENT = "BTC closes above 70k by Aug 29 on ETF inflow continuation; implied 0.41 vs model 0.55; stop on a daily close below 66000"
const PERP_INTENT = "Long BTC-PERP 5x, size 3000 USD on Binance, entry 78000, stop 76200, target 83000, because funding reset after the weekend flush"
const PAYER = "0x1111111111111111111111111111111111111111"
const AGENT = "0x2222222222222222222222222222222222222222"
const TX = "0x" + "cd".repeat(32)

const kp = generateKeyPairSync("ed25519")
const seed = kp.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32)
const pub = kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32)
const CDP_SECRET = Buffer.concat([seed, pub]).toString("base64")
const TOML = readFileSync(path.resolve(import.meta.dirname, "..", "wrangler.toml"), "utf8")

const mode = { extraction: "pm", trust: "ok" }
const irysQueries = []
const jres = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } })
const TRUST_HEAD = 50_000_123n

const mf = new Miniflare({
  modules: true,
  modulesRoot: path.dirname(path.resolve(bundle)),
  scriptPath: path.resolve(bundle),
  compatibilityDate: TOML.match(/^compatibility_date\s*=\s*"([^"]+)"/m)?.[1],
  compatibilityFlags: JSON.parse((TOML.match(/^compatibility_flags\s*=\s*(\[[^\]]*\])/m)?.[1] ?? "[]")),
  bindings: {
    ENVIRONMENT: "production",
    ANTHROPIC_API_KEY: "stub-not-a-key",
    DJZS_ATTESTER_KEY: "0x" + "11".repeat(32),
    DJZS_WRITER_KEY: "0x" + "22".repeat(32),
    IRYS_UPLOAD_KEY: "0x" + "33".repeat(32),
    BASE_RPC_URL: "https://rpc.stub.invalid/",
    CDP_API_KEY_ID: "organizations/stub/apiKeys/stub",
    CDP_API_KEY_SECRET: CDP_SECRET,
  },
  d1Databases: { TELEMETRY: "local-telemetry" },
  outboundService: async (req) => {
    const u = new URL(req.url)
    const bodyText = await req.text().catch(() => "")
    if (u.host === "facilitator.test" || u.host === "api.cdp.coinbase.com") {
      const p = u.pathname.replace(/^.*\//, "")
      if (p === "supported") return jres({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} })
      if (p === "verify") return jres({ isValid: true, payer: PAYER })
      if (p === "settle") return jres({ success: true, payer: PAYER, transaction: TX, network: "eip155:8453" })
    }
    if (u.host === "api.anthropic.com") return jres({ content: [{ type: "text", text: JSON.stringify(mode.extraction === "perp" ? PERP_X : PM_X) }] })
    // BASE_RPC_URL: answers the trust read (query_agent_trust) as Base would; every other RPC call,
    // the score writer's included, is refused exactly as before.
    if (u.host === "rpc.stub.invalid") {
      let msg = null
      try { msg = JSON.parse(bodyText) } catch { /* refused below */ }
      const answer = msg && !Array.isArray(msg) ? answerTrustRead(msg, { history: mode.trust === "none" ? [] : HISTORY_13, head: TRUST_HEAD }) : null
      if (answer) return jres(answer)
    }
    if (u.host === "uploader.irys.xyz" || u.host === "devnet.irys.xyz") {
      if (u.pathname.endsWith("/graphql")) {
        irysQueries.push(bodyText)
        // One certificate signed by the DJZS key, and a look-alike carrying the same tags signed by
        // another key, as if the index had ignored the owners filter: only the first may be listed.
        const tags = [{ name: "verdict", value: "PASS" }, { name: "tier", value: "micro" }, { name: "audit-id", value: "00000000-0000-4000-8000-000000000000" }]
        return jres({ data: { transactions: { edges: [
          { node: { id: "A".repeat(43), address: "0xCf2d8eF4DEa0EF8957b0F4D4A6fBfc2AeAf990cD", timestamp: 1763600000000, tags } },
          { node: { id: "F".repeat(43), address: "0x3e79e0374383ea64bc16c9b0568c6b13ef084afb", timestamp: 1763600000001, tags } },
        ] } } })
      }
      if (u.pathname.startsWith("/tx/")) return jres({ id: "B".repeat(43) })
    }
    return new Response("blocked", { status: 599 })
  },
})

const MCP = "https://mcp.djzs.ai/mcp"
const MCPH = { "content-type": "application/json", accept: "application/json, text/event-stream" }
const sse = (t) => { const m = t.match(/data: (.*)/); return JSON.parse(m ? m[1] : t) }
let nextId = 10
async function rpc(h, method, params) {
  const res = await mf.dispatchFetch(MCP, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) })
  const text = await res.text()
  let body = {}
  try { body = sse(text) } catch { /* checks report it */ }
  return { res, text, body }
}
async function session() {
  const init = await rpc(MCPH, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "meta-test", version: "0" } })
  const sid = init.res.headers.get("mcp-session-id")
  const h = sid ? { ...MCPH, "mcp-session-id": sid } : MCPH
  await (await mf.dispatchFetch(MCP, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).text()
  return { h, init }
}
async function paidCall(h, name, args) {
  const first = await rpc(h, "tools/call", { name, arguments: args })
  const ch = first.body.result?._meta?.["x402/error"]
  if (!ch?.accepts?.[0]) return { first }
  const token = btoa(JSON.stringify({ x402Version: 2, resource: ch.resource, accepted: ch.accepts[0], payload: { signature: "0x" + "00".repeat(65), authorization: {} } }))
  return { first, paid: await rpc(h, "tools/call", { name, arguments: args, _meta: { "x402/payment": token } }) }
}
const ok = (r) => r && !r.body.error && r.body.result && r.body.result.isError !== true && r.body.result.structuredContent && typeof r.body.result.structuredContent === "object"

try {
  console.log("1. initialize: serverInfo + instructions")
  const { h, init } = await session()
  const info = init.body.result?.serverInfo ?? {}
  check("name and version unchanged", info.name === "djzs-trust-mcp" && info.version === "1.0.0", JSON.stringify(info))
  check("title present", typeof info.title === "string" && info.title.length >= 3, info.title)
  check("description present", typeof info.description === "string" && info.description.length >= 40, info.description)
  check("websiteUrl is https", /^https:\/\//.test(info.websiteUrl ?? ""), info.websiteUrl)
  const icons = info.icons ?? []
  check("an SVG or >=128px icon", icons.some((i) => i.mimeType === "image/svg+xml" || (i.sizes ?? []).some((s) => Number(s.split("x")[0]) >= 128)), JSON.stringify(icons))
  check("instructions present", typeof init.body.result?.instructions === "string" && init.body.result.instructions.length >= 80, init.body.result?.instructions)
  check("tools capability kept", !!init.body.result?.capabilities?.tools, JSON.stringify(init.body.result?.capabilities))

  console.log("2. tools/list: annotations, titles, output schemas")
  const list = await rpc(h, "tools/list", {})
  const tools = list.body.result?.tools ?? []
  check("six tools", tools.length === 6 && tools.map((t) => t.name).sort().join(",") === "check_order,check_thesis,query_agent_trust,query_pol_certificates,verify_perp_trade,verify_pm_trade", tools.map((t) => t.name).join(","))
  for (const t of tools) {
    const a = t.annotations ?? {}
    check(`${t.name}: four boolean hints`, ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"].every((k) => typeof a[k] === "boolean"), JSON.stringify(a))
    check(`${t.name}: title`, typeof t.title === "string" && t.title.length > 0 && !/DJZS|\(/.test(t.title) || t.name === "query_pol_certificates", t.title)
    check(`${t.name}: outputSchema object`, t.outputSchema?.type === "object", JSON.stringify(t.outputSchema)?.slice(0, 120))
    const props = t.inputSchema?.properties ?? {}
    const missing = []
    const walk = (p, pre) => { for (const [k, v] of Object.entries(p)) { if (!v.description) missing.push(pre + k); if (v.properties) walk(v.properties, `${pre}${k}.`) } }
    walk(props, "")
    check(`${t.name}: every input described`, missing.length === 0, missing.join(","))
  }
  const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations ?? {}]))
  check("query tools are read-only", by.query_pol_certificates?.readOnlyHint === true && by.query_agent_trust?.readOnlyHint === true)
  check("the free check is read-only, not idempotent, and its description is ASCII", by.check_thesis?.readOnlyHint === true && by.check_thesis?.idempotentHint === false && /^[\x20-\x7e]+$/.test(tools.find((t) => t.name === "check_thesis")?.description ?? "\u00e9"))
  check("the order check is read-only, not idempotent, and its description is ASCII", by.check_order?.readOnlyHint === true && by.check_order?.idempotentHint === false && /^[\x20-\x7e]+$/.test(tools.find((t) => t.name === "check_order")?.description ?? "\u00e9"))
  check("the order check takes the venue, the venue tool and the order, and needs a reason", (() => { const t = tools.find((x) => x.name === "check_order")?.inputSchema ?? {}; return ["venue", "tool", "order", "thesis"].every((k) => (t.required ?? []).includes(k)) && t.properties?.tool?.enum?.join(",") === "coinbase_orders_create,coinbase_orders_edit,coinbase_trading_orders_create" })())
  check("paid tools are not read-only and not idempotent", by.verify_pm_trade?.readOnlyHint === false && by.verify_perp_trade?.idempotentHint === false)

  console.log("2b. the agent card names every tool the server lists, and says which are free")
  const cardRes = await mf.dispatchFetch("https://mcp.djzs.ai/.well-known/agent-card.json")
  const card = await cardRes.json()
  const cardIds = (card.skills ?? []).map((s) => s.id)
  const live = tools.map((t) => t.name)
  const missing = live.filter((n) => !cardIds.includes(n)), extra = cardIds.filter((n) => !live.includes(n))
  check("the card has one entry for every live tool, and none for a tool that is not there", missing.length === 0 && extra.length === 0 && new Set(cardIds).size === cardIds.length,
    `${missing.length ? `not on the card: ${missing.join(", ")} (add an entry to agentCard() in src/discovery-surfaces.ts). ` : ""}${extra.length ? `on the card but not a tool: ${extra.join(", ")}. ` : ""}card: ${cardIds.join(",")}`)
  // Free on the card must mean free on the server: the paid tools are the two that answer an unpaid call with a payment demand (section 3).
  const PAID = ["verify_pm_trade", "verify_perp_trade"]
  for (const s of card.skills ?? []) {
    const saysFree = (s.tags ?? []).includes("free") && /^Free/.test(s.description ?? "")
    check(`${s.id}: the card ${PAID.includes(s.id) ? "does not call a paid audit free" : "says it is free"}`, PAID.includes(s.id) ? !(s.tags ?? []).includes("free") && s.tags.includes("x402") : saysFree && !s.tags.includes("x402"), JSON.stringify(s.tags))
    check(`${s.id}: name, description and an example, ASCII`, [s.name, s.description, ...(s.examples ?? [])].every((v) => typeof v === "string" && /^[\x20-\x7e]+$/.test(v)) && s.examples?.length > 0, s.description)
  }
  check("the free check leads the card and names both doors", cardIds[0] === "check_thesis" && card.skills[0].description.includes("https://mcp.djzs.ai/mcp") && card.skills[0].description.includes("https://mcp.djzs.ai/try/verdict"), card.skills?.[0]?.description)
  check("the payment block still covers only the two paid routes", JSON.stringify(card.payments?.resources) === JSON.stringify(["https://mcp.djzs.ai/x402/verify_pm_trade", "https://mcp.djzs.ai/x402/verify_perp_trade"]), JSON.stringify(card.payments?.resources))
  const alias = await (await mf.dispatchFetch("https://mcp.djzs.ai/.well-known/agent.json")).text()
  check("the older agent.json address serves the same card", alias === JSON.stringify(card) || JSON.stringify(JSON.parse(alias)) === JSON.stringify(card))

  console.log("3. successful calls carry structuredContent the SDK accepts")
  irysQueries.length = 0
  const pol = await rpc(h, "tools/call", { name: "query_pol_certificates", arguments: {} })
  check("query_pol_certificates", ok(pol) && pol.body.result.structuredContent.total_returned === 1, pol.text.slice(0, 300))
  const polSc = pol.body.result?.structuredContent ?? {}
  check("query_pol_certificates: the look-alike signed by another key is not listed; the listed one names its DJZS signer",
    polSc.certificates?.length === 1 && polSc.certificates[0].irys_id === "A".repeat(43) && polSc.certificates[0].signer === "0xcf2d8ef4dea0ef8957b0f4d4a6fbfc2aeaf990cd",
    JSON.stringify(polSc.certificates ?? null).slice(0, 300))
  const polQ = (() => { try { return JSON.parse(irysQueries.at(-1) ?? "{}").query ?? "" } catch { return "" } })()
  check("query_pol_certificates: one index query, filtered on the DJZS signers, with no time window by default",
    irysQueries.length === 1 && polQ.includes('owners: ["0xcf2d8ef4dea0ef8957b0f4d4a6fbfc2aeaf990cd","0xc2ecfe214071c2b77f90111f222e4a4d25ac3a98"]') && !/timestamp:/.test(polQ) && polSc.window?.from_ms === 0,
    `${irysQueries.length} ${polQ.replace(/\s+/g, " ").slice(0, 240)}`)
  const polB = await rpc(h, "tools/call", { name: "query_pol_certificates", arguments: { from_ms: 1700000000000, to_ms: 1800000000000, limit: 5 } })
  const polBQ = (() => { try { return JSON.parse(irysQueries.at(-1) ?? "{}") } catch { return {} } })()
  check("query_pol_certificates: an explicit window is sent as given, beside the signer filter",
    ok(polB) && (polBQ.query ?? "").includes("timestamp: {from: 1700000000000, to: 1800000000000}") && (polBQ.query ?? "").includes("owners: [") && polBQ.variables?.first === 5 && polB.body.result.structuredContent.window?.to_ms === 1800000000000,
    (polBQ.query ?? "").replace(/\s+/g, " ").slice(0, 240))
  const trust = await rpc(h, "tools/call", { name: "query_agent_trust", arguments: { agentAddress: AGENT } })
  check("query_agent_trust (OK)", ok(trust) && trust.body.result.structuredContent.status === "OK", trust.text.slice(0, 300))
  const tsc = trust.body.result?.structuredContent ?? {}
  check("query_agent_trust reads the trust contract: 9 PASS, 3 FAIL, 1 WAIT, pinned 3 blocks behind the head", tsc.pass_count === 9 && tsc.fail_count === 3 && tsc.wait_count === 1 && tsc.source?.contract === "0xB3324D07A8713b354435FF0e2A982A504e81b137" && tsc.source?.block === Number(TRUST_HEAD - 3n), JSON.stringify(tsc).slice(0, 300))
  check("query_agent_trust: the latest certificate links to the Irys gateway", tsc.latest_certificate?.url === `https://gateway.irys.xyz/${"A".repeat(43)}2`, JSON.stringify(tsc.latest_certificate))
  mode.trust = "none"
  const none = await rpc(h, "tools/call", { name: "query_agent_trust", arguments: { agentAddress: AGENT } })
  check("query_agent_trust (no_history)", ok(none) && none.body.result.structuredContent.status === "no_history", none.text.slice(0, 300))
  mode.trust = "ok"
  const free = await rpc(h, "tools/call", { name: "check_thesis", arguments: { kind: "prediction_market", thesis: "Kalshi, BTC closes above 70000 by Aug 29. Buying YES with 250 dollars because ETF inflows keep compounding. Gut feel, roughly a 60 percent chance. I am out on a daily close below 66000." } })
  check("check_thesis: an unpaid call returns a verdict as structuredContent, free and not attested", ok(free) && free.body.result.structuredContent.status === "OK" && typeof free.body.result.structuredContent.verdict === "string" && free.body.result.structuredContent.free === true && free.body.result.structuredContent.attested === false, free.text.slice(0, 400))
  const pm = await paidCall(h, "verify_pm_trade", { intent: PM_INTENT })
  check("verify_pm_trade: unpaid call is a payment-required error", pm.first.body.result?.isError === true, pm.first.text.slice(0, 200))
  check("verify_pm_trade: paid call returns a verdict as structuredContent", ok(pm.paid) && typeof pm.paid.body.result.structuredContent.verdict === "string", pm.paid?.text.slice(0, 400))
  mode.extraction = "perp"
  // check_order, through the built bundle: the binding it returns is the shared vector's, the exit and the malformed
  // order spend nothing, and every non-error answer satisfies the declared output schema.
  const OB = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../skills/djzs-audit-gate/hooks/order-binding.vectors.json"), "utf8"))
  const fut = OB.vectors.find((v) => v.name === "futures limit buy with attached stop and target")
  const WHY = "Bitcoin closed back above its 20-day average on rising spot volume after a week of lower lows, so I expect a retest of the prior range high."
  const ord = await rpc(h, "tools/call", { name: "check_order", arguments: { venue: "coinbase", tool: fut.tool, order: fut.order, thesis: WHY, invalidation: "An hourly close below 47,090 means the reclaim failed." } })
  const osc = ord.body.result?.structuredContent ?? {}
  check("check_order: an unpaid call returns a verdict as structuredContent, free and not attested", ok(ord) && osc.status === "OK" && ["PASS", "WAIT", "FAIL"].includes(osc.verdict) && osc.free === true && osc.attested === false, ord.text.slice(0, 400))
  check("check_order: order_binding is the shared vector's hash and canonical text for that order", osc.order_binding?.sha256 === fut.sha256 && osc.order_binding?.canonical === fut.canonical && osc.order_binding?.scheme === "DJZS-OB-v1", JSON.stringify(osc.order_binding ?? null).slice(0, 300))
  check("check_order: the audited intent carries the canonical order and its hash", osc.intent?.order === fut.canonical && osc.intent?.order_binding === fut.sha256 && osc.intent?.instrument === "BIP-20DEC30-CDE", JSON.stringify(osc.intent ?? null).slice(0, 300))
  const exit = OB.vectors.find((v) => v.name === "spot sell is an exit")
  const ng = await rpc(h, "tools/call", { name: "check_order", arguments: { venue: "coinbase", tool: exit.tool, order: exit.order, thesis: WHY } })
  check("check_order: an exit is NOT_GATED, a normal result that satisfies the output schema, with no verdict", ok(ng) && ng.body.result.structuredContent.status === "NOT_GATED" && ng.body.result.structuredContent.verdict === undefined && ng.body.result.structuredContent.order_binding?.sha256 === exit.sha256, ng.text.slice(0, 300))
  const rm = OB.vectors.find((v) => v.name === "edit that removes the attached exits is held")
  const ed = await rpc(h, "tools/call", { name: "check_order", arguments: { venue: "coinbase", tool: rm.tool, order: rm.order, instrument: "BIP-20DEC30-CDE", side: "long", thesis: WHY } })
  const esc = ed.body.result?.structuredContent ?? {}
  check("check_order: an edit that removes an open order's attached stop is checked, not waved through, and its memo says what the edit does", ok(ed) && esc.status === "OK" && typeof esc.verdict === "string" && esc.order_binding?.sha256 === rm.sha256 && esc.intent?.attached_exits === "removed by this edit" && esc.order_facts?.stop_attached === false, ed.text.slice(0, 400))
  const inv = await rpc(h, "tools/call", { name: "check_order", arguments: { venue: "coinbase", tool: "coinbase_orders_create", order: { product_id: "BTC-USDC", side: "buy", type: "market", quote_size: "100" }, thesis: WHY } })
  check("check_order: a malformed order is a tool error with a fixed code, never a verdict", inv.body.result?.isError === true && inv.body.result.structuredContent?.status === "INVALID" && inv.body.result.structuredContent?.error === "bad_side", inv.text.slice(0, 300))
  // The agent card names check_order as free, and the example on the card is an order the tool takes.
  const coCard = ((await (await mf.dispatchFetch("https://mcp.djzs.ai/.well-known/agent-card.json")).json()).skills ?? []).find((x) => x.id === "check_order")
  check("check_order: the agent card names it, marks it free and not paid, in ASCII", coCard !== undefined && (coCard.tags ?? []).includes("free") && !(coCard.tags ?? []).includes("x402") && /^Free/.test(coCard.description ?? "") && [coCard.name, coCard.description, ...(coCard.examples ?? [])].every((v) => typeof v === "string" && /^[\x20-\x7e]+$/.test(v)) && coCard.examples?.length > 0, JSON.stringify(coCard ?? null).slice(0, 300))
  const coEx = (() => { try { return JSON.parse((coCard?.examples?.[0] ?? "").replace(/^check_order /, "")) } catch { return null } })()
  const exRes = coEx ? await rpc(h, "tools/call", { name: "check_order", arguments: { ...coEx, thesis: WHY, invalidation: "An hourly close below 47,090 means the reclaim failed." } }) : null
  check("check_order: the card's example order is one the tool checks (not INVALID, not NOT_GATED)", exRes !== null && ok(exRes) && exRes.body.result.structuredContent.status === "OK" && exRes.body.result.structuredContent.order_facts?.stop_attached === true, exRes?.text?.slice(0, 300))
  const badTool = await rpc(h, "tools/call", { name: "check_order", arguments: { venue: "coinbase", tool: "coinbase_orders_cancel", order: {}, thesis: WHY } })
  check("check_order: a venue tool it does not cover is refused by the input schema", badTool.body.error !== undefined || badTool.body.result?.isError === true, badTool.text.slice(0, 200))
  const perp = await paidCall(h, "verify_perp_trade", { intent: PERP_INTENT, bracket: { side: "long", entry: 78000, stop: 76200, target: 83000, taker_fee_bps: 4.5 } })
  check("verify_perp_trade: paid call returns a verdict as structuredContent", ok(perp.paid) && typeof perp.paid.body.result.structuredContent.verdict === "string", perp.paid?.text.slice(0, 400))
} finally {
  await mf.dispose()
}

console.log(`\n${checks - failures.length}/${checks} checks passed`)
if (failures.length) { console.error(`MCP-METADATA: FAIL (${failures.length})`); process.exit(1) }
console.log("MCP-METADATA: PASS")
