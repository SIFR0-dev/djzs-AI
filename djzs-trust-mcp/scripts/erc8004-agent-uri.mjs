/**
 * ERC-8004: point djzs.ai's on-chain identity at an accurate registration file. READ-ONLY: this script holds
 * no key and sends nothing. It reads Base, checks the new file, and prints the one call the owner signs.
 *
 * WHY. djzs.ai is agentId 29515 in the canonical ERC-8004 Identity Registry on Base (registered through
 * The Synthesis, then transferred to the owner wallet). Its agentURI is a data: URI written at registration.
 * Read on 2026-12-17, that document says the audit runs "in a TEE-isolated environment" (it does not), lists
 * no services (so no agent can find the MCP endpoint from the registry), and describes the 11-code perp
 * taxonomy as the product. The new file (site/.well-known/agent-registration.json, also served at
 * https://mcp.djzs.ai/.well-known/agent-registration.json for endpoint-domain verification) fixes all three.
 *
 * RUN (any shell; no key):
 *   node scripts/erc8004-agent-uri.mjs                  checks the deployed file at the URL below
 *   node scripts/erc8004-agent-uri.mjs --file ../site/.well-known/agent-registration.json   before the site deploy
 * Then the OWNER WALLET (and only it) sends the printed call: setAgentURI(29515, <url>) on the registry,
 * on Base. From a wallet that can call a contract (or the registry's "Write as Proxy" tab on Basescan).
 */
import { readFileSync } from "node:fs"
import { createPublicClient, http, parseAbi, encodeFunctionData } from "viem"
import { base } from "viem/chains"

// Repo constants (address provenance: never from wallet history). Owner: src/cert-query.ts DJZS_OWNER_ADDRESS.
const REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"
const AGENT_ID = 29515n
const OWNER = "0xc2ecfe214071c2b77f90111f222e4a4d25ac3a98"
const NEW_URI = "https://djzs.ai/.well-known/agent-registration.json"
const DOMAIN_COPY = "https://mcp.djzs.ai/.well-known/agent-registration.json"
const TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1"
const ABI = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function setAgentURI(uint256 agentId, string newURI)",
])

const args = process.argv.slice(2)
const fileArg = args.includes("--file") ? args[args.indexOf("--file") + 1] : null
let problems = 0
const say = (ok, line) => { if (!ok) problems++; console.log(`${ok ? "ok  " : "BAD "} ${line}`) }

/** The checks a registration file must pass before the owner points the identity at it. */
function checkRegistration(doc) {
  const out = []
  out.push([doc?.type === TYPE, `type is ${TYPE}`])
  out.push([typeof doc?.name === "string" && doc.name.length > 0, "has a name"])
  out.push([Array.isArray(doc?.registrations) && doc.registrations.some((r) => r.agentId === Number(AGENT_ID) && String(r.agentRegistry).toLowerCase() === `eip155:8453:${REGISTRY}`.toLowerCase()),
    `registrations names agentId ${AGENT_ID} at eip155:8453:${REGISTRY}`])
  out.push([Array.isArray(doc?.services) && doc.services.some((s) => s.name === "MCP" && s.endpoint === "https://mcp.djzs.ai/mcp"), "services lists the MCP endpoint https://mcp.djzs.ai/mcp"])
  out.push([!/\bTEE\b|enclave/i.test(String(doc?.description ?? "")), "description claims no TEE"])
  return out
}

async function main() {
  const pub = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || "https://mainnet.base.org") })

  console.log(`ERC-8004 identity: agentId ${AGENT_ID} on ${REGISTRY} (Base)\n`)
  const owner = (await pub.readContract({ address: REGISTRY, abi: ABI, functionName: "ownerOf", args: [AGENT_ID] })).toLowerCase()
  say(owner === OWNER, `ownerOf(${AGENT_ID}) is the DJZS owner wallet ${OWNER}`)
  const current = await pub.readContract({ address: REGISTRY, abi: ABI, functionName: "tokenURI", args: [AGENT_ID] })
  console.log(`     current agentURI: ${current.length > 90 ? current.slice(0, 90) + "..." : current}`)
  if (current === NEW_URI) console.log("     already points at the new file: nothing to send")

  let doc
  try {
    doc = fileArg ? JSON.parse(readFileSync(fileArg, "utf8")) : await (await fetch(NEW_URI)).json()
    say(true, `read the new file from ${fileArg ?? NEW_URI}`)
  } catch (e) {
    say(false, `could not read the new file from ${fileArg ?? NEW_URI} (${e instanceof Error ? e.message : e}); deploy the site first, or pass --file`)
  }
  if (doc) for (const [ok, line] of checkRegistration(doc)) say(ok, line)

  try {
    const copy = await (await fetch(DOMAIN_COPY)).json()
    say(JSON.stringify(copy) === JSON.stringify(doc), `${DOMAIN_COPY} serves the same file (endpoint-domain verification)`)
  } catch {
    say(false, `${DOMAIN_COPY} not served yet (deploy the Worker; optional, but it is what lets a reader verify the MCP endpoint's domain)`)
  }

  const data = encodeFunctionData({ abi: ABI, functionName: "setAgentURI", args: [AGENT_ID, NEW_URI] })
  console.log(`\nTHE CALL (the owner wallet signs it; this script sends nothing):
  chain     Base (8453)
  to        ${REGISTRY}
  from      ${OWNER}
  function  setAgentURI(uint256 agentId, string newURI)
  args      ${AGENT_ID}, "${NEW_URI}"
  value     0
  calldata  ${data}`)
  console.log(problems ? `\n${problems} problem(s) above: fix them before sending.` : "\nAll checks pass. After sending, rerun this script: the current agentURI line should show the new URL.")
  process.exit(problems ? 1 : 0)
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
