/**
 * One x402 manifest. Offline.
 *
 * Until 2026-12-19 there were two: the gate's (built from route constants) and a hand-kept file at
 * site/.well-known/x402.json. The site copy drifted (dated 2026-09-09, no perp data_sources field) while the gate's
 * note said the two could not disagree. This test holds the fix in place:
 *
 *   - the gate serves the manifest at /.well-known/x402.json and at the bare /.well-known/x402 (the path the
 *     x402 well-known Internet-Draft names), byte for byte the same document;
 *   - its payment terms are the route constants, and its input schemas carry the same field names and required
 *     sets as the 402 challenge's own discovery declaration (the two are typed in separate places);
 *   - its note describes one copy and claims nothing it cannot back;
 *   - robots.txt on the gate disallows nothing, so the paid routes stay readable to indexers;
 *   - the site file is gone, both djzs.ai paths 308 to the gate's copy, and the pointers name the gate's copy.
 *
 * Run: npx tsx test/x402-manifest.test.mjs
 */
import { existsSync, readFileSync } from "node:fs"
import { handleDiscoverySurfaces, wellKnownX402, robotsTxt, MANIFEST_PATHS, HOST, APEX } from "../src/discovery-surfaces.ts"
import {
  PAY_TO, NETWORK, USDC_BASE, EXPECTED_ATOMIC_AMOUNT, RESOURCE_URL, PERP_RESOURCE_URL,
  DESCRIPTION, PERP_DESCRIPTION, PM_RESOURCE, PERP_RESOURCE,
} from "../src/http-x402-bazaar.v2.ts"

let pass = 0
const failures = []
function check(label, ok) {
  if (ok) { pass++; console.log(`  ok  ${label}`) }
  else { failures.push(label); console.log(`  FAIL ${label}`) }
}
const repo = (p) => new URL(`../../${p}`, import.meta.url)
const sorted = (a) => JSON.stringify([...(a ?? [])].sort())
const keys = (o) => sorted(Object.keys(o ?? {}))

// ---- the gate serves one document at two paths ----
const expected = JSON.stringify(wellKnownX402(), null, 2)
const bodies = []
for (const path of MANIFEST_PATHS) {
  const res = handleDiscoverySurfaces(new Request(`${HOST}${path}`))
  check(`GET ${path} is answered by the gate`, res !== null && res.status === 200)
  if (!res) continue
  check(`GET ${path} is application/json`, (res.headers.get("content-type") ?? "").startsWith("application/json"))
  check(`GET ${path} is CORS-open`, res.headers.get("access-control-allow-origin") === "*")
  const body = await res.text()
  bodies.push(body)
  check(`GET ${path} serves the generated manifest`, body === expected)
  check(`HEAD ${path} is answered`, handleDiscoverySurfaces(new Request(`${HOST}${path}`, { method: "HEAD" })) !== null)
  check(`POST ${path} is not served (read-only surface)`, handleDiscoverySurfaces(new Request(`${HOST}${path}`, { method: "POST" })) === null)
}
check("both paths serve byte-identical bodies", bodies.length === 2 && bodies[0] === bodies[1])
check("the paths are exactly the .json name and the bare draft name", JSON.stringify(MANIFEST_PATHS) === JSON.stringify(["/.well-known/x402.json", "/.well-known/x402"]))

// ---- what the manifest says about itself ----
const m = JSON.parse(expected)
check("x402Version is 2", m.x402Version === 2)
check("canonical is the gate's .json path", m.canonical === `${HOST}/.well-known/x402.json`)
check("lastUpdated is a date", /^\d{4}-\d{2}-\d{2}$/.test(m.lastUpdated))
check("the note describes one copy", /^One copy\./.test(m.notes))
check("the note names both apex paths as redirects", m.notes.includes(`${APEX}/.well-known/x402.json`) && m.notes.includes(`${APEX}/.well-known/x402 `) && /redirect/.test(m.notes))
check("the note no longer claims a second, publisher-level copy", !/publisher-level|both are generated|cannot disagree/i.test(m.notes))

// ---- payment terms are the route constants ----
const byUrl = Object.fromEntries(m.resources.map((r) => [r.resource, r]))
check("two resources: the PM door and the perp door", m.resources.length === 2 && byUrl[RESOURCE_URL] && byUrl[PERP_RESOURCE_URL])
for (const [url, desc, spec, name] of [[RESOURCE_URL, DESCRIPTION, PM_RESOURCE, "PM"], [PERP_RESOURCE_URL, PERP_DESCRIPTION, PERP_RESOURCE, "perp"]]) {
  const a = byUrl[url]?.accepts?.[0]
  check(`${name}: one offer`, byUrl[url]?.accepts?.length === 1)
  check(`${name}: payTo, network, asset and amount are the route constants`,
    a?.payTo === PAY_TO && a?.network === NETWORK && a?.asset === USDC_BASE && a?.amount === EXPECTED_ATOMIC_AMOUNT && a?.maxAmountRequired === EXPECTED_ATOMIC_AMOUNT)
  check(`${name}: resource and description are the route constants`, a?.resource === url && a?.description === desc)

  // The manifest's body schema against the 402 challenge's own declaration.
  const mine = a?.outputSchema?.input?.bodySchema
  const theirs = spec.extensions?.bazaar?.schema?.properties?.input?.properties?.body
  check(`${name}: the challenge's declaration is where this test expects it`, !!theirs?.properties?.intent)
  check(`${name}: method is POST in both`, a?.outputSchema?.input?.method === "POST" && spec.extensions?.bazaar?.info?.input?.method === "POST")
  check(`${name}: body required set matches the 402 challenge`, sorted(mine?.required) === sorted(theirs?.required))
  check(`${name}: intent required set matches the 402 challenge`, sorted(mine?.properties?.intent?.required) === sorted(theirs?.properties?.intent?.required))
  check(`${name}: intent field names match the 402 challenge`, keys(mine?.properties?.intent?.properties) === keys(theirs?.properties?.intent?.properties))
}
check("the perp offer carries data_sources (the field the deleted apex copy lacked)", "data_sources" in (byUrl[PERP_RESOURCE_URL]?.accepts?.[0]?.outputSchema?.input?.bodySchema?.properties?.intent?.properties ?? {}))

// ---- robots.txt on the gate ----
const robotsRes = handleDiscoverySurfaces(new Request(`${HOST}/robots.txt`))
check("GET /robots.txt is answered by the gate", robotsRes !== null && robotsRes.status === 200)
check("robots.txt is text/plain", (robotsRes?.headers.get("content-type") ?? "").startsWith("text/plain"))
const robots = robotsTxt()
check("robots.txt allows every crawler", /^User-agent: \*$/m.test(robots) && /^Allow: \/$/m.test(robots))
check("robots.txt disallows nothing (the paid routes answer GET with their offer on purpose; /mcp is what registries probe)", !/^\s*Disallow:\s*\S/im.test(robots))

// ---- the gate's own llms.txt ----
const llms = await handleDiscoverySurfaces(new Request(`${HOST}/llms.txt`)).text()
check("the gate's llms.txt names its own manifest as the only copy", llms.includes(`${HOST}/.well-known/x402.json`) && /The only copy/.test(llms))

// ---- the site: the file is gone, both paths redirect, pointers name the gate's copy ----
check("site/.well-known/x402.json does not exist (never put a hand-kept copy back)", !existsSync(repo("site/.well-known/x402.json")))
const redirects = readFileSync(repo("site/_redirects"), "utf8").split("\n").map((l) => l.trim())
const ruleAt = (src) => redirects.findIndex((l) => l === `${src} ${HOST}/.well-known/x402.json 308`)
const dynamicAt = redirects.findIndex((l) => l.startsWith("/docs/* "))
for (const src of ["/.well-known/x402.json", "/.well-known/x402"]) {
  check(`site/_redirects sends ${src} to the gate's manifest with a 308`, ruleAt(src) >= 0)
  check(`site/_redirects lists ${src} before the dynamic /docs/* rule`, ruleAt(src) >= 0 && (dynamicAt < 0 || ruleAt(src) < dynamicAt))
}
const siteLlms = readFileSync(repo("site/llms.txt"), "utf8")
check("djzs.ai/llms.txt points agents at the gate's manifest", siteLlms.includes(`x402 resources: ${HOST}/.well-known/x402.json`))
check("djzs.ai/llms.txt no longer points at an apex manifest", !siteLlms.includes(`${APEX}/.well-known/x402`))
const rootLlms = readFileSync(repo("llms.txt"), "utf8")
check("the root llms.txt does not point at an apex manifest", !rootLlms.includes(`x402 resources: ${APEX}/.well-known/x402`))
const discovery = readFileSync(repo("docs/agents/discovery.md"), "utf8")
check("the docs' discovery table gives the gate's manifest as the address", discovery.includes(`| x402 resources | \`${HOST}/.well-known/x402.json\``))

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { console.error("FAIL:\n  " + failures.join("\n  ")); process.exit(1) }
