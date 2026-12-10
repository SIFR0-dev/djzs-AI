/**
 * Create DJZS_DST_ANCHOR_KEY, the operator's bearer for POST /dst/anchor. Sets it
 * as a Worker secret AND in .dev.vars. Never prints it.
 *
 * Run from djzs-trust-mcp/:
 *   npx tsx harness/dst-anchor-key.ts            refuses if .dev.vars already has the key
 *   npx tsx harness/dst-anchor-key.ts --rotate   replaces it in both places
 *
 * WHY A SCRIPT. Key handling lives in the repo, never in a chat or a pasted
 * command. The Q3 key was once pasted into an interactive `wrangler secret put`,
 * arrived corrupted, and produced 401s; `wrangler secret bulk` reads a file, so
 * nothing is typed. The file is written mode 0600 under .wrangler/ (gitignored),
 * handed to THIS package's wrangler (node_modules/.bin, never npx, which could
 * stop to ask about installing one), and deleted in a finally block whatever
 * happens. The value reaches .dev.vars only after Cloudflare accepted it, so the
 * Worker and .dev.vars cannot end up holding different keys.
 *
 * Separate from DJZS_Q3_ANCHOR_KEY on purpose: revoking or rotating DST
 * anchoring never touches the preregistered study's key.
 */
import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"

const NAME = "DJZS_DST_ANCHOR_KEY"
const DEV_VARS = ".dev.vars"
const TMP = ".wrangler/dst-anchor-secret.json"
const WRANGLER = "node_modules/.bin/wrangler"

function die(msg: string): never {
  console.error(`\nHALT: ${msg}\n`)
  process.exit(1)
}

const rotate = process.argv.includes("--rotate")
if (!existsSync("wrangler.toml") || !/^name = "djzs-trust-mcp"/m.test(readFileSync("wrangler.toml", "utf8"))) {
  die("run this from djzs-trust-mcp/, the folder holding its wrangler.toml")
}
if (!existsSync(WRANGLER)) die("wrangler is not installed in this folder: run npm install first")

const current = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8") : ""
const line = new RegExp(`^[ \\t]*${NAME}[ \\t]*=.*$`, "m")
const present = line.test(current)
if (present && !rotate) die(`${NAME} is already in .dev.vars. To replace it in both places: --rotate`)

const key = randomBytes(32).toString("hex")
mkdirSync(".wrangler", { recursive: true })
// A file left by an interrupted run is removed first, so the new one is created with mode 0600.
try { unlinkSync(TMP) } catch { /* none left over */ }
let accepted = false
try {
  writeFileSync(TMP, JSON.stringify({ [NAME]: key }), { mode: 0o600 })
  execFileSync(WRANGLER, ["secret", "bulk", TMP], { stdio: "inherit" })
  accepted = true
} catch {
  // reported below, once the file is gone: die() exits the process, and a finally block would not run after it
} finally {
  try { unlinkSync(TMP) } catch { /* already gone */ }
}
if (!accepted) die(`wrangler did not accept the secret. Nothing was written to ${DEV_VARS}, and the temporary file is deleted.`)

const entry = `${NAME}="${key}"`
const next = present
  ? current.replace(line, entry)
  : `${current}${current && !current.endsWith("\n") ? "\n" : ""}${entry}\n`
writeFileSync(DEV_VARS, next, { mode: 0o600 })

console.log(`\n${NAME} ${rotate && present ? "rotated" : "created"}: set as a Worker secret and in ${DEV_VARS}. The value was not printed.`)
console.log(`Check the route: npx tsx harness/anchor-dst.ts --probe   (expect HTTP 401 once the route is deployed)`)
