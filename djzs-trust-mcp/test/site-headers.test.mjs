/**
 * djzs.ai's browser policy (site/_headers) against the pages it covers. Offline, no key, no network, no browser.
 *
 * Why. The home page asks a wallet to sign a 2.00 USDC payment. Until 2026-12-28 the site sent no Content-Security-Policy,
 * and any other site could put that page in a frame. The policy fixes both, but a policy that forgets a host breaks the
 * page without a sound: the browser refuses the request and only the visitor's console says so. So:
 *   - every rule that applies to a page is worked out the way Cloudflare does it (rules in file order, a repeated header is
 *     joined with a comma, "! Name" removes what earlier rules set), and each page must end with exactly one policy;
 *   - every outside host named in a page's scripts must be in the tables below, and the policy must allow it for that use;
 *   - every outside host the policy allows must still be used, so the list cannot rot into an open door.
 *
 * What this cannot see: scripts Cloudflare adds to the live pages. It adds two, its JavaScript detections (inline, plus a
 * file under /cdn-cgi/ on this site) and its Web Analytics (static.cloudflareinsights.com). Neither is in the repo and curl
 * does not get the second. After a deploy that changes the policy, open the home page and /verify in a browser and look for
 * "Content Security Policy" in the console.
 *
 * Run from djzs-trust-mcp/:   npx tsx test/site-headers.test.mjs
 */
import { readFileSync, readdirSync } from "node:fs"

const SITE = new URL("../../site/", import.meta.url)
const read = (f) => readFileSync(new URL(f, SITE), "utf8")

// ── what each outside host in a page's scripts is for. A new host goes in one of these, and the first two also need the policy.
// The pages load code from no other host. Think hard before adding one: the home page asks a wallet to sign. Bundle it instead,
// the way scripts/site-viem.mjs does.
const LOADS_CODE = []
const IS_CALLED = [
  "https://mcp.djzs.ai", "https://scan.djzs.ai",
  "https://base.llamarpc.com", "https://base-rpc.publicnode.com", "https://mainnet.base.org", "https://1rpc.io",
  "https://uploader.irys.xyz",
]
// A link needs nothing from the policy. The site's own address is 'self' to it.
const ONLY_LINKED = ["https://base.easscan.org", "https://basescan.org", "https://gateway.irys.xyz", "https://x.com", "https://djzs.ai"]
// Cloudflare's own, added at its edge: allowed by the policy, named in no file here.
const CLOUDFLARE = { "script-src": ["https://static.cloudflareinsights.com"], "connect-src": ["https://cloudflareinsights.com"] }
// The presenter page runs a Tavus video call. Its hosts are Tavus's to change, so its policy names none.
const VIDEO_CALL = "present.html"

let n = 0
const failures = []
function check(label, ok, detail) {
  n++
  if (ok) console.log(`  ok   ${label}`)
  else { failures.push(label); console.error(`  FAIL ${label}${detail ? ` :: ${String(detail).slice(0, 400)}` : ""}`) }
}

// ── _headers, read the way Cloudflare reads it
const lines = read("_headers").split("\n")
const rules = []
for (const line of lines) {
  if (!line.trim() || line.trim().startsWith("#")) continue
  if (!/^\s/.test(line)) { rules.push({ path: line.trim(), ops: [] }); continue }
  const t = line.trim()
  if (t.startsWith("!")) rules.at(-1).ops.push({ drop: t.slice(1).trim().toLowerCase() })
  else { const i = t.indexOf(":"); rules.at(-1).ops.push({ name: t.slice(0, i).trim().toLowerCase(), value: t.slice(i + 1).trim() }) }
}
const matches = (rule, path) => new RegExp(`^${rule.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(path)
function headersFor(path) {
  const h = {}
  for (const r of rules) if (matches(r.path, path)) for (const op of r.ops) {
    if (op.drop) delete h[op.drop]
    else h[op.name] = h[op.name] ? `${h[op.name]}, ${op.value}` : op.value
  }
  return h
}
const parse = (csp) => Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k, v]))
const outside = (list) => (list ?? []).filter((s) => !s.startsWith("'"))

console.log("1. the file is one Cloudflare will accept")
check("no line over 2,000 characters, no more than 100 rules", lines.every((l) => l.length <= 2000) && rules.length <= 100, `${Math.max(...lines.map((l) => l.length))} chars, ${rules.length} rules`)

const pages = readdirSync(SITE).filter((f) => f.endsWith(".html"))
check("the site still has its pages", pages.includes("index.html") && pages.includes("verify.html") && pages.includes(VIDEO_CALL) && pages.length >= 8, pages.join(","))
const addresses = (f) => (f === "index.html" ? ["/", "/index.html"] : [`/${f.replace(/\.html$/, "")}`, `/${f}`])

console.log("2. every page: one policy, and no other site can frame it")
for (const f of pages) for (const a of addresses(f)) {
  const h = headersFor(a), csp = h["content-security-policy"] ?? "", d = parse(csp)
  check(`${a}: one policy; frames refused in both spellings`, csp !== "" && !csp.includes(",") && d["frame-ancestors"]?.join(" ") === "'none'" && h["x-frame-options"] === "DENY", JSON.stringify({ csp, xfo: h["x-frame-options"] }))
  check(`${a}: no plugins, no <base> pointing elsewhere`, d["object-src"]?.join(" ") === "'none'" && d["base-uri"]?.join(" ") === "'self'", csp)
}

console.log("3. the full policy, on every page but the video call")
const full = parse(headersFor("/")["content-security-policy"])
for (const f of pages.filter((p) => p !== VIDEO_CALL)) for (const a of addresses(f)) check(`${a}: carries the full policy`, headersFor(a)["content-security-policy"] === headersFor("/")["content-security-policy"])
check("anything not named falls back to this site alone", full["default-src"]?.join(" ") === "'self'" && full["form-action"]?.join(" ") === "'self'", JSON.stringify(full))
check("no wildcard, no bare scheme, no http, no eval", Object.values(full).flat().every((v) => /^'(self|none|unsafe-inline)'$/.test(v) || /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)), JSON.stringify(full))
const call = parse(headersFor("/present")["content-security-policy"])
check("the video call page is not limited in what it loads or calls", !["default-src", "script-src", "connect-src", "frame-src", "media-src", "worker-src"].some((k) => call[k]), JSON.stringify(call))
const pdf = parse(headersFor("/DJZS-Protocol-BEF.pdf")["content-security-policy"])
check("a PDF keeps the frame rule and nothing that could stop a built-in viewer", JSON.stringify(pdf) === JSON.stringify({ "frame-ancestors": ["'none'"] }), JSON.stringify(pdf))

console.log("4. what the pages use, against what the policy allows")
const used = new Set()
for (const f of pages.filter((p) => p !== VIDEO_CALL)) {
  const html = read(f)
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((m) => !/application\/(ld\+)?json/.test(m[1])).map((m) => m[2]).join("\n")
  const hosts = [...new Set([...scripts.matchAll(/https?:\/\/[A-Za-z0-9.-]+/g)].map((m) => m[0]))]
  hosts.forEach((h) => used.add(h))
  const unknown = hosts.filter((h) => ![...LOADS_CODE, ...IS_CALLED, ...ONLY_LINKED].includes(h))
  check(`${f}: every outside host in its scripts is accounted for (${hosts.length})`, unknown.length === 0, `${unknown.join(" ")} is new: if the page loads code from it or calls it, add it to site/_headers and to the table here; if it is only a link, add it to ONLY_LINKED`)
  const imported = [...scripts.matchAll(/(?:from\s*|import\s*\(?\s*)["'](https?:\/\/[^/"']+)/g)].map((m) => m[1])
  check(`${f}: code is imported only from script-src hosts (${imported.length})`, imported.every((h) => full["script-src"].includes(h)), imported.join(" "))
  const tags = [...html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (s) => s.slice(0, s.indexOf(">") + 1)).matchAll(/<(script|img|video|audio|source|iframe|embed|object|track)\b[^>]*?\b(?:src|data|poster)="(https?:)?\/\/[^"]*"/gi)].map((m) => m[0])
  const sheets = [...html.matchAll(/<link\b[^>]*rel="(?:stylesheet|preload|modulepreload|icon|manifest)"[^>]*>/gi)].map((m) => m[0]).filter((t) => /href="(https?:)?\/\//.test(t))
  check(`${f}: nothing in its markup is loaded from another host`, tags.length + sheets.length === 0, [...tags, ...sheets].join(" "))
}
check("script-src: the hosts the pages load code from, and Cloudflare's analytics", JSON.stringify(outside(full["script-src"]).sort()) === JSON.stringify([...LOADS_CODE, ...CLOUDFLARE["script-src"]].sort()), full["script-src"]?.join(" "))
check("connect-src: the hosts the pages call, and Cloudflare's analytics", JSON.stringify(outside(full["connect-src"]).sort()) === JSON.stringify([...IS_CALLED, ...CLOUDFLARE["connect-src"]].sort()), full["connect-src"]?.join(" "))
const idle = [...LOADS_CODE, ...IS_CALLED].filter((h) => !used.has(h))
check("every host the policy allows for a page is still used by one", idle.length === 0, `${idle.join(" ")} is used nowhere: remove it here and from site/_headers`)

console.log(`\n${n - failures.length}/${n} checks passed`)
if (failures.length) { console.error(`SITE-HEADERS: FAIL (${failures.length})`); process.exit(1) }
console.log("SITE-HEADERS: PASS")
