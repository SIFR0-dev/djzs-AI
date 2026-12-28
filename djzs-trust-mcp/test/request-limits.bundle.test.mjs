/**
 * How big a request the gate will read, checked against the BUILT Worker bundle in Miniflare (workerd), through
 * the real routes. src/request-limits.ts says why each limit exists. Holds:
 *   - every route that reads a body refuses one over the limit, whether its length is declared or not, before
 *     any outside call; a body of exactly the limit gets through;
 *   - /mcp refuses a long JSON-RPC batch whole: none of its messages run;
 *   - a tool call with too many elements is refused before validation, and every tool's full input fits with room;
 *   - the unpaid 402 still does not depend on the body, and a paid call sent without a declared length binds
 *     the same intent as one sent with it;
 *   - one copy of the MCP library, at a version that has the element limit. The payment package pins an older
 *     one, so without the override in package.json npm installs both and the old one can come back.
 *
 * ZERO keys, ZERO egress: every outbound host is stubbed or refused.
 * Run from djzs-trust-mcp/:   npx tsx test/request-limits.bundle.test.mjs
 *   DJZS_BUNDLE=<path/to/index.js> to test an already-built bundle; otherwise it builds one with
 *   `wrangler deploy --dry-run` (no login, no secrets, no deploy).
 */
import { execFileSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { encodePaymentSignatureHeader } from "@x402/core/http"
import { Miniflare } from "miniflare"
import { MAX_BATCH_MESSAGES, MAX_REQUEST_BYTES, MAX_TOOL_INPUT_ELEMENTS } from "../src/request-limits.ts"

setTimeout(() => { console.error("REQUEST-LIMITS: TIMEOUT after 180s"); process.exit(1) }, 180_000).unref()

let checks = 0
const failures = []
function check(name, cond, detail) {
  checks++
  if (cond) console.log(`  ok   ${name}`)
  else { failures.push(name); console.error(`  FAIL ${name}${detail === undefined ? "" : ` :: ${String(detail).slice(0, 300)}`}`) }
}

const HERE = path.resolve(import.meta.dirname, "..")
let bundle = process.env.DJZS_BUNDLE
if (!bundle) {
  const out = mkdtempSync(path.join(tmpdir(), "djzs-limits-"))
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", out], { stdio: "ignore", cwd: HERE, env: { ...process.env, DJZS_BUILD_ONLY: "1" } })
  bundle = path.join(out, "index.js")
}
if (!existsSync(bundle)) throw new Error(`bundle not found: ${bundle}`)

const F = (state, value) => state === "present" ? { state, value } : { state }
const PM_X = { agent_type: "trader", intended_action: "buy YES", audit_context: "prediction_market", leverage: F("absent"), position_size: F("present", 250), stop_loss: F("present", "daily close below 66000"), take_profit: F("absent"), thesis_statement: F("present", "ETF inflow continuation"), data_sources: F("present", ["ETF flows"]), invalidation_condition: F("present", "daily close below 66000"), resolution_engagement: F("present", "by Aug 29"), probability_basis: F("present", "implied 0.41 vs model 0.55"), edge_claim: F("present", "model 0.55 vs 0.41") }
// The PM route's published example body, and the intent_hash route-wiring.bundle.test.mjs pins for it.
const PM_INTENT = { market: "KXBTC-26AUG29-T70000", side: "YES", thesis: "BTC closes above 70k by Aug 29 on ETF inflow continuation", probability_basis: "implied 0.41 vs model 0.55", size_usd: 250 }
const PAYER = "0x1111111111111111111111111111111111111111"
const TX = "0x" + "cd".repeat(32)
const kp = generateKeyPairSync("ed25519")
const CDP_SECRET = Buffer.concat([
  kp.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32),
  kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
]).toString("base64")
const TOML = readFileSync(path.join(HERE, "wrangler.toml"), "utf8")

const outside = []
const jres = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } })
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
    IRYS_UPLOAD_KEY: "0x" + "33".repeat(32),
    DJZS_Q3_ANCHOR_KEY: "k".repeat(40),
    BASE_RPC_URL: "https://rpc.stub.invalid/",
    CDP_API_KEY_ID: "organizations/stub/apiKeys/stub",
    CDP_API_KEY_SECRET: CDP_SECRET,
  },
  d1Databases: { TELEMETRY: "local-telemetry" },
  outboundService: async (req) => {
    const u = new URL(req.url)
    await req.text().catch(() => "")
    outside.push(u.host + u.pathname)
    if (u.host === "api.cdp.coinbase.com") {
      const p = u.pathname.replace(/^.*\//, "")
      if (p === "supported") return jres({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} })
      if (p === "verify") return jres({ isValid: true, payer: PAYER })
      if (p === "settle") return jres({ success: true, payer: PAYER, transaction: TX, network: "eip155:8453" })
    }
    if (u.host === "api.anthropic.com") return jres({ content: [{ type: "text", text: JSON.stringify(PM_X) }] })
    if (u.host === "uploader.irys.xyz" && u.pathname.endsWith("/graphql")) return jres({ data: { transactions: { edges: [] } } })
    return new Response("blocked", { status: 599 })
  },
})

const GATE = "https://mcp.djzs.ai"
const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" }
/** Sends the body in pieces, with no declared length, as an HTTP/2 client may. */
const undeclared = (text) => {
  const bytes = new TextEncoder().encode(text)
  let at = 0
  return new ReadableStream({ pull(c) { if (at >= bytes.length) c.close(); else { c.enqueue(bytes.slice(at, at + 16384)); at += 16384 } } })
}
async function post(route, body, { declared = true, headers = {} } = {}) {
  outside.length = 0
  const res = await mf.dispatchFetch(GATE + route, {
    method: "POST",
    headers: { ...JSON_HEADERS, ...headers },
    body: declared || body === undefined ? body : undeclared(body),
    ...(declared ? {} : { duplex: "half" }),
  })
  const text = await res.text()
  const answers = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)))
  let json = answers[0] ?? null
  if (!json) { try { json = JSON.parse(text) } catch { /* not JSON */ } }
  return { status: res.status, headers: res.headers, text, json, answers, outside: [...outside] }
}
const message = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })
const toolCall = (name, args) => JSON.stringify(message("tools/call", { name, arguments: args }))
/** A valid ping of exactly `size` bytes. */
const ping = (size) => {
  const empty = JSON.stringify(message("ping", { _meta: { pad: "" } })).length
  return JSON.stringify(message("ping", { _meta: { pad: "x".repeat(size - empty) } }))
}

await mf.ready

console.log("size: every route that reads a body")
const ROUTES = ["/mcp", "/x402/verify", "/x402/verify_pm_trade", "/x402/verify_perp_trade", "/try/verdict", "/q3/anchor", "/corrections/anchor"]
const source = readFileSync(path.join(HERE, "src/index.ts"), "utf8")
const posting = [...source.matchAll(/^app\.(?:all|post)\(("[^"]+"|[A-Z_]+)/gm)].map((m) => m[1].replaceAll('"', "")).filter((r) => !/^\/try\/(quota|example|markets?)$/.test(r))
check("the list here is every route that can take a body", JSON.stringify(posting.map((r) => r === "CORRECTION_ANCHOR_PATH" ? "/corrections/anchor" : r).sort()) === JSON.stringify([...ROUTES].sort()), posting)
for (const route of ROUTES) {
  for (const declared of [true, false]) {
    const r = await post(route, "x".repeat(MAX_REQUEST_BYTES + 1), { declared })
    const shaped = route === "/mcp" ? r.json?.jsonrpc === "2.0" && r.json.error.code === -32000 && r.json.id === null : r.json?.error === "request_too_large" && r.json.max_bytes === MAX_REQUEST_BYTES
    check(`${route}: one byte over is a 413 with no outside call (length ${declared ? "declared" : "not declared"})`, r.status === 413 && shaped && r.outside.length === 0, `${r.status} ${r.text} ${r.outside}`)
  }
}
for (const declared of [true, false]) {
  const r = await post("/mcp", ping(MAX_REQUEST_BYTES), { declared })
  check(`/mcp: exactly the limit is answered (length ${declared ? "declared" : "not declared"})`, r.status === 200 && r.json?.result && !r.json.error, `${r.status} ${r.text}`)
}

console.log("batches")
const lookups = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => message("tools/call", { name: "query_pol_certificates", arguments: { limit: 1 } }, i + 1)))
const long = await post("/mcp", lookups(MAX_BATCH_MESSAGES + 1))
check("a batch one over the limit is refused whole: 400, and not one lookup is made", long.status === 400 && long.json?.error?.code === -32600 && long.json.id === null && long.outside.length === 0, `${long.status} ${long.text} ${long.outside.length}`)
const full = await post("/mcp", lookups(MAX_BATCH_MESSAGES))
check("a batch of exactly the limit runs, one answer each", full.status === 200 && full.answers.length === MAX_BATCH_MESSAGES && full.outside.length === MAX_BATCH_MESSAGES, `${full.status} ${full.answers.length} ${full.outside.length}`)
const broken = await post("/mcp", "{")
check("a body that is not JSON is still the transport's parse error", broken.status === 400 && broken.json?.error?.code === -32700, `${broken.status} ${broken.text}`)

console.log("elements in one tool call")
const extra = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 0]))
const many = await post("/mcp", toolCall("query_pol_certificates", extra(MAX_TOOL_INPUT_ELEMENTS + 1)))
check("one element over is refused before the tool runs", many.json?.result?.isError === true && many.text.includes(`maximum of ${MAX_TOOL_INPUT_ELEMENTS} elements`) && many.outside.length === 0, many.text)
const nested = await post("/mcp", toolCall("query_pol_certificates", { verdict: [new Array(MAX_TOOL_INPUT_ELEMENTS).fill(0)] }))
check("elements inside lists count too", nested.json?.result?.isError === true && nested.text.includes("elements") && nested.outside.length === 0, nested.text)
const enough = await post("/mcp", toolCall("query_pol_certificates", extra(MAX_TOOL_INPUT_ELEMENTS)))
check("exactly the limit runs", enough.json?.result && !enough.json.result.isError && enough.outside.length === 1, enough.text)
const fields = (s) => Object.values(s?.properties ?? {}).reduce((n, p) => n + 1 + fields(p), 0)
const tools = (await post("/mcp", JSON.stringify(message("tools/list")))).json.result.tools
for (const t of tools) check(`${t.name}: its full input (${fields(t.inputSchema)} fields) fits at least five times over`, fields(t.inputSchema) * 5 <= MAX_TOOL_INPUT_ELEMENTS)

console.log("paying is unchanged")
const offers = []
for (const [label, body, declared] of [["no body", undefined, true], ["an ordinary body", JSON.stringify({ intent: PM_INTENT }), true], ["no declared length", JSON.stringify({ intent: PM_INTENT }), false], ["a body that is not JSON", "nope", true]]) {
  const r = await post("/x402/verify_pm_trade", body, { declared })
  offers.push(JSON.stringify(r.json?.accepts))
  check(`unpaid, ${label}: the same 402 offer`, r.status === 402 && offers[0]?.includes('"amount":"2000000"') && offers.at(-1) === offers[0], `${r.status} ${r.text}`)
}
const offer = (await post("/x402/verify_pm_trade", "{}")).json
const payment = encodePaymentSignatureHeader({ x402Version: 2, resource: offer.resource, accepted: offer.accepts[0], payload: { signature: "0x" + "00".repeat(65), authorization: {} } })
const paid = []
for (const declared of [true, false]) paid.push(await post("/x402/verify_pm_trade", JSON.stringify({ intent: PM_INTENT }), { declared, headers: { "PAYMENT-SIGNATURE": payment } }))
const hashOf = (r) => r.text.match(/"intent_hash":"(0x[0-9a-f]{64})"/)?.[1]
check("paid, with and without a declared length: both answered, both bound to the same intent", paid.every((r) => r.status === 200) && hashOf(paid[0]) && hashOf(paid[0]) === hashOf(paid[1]), paid.map((r) => `${r.status} ${hashOf(r)}`))

console.log("the library")
const lock = JSON.parse(readFileSync(path.join(HERE, "package-lock.json"), "utf8")).packages
const copies = Object.entries(lock).filter(([k]) => k.endsWith("node_modules/@modelcontextprotocol/sdk")).map(([k, v]) => `${k} ${v.version}`)
const [major, minor] = (copies[0]?.split(" ")[1] ?? "0.0").split(".").map(Number)
check("one copy of the MCP library is installed, 1.32 or later", copies.length === 1 && major === 1 && minor >= 32, copies)

await mf.dispose()
if (failures.length) { console.error(`\nREQUEST-LIMITS: FAIL (${failures.length} of ${checks})`); process.exit(1) }
console.log(`\nREQUEST-LIMITS: PASS (${checks} checks)`)
process.exit(0)
