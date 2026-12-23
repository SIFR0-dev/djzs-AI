/**
 * try-route.ts - the FREE, wallet-capped preview of the paid audit.
 *
 *   GET  /try/quota?address=0x...   what this wallet has left today, and the text it must sign
 *   POST /try/verdict               { kind, intent, address, day, signature } -> verdict, no receipt
 *
 * Ruling 2026-09-27 ("sell the receipt"): the verdict is free and capped per wallet; the
 * 2.00 USDC buys the attested EAS receipt on any outcome. This route is the free half. It runs
 * THE SAME pipeline the paid routes run (runVerifyPmTrade / runVerifyPerpTrade, one extraction,
 * TypeScript decides) and returns the same verdict fields, then stops: nothing is attested,
 * nothing is anchored, no PAYMENT-RESPONSE. The response carries the offer for the paid route.
 *
 * WHY A SIGNATURE. The cap is per wallet, and a wallet is only a cap if the caller proves control
 * of it. The caller signs an EIP-191 message naming the address, the UTC day and the intent's
 * sha256; the Worker recovers the signer (EOAs offline, smart wallets through ERC-6492 on Base).
 * Binding the intent hash means a captured signature can only replay the same intent. No funds
 * move, no approval is granted: the text says so, and a wallet shows the text.
 *
 * WHY A GLOBAL CAP TOO. Wallets are free to mint, so the per-wallet cap alone bounds nothing.
 * TRY_GLOBAL_DAILY_LIMIT bounds the day's total free extractions; past it the route answers 429
 * and the paid route keeps working. Set the var lower or higher without a code change.
 *
 * QUOTA STORE. D1 (the TELEMETRY binding, table try_verdict + try_day, schema/gate-telemetry.sql).
 * The table is created if absent, so a deploy needs no migration step. Without the binding the
 * route fails CLOSED (503): an uncapped free route would be an open tap on the extraction budget.
 * No IP address is stored, per the schema's privacy note; the wallet address is the quota key
 * the caller signs for.
 *
 * ORDER OF EVENTS. Validate, verify the signature, reserve a slot (wallet, then global), run the
 * pipeline. A pipeline failure releases the slot; a scope refusal keeps it (the extraction ran).
 *
 * WHICH SENTENCE (2026-11-21). A WAIT also carries `unsettled`: per unsettled field, whether the three
 * readings disagreed, all flagged it with different quotes, or found nothing, and the caller's own
 * sentences they pointed at (unsettled.ts). Computed after the verdict from the readings the pipeline
 * already returned: no extra model call, nothing added to the verdict, its hash or the paid routes.
 *
 * WHAT WAS READ (2026-12-23). Every verdict, PASS included, carries `fields_read` and `rules` (explain.ts) and the
 * `extraction_model`. Same terms as `unsettled`: after the verdict, unscored, not on the paid routes.
 *
 * TRADE MATH (2026-12-23). A perp caller may send `bracket`; the answer then carries `trade_math` (trade-math.ts):
 * level order, break-even, liquidation distance, entry against the live mark. Unscored, and outside the intent, so
 * intent_sha256, the signature, the extraction, the verdict and verdict_hash do not change.
 */
import { createPublicClient, http, getAddress, isAddress, verifyMessage as verifyMessageOffline, type Hex } from "viem"
import { base } from "viem/chains"
import type { ModelFn } from "../../server/engine-v2/extraction-layer"
import { buildAnthropicModelFn, runVerifyPmTradeDetailed, type VerifyPmTradeResult } from "./verify-pm-trade"
import { runVerifyPerpTradeDetailed } from "./verify-perp-trade"
import { pipelineOptions, type LanesEnv } from "./lanes"
import { startSourceCheck, type SourcesBlock } from "./source-check"
import { startSettlementCheck, type SettlementBlock } from "./settlement-check"
import { venueOfUrl, type Getter } from "./try-market-lookup"
import { TRY_BRACKET_INPUT, readPerpVenue, tradeMath, type PerpVenueFacts, type TradeMath, type TryBracket } from "./trade-math"
import { explainUnsettled, type UnsettledField } from "./unsettled"
import { explainVerdict } from "./explain"
import { EXTRACTION_MODEL } from "./extraction-model"
import type { AuditInput } from "../../server/engine-v2/audit-input-schema"
import { intentSha256, renderIntentText } from "./engine-adapter"
import { intentHash, toDJZSIntent, type PmIntentLike, type PerpIntentLike } from "./djzs-intent"
import { PERP_RESOURCE, PM_RESOURCE, PRICE_USD, NETWORK, TERMS_URL } from "./http-x402-bazaar.v2"
import { logFault } from "./safe-error"
import { PM_TAXONOMY } from "../../shared/pm-taxonomy"
import { LOGIC_FAILURE_TAXONOMY } from "../../shared/audit-schema"

export const TRY_DAILY_LIMIT = 5
/**
 * Wallet-free path (2026-10-24). A browser that has no wallet still gets a verdict: it mints a
 * random 32-hex id, keeps it in localStorage and sends it as `anon`. The quota row key is
 * `anon:<id>`, sharing the try_verdict table. No signature, no funds, nothing attested. A caller
 * can mint fresh ids, so the per-id cap is a courtesy and the GLOBAL daily cap is the real bound.
 */
export const TRY_ANON_DAILY_LIMIT = 3
export const TRY_ANON_ID_RE = /^[0-9a-f]{32}$/
export const TRY_GLOBAL_DAILY_LIMIT_DEFAULT = 200
/**
 * The MCP door (2026-11-24). The free `check_thesis` tool runs this same route from inside the Worker. An MCP
 * caller has no wallet and no browser id, so every MCP free check draws on ONE shared row, `mcp:free`, capped
 * here, and on the global cap like every other free verdict. The shared cap keeps the MCP door from spending
 * the whole day's free budget: the page's visitors keep the rest.
 */
export const TRY_MCP_QUOTA_KEY = "mcp:free"
export const TRY_MCP_DAILY_LIMIT_DEFAULT = 60
export function mcpDailyLimit(env: { TRY_MCP_DAILY_LIMIT?: string }): number {
  const n = Number(env.TRY_MCP_DAILY_LIMIT)
  return env.TRY_MCP_DAILY_LIMIT !== undefined && Number.isInteger(n) && n >= 0 ? n : TRY_MCP_DAILY_LIMIT_DEFAULT
}
/** Upper bound on the intent's JSON, so a free call cannot buy an arbitrarily long extraction. */
export const TRY_MAX_INTENT_BYTES = 4096
/** The longest market_url accepted. A venue link is far shorter; a longer one is not a link this route reads. */
export const TRY_MAX_MARKET_URL = 400
export const TRY_KINDS = ["pm", "perp"] as const
export type TryKind = (typeof TRY_KINDS)[number]

/** The exact text the wallet signs. Braces are filled by the client from GET /try/quota. */
export const TRY_MESSAGE_FORMAT =
  "djzs.ai try verdict\naddress: {address}\nday: {day}\nintent_sha256: {intent_sha256}\n\n" +
  `Free audit, ${TRY_DAILY_LIMIT} per wallet per UTC day. No funds move. Nothing is attested.`

export function tryMessage(address: string, day: string, intentSha: string): string {
  return TRY_MESSAGE_FORMAT.replace("{address}", address).replace("{day}", day).replace("{intent_sha256}", intentSha)
}

/** UTC calendar day, the quota bucket. */
export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}
export function nextUtcMidnight(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
  return d.toISOString()
}

/** The slice of D1 this route calls. Structural, like TelemetryDB in index.ts. */
export interface QuotaDB {
  prepare(query: string): {
    bind(...values: unknown[]): {
      run(): Promise<unknown>
      first<T = Record<string, unknown>>(): Promise<T | null>
    }
  }
}

export interface TryEnv extends LanesEnv {
  ANTHROPIC_API_KEY?: string
  BASE_RPC_URL?: string
  TELEMETRY?: QuotaDB
  /** Plain var. Total free verdicts per UTC day across all wallets. Default TRY_GLOBAL_DAILY_LIMIT_DEFAULT. */
  TRY_GLOBAL_DAILY_LIMIT?: string
  /** Plain var. Free verdicts per UTC day through the MCP check_thesis tool, all callers together. Default TRY_MCP_DAILY_LIMIT_DEFAULT. */
  TRY_MCP_DAILY_LIMIT?: string
  /** DJZS-SRC-v0.2. SECRET. Absent => cited sources report not_checked. The free verdict leads with the same check the paid one does. */
  FIRECRAWL_API_KEY?: string
  /** DJZS-SET-v0.2. Plain var; "off" switches venue reads off. Default on. */
  SETTLEMENT_CHECK?: string
}

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Access-Control-Max-Age": "86400",
}

function json(obj: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS, ...extra },
  })
}

// ── schema (idempotent; also in schema/gate-telemetry.sql for the operator) ─────────────────
const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS try_verdict (
     day      TEXT    NOT NULL,
     address  TEXT    NOT NULL,
     n        INTEGER NOT NULL DEFAULT 0,
     first_ts TEXT    NOT NULL,
     last_ts  TEXT    NOT NULL,
     PRIMARY KEY (day, address)
   )`,
  `CREATE TABLE IF NOT EXISTS try_day (
     day TEXT PRIMARY KEY,
     n   INTEGER NOT NULL DEFAULT 0
   )`,
]
/** One CREATE pass per D1 handle per isolate. Keyed on the binding object, never module-global state about a request. */
const schemaReady = new WeakMap<object, Promise<void>>()
function ensureSchema(db: QuotaDB): Promise<void> {
  let p = schemaReady.get(db)
  if (!p) {
    p = (async () => {
      for (const sql of SCHEMA_SQL) await db.prepare(sql).bind().run()
    })()
    p.catch(() => schemaReady.delete(db)) // a failed CREATE is retried on the next request
    schemaReady.set(db, p)
  }
  return p
}

async function walletUsed(db: QuotaDB, day: string, address: string): Promise<number> {
  const row = await db.prepare("SELECT n FROM try_verdict WHERE day = ? AND address = ?").bind(day, address).first<{ n: number }>()
  return row?.n ?? 0
}
async function globalUsed(db: QuotaDB, day: string): Promise<number> {
  const row = await db.prepare("SELECT n FROM try_day WHERE day = ?").bind(day).first<{ n: number }>()
  return row?.n ?? 0
}
/** Atomic reserve: increments only while under the limit; null means exhausted. */
async function reserveWallet(db: QuotaDB, day: string, address: string, limit: number, ts: string): Promise<number | null> {
  const row = await db
    .prepare(
      "INSERT INTO try_verdict (day, address, n, first_ts, last_ts) VALUES (?, ?, 1, ?, ?) " +
        "ON CONFLICT(day, address) DO UPDATE SET n = n + 1, last_ts = excluded.last_ts WHERE try_verdict.n < ? RETURNING n",
    )
    .bind(day, address, ts, ts, limit)
    .first<{ n: number }>()
  return row?.n ?? null
}
async function reserveGlobal(db: QuotaDB, day: string, limit: number): Promise<number | null> {
  const row = await db
    .prepare("INSERT INTO try_day (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1 WHERE try_day.n < ? RETURNING n")
    .bind(day, limit)
    .first<{ n: number }>()
  return row?.n ?? null
}
async function releaseWallet(db: QuotaDB, day: string, address: string): Promise<void> {
  await db.prepare("UPDATE try_verdict SET n = n - 1 WHERE day = ? AND address = ? AND n > 0").bind(day, address).run().catch(() => {})
}
async function releaseGlobal(db: QuotaDB, day: string): Promise<void> {
  await db.prepare("UPDATE try_day SET n = n - 1 WHERE day = ? AND n > 0").bind(day).run().catch(() => {})
}

function globalLimit(env: TryEnv): number {
  const n = Number(env.TRY_GLOBAL_DAILY_LIMIT)
  return Number.isInteger(n) && n >= 0 ? n : TRY_GLOBAL_DAILY_LIMIT_DEFAULT
}

/** EOA first (offline, no RPC), then ERC-6492/1271 through Base for smart wallets. */
async function signatureValid(env: TryEnv, address: Hex, message: string, signature: Hex): Promise<boolean> {
  try {
    if (await verifyMessageOffline({ address, message, signature })) return true
  } catch {
    /* not a plain ECDSA signature; fall through to the on-chain path */
  }
  try {
    const client = createPublicClient({ chain: base, transport: http(env.BASE_RPC_URL ?? "https://mainnet.base.org") })
    return await client.verifyMessage({ address, message, signature })
  } catch {
    return false
  }
}

/** Taxonomy lookup for plain-language flag details; unknown codes pass through bare. */
function describeCode(code: string): { name?: string; description?: string; severity?: string; weight?: number } {
  const pm = (PM_TAXONOMY as Record<string, { name: string; description: string; severity: string; weight: number }>)[code]
  if (pm) return { name: pm.name, description: pm.description, severity: pm.severity, weight: pm.weight }
  const lf = (LOGIC_FAILURE_TAXONOMY as Record<string, { name: string; description: string; severity: string; weight: number }>)[code]
  if (lf) return { name: lf.name, description: lf.description, severity: lf.severity, weight: lf.weight }
  return {}
}

function receiptOffer(kind: TryKind) {
  const spec = kind === "perp" ? PERP_RESOURCE : PM_RESOURCE
  return {
    price: `${PRICE_USD.toFixed(2)} USDC`,
    network: NETWORK,
    url: spec.url,
    ruleset: spec.rulesetVersion,
    what: "The same audit, run again on the same intent and attested on Base (EAS) with the payer as recipient. Verifiable by anyone at https://djzs.ai/verify.",
    how: "POST { intent } to url; answer the 402 with an x402 exact-EVM payment (USDC on Base). Out-of-scope intents are refused without charge.",
  }
}

export async function handleTryQuota(request: Request, env: TryEnv): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (request.method !== "GET") return json({ error: "method_not_allowed", allow: "GET, OPTIONS" }, 405)
  const url = new URL(request.url)
  const raw = url.searchParams.get("address") ?? ""
  const day = utcDay()
  const common = {
    day,
    resets_at: nextUtcMidnight(),
    limit: TRY_DAILY_LIMIT,
    message_format: TRY_MESSAGE_FORMAT,
    kinds: TRY_KINDS,
    receipt: { pm: receiptOffer("pm"), perp: receiptOffer("perp") },
    terms: TERMS_URL,
  }
  if (!env.TELEMETRY) return json({ ok: false, error: "quota_store_unavailable", ...common }, 503)
  await ensureSchema(env.TELEMETRY)
  const gUsed = await globalUsed(env.TELEMETRY, day)
  const gLimit = globalLimit(env)
  const anonRaw = url.searchParams.get("anon") ?? ""
  if (!raw && anonRaw) {
    if (!TRY_ANON_ID_RE.test(anonRaw)) return json({ ok: false, error: "bad_anon_id", ...common }, 400)
    const used = await walletUsed(env.TELEMETRY, day, `anon:${anonRaw}`)
    return json(
      { ok: true, anon: anonRaw, used, ...common, limit: TRY_ANON_DAILY_LIMIT, limit_wallet: TRY_DAILY_LIMIT, remaining: Math.max(0, TRY_ANON_DAILY_LIMIT - used), global_remaining: Math.max(0, gLimit - gUsed) },
      200,
    )
  }
  if (!raw) return json({ ok: true, ...common, global_remaining: Math.max(0, gLimit - gUsed) }, 200)
  if (!isAddress(raw)) return json({ ok: false, error: "bad_address", ...common }, 400)
  const address = getAddress(raw)
  const used = await walletUsed(env.TELEMETRY, day, address)
  return json(
    { ok: true, address, used, remaining: Math.max(0, TRY_DAILY_LIMIT - used), global_remaining: Math.max(0, gLimit - gUsed), ...common },
    200,
  )
}

type Runner = (text: string, model: ModelFn) => Promise<{ result: VerifyPmTradeResult; raw: string; input: AuditInput }>

/**
 * `internal.quotaKey` names the quota row and its cap directly, with no signature and no anon id. It exists for
 * callers INSIDE the Worker (the MCP check_thesis tool). The HTTP route never passes it, so nothing a client
 * sends can select it. `internal.marketGet` replaces the venue read behind `trade_math` (tests).
 */
export async function handleTryVerdict(request: Request, env: TryEnv, modelFn?: ModelFn, internal: { quotaKey?: { id: string; limit: number }; marketGet?: Getter } = {}): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (request.method !== "POST") return json({ error: "method_not_allowed", allow: "POST, OPTIONS" }, 405)

  // 1. body shape
  let body: Record<string, unknown>
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== "object") throw new Error("not an object")
    body = parsed as Record<string, unknown>
  } catch {
    return json({ ok: false, error: "invalid_json", schema: "POST { kind, intent, address, day, signature }" }, 400)
  }
  const kind = body.kind
  if (kind !== "pm" && kind !== "perp") return json({ ok: false, error: "bad_kind", allowed: TRY_KINDS }, 400)
  const sent = body.intent
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return json({ ok: false, error: "missing_intent", schema: "intent must be an object" }, 400)
  // market_url (2026-12-21): a venue link the caller names beside the thesis. It is written into the intent as
  // `market: <url>`, exactly what pasting the link into the thesis would give the engine. The venue's terms are NOT
  // added: M01 must keep measuring what the caller wrote. The settlement check finds the market from that line.
  // A wallet caller signs the intent AFTER this merge (intent_sha256 in the answer is over the merged intent).
  let intent = sent as Record<string, unknown>
  if (body.market_url !== undefined) {
    const mu = typeof body.market_url === "string" ? body.market_url.trim() : ""
    const venue = mu.length <= TRY_MAX_MARKET_URL ? venueOfUrl(mu) : null
    if (!venue) return json({ ok: false, error: "bad_market_url", detail: "market_url must be a kalshi.com, polymarket.com, polymarket.us or app.hyperliquid.xyz/trade/<COIN> link" }, 400)
    if ((venue === "hyperliquid") !== (kind === "perp")) return json({ ok: false, error: "market_kind_mismatch", detail: venue === "hyperliquid" ? "a Hyperliquid perp link goes with kind perp" : "a Kalshi or Polymarket link goes with kind pm" }, 400)
    if (intent.market !== undefined && intent.market !== mu) return json({ ok: false, error: "market_url_conflict", detail: "intent.market is set and differs from market_url; send one" }, 400)
    intent = { ...intent, market: mu }
  }
  if (JSON.stringify(intent).length > TRY_MAX_INTENT_BYTES) return json({ ok: false, error: "intent_too_large", max_bytes: TRY_MAX_INTENT_BYTES }, 413)
  // bracket (2026-12-23): numbers for trade_math only. Checked before any quota slot is taken; never merged into the intent.
  let bracket: TryBracket | null = null
  if (body.bracket !== undefined) {
    if (kind !== "perp") return json({ ok: false, error: "bad_bracket", detail: "bracket goes with kind perp" }, 400)
    const p = TRY_BRACKET_INPUT.safeParse(body.bracket)
    if (!p.success) {
      const known = Object.keys(TRY_BRACKET_INPUT.shape)
      const fields = [...new Set(p.error.issues.map((i) => String(i.path[0] ?? "")).filter((f) => known.includes(f)))]
      return json({ ok: false, error: "bad_bracket", detail: "bracket needs side (long or short), entry, stop and target as positive numbers, and takes no other keys than those in allowed", fields, allowed: known }, 400)
    }
    bracket = p.data
  }
  const day = utcDay()
  const sha = intentSha256(intent)
  // Two quota keys. A wallet signs (binding address, day, intent); a browser without one sends `anon`.
  let address: string
  let keyLimit: number
  if (internal.quotaKey) {
    address = internal.quotaKey.id
    keyLimit = internal.quotaKey.limit
    if (keyLimit <= 0) return json({ ok: false, error: "wallet_quota_exhausted", day, limit: 0, used: 0, remaining: 0, resets_at: nextUtcMidnight(), receipt: receiptOffer(kind), terms: TERMS_URL }, 429)
  } else if (typeof body.anon === "string" && body.address === undefined) {
    if (!TRY_ANON_ID_RE.test(body.anon)) return json({ ok: false, error: "bad_anon_id", detail: "anon must be 32 lowercase hex characters" }, 400)
    address = `anon:${body.anon}`
    keyLimit = TRY_ANON_DAILY_LIMIT
  } else {
    if (typeof body.address !== "string" || !isAddress(body.address)) return json({ ok: false, error: "bad_address" }, 400)
    address = getAddress(body.address)
    keyLimit = TRY_DAILY_LIMIT
    if (body.day !== day) return json({ ok: false, error: "day_mismatch", day, detail: "sign with the server's UTC day from GET /try/quota and retry" }, 400)
    const signature = body.signature
    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) return json({ ok: false, error: "bad_signature_format" }, 400)

    // 2. the signature binds address, day and this exact intent
    const message = tryMessage(address as Hex, day, sha)
    if (!(await signatureValid(env, address as Hex, message, signature as Hex))) {
      return json({ ok: false, error: "bad_signature", signed_text_expected: message }, 401)
    }
  }

  // 3. quota store: fail closed
  const db = env.TELEMETRY
  if (!db) return json({ ok: false, error: "quota_store_unavailable" }, 503)
  await ensureSchema(db)
  const model = modelFn ?? (env.ANTHROPIC_API_KEY ? buildAnthropicModelFn(env.ANTHROPIC_API_KEY) : undefined)
  if (!model) return json({ ok: false, error: "audit_unavailable", detail: "extraction not configured" }, 503)

  // Kill switch first. TRY_GLOBAL_DAILY_LIMIT="0" must refuse every free verdict: SQLite's upsert
  // INSERTS a new day row whatever the DO UPDATE's WHERE says, so reserveGlobal alone would let the
  // day's first call through at limit 0.
  const gLimit = globalLimit(env)
  if (gLimit <= 0) {
    return json({ ok: false, error: "free_tier_exhausted_today", day, resets_at: nextUtcMidnight(), receipt: receiptOffer(kind), terms: TERMS_URL }, 429)
  }
  const ts = new Date().toISOString()
  const used = await reserveWallet(db, day, address, keyLimit, ts)
  if (used === null) {
    return json(
      { ok: false, error: "wallet_quota_exhausted", day, limit: keyLimit, used: keyLimit, remaining: 0, resets_at: nextUtcMidnight(), receipt: receiptOffer(kind), terms: TERMS_URL },
      429,
    )
  }
  const g = await reserveGlobal(db, day, gLimit)
  if (g === null) {
    await releaseWallet(db, day, address)
    return json({ ok: false, error: "free_tier_exhausted_today", day, resets_at: nextUtcMidnight(), receipt: receiptOffer(kind), terms: TERMS_URL }, 429)
  }
  const quota = { day, limit: keyLimit, used, remaining: Math.max(0, keyLimit - used), resets_at: nextUtcMidnight() }

  // 4. the same pipeline the paid route runs, once
  // DJZS-LANES-v0.1: the free verdict runs the same lanes the paid one does. Unset: {} and nothing changes.
  const opts = pipelineOptions(env)
  const runner: Runner = kind === "perp" ? (t, m) => runVerifyPerpTradeDetailed(t, m, undefined, opts) : (t, m) => runVerifyPmTradeDetailed(t, m, opts)
  const text = renderIntentText(intent)
  // The same advisory checks the paid route runs, started beside extraction. Neither is scored, neither can fail the
  // verdict, and both lead the answer. The settlement check reads market rules, so it runs for prediction markets only.
  const sourcesP: Promise<SourcesBlock> = startSourceCheck(env, text)
  const settlementP: Promise<SettlementBlock> | null = kind === "pm" ? startSettlementCheck(env, text) : null
  const venueP: Promise<PerpVenueFacts | null> =
    bracket && typeof intent.market === "string" && venueOfUrl(intent.market) === "hyperliquid" ? readPerpVenue(intent.market, internal.marketGet) : Promise.resolve(null)
  let result: VerifyPmTradeResult
  let raw: string
  let input: AuditInput
  try {
    ;({ result, raw, input } = await runner(text, model))
  } catch (e) {
    await releaseGlobal(db, day)
    await releaseWallet(db, day, address)
    // The cause (an extraction provider's error body) goes to the log; a free, unauthenticated-by-payment route returns a code.
    logFault("try.audit", e)
    return json({ ok: false, error: "audit_unavailable", detail: "audit_unavailable", slot_released: true }, 503)
  }

  if (result.in_scope !== true) {
    return json(
      {
        ok: true,
        kind,
        verdict: "REFUSED_SCOPE",
        reason: typeof result.reason === "string" ? result.reason : "out_of_scope",
        note: kind === "pm" ? "This route audits prediction-market intents; the perp route audits trades." : "This route audits perp and spot trades; the pm route audits prediction-market intents.",
        intent_sha256: sha,
        quota,
        attested: false,
        terms: TERMS_URL,
      },
      200,
    )
  }
  const verdict = result.verdict
  if (verdict !== "PASS" && verdict !== "WAIT" && verdict !== "FAIL") {
    logFault("try.verdict", new Error(`unexpected verdict ${JSON.stringify(verdict)}`))
    return json({ ok: false, error: "engine_contract_violation", detail: "engine_error" }, 500)
  }
  const flagsRaw = Array.isArray(result.flags) ? (result.flags as Array<Record<string, unknown>>) : []
  const flags_detail = flagsRaw
    .filter((f) => f && typeof f.code === "string")
    .map((f) => ({ code: f.code as string, ...describeCode(f.code as string), ...(typeof f.evidence === "string" ? { evidence: f.evidence } : {}) }))
  const unknown = Array.isArray(result.unknown_fields) ? (result.unknown_fields as unknown[]).filter((u): u is string => typeof u === "string") : []
  const flags = [...flags_detail.map((f) => f.code), ...unknown.map((u) => `unknown:${u}`)]
  let intent_hash: string | null = null
  try {
    intent_hash = intentHash(toDJZSIntent(intent as PmIntentLike | PerpIntentLike, kind))
  } catch {
    intent_hash = null // the paid route computes the binding key; a shape it cannot map is reported as null here, not as a failure
  }
  const taxonomy = result.taxonomy && typeof result.taxonomy === "object" ? (result.taxonomy as Record<string, unknown>) : undefined
  // Which sentence a WAIT is about. Fail open: an error here drops the field and never the verdict.
  let unsettled: UnsettledField[] | undefined
  if (verdict === "WAIT") {
    try {
      const disagreements = Array.isArray(result.disagreements) ? (result.disagreements as unknown[]).filter((d): d is string => typeof d === "string") : []
      unsettled = await explainUnsettled({ text, raw, unknownFields: unknown, disagreements, context: kind === "perp" ? "perp" : undefined, keyPrefixes: Object.keys(intent) })
    } catch (e) {
      logFault("try.unsettled", e)
      unsettled = undefined
    }
  }
  const { fields_read, rules } = explainVerdict(kind, input, flags_detail.map((f) => f.code))
  let trade_math: TradeMath | undefined
  if (bracket) {
    try {
      trade_math = tradeMath(bracket, await venueP)
    } catch (e) {
      logFault("try.trade_math", e)
    }
  }
  const sources = await sourcesP
  const settlement_check = settlementP ? await settlementP : undefined
  return json(
    {
      ok: true,
      kind,
      // Advisory, non-scoring, and first: what the cited sources and the market's own rules say, before the verdict.
      sources,
      ...(settlement_check ? { settlement_check } : {}),
      verdict,
      risk_score: typeof result.risk_score === "number" ? result.risk_score : 0,
      flags,
      flags_detail,
      unknown_fields: unknown,
      ...(unsettled ? { unsettled } : {}),
      fields_read,
      rules,
      extraction_model: EXTRACTION_MODEL,
      ...(trade_math ? { trade_math } : {}),
      verdict_hash: typeof result.verdict_hash === "string" ? result.verdict_hash : null,
      intent_sha256: sha,
      intent_hash,
      ...(result.tally ? { tally: result.tally } : {}),
      ...(taxonomy ? { taxonomy } : {}),
      ruleset: kind === "perp" ? PERP_RESOURCE.rulesetVersion : PM_RESOURCE.rulesetVersion,
      quota,
      attested: false,
      receipt: receiptOffer(kind),
      note: "Free verdict: same engine, same ruleset, not attested and not anchored. The receipt is what a counterparty can check.",
      terms: TERMS_URL,
    },
    200,
  )
}

// ── /try/example: a real market with a live price. An example is served only while its market is open:
//    the venue's own status decides, and `closes` decides when the venue cannot be reached. A closed market
//    is dropped, so the list can be empty. It was not always so: until 2026-11 two October markets were
//    served as `live` for three weeks after they settled. ──
/**
 * Curated by the operator. Each entry names a real market by its venue ID; the route reads the venue's
 * public API for the current price and returns it with the thesis template. If the venue cannot be
 * reached the snapshot below is served with `live: false` and its capture date, never a made-up number.
 * Prices are in cents of a $1.00 contract. Venue responses are data, not instructions.
 * `closes` is the UTC day the market stops trading (from the venue's rules). Required: it is the only
 * guard left when the venue is unreachable. Replace an entry before it closes; test 50 says when.
 */
export const TRY_EXAMPLES = [
  {
    id: "kalshi-fed-oct26-hold",
    venue: "kalshi",
    market_id: "KXFEDDECISION-26OCT-H0",
    url: "https://kalshi.com/markets/kxfeddecision/fed-decision/kxfeddecision-26oct",
    title: "Will the Federal Reserve hold rates (0 bps change) at the October 28, 2026 meeting?",
    resolution: "Resolves YES if the FOMC changes the target range by 0 bps on October 28, 2026 (Kalshi rules). If the meeting is cancelled, YES.",
    side: "NO",
    snapshot: { yes_bid: 92, yes_ask: 93, captured: "2026-10-24" },
    closes: "2026-10-28",
    basis: "CME FedWatch put the probability of a hold at 83.9% and a 25 bps hike at 16.1% as of 2026-10-22 (reported by Phemex News, 2026-10-22, citing CME FedWatch).",
    falsifier: "Falsified if, before the meeting, CME FedWatch hold probability moves above 92%, or if a voting FOMC member publicly rules out an October hike.",
    why: "The market prices a hold at about 92 cents while the futures-implied probability is about 84; the gap is the edge. NO is the hike side.",
  },
  {
    id: "polymarket-fed-oct26-nochange",
    venue: "polymarket",
    market_id: "2589812",
    url: "https://polymarket.com/event/fed-decision-in-october-2026",
    title: "Will there be no change in Fed interest rates after the October 2026 meeting?",
    resolution: "Resolves on the change to the upper bound of the fed funds target range after the October 27-28, 2026 FOMC meeting, per the FOMC statement on federalreserve.gov.",
    side: "NO",
    snapshot: { yes_bid: 91, yes_ask: 92, captured: "2026-10-24" },
    closes: "2026-10-28",
    basis: "CME FedWatch put the probability of a hold at 83.9% and a 25 bps hike at 16.1% as of 2026-10-22 (reported by Phemex News, 2026-10-22, citing CME FedWatch).",
    falsifier: "Falsified if, before the meeting, CME FedWatch hold probability moves above 92%, or if a voting FOMC member publicly rules out an October hike.",
    why: "The market prices no change at about 91-92 cents while the futures-implied probability is about 84; the gap is the edge. NO is the hike side.",
  },
] as const

type TryExample = (typeof TRY_EXAMPLES)[number]

/** Kalshi market states in which the contract no longer trades. Anything else is treated as open. */
const KALSHI_CLOSED = new Set(["closed", "settled", "determined", "finalized"])

/** Pure. Does the venue's own market object say the market is still trading at `now`? */
export function venueSaysOpen(venue: "kalshi" | "polymarket", m: Record<string, unknown>, now: Date): boolean {
  if (venue === "kalshi") {
    if (typeof m.status === "string" && KALSHI_CLOSED.has(m.status.toLowerCase())) return false
    const t = typeof m.close_time === "string" ? Date.parse(m.close_time) : NaN
    return !(Number.isFinite(t) && t <= now.getTime())
  }
  if (m.closed === true || m.active === false) return false
  const t = typeof m.endDate === "string" ? Date.parse(m.endDate) : NaN
  return !(Number.isFinite(t) && t <= now.getTime())
}

/** Pure. The curated `closes` day has not passed (the market trades through that UTC day). */
export function exampleNotExpired(ex: { closes: string }, now: Date): boolean {
  return now.toISOString().slice(0, 10) <= ex.closes
}

type Live = { yes_bid: number; yes_ask: number; open: boolean }

async function livePrice(ex: TryExample, now: Date): Promise<Live | null> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), 2500)
  try {
    if (ex.venue === "kalshi") {
      const r = await fetch(`https://api.elections.kalshi.com/trade-api/v2/markets/${ex.market_id}`, { signal: ctl.signal, headers: { accept: "application/json" } })
      if (!r.ok) return null
      const j = (await r.json()) as { market?: { yes_bid?: number; yes_ask?: number; yes_bid_dollars?: string; yes_ask_dollars?: string } & Record<string, unknown> }
      const m = j.market
      if (!m) return null
      const bid = typeof m.yes_bid === "number" ? m.yes_bid : m.yes_bid_dollars ? Math.round(Number(m.yes_bid_dollars) * 100) : NaN
      const ask = typeof m.yes_ask === "number" ? m.yes_ask : m.yes_ask_dollars ? Math.round(Number(m.yes_ask_dollars) * 100) : NaN
      return Number.isFinite(bid) && Number.isFinite(ask) ? { yes_bid: bid, yes_ask: ask, open: venueSaysOpen("kalshi", m, now) } : null
    }
    const r = await fetch(`https://gamma-api.polymarket.com/markets/${ex.market_id}`, { signal: ctl.signal, headers: { accept: "application/json" } })
    if (!r.ok) return null
    const j = (await r.json()) as { bestBid?: number | string; bestAsk?: number | string; outcomePrices?: string } & Record<string, unknown>
    let bid = Number(j.bestBid), ask = Number(j.bestAsk)
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) {
      try {
        const p = JSON.parse(j.outcomePrices ?? "[]") as string[]
        bid = ask = Number(p[0])
      } catch { return null }
    }
    return Number.isFinite(bid) && Number.isFinite(ask) ? { yes_bid: Math.round(bid * 100), yes_ask: Math.round(ask * 100), open: venueSaysOpen("polymarket", j, now) } : null
  } catch {
    return null
  } finally {
    clearTimeout(t)
  }
}

/** The thesis text the page prefills, built from the example and the price actually quoted. */
export function renderExampleThesis(ex: TryExample, px: { yes_bid: number; yes_ask: number }): string {
  const noAsk = 100 - px.yes_bid
  return [
    `Market: ${ex.title} (${ex.venue} ${ex.market_id}).`,
    `Resolution: ${ex.resolution}`,
    `Side: ${ex.side}. The ask on NO is ${noAsk}c (YES bid ${px.yes_bid}c, YES ask ${px.yes_ask}c).`,
    `Sourced probability: ${ex.basis}`,
    `Falsification: ${ex.falsifier}`,
    `Why the edge exists: ${ex.why}`,
  ].join("\n")
}

export async function handleTryExample(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (request.method !== "GET") return json({ error: "method_not_allowed", allow: "GET, OPTIONS" }, 405)
  const url = new URL(request.url)
  const want = url.searchParams.get("id")
  const pick = TRY_EXAMPLES.filter((e) => !want || e.id === want)
  if (pick.length === 0) return json({ ok: false, error: "unknown_example", ids: TRY_EXAMPLES.map((e) => e.id) }, 404)
  const now = new Date()
  const rows = await Promise.all(
    pick.map(async (ex) => {
      // The curated close day is checked first: a market past it is never served, whatever the venue says.
      if (!exampleNotExpired(ex, now)) return null
      const live = await livePrice(ex, now)
      if (live && !live.open) return null
      const px = live ? { yes_bid: live.yes_bid, yes_ask: live.yes_ask } : { yes_bid: ex.snapshot.yes_bid, yes_ask: ex.snapshot.yes_ask }
      return {
        id: ex.id,
        venue: ex.venue,
        market_id: ex.market_id,
        url: ex.url,
        title: ex.title,
        side: ex.side,
        closes: ex.closes,
        price: { ...px, live: live !== null, as_of: live ? now.toISOString() : ex.snapshot.captured },
        thesis: renderExampleThesis(ex, px),
      }
    }),
  )
  const out = rows.filter((r): r is NonNullable<typeof r> => r !== null)
  // An empty list is a true answer, not an error: no curated market is open right now.
  return json({ ok: true, examples: out }, 200, { "cache-control": "public, max-age=60" })
}
