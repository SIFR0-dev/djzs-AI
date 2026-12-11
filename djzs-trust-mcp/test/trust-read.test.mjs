/**
 * trust-read: query_agent_trust's record comes from the DJZSLogicTrustScore contract, read directly.
 *
 * Pins: the counts come from each record's own verdict (a WAIT is never a FAIL); every read is pinned
 * to one block; records are fetched through Multicall3 in chunks, the most recent MAX_RECORDS only;
 * any RPC or decoding failure is a fixed Fault code with nothing of the error attached. Part 3 runs the
 * live reader (real viem, real ABI encoding, the real Multicall3 address) against a stubbed JSON-RPC
 * endpoint, so the bytes on the wire are the ones mainnet answers.
 *
 * Run: npx tsx test/trust-read.test.mjs
 */
import { readAgentTrust, summarize, viemTrustReader, classifyReadError, irysCertificate, MAX_RECORDS, CHUNK, BLOCK_MARGIN } from "../src/trust-read.ts"
import { DJZS_TRUST_CONTRACT } from "../src/trust-writer.ts"
import { answerTrustRead, trustRecord as rec, HISTORY_13 as HISTORY, MULTICALL3 } from "./trust-rpc-stub.mjs"

let pass = 0
const failures = []
function check(label, ok, detail = "") {
  if (ok) { pass++; console.log(`  ok   ${label}`) }
  else { failures.push(label); console.log(`  FAIL ${label}${detail ? `  :: ${String(detail).slice(0, 240)}` : ""}`) }
}

const AGENT = "0x2222222222222222222222222222222222222222"

// ── 1. summarize ────────────────────────────────────────────────────────────────────
console.log("1. summarize: counts come from each record's own verdict")
{
  const s = summarize(HISTORY)
  check("9 PASS, 3 FAIL (case-insensitive), 1 WAIT", s.pass === 9 && s.fail === 3 && s.wait === 1, JSON.stringify(s))
  check("a WAIT is counted as a WAIT, never as a FAIL", s.wait === 1 && s.fail === 3)
  check("DJZS-S01 and DJZS-X01 counted across records, case-insensitive", s.s01 === 1 && s.x01 === 1)
  check("latest verdict, risk and certificate come from the last record", s.latestVerdict === "PASS" && s.latestRiskScore === 0 && s.latestIrysTxId === `${"A".repeat(43)}2`)
  const e = summarize([])
  check("no records: zero counts and null latest fields", e.pass + e.fail + e.wait === 0 && e.latestVerdict === null && e.latestRiskScore === null && e.latestIrysTxId === null)
  const odd = summarize([rec("ABSTAIN"), rec("PASS")])
  check("an unknown verdict string enters no count", odd.pass === 1 && odd.fail === 0 && odd.wait === 0)
}

// ── 2. readAgentTrust over a fake reader ────────────────────────────────────────────
console.log("2. readAgentTrust: one pinned block, chunked reads, the most recent records only")
function fakeReader({ head = 50_000_000n, history = HISTORY, count, failOn, badLength } = {}) {
  const log = { blocks: [], chunks: [] }
  return {
    log,
    reader: {
      async blockNumber() { if (failOn === "block") throw Object.assign(new Error("HTTP request failed. URL: https://rpc.secret.invalid/v2/KEY123"), { name: "HttpRequestError" }); return head },
      async auditCount(agent, block) { log.blocks.push(block); log.agent = agent; return count ?? BigInt(history.length) },
      async records(agent, indices, block) {
        log.blocks.push(block); log.chunks.push(indices.map(Number))
        if (failOn === "decode") throw Object.assign(new Error("decode"), { name: "ContractFunctionExecutionError", cause: Object.assign(new Error("x"), { name: "AbiDecodingDataSizeTooSmallError" }) })
        const out = indices.map((i) => history[Number(i) % history.length])
        return badLength ? out.slice(1) : out
      },
    },
  }
}
{
  const f = fakeReader({ count: 0n })
  const r = await readAgentTrust(AGENT.toUpperCase().replace("0X", "0x"), f.reader)
  check("no history: ok, total 0, nothing read", r.ok && r.value.total === 0 && r.value.recordsRead === 0 && f.log.chunks.length === 0, JSON.stringify(r, (_, v) => typeof v === "bigint" ? v.toString() : v))
  check("the address is lower-cased before it is read", f.log.agent === AGENT)
  check(`the read is pinned BLOCK_MARGIN (${BLOCK_MARGIN}) blocks behind the head`, r.ok && r.value.block === 50_000_000n - BLOCK_MARGIN && f.log.blocks[0] === r.value.block)
}
{
  const f = fakeReader()
  const r = await readAgentTrust(AGENT, f.reader)
  check("13 audits: one chunk, indices 0..12", f.log.chunks.length === 1 && f.log.chunks[0].join(",") === Array.from({ length: 13 }, (_, i) => i).join(","))
  check("13 audits: counts match the records", r.ok && r.value.total === 13 && r.value.recordsRead === 13 && r.value.pass === 9 && r.value.fail === 3 && r.value.wait === 1)
  check("the count and every chunk are read at the same block", new Set(f.log.blocks.map(String)).size === 1)
}
{
  const f = fakeReader({ count: 1205n })
  const r = await readAgentTrust(AGENT, f.reader)
  check(`over ${MAX_RECORDS} audits: the most recent ${MAX_RECORDS} are read (indices 205..1204)`, f.log.chunks[0][0] === 205 && f.log.chunks.at(-1).at(-1) === 1204 && f.log.chunks.flat().length === MAX_RECORDS)
  check(`in chunks of at most ${CHUNK}`, f.log.chunks.length === Math.ceil(MAX_RECORDS / CHUNK) && f.log.chunks.every((c) => c.length <= CHUNK))
  check("total_audits still reports the full count", r.ok && r.value.total === 1205 && r.value.recordsRead === MAX_RECORDS)
}
{
  const r = await readAgentTrust(AGENT, fakeReader({ head: 2n, count: 0n }).reader)
  check("a head below the margin is used as is", r.ok && r.value.block === 2n)
}
{
  const r = await readAgentTrust(AGENT, fakeReader({ failOn: "block" }).reader)
  check("an RPC failure is the code trust_rpc_unavailable", !r.ok && r.fault === "trust_rpc_unavailable")
  check("and carries nothing else: no message, no URL, no key", JSON.stringify(r) === JSON.stringify({ ok: false, fault: "trust_rpc_unavailable" }))
}
{
  const r = await readAgentTrust(AGENT, fakeReader({ failOn: "decode" }).reader)
  check("bytes that do not decode as a record: trust_record_unreadable", !r.ok && r.fault === "trust_record_unreadable")
  const short = await readAgentTrust(AGENT, fakeReader({ badLength: true }).reader)
  check("fewer records back than asked for: trust_record_unreadable", !short.ok && short.fault === "trust_record_unreadable")
  check("classifyReadError: an unknown error is the RPC", classifyReadError(new TypeError("fetch failed")) === "trust_rpc_unavailable" && classifyReadError(undefined) === "trust_rpc_unavailable")
}

// ── 3. the live reader, against a stubbed JSON-RPC endpoint ─────────────────────────
console.log("3. viemTrustReader: real ABI encoding through Multicall3, against a stubbed RPC")
const STUB = "https://rpc.stub.invalid/"
const world = { mode: "ok", history: HISTORY, head: 50_000_123n, calls: [], hosts: new Set() }
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url
  world.hosts.add(new URL(url).host)
  if (world.mode === "down" || new URL(url).host !== "rpc.stub.invalid") return new Response(`no ${url}`, { status: 500 })
  const body = JSON.parse(init?.body ?? (await input.text()))
  const one = (m) => {
    if (m.method === "eth_call") world.calls.push({ to: String(m.params?.[0]?.to).toLowerCase(), tag: m.params?.[1] })
    if (world.mode === "garbage" && m.method === "eth_call") return { jsonrpc: "2.0", id: m.id, result: "0x1234" }
    return answerTrustRead(m, { history: world.history, head: world.head }) ?? { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } }
  }
  const out = Array.isArray(body) ? body.map(one) : one(body)
  return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } })
}
try {
  {
    const r = await readAgentTrust(AGENT, viemTrustReader(STUB))
    const pinned = "0x" + (world.head - BLOCK_MARGIN).toString(16)
    check("13 records decode to the same counts as the fake reader", r.ok && r.value.total === 13 && r.value.pass === 9 && r.value.fail === 3 && r.value.wait === 1 && r.value.s01 === 1 && r.value.x01 === 1, JSON.stringify(r, (_, v) => typeof v === "bigint" ? v.toString() : v))
    check("two eth_calls: auditCount on the trust contract, then one Multicall3 aggregate3", world.calls.length === 2 && world.calls[0].to === DJZS_TRUST_CONTRACT.toLowerCase() && world.calls[1].to === MULTICALL3, JSON.stringify(world.calls))
    check("both carry the pinned block, not latest", world.calls.every((c) => c.tag === pinned), JSON.stringify(world.calls))
    check("latest certificate decoded from the last record", r.ok && r.value.latestIrysTxId === `${"A".repeat(43)}2`)
  }
  {
    world.calls = []
    world.history = Array.from({ length: 250 }, (_, i) => rec(i % 5 === 0 ? "FAIL" : "PASS", [], i))
    const r = await readAgentTrust(AGENT, viemTrustReader(STUB))
    check("250 records: one Multicall3 eth_call per chunk of 100 (3), plus the count", world.calls.filter((c) => c.to === MULTICALL3).length === 3 && world.calls.length === 4, JSON.stringify(world.calls.map((c) => c.to)))
    check("250 records: 200 PASS, 50 FAIL", r.ok && r.value.pass === 200 && r.value.fail === 50)
    world.history = HISTORY
  }
  {
    world.mode = "down"; world.calls = []; world.hosts = new Set()
    const r = await readAgentTrust(AGENT, viemTrustReader(STUB))
    world.mode = "ok"
    check("every endpoint down: trust_rpc_unavailable", !r.ok && r.fault === "trust_rpc_unavailable", JSON.stringify(r))
    check("the public fallbacks are tried after BASE_RPC_URL", world.hosts.has("rpc.stub.invalid") && world.hosts.has("mainnet.base.org") && world.hosts.has("base-rpc.publicnode.com"), [...world.hosts].join(","))
    check("the result names no host", !/stub|base\.org|publicnode/.test(JSON.stringify(r)))
  }
  {
    world.mode = "garbage"
    const r = await readAgentTrust(AGENT, viemTrustReader(STUB))
    world.mode = "ok"
    check("an answer that is not a uint256: trust_record_unreadable", !r.ok && r.fault === "trust_record_unreadable", JSON.stringify(r))
  }
} finally {
  globalThis.fetch = realFetch
}

// ── 4. the certificate link ──────────────────────────────────────────────────────────
console.log("4. irysCertificate")
{
  const id = "EuJ1evB3PWiNwvcMkixyRreaXEhfKGrzGwS6e4o1pyzp"
  const c = irysCertificate(id)
  check("a 44-character mainnet id becomes its gateway url", c?.irys_id === id && c?.url === `https://gateway.irys.xyz/${id}`)
  check("a 43-character base64url id is accepted too", irysCertificate("A".repeat(41) + "-_") !== null)
  check("empty, short or url-shaped values give null", irysCertificate(null) === null && irysCertificate("") === null && irysCertificate("abc") === null && irysCertificate("https://x/" + "A".repeat(43)) === null)
}

console.log(`\nTRUST-READ · ${pass}/${pass + failures.length} assertions pass`)
if (failures.length) {
  console.error(`\nFAILED:\n  ${failures.join("\n  ")}`)
  process.exit(1)
}
