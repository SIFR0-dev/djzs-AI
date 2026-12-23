/**
 * /try - the free, wallet-capped verdict route. Offline: stub model, in-memory D1, a throwaway
 * signing key (Hardhat account #0, public, unfunded). No network.
 *
 * Pins the contract the page relies on:
 *   - the signed text is address + UTC day + intent sha256, exactly TRY_MESSAGE_FORMAT filled in;
 *   - a wrong signer, a wrong day, or a signature for a different intent is refused before any
 *     slot is reserved or any extraction runs;
 *   - 5 per wallet per day, then 429; the global cap, then 429 with the wallet slot released;
 *   - a pipeline failure releases the slot; a scope refusal keeps it;
 *   - a verdict carries the same binding keys the paid route would (intent_sha256, intent_hash),
 *     attested:false, and the paid route's offer;
 *   - no D1 binding => 503 before the model is called (fail closed).
 *
 * Run: npx tsx test/try-route.test.mjs
 */
import { privateKeyToAccount } from "viem/accounts"
import { handleTryQuota, handleTryVerdict, handleTryExample, tryMessage, TRY_MESSAGE_FORMAT, TRY_DAILY_LIMIT, TRY_ANON_DAILY_LIMIT, TRY_EXAMPLES, renderExampleThesis, venueSaysOpen, exampleNotExpired, utcDay } from "../src/try-route.ts"
import { intentSha256 } from "../src/engine-adapter.ts"
import { intentHash, toDJZSIntent } from "../src/djzs-intent.ts"
import { RESOURCE_URL, PERP_RESOURCE_URL } from "../src/http-x402-bazaar.v2.ts"

let pass = 0
const failures = []
function check(n, label, ok, detail) {
  if (ok) { pass++; console.log(`  ok  ${n} ${label}`) }
  else { failures.push(`${n} ${label}${detail ? ` :: ${detail}` : ""}`); console.log(`  FAIL ${n} ${label}${detail ? ` :: ${detail}` : ""}`) }
}

// ── in-memory D1 that understands exactly the statements try-route issues ──
function fakeD1() {
  const verdict = new Map() // `${day}|${address}` -> n
  const day = new Map() // day -> n
  return {
    _verdict: verdict, _day: day,
    prepare(sql) {
      return {
        bind(...v) {
          const first = async () => {
            if (sql.startsWith("SELECT n FROM try_verdict")) { const n = verdict.get(`${v[0]}|${v[1]}`); return n === undefined ? null : { n } }
            if (sql.startsWith("SELECT n FROM try_day")) { const n = day.get(v[0]); return n === undefined ? null : { n } }
            if (sql.startsWith("INSERT INTO try_verdict")) {
              const k = `${v[0]}|${v[1]}`, limit = v[4], cur = verdict.get(k)
              if (cur === undefined) { verdict.set(k, 1); return { n: 1 } }
              if (cur < limit) { verdict.set(k, cur + 1); return { n: cur + 1 } }
              return null
            }
            if (sql.startsWith("INSERT INTO try_day")) {
              const limit = v[1], cur = day.get(v[0])
              if (cur === undefined) { day.set(v[0], 1); return { n: 1 } } // SQLite: the INSERT half ignores the DO UPDATE's WHERE
              if (cur < limit) { day.set(v[0], cur + 1); return { n: cur + 1 } }
              return null
            }
            throw new Error("fake D1: unexpected first(): " + sql)
          }
          const run = async () => {
            if (sql.startsWith("CREATE TABLE")) return {}
            if (sql.startsWith("UPDATE try_verdict SET n = n - 1")) { const k = `${v[0]}|${v[1]}`; const cur = verdict.get(k) ?? 0; if (cur > 0) verdict.set(k, cur - 1); return {} }
            if (sql.startsWith("UPDATE try_day SET n = n - 1")) { const cur = day.get(v[0]) ?? 0; if (cur > 0) day.set(v[0], cur - 1); return {} }
            throw new Error("fake D1: unexpected run(): " + sql)
          }
          return { run, first }
        },
      }
    },
  }
}

// Hardhat account #0: a published test key. Nothing is funded, nothing leaves this process.
const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
const OTHER = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d")

const PM_INTENT = {
  market: "KXBTC-26AUG29-T70000", side: "YES",
  thesis: "BTC closes above 70000 by Aug 29 because ETF inflows keep compounding and everyone knows it",
  probability_basis: "gut feel, roughly a 60 percent chance", size_usd: 250,
  bounds: { max_loss_usd: 250, exit_condition: "daily close below 66000" },
}
const PM_EXTRACTION = {
  agent_type: "trader", intended_action: "buy YES on KXBTC-26AUG29-T70000", audit_context: "prediction_market",
  leverage: { state: "absent" }, position_size: { state: "present", value: 250 },
  stop_loss: { state: "present", value: "daily close below 66000" }, take_profit: { state: "unknown" },
  invalidation_condition: { state: "present", value: "daily close below 66000" }, resolution_engagement: { state: "unknown" },
  probability_basis: { state: "absent", quote: "gut feel, roughly a 60 percent chance" }, edge_claim: { state: "absent", quote: "everyone knows it" },
  data_sources: { state: "unknown" }, oracle_source: { state: "unknown" }, confidence: { state: "unknown" },
}
const stubModel = (payload) => { let calls = 0; const fn = async () => { calls++; return JSON.stringify(payload) }; fn.calls = () => calls; return fn }
const throwingModel = async () => { throw new Error("extraction outage (test)") }

const day = utcDay()
async function sign(acct, intent) { return acct.signMessage({ message: tryMessage(acct.address, day, intentSha256(intent)) }) }
function post(body) { return new Request("https://mcp.djzs.ai/try/verdict", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }
async function j(res) { return { status: res.status, body: await res.json(), headers: res.headers } }

// 1. message text
check(1, "signed text is TRY_MESSAGE_FORMAT filled in", tryMessage("0xA", "2026-09-27", "0xS") === TRY_MESSAGE_FORMAT.replace("{address}", "0xA").replace("{day}", "2026-09-27").replace("{intent_sha256}", "0xS"))
check(2, "the text names the cap and that nothing moves", TRY_MESSAGE_FORMAT.includes(`${TRY_DAILY_LIMIT} per wallet per UTC day`) && TRY_MESSAGE_FORMAT.includes("No funds move"))

// 2. quota surface
{
  const db = fakeD1()
  const env = { TELEMETRY: db }
  const q0 = await j(await handleTryQuota(new Request("https://mcp.djzs.ai/try/quota"), env))
  check(3, "GET /try/quota without an address: format, limit, day, offers", q0.status === 200 && q0.body.message_format === TRY_MESSAGE_FORMAT && q0.body.limit === TRY_DAILY_LIMIT && q0.body.day === day && q0.body.receipt.pm.url === RESOURCE_URL && q0.body.receipt.perp.url === PERP_RESOURCE_URL)
  check(4, "CORS: any origin may read the quota", q0.headers.get("Access-Control-Allow-Origin") === "*")
  const q1 = await j(await handleTryQuota(new Request(`https://mcp.djzs.ai/try/quota?address=${account.address.toLowerCase()}`), env))
  check(5, "fresh wallet: used 0, remaining 5, address checksummed", q1.status === 200 && q1.body.used === 0 && q1.body.remaining === 5 && q1.body.address === account.address)
  const qb = await j(await handleTryQuota(new Request("https://mcp.djzs.ai/try/quota?address=0x123"), env))
  check(6, "malformed address is 400", qb.status === 400 && qb.body.error === "bad_address")
  const pre = await handleTryQuota(new Request("https://mcp.djzs.ai/try/quota", { method: "OPTIONS" }), env)
  check(7, "preflight is 204 with CORS", pre.status === 204 && pre.headers.get("Access-Control-Allow-Methods")?.includes("GET"))
}

// 3. refusals before any work
{
  const db = fakeD1()
  const model = stubModel(PM_EXTRACTION)
  const env = { TELEMETRY: db }
  const sig = await sign(account, PM_INTENT)
  const wrongSigner = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: OTHER.address, day, signature: sig }), env, model))
  check(8, "signature by another wallet: 401, no extraction, no slot", wrongSigner.status === 401 && wrongSigner.body.error === "bad_signature" && model.calls() === 0 && db._verdict.size === 0)
  const otherIntent = await j(await handleTryVerdict(post({ kind: "pm", intent: { ...PM_INTENT, size_usd: 251 }, address: account.address, day, signature: sig }), env, model))
  check(9, "same signature, different intent: 401 (the hash is bound)", otherIntent.status === 401 && model.calls() === 0)
  const wrongDay = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day: "2020-01-01", signature: sig }), env, model))
  check(10, "wrong day: 400 with the server's day", wrongDay.status === 400 && wrongDay.body.error === "day_mismatch" && wrongDay.body.day === day)
  const badKind = await j(await handleTryVerdict(post({ kind: "spot", intent: PM_INTENT, address: account.address, day, signature: sig }), env, model))
  check(11, "unknown kind: 400", badKind.status === 400 && badKind.body.error === "bad_kind")
  const noDb = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: sig }), { }, model))
  check(12, "no quota store: 503 before the model runs (fail closed)", noDb.status === 503 && noDb.body.error === "quota_store_unavailable" && model.calls() === 0)
  const big = await j(await handleTryVerdict(post({ kind: "pm", intent: { ...PM_INTENT, thesis: "x".repeat(5000) }, address: account.address, day, signature: sig }), env, model))
  check(13, "oversized intent: 413", big.status === 413)
}

// 4. a verdict
{
  const db = fakeD1()
  const model = stubModel(PM_EXTRACTION)
  const env = { TELEMETRY: db }
  const sig = await sign(account, PM_INTENT)
  const r = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: sig }), env, model))
  check(14, "200 with a PASS/WAIT/FAIL verdict", r.status === 200 && r.body.ok === true && ["PASS", "WAIT", "FAIL"].includes(r.body.verdict), JSON.stringify(r.body).slice(0, 200))
  check(15, "this intent FAILS (unsourced probability + no edge, DJZS-M03 + M04)", r.body.verdict === "FAIL" && r.body.flags.includes("DJZS-M03") && r.body.flags.includes("DJZS-M04"), JSON.stringify(r.body.flags))
  check(16, "flags_detail names the codes in plain language with evidence", r.body.flags_detail.every((f) => typeof f.name === "string" && typeof f.description === "string") && r.body.flags_detail.some((f) => typeof f.evidence === "string"))
  check(17, "binding keys match the paid route's", r.body.intent_sha256 === intentSha256(PM_INTENT) && r.body.intent_hash === intentHash(toDJZSIntent(PM_INTENT)))
  check(18, "not attested; the offer points at the PM route at 2.00 USDC on Base", r.body.attested === false && r.body.receipt.url === RESOURCE_URL && r.body.receipt.price === "2.00 USDC" && r.body.receipt.network === "eip155:8453")
  check(19, "quota: used 1 of 5", r.body.quota.used === 1 && r.body.quota.remaining === 4 && r.body.quota.limit === 5)
  check(20, "one extraction (N=3 samples) per call, nothing more", model.calls() === 3, `calls=${model.calls()}`)
  check(21, "tally rides along for the receipt comparison", r.body.tally && r.body.tally.ruleset === "DJZS-PM-v1.0")
  check(22, "CORS on the verdict", r.headers.get("Access-Control-Allow-Origin") === "*")
}

// 5. per-wallet cap
{
  const db = fakeD1()
  const model = stubModel(PM_EXTRACTION)
  const env = { TELEMETRY: db }
  const sig = await sign(account, PM_INTENT)
  let last
  for (let i = 0; i < TRY_DAILY_LIMIT; i++) last = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: sig }), env, model))
  check(23, "five verdicts succeed; the fifth shows remaining 0", last.status === 200 && last.body.quota.used === 5 && last.body.quota.remaining === 0)
  const sixth = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: sig }), env, model))
  check(24, "the sixth is 429 wallet_quota_exhausted, offer attached, no extraction", sixth.status === 429 && sixth.body.error === "wallet_quota_exhausted" && sixth.body.receipt.url === RESOURCE_URL && model.calls() === 15, `calls=${model.calls()}`)
  const other = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: OTHER.address, day, signature: await sign(OTHER, PM_INTENT) }), env, model))
  check(25, "another wallet is unaffected", other.status === 200 && other.body.quota.used === 1)
}

// 6. global cap
{
  const db = fakeD1()
  const model = stubModel(PM_EXTRACTION)
  const env = { TELEMETRY: db, TRY_GLOBAL_DAILY_LIMIT: "1" }
  const first = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: await sign(account, PM_INTENT) }), env, model))
  const second = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: OTHER.address, day, signature: await sign(OTHER, PM_INTENT) }), env, model))
  check(26, "global cap: first served, second 429 free_tier_exhausted_today", first.status === 200 && second.status === 429 && second.body.error === "free_tier_exhausted_today")
  check(27, "the refused wallet's slot was released", db._verdict.get(`${day}|${OTHER.address}`) === 0 && model.calls() === 3)
  const q = await j(await handleTryQuota(new Request("https://mcp.djzs.ai/try/quota"), env))
  check(28, "quota surface reports global_remaining 0", q.body.global_remaining === 0)
}

// 6b. kill switch: TRY_GLOBAL_DAILY_LIMIT "0" refuses the day's FIRST call too
{
  const db = fakeD1()
  const model = stubModel(PM_EXTRACTION)
  const env = { TELEMETRY: db, TRY_GLOBAL_DAILY_LIMIT: "0" }
  const r = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: await sign(account, PM_INTENT) }), env, model))
  check(31, "limit 0: first call of the day is 429, no extraction, no slot taken, no day row", r.status === 429 && r.body.error === "free_tier_exhausted_today" && model.calls() === 0 && db._verdict.size === 0 && db._day.size === 0)
}

// 7. pipeline failure releases; scope refusal keeps
{
  const db = fakeD1()
  const env = { TELEMETRY: db }
  const boom = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: await sign(account, PM_INTENT) }), env, throwingModel))
  check(29, "extraction outage: 503, slot released, day count released", boom.status === 503 && boom.body.slot_released === true && db._verdict.get(`${day}|${account.address}`) === 0 && db._day.get(day) === 0)
  const model = stubModel(PM_EXTRACTION) // a PM extraction sent to the perp route is out of scope
  const refused = await j(await handleTryVerdict(post({ kind: "perp", intent: PM_INTENT, address: account.address, day, signature: await sign(account, PM_INTENT) }), env, model))
  check(30, "out of scope on the perp route: 200 REFUSED_SCOPE, slot kept", refused.status === 200 && refused.body.verdict === "REFUSED_SCOPE" && refused.body.quota.used === 1 && db._verdict.get(`${day}|${account.address}`) === 1)
}

// 8. THE ROUTE DECIDES the action class (ruled 2026-10-21): /try maps `kind` to the paid route's class,
//    so a free verdict's intent_hash is the key the paid receipt for that kind would carry.
{
  // The perp route's published example: the same body whose paid hash is pinned in post-settlement.test.ts.
  const PERP_INTENT = {
    instrument: "BTC-PERP", side: "LONG", leverage: 5, entry: 78900, stop_loss: 76200, take_profit: 83000, size_usd: 3000, venue: "Binance",
    thesis: "Funding reset to 2% after the weekend flush; 80K held on the daily close; ETF inflows resumed. Invalidation: daily close below 76,200. Oracle: Binance mark price.",
  }
  const PERP_PINNED = "0xb7fbfdab14efbc842bd235439b995791f160610b266ea154dd52a43631ed8c19"
  const PERP_EXTRACTION = {
    ...PM_EXTRACTION, audit_context: "perp", leverage: { state: "present", value: 5 }, take_profit: { state: "present", value: 83000 },
    stop_loss: { state: "present", value: 76200 }, thesis_statement: { state: "present", value: "Funding reset after the weekend flush" },
    oracle_source: { state: "present", value: "Binance mark price" },
  }
  const { instrument: _i, ...rest } = PERP_INTENT
  const MARKET_ONLY = { ...rest, market: "BTC-PERP" }

  let db = fakeD1()
  const a = await j(await handleTryVerdict(post({ kind: "perp", intent: PERP_INTENT, address: account.address, day, signature: await sign(account, PERP_INTENT) }), { TELEMETRY: db }, stubModel(PERP_EXTRACTION)))
  check(35, "kind perp, the published example: in-scope verdict whose intent_hash is the pinned perp_trade key", a.status === 200 && a.body.ok === true && a.body.intent_hash === PERP_PINNED && a.body.intent_hash === intentHash(toDJZSIntent(PERP_INTENT, "perp")), `${a.status} ${String(a.body.intent_hash)}`)
  check(36, "…and its receipt offer points at the PERP route", a.body.receipt?.url === PERP_RESOURCE_URL)

  db = fakeD1()
  const b = await j(await handleTryVerdict(post({ kind: "perp", intent: MARKET_ONLY, address: account.address, day, signature: await sign(account, MARKET_ONLY) }), { TELEMETRY: db }, stubModel(PERP_EXTRACTION)))
  check(37, "kind perp, `market` spelled instead of `instrument`: the SAME perp_trade intent_hash (the route decides, not the keys)", b.status === 200 && b.body.intent_hash === PERP_PINNED, `${b.status} ${String(b.body.intent_hash)}`)

  db = fakeD1()
  const c = await j(await handleTryVerdict(post({ kind: "pm", intent: PERP_INTENT, address: account.address, day, signature: await sign(account, PERP_INTENT) }), { TELEMETRY: db }, stubModel(PM_EXTRACTION)))
  check(38, "kind pm, a perp-shaped body: a verdict, but intent_hash is null. The pm class cannot bind it, and it does not borrow perp_trade", c.status === 200 && c.body.ok === true && c.body.intent_hash === null, `${c.status} ${String(c.body.intent_hash)}`)
}

// 9. A WAIT names the sentence (2026-11-21): `unsettled` rides a WAIT only, from the readings the pipeline
//    already ran. No extra model call, the same slot, the engine's verdict_hash.
{
  const { createHash } = await import("node:crypto")
  const env = { TELEMETRY: fakeD1() }
  const THESIS = "Kalshi KXFEDDECISION-26DEC-H0, buying YES at 9c. Resolves YES if the FOMC leaves the target range unchanged on December 9, 2026, per the Fed statement. CME FedWatch put a hold at 91% on Nov 21. I am wrong if a voting FOMC member calls for a December cut before December 8, 2026."
  const FALSIFIER = "I am wrong if a voting FOMC member calls for a December cut before December 8, 2026."
  const OK = {
    ...PM_EXTRACTION,
    invalidation_condition: { state: "present", value: "a voting FOMC member calls for a December cut before December 8, 2026" },
    resolution_engagement: { state: "present", value: "leaves the target range unchanged on December 9, 2026" },
    probability_basis: { state: "present", value: "CME FedWatch put a hold at 91% on Nov 21" },
    edge_claim: { state: "unknown" },
  }
  const seq = (ps) => { let i = 0; const fn = async () => JSON.stringify(ps[i++ % ps.length]); fn.calls = () => i; return fn }
  const model = seq([OK, OK, { ...OK, invalidation_condition: { state: "unknown" } }])
  const w = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, anon: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }), env, model))
  const u = w.body.unsettled?.[0]
  check(57, "WAIT carries unsettled: field, why, reading states", w.status === 200 && w.body.verdict === "WAIT" && w.body.unsettled.length === 1 && u?.field === "invalidation_condition" && u.why === "split" && u.states.present === 2 && u.states.absent === 0 && u.states.unknown === 1, JSON.stringify(w.body).slice(0, 300))
  check(58, "...naming the caller's sentence, without the rendered \"thesis: \" prefix", u?.sentences?.length === 1 && u.sentences[0].text === FALSIFIER && u.sentences[0].present === 2, JSON.stringify(u?.sentences))
  check(59, "one extraction (3 calls), one slot, flags and unknown_fields as before", model.calls() === 3 && w.body.quota.used === 1 && JSON.stringify(w.body.unknown_fields) === '["invalidation_condition"]' && JSON.stringify(w.body.flags) === '["unknown:invalidation_condition"]')
  const pre = JSON.stringify({ flags: [], risk_score: 0, unknown_fields: ["invalidation_condition"], verdict: "WAIT" })
  check(60, "the WAIT's verdict_hash is the engine's own, recomputed from its four fields", w.body.verdict_hash === "0x" + createHash("sha256").update(pre).digest("hex"), w.body.verdict_hash)
  const f = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, anon: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }), env, stubModel(PM_EXTRACTION)))
  check(61, "a FAIL carries no unsettled", f.body.verdict === "FAIL" && !("unsettled" in f.body))
  const p = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, anon: "cccccccccccccccccccccccccccccccc" }), env, stubModel(OK)))
  check(62, "a PASS carries no unsettled", p.body.verdict === "PASS" && !("unsettled" in p.body), p.body.verdict)
}

// ── wallet-free path (2026-10-24): `anon` id instead of address + signature ──
{
  const db = fakeD1()
  const model = stubModel(PM_EXTRACTION)
  const env = { TELEMETRY: db }
  const ANON = "0123456789abcdef0123456789abcdef"
  const r = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: PM_INTENT.thesis, market: PM_INTENT.market, side: PM_INTENT.side }, anon: ANON }), env, model))
  check(39, "anon: a verdict with no address, no day, no signature", r.status === 200 && r.body.ok === true && ["PASS", "WAIT", "FAIL"].includes(r.body.verdict), JSON.stringify(r.body).slice(0, 160))
  check(40, "anon quota is 3, not 5; still not attested", r.body.quota.limit === TRY_ANON_DAILY_LIMIT && r.body.quota.used === 1 && r.body.attested === false)
  let last = r
  for (let i = 1; i < TRY_ANON_DAILY_LIMIT; i++) last = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, anon: ANON }), env, model))
  const fourth = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, anon: ANON }), env, model))
  check(41, "the fourth anon call is 429 with the offer attached", last.body.quota.remaining === 0 && fourth.status === 429 && fourth.body.error === "wallet_quota_exhausted" && fourth.body.limit === TRY_ANON_DAILY_LIMIT)
  const bad = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, anon: "not-hex" }), env, model))
  check(42, "malformed anon id: 400, no extraction", bad.status === 400 && bad.body.error === "bad_anon_id")
  const both = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, anon: ANON, address: account.address }), env, model))
  check(43, "anon alongside an address takes the wallet path (signature required)", both.status === 400 && both.body.error === "day_mismatch" || both.body.error === "bad_signature_format")
  const wallet = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, address: account.address, day, signature: await sign(account, PM_INTENT) }), env, model))
  check(44, "a wallet's 5/day is independent of the anon cap", wallet.status === 200 && wallet.body.quota.limit === TRY_DAILY_LIMIT && wallet.body.quota.used === 1)
  const q = await j(await handleTryQuota(new Request(`https://mcp.djzs.ai/try/quota?anon=${ANON}`), env))
  check(45, "GET /try/quota?anon= reports the anon count against the anon limit", q.status === 200 && q.body.used === TRY_ANON_DAILY_LIMIT && q.body.limit === TRY_ANON_DAILY_LIMIT && q.body.remaining === 0)
  const qbad = await j(await handleTryQuota(new Request("https://mcp.djzs.ai/try/quota?anon=zz"), env))
  check(46, "GET /try/quota with a malformed anon id: 400", qbad.status === 400 && qbad.body.error === "bad_anon_id")
}

// ── /try/example: real markets, thesis rendered from the quoted price ──
{
  check(47, "every curated example names a real venue id and carries a dated snapshot", TRY_EXAMPLES.every((e) => ["kalshi", "polymarket"].includes(e.venue) && e.market_id.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(e.snapshot.captured)))
  const t = renderExampleThesis(TRY_EXAMPLES[0], { yes_bid: 92, yes_ask: 93 })
  check(48, "thesis text states market id, side, executable price, sourced probability, falsifier and edge", t.includes(TRY_EXAMPLES[0].market_id) && t.includes("The ask on NO is 8c") && t.includes("Sourced probability") && t.includes("Falsification") && t.includes("Why the edge exists"))
  const unknown = await j(await handleTryExample(new Request("https://mcp.djzs.ai/try/example?id=nope")))
  check(49, "unknown example id: 404 listing the ids", unknown.status === 404 && Array.isArray(unknown.body.ids))

  // ── a closed market is never an example (2026-11: two settled October markets were served as live) ──
  const NOW = new Date("2026-11-19T12:00:00Z")
  check(50, "every curated example carries a closes day", TRY_EXAMPLES.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.closes)))
  check(51, "closes day: open through that UTC day, expired the day after", exampleNotExpired({ closes: "2026-11-19" }, NOW) && !exampleNotExpired({ closes: "2026-11-18" }, NOW))
  check(52, "kalshi: finalized, settled, determined and closed are not open; active is", ["finalized", "settled", "determined", "closed"].every((st) => !venueSaysOpen("kalshi", { status: st }, NOW)) && venueSaysOpen("kalshi", { status: "active", close_time: "2026-12-10T19:00:00Z" }, NOW))
  check(53, "kalshi: a past close_time is not open even when status says active", !venueSaysOpen("kalshi", { status: "active", close_time: "2026-10-28T18:00:00Z" }, NOW))
  check(54, "polymarket: closed true, active false or a past endDate is not open; an open market is", !venueSaysOpen("polymarket", { closed: true }, NOW) && !venueSaysOpen("polymarket", { active: false }, NOW) && !venueSaysOpen("polymarket", { closed: false, endDate: "2026-10-28T00:00:00Z" }, NOW) && venueSaysOpen("polymarket", { closed: false, active: true, endDate: "2026-12-10T00:00:00Z" }, NOW))
  // The route, with the venue stubbed: a settled market is dropped and the answer is ok with what remains.
  const realFetch = globalThis.fetch
  let venueCalls = 0
  globalThis.fetch = async () => { venueCalls++; return new Response(JSON.stringify({ market: { status: "finalized", yes_bid: 0, yes_ask: 100 }, closed: true, bestBid: 1, bestAsk: 1 }), { status: 200 }) }
  try {
    const all = await j(await handleTryExample(new Request("https://mcp.djzs.ai/try/example")))
    const open = TRY_EXAMPLES.filter((e) => exampleNotExpired(e, new Date()))
    check(55, "a market the venue reports closed is not served; the list may be empty and is still ok:true", all.status === 200 && all.body.ok === true && Array.isArray(all.body.examples) && all.body.examples.length === 0)
    check(56, "an example past its closes day is dropped without asking the venue", venueCalls === open.length)
  } finally { globalThis.fetch = realFetch }
  // A warning, not a failure: an empty list is honest, and a red build on the day a market closes would
  // block unrelated work. It prints on every run until an open market is curated into TRY_EXAMPLES.
  const stillOpen = TRY_EXAMPLES.filter((e) => exampleNotExpired(e, new Date()))
  if (stillOpen.length === 0) console.log("  WARN no curated example is open today: /try shows its empty state until one is added to TRY_EXAMPLES")
}

// ── market_url (2026-12-21): the pasted link rides into the intent as `market:`, and nothing else of the venue's does ──
{
  const db = fakeD1()
  const env = { TELEMETRY: db, SETTLEMENT_CHECK: "off" }
  const THESIS = "Buying YES at 40 cents. CME FedWatch puts a hold at 55% as of Dec 20. I am wrong if the January CPI print comes in above 0.4% before the meeting."
  const URL_PM = "https://kalshi.com/markets/kxfeddecision/fed-decision/kxfeddecision-27jan"
  const seen = []
  const spy = async (prompt) => { seen.push(String(prompt)); return JSON.stringify(PM_EXTRACTION) }
  const ok = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: URL_PM, anon: "dddddddddddddddddddddddddddddddd" }), env, spy))
  check(63, "a Kalshi market_url with kind pm is accepted", ok.status === 200 && ok.body.ok === true, JSON.stringify(ok.body).slice(0, 160))
  check(64, "intent_sha256 is over the intent with market: <url> added", ok.body.intent_sha256 === intentSha256({ thesis: THESIS, market: URL_PM }))
  check(65, "the engine reads the link and the person's words, and no venue rule text", seen.length > 0 && seen.every((p) => p.includes(URL_PM) && p.includes(THESIS) && !/resolves to Yes/i.test(p)))
  const pmHl = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: "https://app.hyperliquid.xyz/trade/BTC", anon: "dddddddddddddddddddddddddddddddd" }), env, spy))
  check(66, "a Hyperliquid link with kind pm is 400 market_kind_mismatch, before any slot", pmHl.status === 400 && pmHl.body.error === "market_kind_mismatch")
  const perpK = await j(await handleTryVerdict(post({ kind: "perp", intent: { thesis: THESIS }, market_url: URL_PM, anon: "dddddddddddddddddddddddddddddddd" }), env, spy))
  check(67, "a Kalshi link with kind perp is 400 market_kind_mismatch", perpK.status === 400 && perpK.body.error === "market_kind_mismatch")
  const junk = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: "https://example.com/markets/KXFED-1", anon: "dddddddddddddddddddddddddddddddd" }), env, spy))
  const notStr = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: 42, anon: "dddddddddddddddddddddddddddddddd" }), env, spy))
  const bare = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: "KXFEDDECISION-27JAN", anon: "dddddddddddddddddddddddddddddddd" }), env, spy))
  check(68, "another site, a number or a bare ticker is 400 bad_market_url", [junk, notStr, bare].every((r) => r.status === 400 && r.body.error === "bad_market_url"))
  const clash = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS, market: "KXOTHER-1" }, market_url: URL_PM, anon: "dddddddddddddddddddddddddddddddd" }), env, spy))
  check(69, "intent.market that differs from market_url is 400 market_url_conflict", clash.status === 400 && clash.body.error === "market_url_conflict")
  check(70, "the refusals used no slot", db._verdict.get(`${day}|anon:dddddddddddddddddddddddddddddddd`) === 1)
  const us = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: "https://polymarket.us/event/fed-decision-in-january", anon: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }), env, stubModel(PM_EXTRACTION)))
  check(71, "a polymarket.us link is accepted for kind pm", us.status === 200 && us.body.ok === true)
  const PERP_X = { ...PM_EXTRACTION, audit_context: "perp", leverage: { state: "present", value: 3 }, stop_loss: { state: "present", value: 94000 }, thesis_statement: { state: "present", value: "spot ETF inflows" } }
  const hl = await j(await handleTryVerdict(post({ kind: "perp", intent: { thesis: "Long BTC at 97000, stop 94000, size 500 USD at 3x, because spot ETF inflows per Farside as of Dec 20." }, market_url: "https://app.hyperliquid.xyz/trade/BTC", anon: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }), env, stubModel(PERP_X)))
  check(72, "a Hyperliquid link is accepted for kind perp", hl.status === 200 && hl.body.ok === true, JSON.stringify(hl.body).slice(0, 160))
  // A wallet signs the merged intent; signing the unmerged one is refused as a different intent.
  const merged = { thesis: THESIS, market: URL_PM }
  const signedMerged = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: URL_PM, address: account.address, day, signature: await sign(account, merged) }), env, stubModel(PM_EXTRACTION)))
  const signedBare = await j(await handleTryVerdict(post({ kind: "pm", intent: { thesis: THESIS }, market_url: URL_PM, address: account.address, day, signature: await sign(account, { thesis: THESIS }) }), env, stubModel(PM_EXTRACTION)))
  check(73, "a wallet signs the intent with market added; the bare intent's signature is refused", signedMerged.status === 200 && signedBare.status === 401 && signedBare.body.error === "bad_signature")
}

// ── what was read (2026-12-23): every verdict lists the facts and rules; the scored part of the answer is unchanged ──
{
  const env = { TELEMETRY: fakeD1(), SETTLEMENT_CHECK: "off" }
  const THESIS = "Short BTC-PERP near 48,500, out above 50,435, target 47,478. Spot ETFs lost 216.6M USD on Dec 21."
  const PERP = {
    ...PM_EXTRACTION, audit_context: "perp", leverage: { state: "unknown" }, position_size: { state: "unknown" },
    stop_loss: { state: "present", value: 50435 }, take_profit: { state: "present", value: 47478 },
    invalidation_condition: { state: "present", value: "above 50,435" }, data_sources: { state: "present", value: ["ETF flows"] },
    thesis_statement: { state: "present", value: "spot ETF outflows" },
  }
  const r = await j(await handleTryVerdict(post({ kind: "perp", intent: { thesis: THESIS }, anon: "f".repeat(32) }), env, stubModel(PERP)))
  const b = r.body
  check(74, "a PASS lists nine facts and four rules, none fired", b.verdict === "PASS" && b.risk_score === 0 && b.fields_read.length === 9 && b.rules.length === 4 && b.rules.every((x) => x.fired === false), JSON.stringify(b).slice(0, 200))
  check(75, "S01 on that PASS names leverage and size as unsettled", b.rules.find((x) => x.code === "DJZS-S01").unsettled_inputs.join() === "leverage,position_size")
  check(76, "the verdict_hash is the one main gives the same reading", b.verdict_hash.startsWith("0xce835843fd"), b.verdict_hash)
  check(77, "the answer names the extraction model", b.extraction_model === "claude-sonnet-4-6")
  const pm = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, anon: "f".repeat(32) }), env, stubModel(PM_EXTRACTION)))
  check(78, "a prediction-market FAIL marks the rules that fired", pm.body.verdict === "FAIL" && pm.body.rules.filter((x) => x.fired).map((x) => x.code).sort().join() === pm.body.flags_detail.map((x) => x.code).sort().join())
}

// ── bracket and trade_math (2026-12-23): numbers beside the verdict, never in it ──
{
  const env = { TELEMETRY: fakeD1(), SETTLEMENT_CHECK: "off" }
  const PERP = { ...PM_EXTRACTION, audit_context: "perp", thesis_statement: { state: "present", value: "spot ETF outflows" } }
  const LINK = "https://app.hyperliquid.xyz/trade/BTC"
  const HL = [{ universe: [{ name: "BTC", maxLeverage: 40 }] }, [{ markPx: "50000", oraclePx: "50000", funding: "0", openInterest: "1", prevDayPx: "50000", dayNtlVlm: "1" }]]
  const model = stubModel(PERP)
  const texts = []
  const spy = async (...a) => { texts.push(JSON.stringify(a)); return model(...a) }
  const ask = async (id, extra, marketGet = async () => ({ status: 200, data: HL })) =>
    j(await handleTryVerdict(post({ kind: "perp", intent: { thesis: "Short BTC-PERP because spot ETFs lost 216.6M USD on Dec 21." }, market_url: LINK, anon: id.repeat(32), ...extra }), env, spy, { marketGet }))
  const B = { side: "short", entry: 48500, stop: 53350, target: 47478, leverage: 40, margin_mode: "isolated" }
  const plain = await ask("1", {})
  const n = texts.length
  const withB = await ask("1", { bracket: B })
  const same = ["verdict", "risk_score", "flags", "verdict_hash", "intent_sha256", "intent_hash", "unknown_fields"].every((k) => JSON.stringify(plain.body[k]) === JSON.stringify(withB.body[k]))
  check(79, "a bracket changes nothing scored, hashed or signed", plain.status === 200 && withB.status === 200 && same && !("trade_math" in plain.body))
  check(80, "a bracket never reaches the model", JSON.stringify(texts.slice(0, n)) === JSON.stringify(texts.slice(n)))
  const m = withB.body.trade_math
  check(81, "a 40x isolated stop 10% away is beyond liquidation, from the venue's own maximum", m.scored === false && m.liquidation.max_leverage === 40 && m.liquidation.stop_beyond_liquidation === true && m.entry_vs_mark.entry_gap_pct === -3, JSON.stringify(m))
  const down = await ask("1", { bracket: B }, async () => { throw new Error("down") })
  check(82, "a venue down leaves the verdict and says what was not read", down.body.verdict_hash === plain.body.verdict_hash && down.body.trade_math.liquidation.status === "not_computed" && down.body.trade_math.entry_vs_mark.status === "not_read")
  const before = model.calls()
  const typo = await ask("2", { bracket: { ...B, leverge: 3 } }), neg = await ask("2", { bracket: { ...B, stop: -1 } })
  const pm = await j(await handleTryVerdict(post({ kind: "pm", intent: PM_INTENT, bracket: B, anon: "2".repeat(32) }), env, spy))
  check(83, "a bad bracket, or one on a pm check, is 400 before any model call", [typo, neg, pm].every((r) => r.status === 400 && r.body.error === "bad_bracket") && neg.body.fields.join() === "stop" && model.calls() === before)
  const next = await ask("2", {})
  check(84, "a refused bracket used no slot", next.body.quota.used === 1, JSON.stringify(next.body.quota))
}

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { console.log(failures.join("\n")); process.exit(1) }
