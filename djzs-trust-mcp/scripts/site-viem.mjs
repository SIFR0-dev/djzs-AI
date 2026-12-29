#!/usr/bin/env node
/**
 * The wallet library the djzs.ai pages load: a few functions of this package's own viem, in one file served from djzs.ai.
 *
 *   node scripts/site-viem.mjs            build it, write it to site/assets/vendor/, point both pages at it
 *   node scripts/site-viem.mjs --check    build it again in memory and compare; writes nothing (CI runs this)
 *
 * Why. Until 2026-12-28 both pages loaded viem from esm.sh: 379 files from another company's server, with no integrity
 * check, and on the home page just before a wallet is asked to sign. Now the code is the version in package-lock.json,
 * whose hashes npm checks on install, and anyone can rebuild the file from this public repo and compare.
 *
 * The file's name ends in the first 12 hex digits of its own SHA-256. Different code is a different address, so a browser
 * can keep the file for good, and a file that was edited by hand no longer matches its name.
 *
 * The same viem and the same esbuild give the same bytes. esbuild comes with wrangler, which package.json pins. After an
 * upgrade of either, run this once and commit what it writes.
 */
import { build } from "esbuild"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const PKG = fileURLToPath(new URL("..", import.meta.url))
const SITE = path.join(PKG, "..", "site")
const VENDOR = path.join(SITE, "assets", "vendor")

/** Exactly what the two pages use. test/site-viem.test.mjs fails if a page needs another one, or stops using one. */
export const NAMES = ["decodeAbiParameters", "decodeFunctionResult", "encodeFunctionData", "encodePacked", "getAddress", "hashTypedData", "keccak256", "parseAbi"]

/** Each page, and the one place in it that names the file. */
const PAGES = { "index.html": /(const VIEM = ")[^"]+(")/, "verify.html": /(import \{[^}]+\} from ")[^"]+(")/ }

/** Builds the file in memory: its name, its bytes, its license texts, and the packages whose code is in it. */
export async function make() {
  const out = await build({
    stdin: { contents: `export { ${NAMES.join(", ")} } from "viem"`, resolveDir: PKG, loader: "js" },
    absWorkingDir: PKG, bundle: true, write: false, metafile: true, format: "esm", platform: "browser", target: "es2020",
    minify: true, legalComments: "none", logLevel: "silent",
  })
  const packages = new Map()
  for (const [file, { bytesInOutput }] of Object.entries(Object.values(out.metafile.outputs)[0].inputs)) {
    const at = file.lastIndexOf("node_modules/")
    if (at < 0 || !bytesInOutput) continue
    const rest = file.slice(at + 13).split("/")
    const dir = path.join(PKG, file.slice(0, at + 13), ...rest.slice(0, rest[0].startsWith("@") ? 2 : 1))
    if (!packages.has(dir)) packages.set(dir, JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")))
  }
  const list = [...packages].map(([dir, p]) => ({ dir, name: p.name, version: p.version, license: p.license })).sort((a, b) => (a.name === "viem" ? -1 : b.name === "viem" ? 1 : a.name < b.name ? -1 : 1))
  const said = list.map((p) => `${p.name} ${p.version} (${p.license})`).join(", ")
  const code = `/* ${said}. License texts: /assets/vendor/LICENSES.txt. Built by djzs-trust-mcp/scripts/site-viem.mjs in github.com/SIFR0-dev/djzs-AI. */\n${out.outputFiles[0].text}`
  const licenses = list.map((p) => `${p.name} ${p.version}\n\n${readFileSync(path.join(p.dir, "LICENSE"), "utf8").trim()}\n`).join(`\n${"-".repeat(72)}\n\n`)
  return { file: `viem-${list[0].version}.${createHash("sha256").update(code).digest("hex").slice(0, 12)}.js`, code, licenses, packages: list }
}

/** Everything that differs between what is committed and what this repo builds. Empty when they agree. */
export async function differences() {
  const { file, code, licenses } = await make()
  const wrong = [], address = `/assets/vendor/${file}`
  const read = (f) => (existsSync(path.join(VENDOR, f)) ? readFileSync(path.join(VENDOR, f), "utf8") : null)
  if (read(file) !== code) wrong.push(`site${address} is missing or is not what this repo's viem builds to`)
  if (read("LICENSES.txt") !== licenses) wrong.push("site/assets/vendor/LICENSES.txt is missing or out of date")
  const extra = (existsSync(VENDOR) ? readdirSync(VENDOR) : []).filter((f) => f !== file && f !== "LICENSES.txt")
  if (extra.length) wrong.push(`site/assets/vendor/ also holds ${extra.join(", ")}`)
  for (const [page, re] of Object.entries(PAGES)) if (!readFileSync(path.join(SITE, page), "utf8").match(re)?.[0].includes(`"${address}"`)) wrong.push(`site/${page} does not load ${address}`)
  return wrong
}

async function write() {
  const { file, code, licenses, packages } = await make()
  mkdirSync(VENDOR, { recursive: true })
  for (const f of readdirSync(VENDOR)) if (/^viem-.*\.js$/.test(f) && f !== file) rmSync(path.join(VENDOR, f))
  writeFileSync(path.join(VENDOR, file), code)
  writeFileSync(path.join(VENDOR, "LICENSES.txt"), licenses)
  for (const [page, re] of Object.entries(PAGES)) {
    const at = path.join(SITE, page), html = readFileSync(at, "utf8")
    if (!re.test(html)) throw new Error(`site/${page}: the place that names the wallet library was not found`)
    writeFileSync(at, html.replace(re, `$1/assets/vendor/${file}$2`))
  }
  console.log(`site/assets/vendor/${file}: ${code.length} bytes, from ${packages.map((p) => `${p.name} ${p.version}`).join(", ")}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    const wrong = await differences()
    wrong.forEach((w) => console.error(`  ${w}`))
    if (wrong.length) { console.error("SITE-VIEM: DIFFERS. In djzs-trust-mcp/ run: node scripts/site-viem.mjs, then commit what it writes."); process.exit(1) }
    console.log("SITE-VIEM: the committed file is what this repo builds")
  } else await write()
}
