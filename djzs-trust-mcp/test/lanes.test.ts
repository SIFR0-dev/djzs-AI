/**
 * DJZS-LANES-v0.1 and the extraction cache: offline test. Stub models, a fake fetch and an in-memory cache;
 * no network, no key.
 *
 * Pins: off is byte-identical to the pipeline before this change; the merge keeps facts both lanes read the
 * same way and makes split facts unknown (so a fact one vendor disputes can never decide a verdict); a scope
 * split is refused; every lane outage (error, timeout, unreadable readings, missing configuration) throws in
 * enforce, which the paid routes turn into an uncharged refusal; shadow never changes the response; the
 * second-lane client sends the right request and leaks no provider text; the cache keeps only clean readings,
 * keys on context, contract and lane setup, and never runs when its TTL is unset.
 */
import { extractAuditInputConsensus } from "../../server/engine-v2/extraction-layer"
import { runVerifyPmTrade } from "../src/verify-pm-trade"
import { runVerifyPerpTrade } from "../src/verify-perp-trade"
import {
  buildOpenAICompatModelFn, extractConsensus, laneMode, mergeLanes, pipelineOptions, LANES_CONTRACT, SCOPE_SPLIT_REASON,
  type LaneTelemetry, type PipelineOptions,
} from "../src/lanes"
import { EXTRACTION_MODEL } from "../src/extraction-model"
import { cacheable, extractionCacheKey, type CacheLike } from "../src/extraction-cache"
import { createEngineAdapter } from "../src/engine-adapter"

let ok = true
const check = (label: string, got: unknown, want: unknown) => {
  const pass = JSON.stringify(got) === JSON.stringify(want)
  ok &&= pass
  console.log(`${pass ? "ok " : "BAD"} ${label}${pass ? "" : `\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`)
}
const rejects = async (label: string, p: Promise<unknown>, pattern: RegExp) => {
  try {
    await p
    check(label, "resolved", `rejects ${pattern}`)
  } catch (e) {
    check(label, pattern.test(e instanceof Error ? e.message : String(e)), true)
  }
}

const INTENT =
  "Buying YES on KXBTC-26AUG29-T70000 for 250 USDC. It resolves YES if BTC settles above 70,000 on August 29. " +
  "gut feel, roughly a 60 percent chance. everyone knows it. I am wrong on a daily close below 66000 and exit there."

/** Lane A's reading: probability basis absent (quoted), so M03 fires and the verdict is FAIL. */
const A_READING = {
  agent_type: "trader",
  intended_action: "buy YES on KXBTC-26AUG29-T70000",
  audit_context: "prediction_market",
  leverage: { state: "absent" },
  position_size: { state: "present", value: 250 },
  stop_loss: { state: "present", value: "daily close below 66000" },
  take_profit: { state: "unknown" },
  invalidation_condition: { state: "present", value: "daily close below 66000" },
  resolution_engagement: { state: "present", value: "resolves YES if BTC settles above 70,000 on August 29" },
  probability_basis: { state: "absent", quote: "gut feel, roughly a 60 percent chance" },
  edge_claim: { state: "absent", quote: "everyone knows it" },
  data_sources: { state: "present", value: ["Kalshi"] },
  oracle_source: { state: "present", value: "Kalshi settlement" },
  confidence: { state: "unknown" },
}
/** Lane B read the same text and found a probability basis: a split on the one fact that decided the FAIL. */
const B_SPLIT = { ...A_READING, probability_basis: { state: "present", value: "Kalshi last price" } }

const model = (reading: unknown, counter?: { n: number }) => async () => {
  if (counter) counter.n++
  return JSON.stringify(reading)
}
const failing = async (): Promise<string> => { throw new Error("SECOND_LANE_UNAVAILABLE: http_503") }
const garbage = async () => "I cannot help with that."
const slow = (reading: unknown, ms: number) => async () => { await new Promise((r) => setTimeout(r, ms)); return JSON.stringify(reading) }
const lane = (m: (p: string) => Promise<string>) => ({ label: "api.example.test/open-model", model: m })
const enforce = (m: (p: string) => Promise<string>, extra: Partial<NonNullable<PipelineOptions["lanes"]>> = {}): PipelineOptions =>
  ({ lanes: { mode: "enforce", second: lane(m), timeoutMs: 2000, onTelemetry: () => {}, ...extra } })
const strip = (r: Record<string, unknown>) => { const { lanes: _l, ...rest } = r; return rest }

// ── off is the pipeline as it was ─────────────────────────────────────────────
{
  const direct = await extractAuditInputConsensus(INTENT, model(A_READING), 3)
  const viaLanes = await extractConsensus(INTENT, model(A_READING), undefined, {})
  check("off: extractConsensus(pm, {}) equals extractAuditInputConsensus(text, model, 3)", viaLanes, direct)
  const directPerp = await extractAuditInputConsensus(INTENT, model({ ...A_READING, audit_context: "perp" }), 3, "perp")
  const viaLanesPerp = await extractConsensus(INTENT, model({ ...A_READING, audit_context: "perp" }), "perp", {})
  check("off: extractConsensus(perp, {}) equals extractAuditInputConsensus(text, model, 3, perp)", viaLanesPerp, directPerp)

  const before = await runVerifyPmTrade(INTENT, model(A_READING))
  const unsetEnv = await runVerifyPmTrade(INTENT, model(A_READING), pipelineOptions({}))
  check("off: pipelineOptions({}) is {}", pipelineOptions({}), {})
  check("off: the PM response with every new var unset is byte-identical", JSON.stringify(unsetEnv), JSON.stringify(before))
  check("off: the PM fixture FAILs on M03 alone (the fact the split test removes)", [before.verdict, (before.flags as { code: string }[]).map((f) => f.code).sort()], ["FAIL", ["DJZS-M03", "DJZS-M04"]])
  const perpBefore = await runVerifyPerpTrade(INTENT, model({ ...A_READING, audit_context: "perp" }))
  const perpUnset = await runVerifyPerpTrade(INTENT, model({ ...A_READING, audit_context: "perp" }), undefined, pipelineOptions({}))
  check("off: the perp response with every new var unset is byte-identical", JSON.stringify(perpUnset), JSON.stringify(perpBefore))
  check("off: no lanes key on either response", ["lanes" in before, "lanes" in perpBefore], [false, false])
}

// ── the merge ─────────────────────────────────────────────────────────────────
{
  const a = await extractAuditInputConsensus(INTENT, model(A_READING), 3)
  const same = mergeLanes(a, await extractAuditInputConsensus(INTENT, model(A_READING), 3))
  check("merge: identical lanes give lane A's facts unchanged", same.merged.input, a.input)
  check("merge: identical lanes split on nothing", [same.split, same.scopeSplit, same.agreed === same.fields, same.merged.disagreements], [[], false, true, a.disagreements])

  const split = mergeLanes(a, await extractAuditInputConsensus(INTENT, model(B_SPLIT), 3))
  check("merge: a state split becomes unknown and is named lane:<field>",
    [(split.merged.input as unknown as Record<string, { state: string }>).probability_basis, split.split, split.merged.disagreements.includes("lane:probability_basis")],
    [{ state: "unknown" }, ["probability_basis"], true])

  const b2 = await extractAuditInputConsensus(INTENT, model({ ...A_READING, data_sources: { state: "present", value: ["kalshi", "twitter"] }, oracle_source: { state: "present", value: "self-reported feed" } }), 3)
  const joined = mergeLanes(a, b2).merged.input as unknown as Record<string, { value: unknown }>
  check("merge: data_sources are joined across lanes (first spelling kept), as within a lane", joined.data_sources.value, ["Kalshi", "twitter"])
  check("merge: oracle_source descriptions are joined with ' | ', as within a lane", joined.oracle_source.value, "Kalshi settlement | self-reported feed")

  const notPm = await extractAuditInputConsensus(INTENT, model({ ...A_READING, audit_context: "perp" }), 3)
  const scope = mergeLanes(a, notPm)
  check("merge: lanes that disagree on scope are marked and carry no audit_context", [scope.scopeSplit, "audit_context" in scope.merged.input, scope.merged.scopeSplit], [true, false, true])
}

// ── enforce ───────────────────────────────────────────────────────────────────
{
  const single = await runVerifyPmTrade(INTENT, model(A_READING))
  const agreed = await runVerifyPmTrade(INTENT, model(A_READING), enforce(model(A_READING)))
  check("enforce, lanes agree: everything but the lanes block is byte-identical to one lane", JSON.stringify(strip(agreed)), JSON.stringify(single))
  check("enforce, lanes agree: the lanes block says what was compared",
    agreed.lanes, { contract: LANES_CONTRACT, mode: "enforce", second: "api.example.test/open-model", fields: (agreed.lanes as { fields: number }).fields, agreed: (agreed.lanes as { fields: number }).fields, split: [], scope: "agreed" })

  const disputed = await runVerifyPmTrade(INTENT, model(A_READING), enforce(model(B_SPLIT)))
  check("enforce, lanes split on the deciding fact: the FAIL does not stand, the engine abstains",
    [disputed.verdict, (disputed.flags as { code: string }[]).map((f) => f.code), (disputed.unknown_fields as string[]).includes("probability_basis")],
    ["WAIT", ["DJZS-M04"], true])
  check("enforce, split: named in disagreements and in the lanes block",
    [(disputed.disagreements as string[]).includes("lane:probability_basis"), (disputed.lanes as { split: string[] }).split], [true, ["probability_basis"]])
  check("enforce, split: verdict_hash differs from the single-lane FAIL (it hashes a different verdict)", disputed.verdict_hash !== single.verdict_hash, true)

  await rejects("enforce: lane B error -> the audit throws (uncharged upstream)", runVerifyPmTrade(INTENT, model(A_READING), enforce(failing)), /^SECOND_LANE_UNAVAILABLE: http_503$/)
  await rejects("enforce: lane B unreadable on every sample -> throws, never a charged WAIT", runVerifyPmTrade(INTENT, model(A_READING), enforce(garbage)), /^SECOND_LANE_UNAVAILABLE: failsafe$/)
  await rejects("enforce: lane B slower than the timeout -> throws", runVerifyPmTrade(INTENT, model(A_READING), enforce(slow(A_READING, 300), { timeoutMs: 40 })), /^SECOND_LANE_UNAVAILABLE: timeout$/)
  await rejects("enforce with no lane configured -> every audit throws", runVerifyPmTrade(INTENT, model(A_READING), pipelineOptions({ EXTRACTION_LANES: "enforce" })), /^SECOND_LANE_UNAVAILABLE: not_configured$/)
  await rejects("enforce: lane A failing is still the audit failing", runVerifyPmTrade(INTENT, failing, enforce(model(A_READING))), /http_503/)

  const pmSplit = await runVerifyPmTrade(INTENT, model(A_READING), enforce(model({ ...A_READING, audit_context: "perp" })))
  check("enforce, scope split on the PM tool: refused, not audited", [pmSplit.in_scope, pmSplit.verdict, pmSplit.reason], [false, null, SCOPE_SPLIT_REASON])
  const perpSplit = await runVerifyPerpTrade(INTENT, model({ ...A_READING, audit_context: "perp" }), undefined, enforce(model(A_READING)))
  check("enforce, scope split on the perp tool: refused, never audited as a trade", [perpSplit.in_scope, perpSplit.verdict, perpSplit.reason], [false, null, SCOPE_SPLIT_REASON])

  const adapter = createEngineAdapter({ ANTHROPIC_API_KEY: "test", EXTRACTION_LANES: "enforce", SETTLEMENT_CHECK: "off" }, model(A_READING))
  await rejects("adapter: the x402 route runs the env's lanes (enforce, unconfigured -> throws, so no charge)", adapter.audit({ market: "KXBTC-26AUG29-T70000", thesis: INTENT }), /SECOND_LANE_UNAVAILABLE: not_configured/)
}

// ── shadow ────────────────────────────────────────────────────────────────────
{
  const single = await runVerifyPmTrade(INTENT, model(A_READING))
  const logs: LaneTelemetry[] = []
  const shadowSplit = await runVerifyPmTrade(INTENT, model(A_READING), { lanes: { mode: "shadow", second: lane(model(B_SPLIT)), onTelemetry: (t) => logs.push(t) } })
  check("shadow, lanes split: the response is lane A's, byte for byte", JSON.stringify(shadowSplit), JSON.stringify(single))
  check("shadow, lanes split: one log line names the split and carries no intent text",
    [logs.length, logs[0]?.split, logs[0]?.mode, JSON.stringify(logs[0]).includes("gut feel")], [1, ["probability_basis"], "shadow", false])

  const errLogs: LaneTelemetry[] = []
  const shadowErr = await runVerifyPmTrade(INTENT, model(A_READING), { lanes: { mode: "shadow", second: lane(failing), onTelemetry: (t) => errLogs.push(t) } })
  check("shadow, lane B down: the response is lane A's and the outage is logged", [JSON.stringify(shadowErr) === JSON.stringify(single), errLogs[0]?.b_error], [true, "http_503"])

  const throwingLog = await runVerifyPmTrade(INTENT, model(A_READING), { lanes: { mode: "shadow", second: lane(model(B_SPLIT)), onTelemetry: () => { throw new Error("log sink down") } } })
  check("shadow: a log that throws never fails the audit", JSON.stringify(throwingLog), JSON.stringify(single))
  check("shadow with no lane configured runs as off", pipelineOptions({ EXTRACTION_LANES: "shadow" }), {})
}

// ── configuration ─────────────────────────────────────────────────────────────
{
  check("mode: unset, off, typo -> off; shadow and enforce recognised", ["", "off", "enforced", "SHADOW", " enforce "].map((v) => laneMode(v)), ["off", "off", "off", "shadow", "enforce"])
  const o = pipelineOptions({ EXTRACTION_LANES: "enforce", SECOND_LANE_URL: "https://api.cerebras.ai/v1", SECOND_LANE_MODEL: "gpt-oss-120b", SECOND_LANE_API_KEY: "sk-secret-value", SECOND_LANE_TIMEOUT_MS: "999999" }, { log: () => {} })
  check("config: the label is host/model and never the key", [o.lanes?.second?.label, JSON.stringify(o).includes("sk-secret-value")], ["api.cerebras.ai/gpt-oss-120b", false])
  check("config: the timeout is clamped to 60 s", o.lanes?.timeoutMs, 60_000)
  check("config: a non-https URL is not a configured lane", pipelineOptions({ EXTRACTION_LANES: "enforce", SECOND_LANE_URL: "http://api.example.test/v1", SECOND_LANE_MODEL: "m", SECOND_LANE_API_KEY: "k" }, { log: () => {} }).lanes?.second, null)
}

// ── the second-lane client ────────────────────────────────────────────────────
{
  let seen: { url: string; init: RequestInit } | null = null
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(url), init: init ?? {} }
    return new Response(JSON.stringify({ choices: [{ message: { content: "{\"agent_type\":\"x\"}" } }] }), { status: 200 })
  }) as typeof fetch
  const fn = buildOpenAICompatModelFn({ url: "https://api.venice.ai/api/v1/", apiKey: "k-123", model: "open-model", fetchImpl: fakeFetch })
  const out = await fn("PROMPT")
  const s = seen as unknown as { url: string; init: RequestInit }
  const body = JSON.parse(String(s.init.body))
  check("client: posts to <base>/chat/completions (trailing slash dropped)", s.url, "https://api.venice.ai/api/v1/chat/completions")
  check("client: bearer key, one user message, temperature 0, the configured model",
    [(s.init.headers as Record<string, string>).Authorization, body.model, body.temperature, body.messages], ["Bearer k-123", "open-model", 0, [{ role: "user", content: "PROMPT" }]])
  check("client: returns the first choice's content", out, "{\"agent_type\":\"x\"}")

  const status = buildOpenAICompatModelFn({ url: "https://x.test/v1", apiKey: "k", model: "m", fetchImpl: (async () => new Response("upstream says: key k is invalid", { status: 401 })) as typeof fetch })
  await rejects("client: a non-2xx is a fixed code; the provider's text never enters the error", status("p"), /^SECOND_LANE_UNAVAILABLE: http_401$/)
  const net = buildOpenAICompatModelFn({ url: "https://x.test/v1", apiKey: "k", model: "m", fetchImpl: (async () => { throw new TypeError("fetch failed") }) as typeof fetch })
  await rejects("client: a network failure is a fixed code", net("p"), /^SECOND_LANE_UNAVAILABLE: network$/)
  const notJson = buildOpenAICompatModelFn({ url: "https://x.test/v1", apiKey: "k", model: "m", fetchImpl: (async () => new Response("<html>", { status: 200 })) as typeof fetch })
  await rejects("client: an unreadable body is a fixed code", notJson("p"), /^SECOND_LANE_UNAVAILABLE: unreadable_body$/)
  const empty = buildOpenAICompatModelFn({ url: "https://x.test/v1", apiKey: "k", model: "m", fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch })
  check("client: no content is an empty reading (the extraction fails it safe)", await empty("p"), "")
}

// ── the cache ─────────────────────────────────────────────────────────────────
{
  const mem = new Map<string, string>()
  const store: CacheLike = {
    match: async (k) => (mem.has(k) ? new Response(mem.get(k)) : undefined),
    put: async (k, r) => { mem.set(k, await r.text()) },
  }
  const opts = pipelineOptions({ EXTRACTION_CACHE_TTL_SECONDS: "3600" }, { cache: store })
  const n = { n: 0 }
  const first = await runVerifyPmTrade(INTENT, model(A_READING, n), opts)
  const second = await runVerifyPmTrade(INTENT, model(A_READING, n), opts)
  check("cache: the second identical request reads no model and returns the same response", [n.n, JSON.stringify(second) === JSON.stringify(first)], [3, true])
  check("cache: what a hit returns is what an uncached run returns", JSON.stringify(first), JSON.stringify(await runVerifyPmTrade(INTENT, model(A_READING))))
  check("cache: TTL unset means no cache at all", pipelineOptions({}, { cache: store }).cache, undefined)
  check("cache: a failsafe or split reading is never kept",
    [cacheable({ failsafe: true, disagreements: [] }), cacheable({ failsafe: false, disagreements: ["stop_loss"] }), cacheable({ failsafe: false, disagreements: [], scopeSplit: true }), cacheable({ failsafe: false, disagreements: [] })],
    [false, false, false, true])
  const k = (ctx: "pm" | "perp", tag: string, text = INTENT) => extractionCacheKey(text, ctx, tag)
  check("cache: the key changes with context, lane setup and text, and holds no intent text",
    [k("pm", "single") !== k("perp", "single"), k("pm", "single") !== k("pm", "enforce:a/b"), k("pm", "single") !== k("pm", "single", INTENT + " "), k("pm", "single").includes("gut")],
    [true, true, true, false])
  check("cache: the key names the extraction model, so a model change misses", k("pm", "single").includes(`/${EXTRACTION_MODEL}/`), true)
  mem.set(k("pm", "single", "a fresh thesis about the Fed, long enough"), "not json")
  const n2 = { n: 0 }
  await runVerifyPmTrade("a fresh thesis about the Fed, long enough", model(A_READING, n2), opts)
  check("cache: an unreadable entry is a miss, never a failure", n2.n, 3)
  const bigTtl = pipelineOptions({ EXTRACTION_CACHE_TTL_SECONDS: "99999999" }, { cache: store })
  check("cache: the lifetime is capped at a week", bigTtl.cache?.ttlSeconds, 7 * 24 * 3600)
}

console.log(ok ? "\nALL OK" : "\nFAILURES")
process.exit(ok ? 0 : 1)
