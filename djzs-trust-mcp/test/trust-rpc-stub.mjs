/**
 * A Base JSON-RPC stub that answers the trust read (src/trust-read.ts) the way mainnet does:
 * eth_blockNumber, auditCount on the trust contract, and Multicall3 aggregate3 over getAuditRecord,
 * with real ABI encoding. Anything else returns null, so each test keeps its own answer for every
 * other call (the score writer's included). Shared by trust-read.test.mjs and both bundle tests so
 * the three cannot drift apart.
 */
import { decodeFunctionData, encodeFunctionResult, multicall3Abi } from "viem"
import { TRUST_READ_ABI } from "../src/trust-read.ts"
import { DJZS_TRUST_CONTRACT } from "../src/trust-writer.ts"

export const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11"
export const TRUST = DJZS_TRUST_CONTRACT.toLowerCase()

export const trustRecord = (verdict, flags = [], i = 0) => ({
  riskScore: BigInt(String(verdict).toUpperCase() === "FAIL" ? 70 : 0),
  verdict,
  flags,
  timestamp: 1_790_000_000n + BigInt(i),
  irysTxId: `${"A".repeat(43)}${i % 10}`,
})

/** 13 audits: 9 PASS, 3 FAIL (one in lower case), 1 WAIT; one DJZS-S01, one djzs-x01; the last is a PASS. */
export const HISTORY_13 = [
  ...Array.from({ length: 8 }, (_, i) => trustRecord("PASS", [], i)),
  trustRecord("FAIL", ["DJZS-M03", "DJZS-S01"], 8),
  trustRecord("fail", ["djzs-x01"], 9),
  trustRecord("FAIL", [], 10),
  trustRecord("WAIT", ["DJZS-M02"], 11),
  trustRecord("PASS", [], 12),
]

/**
 * One JSON-RPC message in, one JSON-RPC reply out, or null when the message is not part of the trust
 * read. `onCall` sees each eth_call it answered: { to, tag, what, n }.
 */
export function answerTrustRead(msg, { history, head = 50_000_123n, onCall } = {}) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg?.id, result })
  if (msg?.method === "eth_blockNumber") return reply("0x" + head.toString(16))
  if (msg?.method !== "eth_call") return null
  const [call, tag] = msg.params ?? []
  const to = String(call?.to ?? "").toLowerCase()
  try {
    if (to === TRUST) {
      const { functionName } = decodeFunctionData({ abi: TRUST_READ_ABI, data: call.data })
      if (functionName !== "auditCount") return null
      onCall?.({ to, tag, what: "auditCount" })
      return reply(encodeFunctionResult({ abi: TRUST_READ_ABI, functionName, result: BigInt(history.length) }))
    }
    if (to === MULTICALL3) {
      const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data: call.data })
      if (functionName !== "aggregate3") return null
      const results = args[0].map((c) => {
        if (String(c.target).toLowerCase() !== TRUST) throw new Error("not the trust contract")
        const { functionName: f, args: [, index] } = decodeFunctionData({ abi: TRUST_READ_ABI, data: c.callData })
        if (f !== "getAuditRecord") throw new Error("not getAuditRecord")
        const r = history[Number(index)]
        return { success: true, returnData: encodeFunctionResult({ abi: TRUST_READ_ABI, functionName: "getAuditRecord", result: [r.riskScore, r.verdict, r.flags, r.timestamp, r.irysTxId] }) }
      })
      onCall?.({ to, tag, what: "aggregate3", n: results.length })
      return reply(encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results }))
    }
  } catch {
    return null
  }
  return null
}
