/**
 * POST /dst/anchor + the shared payload derivation, fully offline.
 *
 * No key, no network, no Irys. The upload and the gateway read are stubbed, so
 * every branch the route can take is exercised here rather than discovered on a
 * live anchor of a permanent record.
 *
 * The assertions that matter most:
 *   - the auth gate refuses BEFORE any upload (a route that signs first and
 *     checks later spends the funded key on an unauthorized caller);
 *   - the Q3 key never opens this route, and never configures it;
 *   - nothing anchored here can be read as Q3 or as a PoL certificate: the
 *     signed bytes carry DJZS-DST and Protocol DST, never DJZS-Q3, DJZS-Oracle
 *     or ProofOfLogic;
 *   - a gateway that serves different bytes, or nothing, FAILS rather than
 *     returning an id;
 *   - the payload is fully determined by the items, so the harness can compute
 *     the exact bytes the Worker must anchor.
 *
 * Run: npx tsx test/dst-anchor.test.mjs
 */
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { Hono } from "hono"
import { makeDstAnchorHandler, DST_ANCHOR_PATH } from "../src/dst-anchor-route.ts"
import {
  buildDstAnchorPayload, validateDstAnchorRequest, anchorDst, dstDocumentDigest,
  DST_ANCHOR_SCHEMA, DST_MAX_ITEMS,
} from "../src/dst-anchor.ts"
import { merkleRoot } from "../src/q3-anchor.ts"
import { canonical } from "../src/correction-anchor.ts"

let pass = 0
const failures = []
function check(n, label, ok) {
  if (ok) { pass++; console.log(`  ok  ${n} ${label}`) }
  else { failures.push(`${n} ${label}`); console.log(`  FAIL ${n} ${label}`) }
}
const sha = (s) => "0x" + createHash("sha256").update(s, "utf8").digest("hex")

const KEY = "dst-anchor-key-for-tests-0123456789abcdef"
const Q3KEY = "q3x-anchor-key-for-tests-0123456789abcdef" // same length as KEY, so the compare itself is exercised
const SHA_A = "0x" + "a1".repeat(32)
const SHA_B = "0x" + "b2".repeat(32)
const ITEMS = [
  { kind: "receipt", id: "T08", url: "https://djzs.io/receipts/T08.json", sha256: SHA_A },
  { kind: "freeze", id: "T22-freeze-1", url: "https://djzs.io/freezes/T22-freeze-1.json", sha256: SHA_B },
]
const REQ = { items: ITEMS }
const ENV = {
  DJZS_DST_ANCHOR_KEY: KEY,
  DJZS_Q3_ANCHOR_KEY: Q3KEY,
  IRYS_UPLOAD_KEY: "11".repeat(32),
  IRYS_NODE_URL: "https://devnet.irys.xyz",
}
const ID_OK = "DstIrysIdStub" + "0".repeat(28) + "ok" // 43 base64url characters, the shape of an Irys id
const app = new Hono()
app.post(DST_ANCHOR_PATH, makeDstAnchorHandler("https://devnet.irys.xyz"))
const post = (body, headers = {}, env = ENV, a = app) =>
  a.request(DST_ANCHOR_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }, env)
const auth = { "X-DJZS-Anchor-Key": KEY }
let n = 1

// ── the shared derivation ────────────────────────────────────────────────
console.log("DST ANCHOR · payload derivation")
const v0 = validateDstAnchorRequest(REQ)
check(n++, "the fixture request is valid", v0.ok)
const built = await buildDstAnchorPayload(v0.req)
check(n++, "body is the canonical JSON of the payload", built.body === canonical(built.payload))
check(n++, "sha256 matches an independent node:crypto hash of the body", built.sha256 === sha(built.body))
check(n++, "merkle_root is the Q3 Merkle rule over the item digests", built.merkle_root === await merkleRoot([SHA_A, SHA_B]))
check(n++, "payload records schema, rule, count, items and root, and nothing else",
  JSON.stringify(Object.keys(built.payload).sort()) === JSON.stringify(["digest_rule", "item_count", "items", "merkle_root", "schema"]))
check(n++, "schema is DJZS-DST-Anchor-1", built.payload.schema === DST_ANCHOR_SCHEMA && DST_ANCHOR_SCHEMA === "DJZS-DST-Anchor-1")
check(n++, "items are sorted by URL", built.payload.items.map((i) => i.id).join(",") === "T22-freeze-1,T08")
check(n++, "fully determined by the items: a second build is byte-identical", (await buildDstAnchorPayload(v0.req)).body === built.body)
check(n++, "request order does not change the bytes",
  (await buildDstAnchorPayload({ items: [...ITEMS].reverse() })).sha256 === built.sha256)
const changed = await buildDstAnchorPayload({ items: [ITEMS[0], { ...ITEMS[1], sha256: "0x" + "c3".repeat(32) }] })
check(n++, "a changed document digest changes the payload sha AND the root",
  changed.sha256 !== built.sha256 && changed.merkle_root !== built.merkle_root)
const tag = (name) => built.tags.find((t) => t.name === name)?.value
check(n++, "tagged application-id DJZS-DST", tag("application-id") === "DJZS-DST")
check(n++, "tagged Protocol DST, so query_pol_certificates (Protocol ProofOfLogic) can never count it", tag("Protocol") === "DST")
check(n++, "no tag anywhere says DJZS-Q3, DJZS-Oracle or ProofOfLogic",
  !built.tags.some((t) => /DJZS-Q3|DJZS-Oracle|ProofOfLogic/.test(t.value)))
check(n++, "dst-root tag equals the root", tag("dst-root") === built.merkle_root)
check(n++, "payload-sha256 tag equals the payload sha", tag("payload-sha256") === built.sha256)
check(n++, "dst-items tag equals the item count", tag("dst-items") === "2")

// ── validation ───────────────────────────────────────────────────────────
console.log("\nDST ANCHOR · validation")
const upper = validateDstAnchorRequest({ items: [{ ...ITEMS[0], sha256: SHA_A.toUpperCase().replace("0X", "0x") }] })
check(n++, "an uppercase digest is accepted and lowercased", upper.ok && upper.req.items[0].sha256 === SHA_A)
const extra = validateDstAnchorRequest({ items: [{ ...ITEMS[0], note: "smuggled" }] })
check(n++, "extra keys on an item never reach the payload", extra.ok && !("note" in extra.req.items[0]))
check(n++, "deterministic-simulation.com is an accepted home",
  validateDstAnchorRequest({ items: [{ ...ITEMS[0], url: "https://deterministic-simulation.com/receipts/T08.json" }] }).ok)
const tooMany = Array.from({ length: DST_MAX_ITEMS + 1 }, (_, i) => ({ ...ITEMS[0], id: `T${i}`, url: `https://djzs.io/receipts/T${i}.json` }))
for (const [label, bad] of [
  ["null", null],
  ["an array", []],
  ["no items", {}],
  ["empty items", { items: [] }],
  [`more than ${DST_MAX_ITEMS} items`, { items: tooMany }],
  ["an item that is not an object", { items: ["x"] }],
  ["an unknown kind", { items: [{ ...ITEMS[0], kind: "thesis" }] }],
  ["an id with a slash", { items: [{ ...ITEMS[0], id: "../etc" }] }],
  ["an id over 64 characters", { items: [{ ...ITEMS[0], id: "T".repeat(65) }] }],
  ["an http URL", { items: [{ ...ITEMS[0], url: "http://djzs.io/receipts/T08.json" }] }],
  ["a URL on another host", { items: [{ ...ITEMS[0], url: "https://djzs.io.evil.example/receipts/T08.json" }] }],
  ["a URL with a query string", { items: [{ ...ITEMS[0], url: "https://djzs.io/receipts/T08.json?x=1" }] }],
  ["a digest without 0x", { items: [{ ...ITEMS[0], sha256: "a1".repeat(32) }] }],
  ["a short digest", { items: [{ ...ITEMS[0], sha256: "0xa1" }] }],
  ["two items with one URL", { items: [ITEMS[0], { ...ITEMS[1], url: ITEMS[0].url }] }],
]) check(n++, `refused: ${label}`, !validateDstAnchorRequest(bad).ok)
const echo = validateDstAnchorRequest({ items: [{ ...ITEMS[0], url: "https://evil.example/KEYSENTINEL" }] })
check(n++, "a refusal never echoes what the caller sent", !echo.ok && !echo.error.includes("KEYSENTINEL"))

// ── document digest (what the harness checks every seal against) ─────────
console.log("\nDST ANCHOR · document digest")
const vector = await dstDocumentDigest({ receipt: { b: 1, a: [true, null, "x"] }, seal: { sha256: "", anchor: null } })
check(n++, "known vector: sorted keys, no whitespace, SHA-256",
  vector.ok && vector.kind === "receipt" && vector.digest === sha('{"a":[true,null,"x"],"b":1}'))
const doc = { freeze: { id: "T22-freeze-1", claims: ["c1"] }, seal: { sha256: "", anchor: null } }
const d1 = await dstDocumentDigest(doc)
const d2 = await dstDocumentDigest({ ...doc, seal: { sha256: "x", anchor: { irys_id: ID_OK } } })
check(n++, "the seal is outside the digest: filling in seal.anchor changes nothing", d1.ok && d2.ok && d1.digest === d2.digest)
check(n++, "freeze documents are read as kind freeze", d1.ok && d1.kind === "freeze")
for (const [label, bad] of [
  ["two bodies", { receipt: {}, freeze: {}, seal: {} }],
  ["no body", { seal: {} }],
  ["no seal", { receipt: {} }],
  ["a body that is an array", { receipt: [], seal: {} }],
  ["not an object", "receipt"],
]) check(n++, `document refused: ${label}`, !(await dstDocumentDigest(bad)).ok)

// ── the route ────────────────────────────────────────────────────────────
console.log("\nDST ANCHOR · route")
let uploads = 0
let uploadedBytes = null
const origFetch = globalThis.fetch
const stub = (gateway) => async (url, init) => {
  const u = String(url)
  if (u.includes("/tx/")) { uploads++; uploadedBytes = init?.body; return new Response(JSON.stringify({ id: ID_OK }), { status: 200 }) }
  if (u.includes("gateway.irys.xyz")) return gateway()
  return new Response("unexpected", { status: 500 })
}
globalThis.fetch = stub(() => new Response("not found", { status: 404 }))

let r = await post(REQ)
check(n++, "no key -> 401", r.status === 401)
r = await post(REQ, { "X-DJZS-Anchor-Key": "x".repeat(KEY.length) })
check(n++, "wrong key of equal length -> 401", r.status === 401)
r = await post(REQ, { "X-DJZS-Anchor-Key": KEY.slice(0, -1) })
check(n++, "truncated key -> 401", r.status === 401)
r = await post(REQ, { "X-DJZS-Anchor-Key": Q3KEY })
check(n++, "the Q3 key does NOT open the DST route -> 401", r.status === 401)
check(n++, "NOTHING was uploaded while unauthorized", uploads === 0)

r = await post(REQ, { "X-DJZS-Anchor-Key": Q3KEY }, { ...ENV, DJZS_DST_ANCHOR_KEY: undefined })
check(n++, "the Q3 key alone does not configure the route -> 503", r.status === 503)
r = await post(REQ, auth, { ...ENV, IRYS_UPLOAD_KEY: undefined })
check(n++, "no IRYS_UPLOAD_KEY -> 503", r.status === 503)
r = await post("{not json", auth)
check(n++, "malformed JSON -> 400", r.status === 400)
r = await post({ items: [] }, auth)
check(n++, "invalid request -> 400", r.status === 400)
check(n++, "still nothing uploaded", uploads === 0)

globalThis.fetch = stub(() => new Response(built.body, { status: 200 }))
r = await post(REQ, auth)
const ok = await r.json()
check(n++, "authorized + valid -> 200 anchored", r.status === 200 && ok.status === "anchored")
check(n++, "returns the irys_id", ok.irys_id === ID_OK)
check(n++, "returns sha256 equal to the shared derivation", ok.sha256 === built.sha256)
check(n++, "returns the root and the item count", ok.merkle_root === built.merkle_root && ok.item_count === 2)
check(n++, "names its schema", ok.dst_schema === DST_ANCHOR_SCHEMA)
check(n++, "exactly one upload", uploads === 1)
const signed = Buffer.from(uploadedBytes ?? []).toString("latin1")
check(n++, "the signed item carries DJZS-DST and the payload bytes", signed.includes("DJZS-DST") && signed.includes(built.body))
check(n++, "the signed item carries no DJZS-Q3, DJZS-Oracle or ProofOfLogic", !/DJZS-Q3|DJZS-Oracle|ProofOfLogic/.test(signed))

globalThis.fetch = stub(() => new Response('{"tampered":true}', { status: 200 }))
const faultLines = []
const realConsoleError = console.error
console.error = (...a) => { faultLines.push(a.map(String).join(" ")) }
try { r = await post(REQ, auth) } finally { console.error = realConsoleError }
const tampered = await r.json()
check(n++, "gateway serving different bytes -> 502 anchor_gateway_mismatch", r.status === 502 && tampered.detail === "anchor_gateway_mismatch")
check(n++, "...returns NO irys_id to record", tampered.irys_id === undefined)
check(n++, "...the cause goes to the Worker log as [fault] dst.anchor", faultLines.some((l) => l.startsWith("[fault] dst.anchor ")))
check(n++, "...no hash or raw error text in the body", !/[0-9a-f]{64}/.test(JSON.stringify(tampered)) && !JSON.stringify(tampered).includes("NOTHING RECORDED"))

const slow = new Hono()
slow.post(DST_ANCHOR_PATH, makeDstAnchorHandler("https://devnet.irys.xyz", { verifyAttempts: 2, verifyDelayMs: 1 }))
globalThis.fetch = stub(() => new Response("not found", { status: 404 }))
console.error = () => {}
try { r = await post(REQ, auth, ENV, slow) } finally { console.error = realConsoleError }
const gone = await r.json()
check(n++, "gateway never serving it -> 502 anchor_unretrievable", r.status === 502 && gone.detail === "anchor_unretrievable")
check(n++, "...the id comes back only as irys_id_unverified, for --adopt", gone.irys_id_unverified === ID_OK && gone.irys_id === undefined)
check(n++, "...and no gateway URL or raw text", !JSON.stringify(gone).includes("gateway.irys.xyz") && !JSON.stringify(gone).includes("NOTHING RECORDED"))

// Irys MAINNET ids are 44-character base58 (every id in tests/q3/anchors.json). A 43-only pattern
// would drop exactly the id an operator needs for --adopt, on exactly the failure --adopt exists for.
const ID44 = "Dst44Mainnet" + "a".repeat(32)
globalThis.fetch = async (url) => String(url).includes("/tx/")
  ? new Response(JSON.stringify({ id: ID44 }), { status: 200 })
  : new Response("not found", { status: 404 })
console.error = () => {}
try { r = await post(REQ, auth, ENV, slow) } finally { console.error = realConsoleError }
const gone44 = await r.json()
check(n++, "a 44-character mainnet-shaped id still comes back as irys_id_unverified",
  r.status === 502 && gone44.detail === "anchor_unretrievable" && gone44.irys_id_unverified === ID44)
const real = JSON.parse(readFileSync("../tests/q3/anchors.json", "utf8"))
check(n++, "every real Q3 anchor id has the shape the route accepts",
  real.length > 0 && real.every((a) => /^[A-Za-z0-9_-]{43,44}$/.test(a.irys_id)))

globalThis.fetch = async (url) => String(url).includes("/tx/")
  ? new Response("irys said no https://rpc.sentinel.invalid/v2/KEYSENTINEL0123456789abcdef", { status: 500 })
  : new Response("unexpected", { status: 500 })
console.error = () => {}
try { r = await post(REQ, auth, ENV, slow) } finally { console.error = realConsoleError }
const generic = await r.json()
check(n++, "an upload failure -> 502 anchor_failed", r.status === 502 && generic.detail === "anchor_failed")
check(n++, "...with no part of the upstream body in the response", !JSON.stringify(generic).includes("SENTINEL") && !JSON.stringify(generic).includes("sentinel"))

const thrown = await anchorDst(v0.req, "22".repeat(32), "https://devnet.irys.xyz", {
  uploadFn: async () => ({ id: ID_OK }),
  fetchFn: async () => new Response("not found", { status: 404 }),
  verifyAttempts: 2, verifyDelayMs: 1,
}).then(() => null, (e) => e)
check(n++, "anchorDst itself throws when the gateway never serves the item", thrown instanceof Error && String(thrown.message).includes("NOTHING RECORDED"))
globalThis.fetch = origFetch

// ── what mounting the handler here cannot prove ──────────────────────────
console.log("\nDST ANCHOR · wiring")
const indexSrc = readFileSync("src/index.ts", "utf8")
check(n++, "index.ts registers the handler at DST_ANCHOR_PATH",
  /app\.post\(\s*DST_ANCHOR_PATH\s*,\s*makeDstAnchorHandler\(/.test(indexSrc))
check(n++, "index.ts imports it from dst-anchor-route, not a local copy", /from "\.\/dst-anchor-route"/.test(indexSrc))
check(n++, "index.ts Env declares DJZS_DST_ANCHOR_KEY", /DJZS_DST_ANCHOR_KEY\?: string/.test(indexSrc))
check(n++, "the exported path is the documented one", DST_ANCHOR_PATH === "/dst/anchor")
const q3Src = readFileSync("src/q3-anchor.ts", "utf8")
check(n++, "the Q3 route still tags its own uploads DJZS-Q3 (untouched by this change)", q3Src.includes('{ name: "application-id", value: "DJZS-Q3" }'))

console.log(`\nDST ANCHOR · ${pass}/${pass + failures.length} assertions pass`)
if (failures.length) {
  console.error(`\nFAILED:\n  ${failures.join("\n  ")}`)
  process.exit(1)
}
