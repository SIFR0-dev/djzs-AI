/**
 * The paste-a-link form on site/index.html and the battery that tests it (harness/url-form-battery.ts) must compose
 * the same thesis. The battery restates the page's composition; this pins the two together, offline, no network.
 *
 * Also pins the rule the battery exists for: the form never copies the venue's terms into the thesis. The page builds
 * the thesis from a lead line (the venue name, or the perp) and the person's three answers, and nothing else.
 *
 * Run: npx tsx test/url-form.test.mjs
 */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { TAGS, VENUE_NAME, CASES, composeIntent } from "../harness/url-form-battery.ts"

let pass = 0
const failures = []
function check(n, label, ok, detail) {
  if (ok) { pass++; console.log(`  ok  ${n} ${label}`) }
  else { failures.push(`${n} ${label}${detail ? ` :: ${detail}` : ""}`); console.log(`  FAIL ${n} ${label}${detail ? ` :: ${detail}` : ""}`) }
}
const html = readFileSync(fileURLToPath(new URL("../../site/index.html", import.meta.url)), "utf8")

// The page's question sets, read from its source: every `tag: "..."` inside QS, in order.
const qs = /const QS = \{([\s\S]*?)\n\};/.exec(html)
check(1, "the page defines its question sets", !!qs)
const pmBlock = /pm: \[([\s\S]*?)\],\n\s*perp:/.exec(qs ? qs[1] : "")
const perpBlock = /perp: \[([\s\S]*?)\],?\s*$/.exec(qs ? qs[1] : "")
const tags = (b) => [...(b ? b[1] : "").matchAll(/tag: "([^"]+)"/g)].map((m) => m[1])
check(2, "prediction-market tags match the battery", JSON.stringify(tags(pmBlock)) === JSON.stringify(TAGS.pm), JSON.stringify(tags(pmBlock)))
check(3, "perp tags match the battery", JSON.stringify(tags(perpBlock)) === JSON.stringify(TAGS.perp), JSON.stringify(tags(perpBlock)))

// The lead line and the join, as the page writes them.
const compose = /function composeThesis\(\)\{([\s\S]*?)\n\}/.exec(html)
const body = compose ? compose[1] : ""
check(4, "perp lead is `Hyperliquid, <COIN> perp.`", body.includes("`Hyperliquid, ${g.record.id} perp.`"))
check(5, "prediction-market lead is the venue name alone", body.includes("`${VENUE[g.record.venue]}.`"))
check(6, "lines are `<tag>: <answer>` joined by newlines, whitespace collapsed", body.includes("`${set[i].tag}: ${v}`") && body.includes('.join("\\n")') && body.includes('.replace(/\\s+/g, " ")'))
check(7, "the venue names match", html.includes('const VENUE = { kalshi: "Kalshi", polymarket: "Polymarket" }') && VENUE_NAME.kalshi === "Kalshi" && VENUE_NAME.polymarket === "Polymarket")
check(8, "nothing of the venue's record (title, rules, outcome, closes, quote) is read into the thesis", !/g\.record\.(title|rules_full|rule|outcome|closes|quote|perp)/.test(body))
check(9, "the intent names the market beside the thesis", /return state\.guided && state\.guided\.ref && state\.guided\.on \? \{ market: state\.guided\.ref, thesis \} : \{ thesis \}/.test(html))

// The battery's own composition.
const fed = CASES.find((c) => c.id === "pm-m01-bare")
const a = composeIntent(fed), t = composeIntent(fed, true)
check(10, "battery: market line is the id; thesis is lead + three tagged lines", a.market === "KXFEDDECISION-27JAN-H0" && a.thesis.split("\n").length === 4 && a.thesis.startsWith("Kalshi.\nMy call: "))
check(11, "battery: only the title arm carries the venue's question", !a.thesis.includes(fed.title) && t.thesis.includes(fed.title))
const perp = composeIntent(CASES.find((c) => c.kind === "perp"))
check(12, "battery: a perp names the Hyperliquid link and the coin", perp.market === "https://app.hyperliquid.xyz/trade/BTC" && perp.thesis.startsWith("Hyperliquid, BTC perp.\nMy trade: "))
check(13, "every case states what it is built to fire or keep quiet, and why", CASES.every((c) => (c.fires.length || c.quiet.length || c.notPass) && c.why.length > 10))

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { for (const f of failures) console.log("  - " + f); process.exit(1) }
