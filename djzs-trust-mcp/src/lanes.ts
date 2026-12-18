/**
 * lanes.ts: DJZS-LANES-v0.1. Two vendors read the thesis; the engine acts only on what both read the same way.
 *
 * THE RULE. Lane A is the existing extraction (Claude, N=3 consensus). Lane B is the same extraction prompt on
 * an open-weight model behind any OpenAI-compatible API (Cerebras, Venice), also N=3 consensus, using the same
 * consensus code. Each lane applies its own quote gates and its own sample unanimity. Then, fact by fact:
 *   - both lanes report the same state        -> that state (lane A's value; source lists are joined)
 *   - the lanes report different states       -> UNKNOWN, and `lane:<field>` joins the disagreements
 *   - the lanes disagree on whether the text is a prediction-market thesis -> refused, in_scope:false
 * The engine then runs once, unchanged, on the merged facts. It cannot PASS on a fact one vendor disputes: it
 * WAITs, or it FAILs on a fault both lanes found. Quotes are not compared across vendors; each lane's own
 * evidence gate holds within that lane.
 *
 * FAIL CLOSED. In enforce mode an outage of either lane (an error, a timeout, or a lane whose every sample was
 * unreadable) throws. Every paid route already turns a thrown audit into a refusal with no charge: the HTTP
 * route answers 503 audit_unavailable with charged:false, the MCP tool returns an error before settlement, and
 * /try releases the caller's slot. No verdict is given and nothing is charged.
 *
 * MODES (EXTRACTION_LANES):
 *   off      default. No second lane, no new key, no new host; every response is byte-identical to before.
 *   shadow   lane B runs beside lane A and is logged (agreement, splits, errors); the response is lane A's alone.
 *   enforce  the merged reading decides, and the response carries a `lanes` block saying so.
 * Before enforce: the Q2 bar must hold on lane B alone and on the merged lanes (harness/q2-lanes.ts), and the
 * agreement rate is published. See docs/concepts/extraction-lanes.md.
 */
import {
  extractAuditInputConsensus,
  type ConsensusExtractionResult,
  type ExtractionContext,
  type ModelFn,
} from "../../server/engine-v2/extraction-layer"
import { UNKNOWN } from "../../server/engine-v2/audit-input-schema"
import { sha256Hex } from "../../server/engine-v2/hash"
import { cacheable, cacheTtlFromEnv, extractionCacheKey, readCache, workerCache, writeCache, type CacheOptions } from "./extraction-cache"

export const LANES_CONTRACT = "DJZS-LANES-v0.1" as const
export type LaneMode = "off" | "shadow" | "enforce"
const DEFAULT_TIMEOUT_MS = 25_000
const SECOND_LANE_MAX_TOKENS = 2048

export interface SecondLane {
  /** "<host>/<model>", for logs and the lanes block. Never the key. */
  label: string
  model: ModelFn
}

/** What the response carries in enforce mode. */
export interface LanesBlock {
  contract: typeof LANES_CONTRACT
  mode: "enforce"
  second: string
  /** Tri-state facts compared. */
  fields: number
  /** Facts both lanes read the same way. */
  agreed: number
  /** Facts the lanes split on; each became unknown. */
  split: string[]
  scope: "agreed" | "split"
}

/** One structured log line per two-lane audit. No intent text: its sha256 only. */
export interface LaneTelemetry {
  event: "djzs.lanes"
  contract: typeof LANES_CONTRACT
  mode: "shadow" | "enforce"
  context: "pm" | "perp"
  intent_sha256: string
  second: string
  fields: number
  agreed: number
  split: string[]
  scope_split: boolean
  a_disagreements: string[]
  b_disagreements: string[]
  b_error: string | null
  a_ms: number
  b_ms: number
}

export interface LaneOptions {
  mode: "shadow" | "enforce"
  /** null = mode set but the lane is not configured. Shadow then runs as off; enforce refuses every audit. */
  second: SecondLane | null
  timeoutMs?: number
  onTelemetry?: (t: LaneTelemetry) => void
}

/** Options every pipeline accepts. {} (the default) is the pipeline exactly as it was. */
export interface PipelineOptions {
  lanes?: LaneOptions
  cache?: CacheOptions
}

/** The consensus result, plus what the two-lane merge adds. */
export type LaneExtraction = ConsensusExtractionResult & { lanes?: LanesBlock; scopeSplit?: boolean }

// ── lane B: any OpenAI-compatible chat-completions API ─────────────────────────

export interface OpenAICompatConfig {
  /** Base URL including the version path, e.g. https://api.cerebras.ai/v1 or https://api.venice.ai/api/v1 */
  url: string
  apiKey: string
  model: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/**
 * Same request shape as lane A (one user message, temperature 0). Errors are fixed strings: a provider body can
 * echo request detail, so it is never read into an error.
 */
export function buildOpenAICompatModelFn(cfg: OpenAICompatConfig): ModelFn {
  const endpoint = `${cfg.url.replace(/\/+$/, "")}/chat/completions`
  const doFetch = cfg.fetchImpl ?? fetch
  return async (prompt: string): Promise<string> => {
    let res: Response
    try {
      res = await doFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: SECOND_LANE_MAX_TOKENS,
          temperature: 0,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      })
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
      throw new Error(`SECOND_LANE_UNAVAILABLE: ${timedOut ? "timeout" : "network"}`)
    }
    if (!res.ok) throw new Error(`SECOND_LANE_UNAVAILABLE: http_${res.status}`)
    let data: unknown
    try {
      data = await res.json()
    } catch {
      throw new Error("SECOND_LANE_UNAVAILABLE: unreadable_body")
    }
    const content = (data as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content
    return typeof content === "string" ? content : ""
  }
}

// ── configuration ──────────────────────────────────────────────────────────────

export interface LanesEnv {
  /** off (default) | shadow | enforce. Plain var. */
  EXTRACTION_LANES?: string
  /** OpenAI-compatible base URL. Plain var. */
  SECOND_LANE_URL?: string
  /** Model id at that provider. Plain var. */
  SECOND_LANE_MODEL?: string
  /** SECRET. */
  SECOND_LANE_API_KEY?: string
  /** Per-call timeout for lane B, ms. Plain var. Default 25000. */
  SECOND_LANE_TIMEOUT_MS?: string
  /** Extraction cache lifetime, seconds. Plain var. Unset or 0 = no cache. */
  EXTRACTION_CACHE_TTL_SECONDS?: string
}

export function laneMode(v: string | undefined): LaneMode {
  const m = (v ?? "").trim().toLowerCase()
  if (m === "shadow" || m === "enforce") return m
  if (m !== "" && m !== "off") console.warn(JSON.stringify({ event: "djzs.lanes.config", problem: "unknown EXTRACTION_LANES value; running off" }))
  return "off"
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return "invalid-url"
  }
}

/**
 * The pipeline options a request runs with. Everything unset returns {}: the pipelines are then exactly what
 * they were before this file existed. `deps` lets tests inject fetch, a cache and a log.
 */
export function pipelineOptions(
  env: LanesEnv,
  deps: { fetchImpl?: typeof fetch; cache?: CacheOptions["store"] | null; log?: (t: LaneTelemetry) => void } = {},
): PipelineOptions {
  const opts: PipelineOptions = {}
  const mode = laneMode(env.EXTRACTION_LANES)
  if (mode !== "off") {
    const url = (env.SECOND_LANE_URL ?? "").trim()
    const model = (env.SECOND_LANE_MODEL ?? "").trim()
    const key = (env.SECOND_LANE_API_KEY ?? "").trim()
    const t = Number((env.SECOND_LANE_TIMEOUT_MS ?? "").trim())
    const timeoutMs = Number.isFinite(t) && t >= 1000 ? Math.min(t, 60_000) : DEFAULT_TIMEOUT_MS
    const configured = /^https:\/\//.test(url) && model !== "" && key !== ""
    const second: SecondLane | null = configured
      ? { label: `${hostOf(url)}/${model}`, model: buildOpenAICompatModelFn({ url, apiKey: key, model, timeoutMs, fetchImpl: deps.fetchImpl }) }
      : null
    if (!configured) console.warn(JSON.stringify({ event: "djzs.lanes.config", problem: `EXTRACTION_LANES=${mode} but the second lane is not configured`, effect: mode === "enforce" ? "every audit refused, uncharged" : "shadow skipped" }))
    // shadow with no lane is off; enforce with no lane refuses (fail closed, loudly)
    if (second || mode === "enforce") {
      opts.lanes = { mode, second, timeoutMs, onTelemetry: deps.log ?? ((x) => console.log(JSON.stringify(x))) }
    }
  }
  const ttl = cacheTtlFromEnv(env.EXTRACTION_CACHE_TTL_SECONDS)
  if (ttl > 0) {
    const store = deps.cache === undefined ? workerCache() : deps.cache
    if (store) opts.cache = { store, ttlSeconds: ttl }
  }
  return opts
}

// ── the merge (pure) ───────────────────────────────────────────────────────────

type Tri = { state: "present" | "absent" | "unknown"; value?: unknown }

function isTri(v: unknown): v is Tri {
  return !!v && typeof v === "object" && "state" in (v as object) &&
    ["present", "absent", "unknown"].includes((v as { state: unknown }).state as string)
}

/** Union, case-insensitive, first spelling kept: the rule the consensus merge uses for data_sources within a lane. */
function unionCi(a: unknown, b: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const arr of [a, b]) {
    for (const item of Array.isArray(arr) ? arr : []) {
      const k = String(item).toLowerCase()
      if (!seen.has(k)) {
        seen.add(k)
        out.push(item as string)
      }
    }
  }
  return out
}

/** The within-lane oracle_source rule (distinct values joined with " | "), applied across lanes. */
function joinOracle(a: unknown, b: unknown): string {
  const parts: string[] = []
  for (const v of [a, b]) {
    for (const p of String(v ?? "").split(" | ")) {
      if (p !== "" && !parts.includes(p)) parts.push(p)
    }
  }
  return parts.join(" | ")
}

export interface MergeOutcome {
  merged: LaneExtraction
  fields: number
  agreed: number
  split: string[]
  scopeSplit: boolean
}

/**
 * Two consensus readings -> one. Facts the lanes report the same way keep that state; facts they split on become
 * UNKNOWN. When the lanes agree on every fact, the merged facts are lane A's (source lists joined, which is a
 * no-op when they are equal), so the engine gives the verdict lane A alone gives.
 */
export function mergeLanes(a: ConsensusExtractionResult, b: ConsensusExtractionResult): MergeOutcome {
  const ai = a.input as unknown as Record<string, unknown>
  const bi = b.input as unknown as Record<string, unknown>
  const merged = { ...ai } as Record<string, unknown>
  const keys = [...Object.keys(ai), ...Object.keys(bi).filter((k) => !(k in ai))].filter((k) => isTri(ai[k]) || isTri(bi[k]))
  const split: string[] = []
  for (const k of keys) {
    const fa: Tri = isTri(ai[k]) ? (ai[k] as Tri) : UNKNOWN
    const fb: Tri = isTri(bi[k]) ? (bi[k] as Tri) : UNKNOWN
    if (fa.state !== fb.state) {
      split.push(k)
      merged[k] = UNKNOWN
      continue
    }
    if (fa.state !== "present") {
      merged[k] = fa
      continue
    }
    if (k === "data_sources") merged[k] = { state: "present", value: unionCi(fa.value, fb.value) }
    else if (k === "oracle_source") merged[k] = { state: "present", value: joinOracle(fa.value, fb.value) }
    else merged[k] = fa
  }
  const aPm = ai.audit_context === "prediction_market"
  const bPm = bi.audit_context === "prediction_market"
  const scopeSplit = aPm !== bPm
  if (scopeSplit) delete merged.audit_context
  return {
    merged: {
      input: merged as unknown as ConsensusExtractionResult["input"],
      raw: a.raw,
      failsafe: a.failsafe,
      disagreements: [...a.disagreements, ...split.map((f) => `lane:${f}`)],
      ...(scopeSplit ? { scopeSplit: true } : {}),
    },
    fields: keys.length,
    agreed: keys.length - split.length,
    split,
    scopeSplit,
  }
}

// ── the extraction every pipeline calls ────────────────────────────────────────

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("SECOND_LANE_UNAVAILABLE: timeout")), ms)
  })
  return Promise.race([p, t]).finally(() => clearTimeout(timer))
}

/** A fixed reason for a log line: the code part of a known lane error, else the error's class. */
function errorCode(e: unknown): string {
  const m = e instanceof Error ? e.message : ""
  const hit = /^SECOND_LANE_UNAVAILABLE: ([a-z_0-9]+)/.exec(m)
  return hit ? hit[1] : e instanceof Error ? e.name : "unknown"
}

function emit(opts: LaneOptions, t: LaneTelemetry): void {
  try {
    opts.onTelemetry?.(t)
  } catch {
    // a log that fails is never an audit that fails
  }
}

/**
 * The extraction step of verify_pm_trade and verify_perp_trade. With opts = {} it is exactly
 * extractAuditInputConsensus(text, modelFn, 3, context), the call both pipelines made before.
 */
export async function extractConsensus(
  text: string,
  modelFn: ModelFn,
  context: ExtractionContext | undefined,
  opts: PipelineOptions = {},
): Promise<LaneExtraction> {
  const lanes = opts.lanes
  const ctx: "pm" | "perp" = context === "perp" ? "perp" : "pm"
  // shadow does not change the reading, so it shares lane A's cache entries; enforce never does
  const laneTag = lanes?.mode === "enforce" ? `enforce:${lanes.second?.label ?? "unconfigured"}` : "single"
  const key = opts.cache ? extractionCacheKey(text, ctx, laneTag) : null
  if (opts.cache && key) {
    const hit = await readCache<LaneExtraction>(opts.cache, key)
    if (hit) return hit
  }

  let out: LaneExtraction
  if (!lanes) {
    out = await extractAuditInputConsensus(text, modelFn, 3, context)
  } else if (!lanes.second) {
    if (lanes.mode === "enforce") throw new Error("SECOND_LANE_UNAVAILABLE: not_configured")
    out = await extractAuditInputConsensus(text, modelFn, 3, context)
  } else {
    out = await twoLanes(text, modelFn, context, ctx, lanes, lanes.second)
  }

  if (opts.cache && key && cacheable(out)) await writeCache(opts.cache, key, out)
  return out
}

async function twoLanes(
  text: string,
  modelFn: ModelFn,
  context: ExtractionContext | undefined,
  ctx: "pm" | "perp",
  lanes: LaneOptions,
  second: SecondLane,
): Promise<LaneExtraction> {
  const timeoutMs = lanes.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const t0 = Date.now()
  let aMs = 0
  let bMs = 0
  const aP = extractAuditInputConsensus(text, modelFn, 3, context).finally(() => { aMs = Date.now() - t0 })
  const bP = withTimeout(extractAuditInputConsensus(text, second.model, 3, context), timeoutMs).finally(() => { bMs = Date.now() - t0 })
  const base = {
    event: "djzs.lanes" as const,
    contract: LANES_CONTRACT,
    mode: lanes.mode,
    context: ctx,
    intent_sha256: sha256Hex(text),
    second: second.label,
  }

  if (lanes.mode === "shadow") {
    const bSettled = bP.then((b) => ({ b, e: null as unknown }), (e: unknown) => ({ b: null, e }))
    const a = await aP // lane A's failure is the audit's failure, as before
    const { b, e } = await bSettled
    if (b && !b.failsafe) {
      const m = mergeLanes(a, b)
      emit(lanes, { ...base, fields: m.fields, agreed: m.agreed, split: m.split, scope_split: m.scopeSplit, a_disagreements: a.disagreements, b_disagreements: b.disagreements, b_error: null, a_ms: aMs, b_ms: bMs })
    } else {
      emit(lanes, { ...base, fields: 0, agreed: 0, split: [], scope_split: false, a_disagreements: a.disagreements, b_disagreements: b?.disagreements ?? [], b_error: b ? "failsafe" : errorCode(e), a_ms: aMs, b_ms: bMs })
    }
    return a // the response is lane A's alone
  }

  // enforce: both lanes must read, or there is no verdict and no charge
  bP.catch(() => {}) // if lane A throws first, lane B's later rejection is not unhandled
  const a = await aP
  let b: ConsensusExtractionResult
  try {
    b = await bP
  } catch (e) {
    emit(lanes, { ...base, fields: 0, agreed: 0, split: [], scope_split: false, a_disagreements: a.disagreements, b_disagreements: [], b_error: errorCode(e), a_ms: aMs, b_ms: bMs })
    throw new Error(`SECOND_LANE_UNAVAILABLE: ${errorCode(e)}`)
  }
  if (b.failsafe) {
    emit(lanes, { ...base, fields: 0, agreed: 0, split: [], scope_split: false, a_disagreements: a.disagreements, b_disagreements: b.disagreements, b_error: "failsafe", a_ms: aMs, b_ms: bMs })
    throw new Error("SECOND_LANE_UNAVAILABLE: failsafe")
  }
  const m = mergeLanes(a, b)
  emit(lanes, { ...base, fields: m.fields, agreed: m.agreed, split: m.split, scope_split: m.scopeSplit, a_disagreements: a.disagreements, b_disagreements: b.disagreements, b_error: null, a_ms: aMs, b_ms: bMs })
  return {
    ...m.merged,
    lanes: {
      contract: LANES_CONTRACT,
      mode: "enforce",
      second: second.label,
      fields: m.fields,
      agreed: m.agreed,
      split: m.split,
      scope: m.scopeSplit ? "split" : "agreed",
    },
  }
}

/** The refusal both pipelines return when the lanes disagree on scope. */
export const SCOPE_SPLIT_REASON =
  "The two extraction lanes disagreed on whether this is a prediction-market thesis, so it was not audited."
