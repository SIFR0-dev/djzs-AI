/**
 * trust-read.ts - where query_agent_trust gets its record: the DJZSLogicTrustScore contract on Base, read directly.
 *
 * WHY (2026-12-11). The tool used to ask a Subgraph Studio development endpoint. Studio archives an
 * unpublished version once it is 45 or more days old and has not been queried for 30 days, and an
 * archived version cannot be queried: probed live, the tool answered subgraph_graphql_error for every
 * address, including one with no history. The contract already keeps every audit per agent
 * (agentHistory: riskScore, verdict, flags, timestamp, irysTxId) behind public views, so the index was a
 * second copy of data the chain serves directly. Reading the contract removes the archive, the 3,000
 * queries a day cap, the SUBGRAPH_URL secret and a third party between the record and the answer. It
 * also retires the subgraph's counter defect (its failCount took every non-PASS verdict, WAIT included):
 * counts here come from each record's own verdict.
 *
 * HOW. One block is pinned (the head minus BLOCK_MARGIN, so a fallback RPC a few blocks behind can still
 * serve it) and every read uses it, so the count and the records always describe the same state.
 * Records come through Multicall3 in chunks of CHUNK, one eth_call per chunk. At most MAX_RECORDS of the
 * most recent records are read; total_audits always reports the full count.
 *
 * FAIL CLOSED, CODES ONLY. Any RPC or decoding failure returns a Fault code and nothing else. viem's error
 * text names the RPC URL, which embeds the provider key (BASE_RPC_URL is a secret), so the raw error goes
 * to logFault only.
 */
import { createPublicClient, parseAbi, type Address } from "viem"
import { base } from "viem/chains"
import { buildBaseTransport, DJZS_TRUST_CONTRACT } from "./trust-writer"
import { logFault, type Fault } from "./safe-error"

export const TRUST_READ_ABI = parseAbi([
  "function auditCount(address agent) view returns (uint256)",
  "function getAuditRecord(address agent, uint256 index) view returns (uint256 riskScore, string verdict, string[] flags, uint256 timestamp, string irysTxId)",
])

/** Records counted at most: the most recent ones. Same ceiling the subgraph query used (first: 1000). */
export const MAX_RECORDS = 1000
/** Records per Multicall3 eth_call. */
export const CHUNK = 100
/** Blocks behind the head that every read is pinned to (Base makes a block every 2 seconds). */
export const BLOCK_MARGIN = 3n

export type AuditRecord = {
  riskScore: bigint
  verdict: string
  flags: readonly string[]
  timestamp: bigint
  irysTxId: string
}

/** What the tool needs from the chain. viemTrustReader is the live one; tests pass their own. */
export interface TrustReader {
  blockNumber(): Promise<bigint>
  auditCount(agent: Address, block: bigint): Promise<bigint>
  records(agent: Address, indices: readonly bigint[], block: bigint): Promise<AuditRecord[]>
}

type RawRecord = readonly [bigint, string, readonly string[], bigint, string]

export function viemTrustReader(rpcUrl: string | undefined): TrustReader {
  const client = createPublicClient({ chain: base, transport: buildBaseTransport(rpcUrl) })
  return {
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    auditCount: (agent, block) =>
      client.readContract({ address: DJZS_TRUST_CONTRACT, abi: TRUST_READ_ABI, functionName: "auditCount", args: [agent], blockNumber: block }),
    records: async (agent, indices, block) => {
      const out = (await client.multicall({
        contracts: indices.map((i) => ({ address: DJZS_TRUST_CONTRACT, abi: TRUST_READ_ABI, functionName: "getAuditRecord" as const, args: [agent, i] as const })),
        blockNumber: block,
        allowFailure: false,
        // One aggregate3 per call: the caller already sends at most CHUNK records.
        batchSize: 1 << 20,
      })) as unknown as RawRecord[]
      return out.map(([riskScore, verdict, flags, timestamp, irysTxId]) => ({ riskScore, verdict, flags, timestamp, irysTxId }))
    },
  }
}

export type TrustCounts = {
  pass: number
  fail: number
  wait: number
  s01: number
  x01: number
  latestVerdict: string | null
  latestRiskScore: number | null
  latestIrysTxId: string | null
}

/** Pure: counts from the records themselves. A WAIT is its own count, never a FAIL. */
export function summarize(records: readonly AuditRecord[]): TrustCounts {
  let pass = 0, fail = 0, wait = 0, s01 = 0, x01 = 0
  for (const r of records) {
    const v = String(r.verdict ?? "").trim().toUpperCase()
    if (v === "PASS") pass++
    else if (v === "FAIL") fail++
    else if (v === "WAIT") wait++
    for (const f of r.flags ?? []) {
      const c = String(f).trim().toUpperCase()
      if (c === "DJZS-S01") s01++
      else if (c === "DJZS-X01") x01++
    }
  }
  const last = records.length ? records[records.length - 1] : undefined
  return {
    pass, fail, wait, s01, x01,
    latestVerdict: last ? String(last.verdict) : null,
    latestRiskScore: last ? Number(last.riskScore) : null,
    latestIrysTxId: last && last.irysTxId ? String(last.irysTxId) : null,
  }
}

export type TrustRead = TrustCounts & {
  /** The block every read was pinned to. */
  block: bigint
  /** auditCount at that block: every audit, read or not. */
  total: number
  recordsRead: number
}

/** viem error classes that mean the RPC answered but the bytes were not a record. Everything else is the RPC. */
const UNREADABLE = /AbiDecoding|ZeroData|PositionOutOfBounds|InvalidAbiDecoding|BytesSizeMismatch|InvalidArrayError|SliceOffsetOutOfBounds/

export function classifyReadError(e: unknown): Fault {
  let cur: unknown = e
  for (let depth = 0; cur && depth < 12; depth++) {
    const name = (cur as { name?: unknown }).name
    if (typeof name === "string" && UNREADABLE.test(name)) return "trust_record_unreadable"
    cur = (cur as { cause?: unknown }).cause
  }
  return "trust_rpc_unavailable"
}

export async function readAgentTrust(
  agent: string,
  reader: TrustReader,
): Promise<{ ok: true; value: TrustRead } | { ok: false; fault: Fault }> {
  try {
    const id = agent.toLowerCase() as Address
    const head = await reader.blockNumber()
    const block = head > BLOCK_MARGIN ? head - BLOCK_MARGIN : head
    const count = await reader.auditCount(id, block)
    if (typeof count !== "bigint" || count < 0n || count > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, fault: "trust_record_unreadable" }
    const total = Number(count)
    const first = total - Math.min(total, MAX_RECORDS)
    const records: AuditRecord[] = []
    for (let i = first; i < total; i += CHUNK) {
      const indices = Array.from({ length: Math.min(CHUNK, total - i) }, (_, k) => BigInt(i + k))
      const got = await reader.records(id, indices, block)
      if (!Array.isArray(got) || got.length !== indices.length) return { ok: false, fault: "trust_record_unreadable" }
      records.push(...got)
    }
    return { ok: true, value: { block, total, recordsRead: records.length, ...summarize(records) } }
  } catch (e) {
    logFault("mcp.trust_read", e)
    return { ok: false, fault: classifyReadError(e) }
  }
}

/** An Irys id as the gateway serves it: 43 or 44 characters, base58 on mainnet, base64url on older items. */
export function irysCertificate(id: string | null): { irys_id: string; url: string } | null {
  if (!id || !/^[A-Za-z0-9_-]{43,44}$/.test(id)) return null
  return { irys_id: id, url: `https://gateway.irys.xyz/${id}` }
}
