/**
 * ERC-8004 registration file: one definition, three places that must agree. Offline.
 *
 *   - src/discovery-surfaces.ts agentRegistration(): served at mcp.djzs.ai/.well-known/agent-registration.json
 *   - site/.well-known/agent-registration.json: the file the on-chain agentURI is to point at
 *   - agent.json's erc8004 block: the repo's own record of the identity
 * The identity itself (agentId 29515 in the canonical Identity Registry on Base, owned by the DJZS owner
 * wallet) was read from chain on 2026-12-17; scripts/erc8004-agent-uri.mjs re-reads it live.
 *
 * Run: npx tsx test/agent-registration.test.mjs
 */
import { readFileSync } from "node:fs"
import { agentRegistration, handleDiscoverySurfaces, ERC8004_AGENT_ID, ERC8004_IDENTITY_REGISTRY, HOST } from "../src/discovery-surfaces.ts"
import { DJZS_OWNER_ADDRESS } from "../src/cert-query.ts"

let pass = 0
const failures = []
function check(label, ok) {
  if (ok) { pass++; console.log(`  ok  ${label}`) }
  else { failures.push(label); console.log(`  FAIL ${label}`) }
}

const reg = agentRegistration()
const siteText = readFileSync(new URL("../../site/.well-known/agent-registration.json", import.meta.url), "utf8")
check("the site file is byte-identical to the Worker's definition (regenerate it, never hand-edit)", siteText === JSON.stringify(reg, null, 2) + "\n")

const res = handleDiscoverySurfaces(new Request(`${HOST}/.well-known/agent-registration.json`))
check("the Worker serves the file at /.well-known/agent-registration.json", res !== null && res.status === 200)
check("served body equals the definition", res !== null && JSON.stringify(await res.json()) === JSON.stringify(reg))
check("a POST to the path is not served (read-only surface)", handleDiscoverySurfaces(new Request(`${HOST}/.well-known/agent-registration.json`, { method: "POST" })) === null)

check("type is the EIP-8004 registration-v1 type", reg.type === "https://eips.ethereum.org/EIPS/eip-8004#registration-v1")
check("registrations names agentId 29515 in the canonical Base Identity Registry",
  reg.registrations.length === 1 && reg.registrations[0].agentId === 29515 && reg.registrations[0].agentRegistry === "eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432")
check("services lists the MCP endpoint with a protocol version", reg.services.some((s) => s.name === "MCP" && s.endpoint === `${HOST}/mcp` && typeof s.version === "string"))
check("x402Support and active are true", reg.x402Support === true && reg.active === true)
check("the description claims no TEE (the served stack has none)", !/\bTEE\b|enclave/i.test(reg.description))

const agent = JSON.parse(readFileSync(new URL("../../agent.json", import.meta.url), "utf8"))
check("agent.json names the canonical registry, not the address with no code", agent.erc8004.contractAddress.toLowerCase() === ERC8004_IDENTITY_REGISTRY.toLowerCase())
check("agent.json tokenId is the agentId", agent.erc8004.tokenId === ERC8004_AGENT_ID && agent.agentId === ERC8004_AGENT_ID)
check("agent.json owner is the repo's owner constant", agent.erc8004.ownerAddress.toLowerCase() === DJZS_OWNER_ADDRESS.toLowerCase())
check("agent.json points at the registration file", agent.erc8004.registrationFile === "https://djzs.ai/.well-known/agent-registration.json")

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { console.error("FAIL:\n  " + failures.join("\n  ")); process.exit(1) }
