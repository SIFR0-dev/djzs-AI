/**
 * djzs.ai/order-check, the one-step install it carries, and every other place that repeats them. Offline, no key, no network.
 *
 * Why. The page states facts that live somewhere else: the install line (the plugin's manifests), the tools the gate holds and
 * how long a check lasts (the hook), the price of a receipt (the Worker), and which orders are held (the hook's own rule). The
 * same line is repeated in two READMEs, two llms.txt files, agent.json and the docs. A copy that drifts tells a reader the
 * gate holds something it does not, or hands them an install line that installs nothing. So each statement is checked against
 * the thing it describes, and each copy against the page.
 *
 * What this cannot see: whether the install line resolves on GitHub (it needs the plugin's files on the main branch of
 * SIFR0-dev/djzs-audit-gate), and whether the deployed Worker lists check_order. Both are checks to run before the site deploy.
 *
 * Run from djzs-trust-mcp/:   npx tsx test/order-check-page.test.mjs
 */
import { existsSync, readFileSync } from "node:fs"
import { PRICE_USD } from "../src/http-x402-bazaar.v2.ts"
import { ORDER_TOOLS, ORDER_EDIT_TERM_KEYS, orderIsGated } from "../../skills/djzs-audit-gate/hooks/djzs-gate-hook.mjs"

const ROOT = new URL("../../", import.meta.url)
const read = (f) => readFileSync(new URL(f, ROOT), "utf8")
const PLUGIN_DIR = "skills/djzs-audit-gate/"

let n = 0
const failures = []
function check(label, ok, detail) {
  n++
  if (ok) console.log(`  ok   ${label}`)
  else { failures.push(label); console.error(`  FAIL ${label}${detail ? ` :: ${String(detail).slice(0, 400)}` : ""}`) }
}

const page = read("site/order-check.html")
// What a reader sees: no scripts, no styles, no tags, entities decoded.
const text = page.replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
  .replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&rarr;/g, "→").replace(/&amp;/g, "&").replace(/\s+/g, " ")
const markup = page.replace(/<script\b[\s\S]*?<\/script>/gi, "")

console.log("1. the install line is the plugin's own")
const plugin = JSON.parse(read(`${PLUGIN_DIR}.claude-plugin/plugin.json`))
const market = JSON.parse(read(`${PLUGIN_DIR}.claude-plugin/marketplace.json`))
const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(plugin.repository)?.[1]
const INSTALL = `claude plugin install ${market.plugins[0].name} --marketplace ${repo}`
check("the manifests give one install line", !!repo && market.plugins.length === 1 && market.plugins[0].name === plugin.name, `${plugin.name} / ${market.plugins[0]?.name} / ${plugin.repository}`)
check("the page prints it, in the markup and not from a script", /<code class="addr" id="install-line">([^<]+)<\/code>/.exec(page)?.[1] === INSTALL, INSTALL)
check("the page prints the in-session form of the same line", text.includes(`/${INSTALL.replace(/^claude /, "")}`))
check("the manifest sends readers to this page", plugin.homepage === "https://djzs.ai/order-check" && plugin.documentationUrl === "https://djzs.ai/order-check")
const COPIES = [`${PLUGIN_DIR}README.md`, `${PLUGIN_DIR}hooks/README.md`, "site/llms.txt", "llms.txt", "docs/agents/mcp.md", "agent.json"]
// llms.txt wraps its lines, so a copy is compared with its whitespace collapsed.
const flat = (s) => s.replace(/\s+/g, " ")
for (const f of COPIES) check(`${f} carries the same install line`, flat(read(f)).includes(INSTALL))

console.log("2. what the page says the gate needs and does, against the hook")
const hookSrc = read(`${PLUGIN_DIR}hooks/djzs-gate-hook.mjs`)
const ttl = Number(/DJZS_GATE_TTL_S\) : (\d+);/.exec(hookSrc)?.[1])
check("the hook's default lifetime is read from its source", Number.isInteger(ttl) && ttl > 0 && ttl % 60 === 0, ttl)
check(`the page gives a check's lifetime as the hook's (${ttl / 60} minutes)`, text.includes(`One check covers one order, for ${ttl / 60} minutes.`))
const named = [...new Set(text.match(/coinbase_[a-z_]+/g) ?? [])].sort()
check("the page names the held tools, all of them and no other", JSON.stringify(named) === JSON.stringify([...ORDER_TOOLS].sort()), named.join(" "))
const hooksJson = JSON.parse(read(`${PLUGIN_DIR}hooks/hooks.json`))
check("the page's version floor is the one the fail-closed setting needs, and every copy gives it", hooksJson.hooks.PreToolUse[0].hooks[0].onFailure === "block"
  && [page, ...COPIES.filter((f) => f !== "agent.json").map(read)].every((s) => flat(s).includes("Claude Code 2.1.295 or later")) && flat(read("agent.json")).includes("Claude Code 2.1.295 or later"))
check("the page says Node is needed, as the hook's command does", hooksJson.hooks.PreToolUse[0].hooks[0].command === "node" && text.includes("Node 18 or later on your PATH"))
check("the receipt's price is the Worker's", text.includes(`${PRICE_USD.toFixed(2)} USDC per check`), PRICE_USD)

console.log("3. each line of the held and never-held lists, against the hook's own rule")
const SPOT = { product_id: "BTC-USDC", product_type: "SPOT", type: "limit", base_size: "0.01", limit_price: "50000" }
const FUT = { product_id: "DEMO-20DEC30-CDE", product_type: "FUTURE", type: "limit", base_size: "1", limit_price: "100" }
const held = (tool, order) => orderIsGated(tool, order)
const claims = [
  ["A new order", true, "coinbase_orders_create", { ...SPOT, side: "BUY" }],
  ["A new order", true, "coinbase_orders_create", { ...FUT, side: "BUY" }],
  ["unless it is reduce-only", false, "coinbase_orders_create", { ...FUT, side: "BUY", reduce_only: true }],
  ["or sells spot", false, "coinbase_orders_create", { ...SPOT, side: "SELL" }],
  ["or a stock", false, "coinbase_orders_create", { product_id: "DEMO", product_type: "EQUITY", side: "SELL", type: "market", base_size: "1" }],
  ["A futures sell is held unless it is reduce-only", true, "coinbase_orders_create", { ...FUT, side: "SELL" }],
  ["A futures sell is held unless it is reduce-only", false, "coinbase_orders_create", { ...FUT, side: "SELL", reduce_only: true }],
  ["A prediction market buy", true, "coinbase_trading_orders_create", { ticker: "DEMO", side: "buy", count: 1 }],
  ["Selling spot, a stock or a prediction market contract", false, "coinbase_trading_orders_create", { ticker: "DEMO", side: "sell", count: 1 }],
  ["or cancels the attached exits", true, "coinbase_orders_edit", { order_id: "x", cancel_attached_order: true }],
  ["An edit that sets", false, "coinbase_orders_edit", { order_id: "x" }],
]
for (const [phrase, want, tool, order] of claims) {
  check(`"${phrase}": ${tool} ${want ? "is held" : "is not held"}`, text.includes(phrase) && held(tool, order) === want, `page has it: ${text.includes(phrase)}, hook holds it: ${held(tool, order)}`)
}
// "An edit that sets a size, a limit price, an attached stop or target": one word on the page per key the hook reads.
const EDIT_WORDS = { base_size: "a size", limit_price: "a limit price", attached_stop_loss_price: "an attached stop", attached_take_profit_price: "target" }
check("the page's list of edits is the hook's list of keys", JSON.stringify(Object.keys(EDIT_WORDS)) === JSON.stringify(ORDER_EDIT_TERM_KEYS)
  && ORDER_EDIT_TERM_KEYS.every((k) => text.includes(EDIT_WORDS[k]) && held("coinbase_orders_edit", { order_id: "x", [k]: "1" })), ORDER_EDIT_TERM_KEYS.join(" "))
check("cancelling and closing are named as never held, and no held tool does either", text.includes("Cancelling an order") && text.includes("Closing a position")
  && !ORDER_TOOLS.some((t) => /cancel|close/.test(t)))

console.log("4. the venue is named as a venue")
const VENUE = "Coinbase is the venue. It did not build this, has not reviewed it, and is not a party to it."
check("the page says so above the fold, in the hero", new RegExp(`<section class="hero"[\\s\\S]*?${VENUE.replace(/\./g, "\\.")}[\\s\\S]*?</section>`).test(page))
check("the plugin's README says the same sentence", flat(read(`${PLUGIN_DIR}README.md`)).includes(VENUE))
check("the page does not connect the venue, and says so", text.includes("It does not connect Coinbase.") && !JSON.stringify(JSON.parse(read(`${PLUGIN_DIR}.mcp.json`))).toLowerCase().includes("coinbase"))
check("no word on the page claims the venue's backing", !/\b(partner(ed|ship)?|official(ly)?|endors\w*|certified|approved by|backed by|in collaboration)\b/i.test(text))

check("the page says what is sent and what is not, as the plugin's README does", text.includes("the order's arguments and your reason go to mcp.djzs.ai") && text.includes("The hook sends nothing.")
  && flat(read(`${PLUGIN_DIR}README.md`)).includes("the order's arguments and your reason go to `mcp.djzs.ai`") && /<a href="\/legal">What DJZS keeps<\/a>/.test(page))

console.log("5. site rules")
check("no em dash on the page", !page.includes("—"))
check("thesis, never idea", !/\bideas?\b/i.test(text))
check("no exclamation mark in the copy", !text.includes("!"))
check("the page reads without its script: no button in the markup", !/<button\b/i.test(markup) && /createElement\("button"\)/.test(page))
check("the script names no host", !/https?:\/\//.test([...page.matchAll(/<script\b(?![^>]*ld\+json)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n")))
check("the page ends with the transmission line", text.includes("END_TRANSMISSION. // djzs.ai/order-check"))

console.log("6. the page can be found, and what it links to exists")
check("the sitemap lists it", read("site/sitemap.xml").includes("<loc>https://djzs.ai/order-check</loc>"))
check("the home page links to it from the section for agents", /<section class="sec" id="agents"[\s\S]*?<a href="\/order-check">[^<]+<\/a>[\s\S]*?<\/section>/.test(read("site/index.html")))
check("llms.txt on the site and in the repo both point at it", ["site/llms.txt", "llms.txt"].every((f) => read(f).includes("https://djzs.ai/order-check")))
const twoBullets = (f) => /- Free check of one Coinbase order over MCP:[\s\S]*?https:\/\/djzs\.ai\/order-check\n/.exec(read(f))?.[0]
check("the two llms.txt files say the same thing about it", !!twoBullets("llms.txt") && twoBullets("llms.txt") === twoBullets("site/llms.txt"))
const repoLinks = [...page.matchAll(/href="https:\/\/github\.com\/SIFR0-dev\/djzs-AI\/blob\/main\/([^"#]+)"/g)].map((m) => m[1])
check(`every file the page links to in this repository is in this tree (${repoLinks.length})`, repoLinks.length >= 2 && repoLinks.every((f) => existsSync(new URL(f, ROOT))), repoLinks.filter((f) => !existsSync(new URL(f, ROOT))).join(" "))
check("agent.json lists the tool the page is about", JSON.parse(read("agent.json")).mcp.tools.some((t) => t.name === "check_order"))

console.log(`\n${n - failures.length}/${n} checks passed`)
if (failures.length) { console.error(`ORDER-CHECK-PAGE: FAIL (${failures.length})`); process.exit(1) }
console.log("ORDER-CHECK-PAGE: PASS")
