/**
 * advisory-blocks.mjs: shared by the tests of the two hashes a v3 attestation carries (attest-v3, verify-page, verify-dom).
 *
 * SOURCES and SETTLEMENT are made by the gate's own code, offline: one page fixture, one recorded Kalshi market. The
 * market-rules block is a CONFLICT, because that is the result somebody would want to edit out of a receipt.
 * INTENT is a thesis to hash them with. edits(block) is every one-step change to a block: each value altered, each key and list item removed, one key or item
 * added at every level. A hash that misses any of them is not a record of the block.
 */
import { readFileSync } from "node:fs"
import { runSettlementCheck } from "../src/settlement-check.ts"
import { runSourceCheck } from "../src/source-check.ts"

const PAGE = "| 23 Dec 2026 | 20.5 | 20.5 | fund flow, US$m, daily total"
export const SOURCES = await runSourceCheck("The fund took in $20.5M on the day, per https://flows.example.com/zec/.",
  async () => ({ ok: true, pageStatus: 200, markdown: PAGE, highlights: PAGE, fetchedAt: "2026-12-25T04:04:49.625Z" }))

const FED = JSON.parse(readFileSync(new URL("./fixtures-try-market-lookup.json", import.meta.url), "utf8")).kalshi_market_open
export const NOW = new Date("2026-11-30T12:00:00Z")
export const fedVenue = async (url) => url.endsWith("/markets/KXFEDDECISION-26DEC-H0") ? { status: 200, data: FED } : { status: 404, data: null }
export const SETTLEMENT = await runSettlementCheck(
  "Buying YES on KXFEDDECISION-26DEC-H0 at 4 cents. The market resolves YES if the upper bound is 4.25% on December 17, 2026. Wrong if the December 2 jobs report prints above 250,000.", fedVenue, NOW)

export const INTENT = { market: "KXFEDDECISION-26DEC-H0", side: "YES", thesis: "Inflation keeps falling and the committee has said it will wait.", limits: { usd: 20, days: 9 } }

/** What a receipt holder has: the block after the JSON round trip. */
export const wire = (block) => JSON.parse(JSON.stringify(block))

/** The same content with every object's keys in the opposite order. */
export const reversed = (v) => Array.isArray(v) ? v.map(reversed)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reversed(v[k])])) : v

export function edits(block) {
  const root = wire(block), out = []
  const step = (label, path, change) => {
    const copy = structuredClone(root)
    change(path.reduce((o, k) => o[k], copy))
    out.push({ label: `${label} ${path.join(".") || "(top)"}`, block: copy })
  }
  ;(function walk(v, path) {
    if (path.length) {
      const key = path[path.length - 1]
      step(`remove ${key} from`, path.slice(0, -1), (o) => { if (Array.isArray(o)) o.splice(Number(key), 1); else delete o[key] })
    }
    if (v && typeof v === "object") {
      step("add to", path, (o) => { if (Array.isArray(o)) o.push("added"); else o.added = "added" })
      for (const k of Object.keys(v)) walk(v[k], [...path, k])
    } else {
      const key = path[path.length - 1]
      step(`change ${key} in`, path.slice(0, -1), (o) => { o[key] = typeof v === "number" ? v + 1 : typeof v === "boolean" ? !v : `${v}x` })
    }
  })(root, [])
  return out
}
