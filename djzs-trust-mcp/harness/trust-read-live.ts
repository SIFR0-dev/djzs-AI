/**
 * Read-only live check of query_agent_trust's data source: runs src/trust-read.ts against the real
 * DJZSLogicTrustScore contract on Base mainnet, then asks the contract's own getLatestScore through a
 * second, independent RPC and compares the two. No key, no write, no payment.
 *
 *   npx tsx harness/trust-read-live.ts                    (the first agent the writer ever scored)
 *   npx tsx harness/trust-read-live.ts 0x<address> ...    (any addresses)
 *
 * BASE_RPC_URL in the environment is used first, as on the Worker; without it the public fallbacks are.
 * Exit 0 when every read succeeds and agrees with getLatestScore, 1 otherwise.
 */
import { createPublicClient, http, parseAbi, type Address } from "viem"
import { base } from "viem/chains"
import { readAgentTrust, viemTrustReader, irysCertificate } from "../src/trust-read"
import { DJZS_TRUST_CONTRACT } from "../src/trust-writer"

const FIRST_SCORED_AGENT = "0xb21e12e19a9936fbe187e68e41e7c72ef097af2b"
const agents = process.argv.slice(2).length ? process.argv.slice(2) : [FIRST_SCORED_AGENT]
const independent = createPublicClient({ chain: base, transport: http("https://base-rpc.publicnode.com", { timeout: 15_000 }) })
const LATEST = parseAbi(["function getLatestScore(address agent) view returns (uint256 riskScore, string verdict, uint256 timestamp, uint256 totalAudits)"])

let bad = 0
for (const raw of agents) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) { console.log(`${raw}  not an address`); bad++; continue }
  const agent = raw.toLowerCase() as Address
  const t0 = Date.now()
  const r = await readAgentTrust(agent, viemTrustReader(process.env.BASE_RPC_URL))
  const ms = Date.now() - t0
  if (!r.ok) { console.log(`${agent}  READ FAILED  ${r.fault}  (${ms} ms)`); bad++; continue }
  const v = r.value
  console.log(`${agent}  block ${v.block}  ${ms} ms`)
  console.log(`  audits ${v.total} (read ${v.recordsRead})  PASS ${v.pass}  FAIL ${v.fail}  WAIT ${v.wait}  S01 ${v.s01}  X01 ${v.x01}`)
  console.log(`  latest ${v.latestVerdict ?? "-"}  risk ${v.latestRiskScore ?? "-"}  certificate ${irysCertificate(v.latestIrysTxId)?.url ?? "-"}`)
  const [risk, verdict, , total] = await independent.readContract({ address: DJZS_TRUST_CONTRACT, abi: LATEST, functionName: "getLatestScore", args: [agent], blockNumber: v.block })
  const agrees = Number(total) === v.total && (v.total === 0 || (verdict === v.latestVerdict && Number(risk) === v.latestRiskScore))
  console.log(`  getLatestScore on a second RPC at the same block: total ${total}, ${verdict || "-"}, risk ${risk}  ${agrees ? "AGREES" : "DISAGREES"}`)
  if (!agrees) bad++
}
process.exit(bad ? 1 : 0)
