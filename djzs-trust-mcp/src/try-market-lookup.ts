/**
 * try-market-lookup.ts - GET /try/market?id=<what the person typed in the market id box>
 *
 * WHY. The paid route binds a receipt to the market id the caller names. Nothing compared that id with the
 * thesis: on 2026-11-23 a Fed-decision id was accepted for an NVIDIA thesis. This route answers one question,
 * with no model: which market is this id, on which venue, and is it still open? The page shows the venue's
 * own title beside the box, so a wrong, misspelled or settled market is seen before any money moves.
 *
 * WHAT IT READS. The venue's public record for exactly the id given:
 *   Kalshi      a market ticker (KXFEDDECISION-26DEC-H0) or an event ticker (KXFEDDECISION-26DEC)
 *   Polymarket  a market slug or an event slug
 * A venue URL is accepted too; the id is taken from its path. The id's shape picks the venue to try first,
 * and the other is tried when the first has no such record.
 *
 * THE QUOTE (2026-11-24). For one open contract the answer also carries the venue's own numbers, in cents per
 * $1 of YES: best bid, best ask, last trade, and the price a week ago when the venue has one. The page uses them
 * to check a price the thesis states ("buying YES at 40 cents") and to show how far the market moved. These are
 * the venue's figures for the id the person typed, quoted with the time they were read. They are not a view.
 *
 * WHAT IT DOES NOT DO. It does not judge whether the thesis is about this market (the page compares words and
 * shows both, the person decides), it picks no side and recommends nothing, and it never touches extraction,
 * the verdict, verdict_hash or the attestation. A venue that cannot be reached is `reached: false`, never an
 * error; a quote or a week-ago price that cannot be read is simply absent.
 *
 * THE FRONT DOOR (2026-12-21). The home page now starts from a pasted link: Kalshi, Polymarket (polymarket.com or
 * polymarket.us) or a Hyperliquid perp (app.hyperliquid.xyz/trade/<COIN>). For that the answer also carries:
 *   rules_full  the venue's whole settlement text (capped), so the person reads the terms, not 240 characters;
 *   contracts   for an event link, the event's contracts, so the person picks the one they mean;
 *   perp        for a Hyperliquid link, mark, oracle, hourly funding, open interest, the day's move and max leverage.
 * None of it is written into the thesis. The page shows it labelled as the venue's, and the person writes their own
 * call, evidence and invalidation. That keeps M01 (does the thesis engage the market's terms?) measuring the person
 * and not the form; the settlement check (DJZS-SET) still compares what they wrote with the venue's rules.
 * polymarket.us links are read by slug from Polymarket's public gamma record (read_via says so). That only finds a
 * US market whose slug Polymarket also publishes there; one it does not have is found:false, never a guess.
 */
import { cleanText, firstSentences } from "./try-markets"

const KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
const POLYMARKET = "https://gamma-api.polymarket.com"
const HYPERLIQUID = "https://api.hyperliquid.xyz/info"
const TIMEOUT_MS = 6_000
export const RULES_FULL_MAX = 4_000
export const EVENT_CONTRACTS_MAX = 40
/** A quote goes stale fast: keep an answer one minute. */
export const TRY_MARKET_TTL_SECONDS = 60
const MAX_ID = 160

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "content-type",
}
function json(obj: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...CORS, ...extra } })
}

export type MarketState = "open" | "closed" | "settled"
export type Venue = "kalshi" | "polymarket" | "hyperliquid"
/** One contract inside an event, for the page's picker. The venue's own words and numbers, nothing chosen. */
export interface EventContract {
  /** The id that reads this one contract back through /try/market (Kalshi ticker, Polymarket market slug). */
  id: string
  /** What the contract pays on: Kalshi yes_sub_title, Polymarket groupItemTitle, else the contract's own question. */
  outcome: string
  title: string
  state: MarketState
  closes: string
  /** Cents per $1 of YES. null where the venue gives none or the contract is not plain YES/NO. */
  yes_bid: number | null
  yes_ask: number | null
  last: number | null
}
/** A Hyperliquid perp: the venue's own numbers, read at read_at. */
export interface PerpFacts {
  mark: number | null
  oracle: number | null
  /** Funding per hour, percent (Hyperliquid pays hourly). */
  funding_1h_pct: number | null
  /** Open interest in USD at the mark price. */
  open_interest_usd: number | null
  change_24h_pct: number | null
  volume_24h_usd: number | null
  max_leverage: number | null
  read_at: string
}
export interface MarketRecord {
  venue: Venue
  /** The venue's own id for the record that answered. */
  id: string
  /** market = one tradable contract; event = a group of them (the id names the question, not one outcome); perp = a Hyperliquid perpetual. */
  level: "market" | "event" | "perp"
  title: string
  /** The outcome this contract pays on, when the venue names one (Kalshi yes_sub_title, e.g. "Jensen Huang"). */
  outcome: string
  /** The venue's rule for this contract, first sentences only. */
  rule: string
  state: MarketState
  /** ISO day trading closes, when the venue gives one. */
  closes: string
  url: string
  /** The venue's own numbers for one open contract. Absent for an event, a shut market, or a market that is not YES/NO. */
  quote?: MarketQuote
  /**
   * The venue's full settlement text, capped at RULES_FULL_MAX: Kalshi rules_primary then rules_secondary; Polymarket's
   * whole description, which is where its later clarifications are appended. Shown to the person as the venue's words.
   * It never enters the thesis the engine reads (see "THE FRONT DOOR" above).
   */
  rules_full?: string
  /** For an event: its contracts, open ones first, capped at EVENT_CONTRACTS_MAX, so the page can ask which one. */
  contracts?: EventContract[]
  /** For a Hyperliquid perp. */
  perp?: PerpFacts
  /** Set when the link was on another host than the one the record was read from (a polymarket.us link). */
  read_via?: string
}
/** Cents per $1 of YES, one decimal. null where the venue gives none. */
export interface MarketQuote {
  yes_bid: number | null
  yes_ask: number | null
  last: number | null
  /** The YES price about seven days before read_at; null when the venue has no such point or it could not be read. */
  week_ago: number | null
  read_at: string
}
export interface MarketLookup {
  ok: true
  query: string
  /** false when no venue could be reached; `found` then says nothing. */
  reached: boolean
  found: boolean
  market: MarketRecord | null
}

/**
 * One fetch, JSON or null. `status` separates "no such record" (404 or an empty list) from "could not reach".
 * `post` sends a JSON body (Hyperliquid's info endpoint is POST only).
 */
export type Getter = (url: string, post?: unknown) => Promise<{ status: number; data: unknown } | null>
const httpGet: Getter = async (url, post) => {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const r = await fetch(url, post === undefined
      ? { headers: { accept: "application/json" }, signal: ctrl.signal }
      : { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(post), signal: ctrl.signal })
    let data: unknown = null
    try { data = await r.json() } catch { /* a body that is not JSON is no record */ }
    return { status: r.status, data }
  } catch { return null } finally { clearTimeout(timer) }
}

const KALSHI_ID = /^[A-Z0-9][A-Z0-9._-]{2,79}$/
const POLY_SLUG = /^[a-z0-9][a-z0-9-]{2,119}$/

/** A Hyperliquid perp name on the main dex ("BTC", "kPEPE"). Builder-deployed perps ("xyz:NAME") are not read here. */
const HL_COIN = /^[A-Za-z0-9]{1,12}$/
/** Hosts that serve Polymarket markets. polymarket.us is the US exchange; its links are read by slug (see the header). */
const POLY_HOSTS = new Set(["polymarket.com", "polymarket.us"])
const HL_HOSTS = new Set(["app.hyperliquid.xyz", "hyperliquid.xyz"])

export type Candidate = { venue: Venue; id: string; via?: string }

/** Pure. Is this text a link to a venue this lookup reads? Used to validate `market_url` before any network call. */
export function venueOfUrl(raw: string): Venue | null {
  const c = /^https?:\/\//i.test((raw ?? "").trim()) ? candidates(raw) : []
  return c.length ? c[0].venue : null
}

/** What the person typed, reduced to the ids worth trying, in order. No model: shape only. */
export function candidates(raw: string): Candidate[] {
  let q = (raw ?? "").trim().slice(0, MAX_ID * 3)
  const out: Candidate[] = []
  const push = (venue: Venue, id: string, via?: string) => {
    if (id.length > MAX_ID) return
    if (venue === "kalshi" ? !KALSHI_ID.test(id) : venue === "polymarket" ? !POLY_SLUG.test(id) : !HL_COIN.test(id)) return
    if (!out.some((c) => c.venue === venue && c.id === id)) out.push(via ? { venue, id, via } : { venue, id })
  }
  let host = ""
  if (/^https?:\/\//i.test(q)) {
    try {
      const u = new URL(q)
      host = u.hostname.toLowerCase().replace(/^www\./, "")
      const segs = u.pathname.split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s) } catch { return s } })
      if (host === "kalshi.com") { for (const s of segs.slice().reverse()) push("kalshi", s.toUpperCase()); return out }
      if (POLY_HOSTS.has(host)) {
        for (const s of segs.slice().reverse()) if (s !== "event" && s !== "market" && s !== "markets" && s !== "sports") push("polymarket", s.toLowerCase(), host === "polymarket.com" ? undefined : host)
        return out
      }
      // app.hyperliquid.xyz/trade/BTC. A spot pair (PURR/USDC, @107) has no perp and is not read.
      if (HL_HOSTS.has(host) && segs[0] === "trade" && segs[1]) { push("hyperliquid", segs[1].replace(/-(perp|usd|usdc)$/i, "")); return out }
    } catch { /* not a URL after all */ }
    return out
  }
  q = q.replace(/^["'`]+|["'`.,;]+$/g, "")
  if (!q || /\s/.test(q)) return out
  // A slug is lower case with hyphens; a Kalshi ticker is upper case. Mixed or bare input tries Kalshi first.
  if (POLY_SLUG.test(q) && /[a-z]/.test(q) && q === q.toLowerCase() && q.includes("-")) { push("polymarket", q); push("kalshi", q.toUpperCase()) }
  else { push("kalshi", q.toUpperCase()); push("polymarket", q.toLowerCase()) }
  return out
}

const str = (v: unknown): string => (typeof v === "string" ? v : "")
/** A venue price in dollars (0..1, string or number) as cents with one decimal; null when it is not a price. */
export function cents(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN
  return Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 1000) / 10 : null
}
const day = (v: unknown): string => { const t = Date.parse(str(v)); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "" }
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

function kalshiState(status: string, result: string): MarketState {
  const s = status.toLowerCase()
  if (result || s === "finalized" || s === "settled" || s === "determined") return "settled"
  return s === "active" || s === "open" || s === "initialized" ? "open" : "closed"
}

/** The venue's full settlement text, one block of plain text: control characters out, paragraphs kept, capped. */
export function fullText(...parts: unknown[]): string {
  const keep = parts.map((p) => (typeof p === "string" ? p : "")).map((p) => p.split(/\n\s*\n/).map((para) => cleanText(para, RULES_FULL_MAX)).filter(Boolean).join("\n\n")).filter(Boolean)
  const s = keep.join("\n\n")
  return s.length <= RULES_FULL_MAX ? s : s.slice(0, RULES_FULL_MAX).replace(/\s+\S*$/, "") + "..."
}
const kalshiRules = (m: Record<string, unknown>) => fullText(m.rules_primary, m.rules_secondary)
function kalshiContract(m: Record<string, unknown>): EventContract | null {
  const id = str(m.ticker)
  if (!KALSHI_ID.test(id)) return null
  const state = kalshiState(str(m.status), str(m.result)), open = state === "open"
  return {
    id, outcome: cleanText(m.yes_sub_title, 80) || cleanText(m.subtitle, 80) || cleanText(m.title, 80), title: cleanText(m.title, 160), state, closes: day(m.close_time),
    yes_bid: open ? cents(m.yes_bid_dollars) : null, yes_ask: open ? cents(m.yes_ask_dollars) : null, last: cents(m.last_price_dollars),
  }
}
/** Open contracts first, then by the venue's order; capped. */
function arrangeContracts(list: (EventContract | null)[]): EventContract[] {
  const all = list.filter((c): c is EventContract => c !== null)
  return [...all.filter((c) => c.state === "open"), ...all.filter((c) => c.state !== "open")].slice(0, EVENT_CONTRACTS_MAX)
}

export function fromKalshiMarket(data: unknown): MarketRecord | null {
  const m = rec(rec(data)?.market)
  const id = str(m?.ticker), title = cleanText(m?.title, 160)
  if (!m || !KALSHI_ID.test(id) || !title) return null
  const event = str(m.event_ticker), series = event.split("-")[0].toLowerCase()
  return {
    venue: "kalshi", id, level: "market", title,
    outcome: cleanText(m.yes_sub_title, 80) || cleanText(m.subtitle, 80),
    rule: firstSentences(m.rules_primary, 240),
    state: kalshiState(str(m.status), str(m.result)),
    closes: day(m.close_time),
    url: series ? `https://kalshi.com/markets/${series}` : "https://kalshi.com",
    ...(kalshiRules(m) ? { rules_full: kalshiRules(m) } : {}),
    ...(kalshiState(str(m.status), str(m.result)) === "open"
      ? { quote: { yes_bid: cents(m.yes_bid_dollars), yes_ask: cents(m.yes_ask_dollars), last: cents(m.last_price_dollars), week_ago: null, read_at: "" } }
      : {}),
  }
}
/** The close of the last daily candle that ended at or before `at` (unix seconds). null when there is none. */
export function kalshiWeekAgo(data: unknown, at: number): number | null {
  const rows = rec(data)?.candlesticks
  if (!Array.isArray(rows)) return null
  let best: { ts: number; c: number } | null = null
  for (const r of rows) {
    const o = rec(r), ts = typeof o?.end_period_ts === "number" ? o.end_period_ts : NaN, c = cents(rec(o?.price)?.close_dollars)
    if (Number.isFinite(ts) && ts <= at && c !== null && (!best || ts > best.ts)) best = { ts, c }
  }
  return best ? best.c : null
}
export function fromKalshiEvent(data: unknown): MarketRecord | null {
  const d = rec(data), e = rec(d?.event)
  const id = str(e?.event_ticker), title = cleanText(e?.title, 160)
  if (!e || !KALSHI_ID.test(id) || !title) return null
  const markets = Array.isArray(d?.markets) ? (d!.markets as unknown[]).map(rec).filter(Boolean) as Record<string, unknown>[] : []
  const states = markets.map((m) => kalshiState(str(m.status), str(m.result)))
  const state: MarketState = states.includes("open") ? "open" : states.length && states.every((s) => s === "settled") ? "settled" : states.length ? "closed" : "open"
  const closes = markets.map((m) => day(m.close_time)).filter(Boolean).sort().pop() ?? ""
  const contracts = arrangeContracts(markets.map(kalshiContract))
  return {
    venue: "kalshi", id, level: "event", title, outcome: "", rule: "", state, closes, url: `https://kalshi.com/markets/${id.split("-")[0].toLowerCase()}`,
    ...(contracts.length ? { contracts } : {}),
  }
}

function polyState(o: Record<string, unknown>): MarketState {
  if (o.closed === true) return str(o.umaResolutionStatus) === "resolved" || o.archived === true ? "settled" : "closed"
  return o.active === false ? "closed" : "open"
}
export function fromPolymarket(data: unknown, level: "market" | "event"): MarketRecord | null {
  const o = Array.isArray(data) ? rec(data[0]) : null
  const id = str(o?.slug), title = cleanText(level === "market" ? o?.question : o?.title, 160)
  if (!o || !POLY_SLUG.test(id) || !title) return null
  const contracts = level === "event" && Array.isArray(o.markets) ? arrangeContracts((o.markets as unknown[]).map((x) => polyContract(rec(x)))) : []
  const rules_full = fullText(o.description)
  return {
    venue: "polymarket", id, level, title, outcome: "",
    rule: firstSentences(o.description, 240),
    ...(rules_full ? { rules_full } : {}),
    ...(contracts.length ? { contracts } : {}),
    state: polyState(o), closes: day(o.endDate),
    url: level === "event" ? `https://polymarket.com/event/${id}` : `https://polymarket.com/market/${id}`,
    ...(level === "market" && polyState(o) === "open" && yesNo(o.outcomes) ? { quote: polyQuote(o) } : {}),
  }
}
function polyContract(o: Record<string, unknown> | null): EventContract | null {
  const id = str(o?.slug)
  if (!o || !POLY_SLUG.test(id)) return null
  const state = polyState(o), q = state === "open" && yesNo(o.outcomes) ? polyQuote(o) : null
  return {
    id, outcome: cleanText(o.groupItemTitle, 80) || cleanText(o.question, 80), title: cleanText(o.question, 160), state, closes: day(o.endDate),
    yes_bid: q ? q.yes_bid : null, yes_ask: q ? q.yes_ask : null, last: q ? q.last : null,
  }
}

/** Hyperliquid [meta, assetCtxs] -> the one perp named, matched case-insensitively; null when it is not listed or delisted. */
export function fromHyperliquid(data: unknown, coin: string, now: Date): MarketRecord | null {
  if (!Array.isArray(data) || data.length < 2) return null
  const universe = rec(data[0])?.universe, ctxs = data[1]
  if (!Array.isArray(universe) || !Array.isArray(ctxs)) return null
  const want = coin.toLowerCase()
  const i = universe.findIndex((u) => typeof rec(u)?.name === "string" && (rec(u)!.name as string).toLowerCase() === want)
  if (i < 0) return null
  const u = rec(universe[i])!, c = rec(ctxs[i])
  const name = str(u.name)
  if (!HL_COIN.test(name)) return null
  const n = (v: unknown): number | null => { const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN; return Number.isFinite(x) ? x : null }
  const mark = n(c?.markPx), prev = n(c?.prevDayPx), oi = n(c?.openInterest), fund = n(c?.funding), vol = n(c?.dayNtlVlm)
  const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d
  const delisted = u.isDelisted === true
  return {
    venue: "hyperliquid", id: name, level: "perp", title: `${name} perpetual on Hyperliquid`, outcome: "", rule: "",
    state: delisted ? "closed" : "open", closes: "", url: `https://app.hyperliquid.xyz/trade/${name}`,
    perp: {
      mark, oracle: n(c?.oraclePx),
      funding_1h_pct: fund === null ? null : round(fund * 100, 4),
      open_interest_usd: oi !== null && mark !== null ? Math.round(oi * mark) : null,
      change_24h_pct: mark !== null && prev ? round((mark / prev - 1) * 100, 2) : null,
      volume_24h_usd: vol === null ? null : Math.round(vol),
      max_leverage: n(u.maxLeverage),
      read_at: now.toISOString(),
    },
  }
}

/** Only a plain YES/NO market has "the YES price"; a named-outcome market (a match, a candidate list) does not. */
function yesNo(v: unknown): boolean {
  try { const a = typeof v === "string" ? JSON.parse(v) : v; return Array.isArray(a) && a.length === 2 && String(a[0]).toLowerCase() === "yes" && String(a[1]).toLowerCase() === "no" } catch { return false }
}
function polyQuote(o: Record<string, unknown>): MarketQuote {
  const last = cents(o.lastTradePrice), ch = typeof o.oneWeekPriceChange === "number" && Number.isFinite(o.oneWeekPriceChange) ? o.oneWeekPriceChange : null
  const was = last !== null && ch !== null ? Math.round((last - ch * 100) * 10) / 10 : null
  return { yes_bid: cents(o.bestBid), yes_ask: cents(o.bestAsk), last, week_ago: was !== null && was >= 0 && was <= 100 ? was : null, read_at: "" }
}

/** Try each candidate in order. The first record wins. `reached` is true once any venue answered at all. */
export async function lookupMarket(raw: string, get: Getter = httpGet, now: Date = new Date()): Promise<MarketLookup> {
  const query = cleanText(raw, MAX_ID)
  let reached = false
  for (const c of candidates(raw)) {
    if (c.venue === "hyperliquid") {
      const r = await get(HYPERLIQUID, { type: "metaAndAssetCtxs" })
      if (!r) continue
      reached = true
      const market = r.status === 200 ? fromHyperliquid(r.data, c.id, now) : null
      if (market) return { ok: true, query, reached: true, found: true, market }
      continue
    }
    const tries: [string, (d: unknown) => MarketRecord | null][] = c.venue === "kalshi"
      ? [[`${KALSHI}/markets/${encodeURIComponent(c.id)}`, fromKalshiMarket], [`${KALSHI}/events/${encodeURIComponent(c.id)}`, fromKalshiEvent]]
      : [[`${POLYMARKET}/markets?slug=${encodeURIComponent(c.id)}&limit=1`, (d) => fromPolymarket(d, "market")], [`${POLYMARKET}/events?slug=${encodeURIComponent(c.id)}&limit=1`, (d) => fromPolymarket(d, "event")]]
    for (const [url, read] of tries) {
      const r = await get(url)
      if (!r) continue
      if (r.status === 200 || r.status === 404) reached = true
      if (r.status !== 200) continue
      const market = read(r.data)
      if (!market) continue
      if (c.via) market.read_via = c.via
      if (market.quote) {
        market.quote.read_at = now.toISOString()
        // Kalshi's week-ago price is one more read (daily candles). Fail-soft: a venue that will not answer leaves it null.
        if (market.venue === "kalshi" && market.level === "market") {
          const at = Math.floor(now.getTime() / 1000) - 7 * 86_400, series = market.id.split("-")[0]
          const c = await get(`${KALSHI}/series/${encodeURIComponent(series)}/markets/${encodeURIComponent(market.id)}/candlesticks?start_ts=${at - 3 * 86_400}&end_ts=${at}&period_interval=1440`)
          if (c && c.status === 200) market.quote.week_ago = kalshiWeekAgo(c.data, at)
        }
      }
      return { ok: true, query, reached: true, found: true, market }
    }
  }
  return { ok: true, query, reached, found: false, market: null }
}

type EdgeCache = { match(req: Request): Promise<Response | undefined>; put(req: Request, res: Response): Promise<void> }

export async function handleTryMarket(request: Request, deps: { get?: Getter; cache?: EdgeCache | null; now?: () => Date } = {}): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (request.method !== "GET") return json({ error: "method_not_allowed", allow: "GET, OPTIONS" }, 405)
  const raw = new URL(request.url).searchParams.get("id") ?? ""
  if (!raw.trim() || raw.length > MAX_ID * 3) return json({ ok: false, error: "id_required" }, 400)
  const cands = candidates(raw)
  // Nothing in the text has the shape of a venue id: answer without a network call.
  if (cands.length === 0) return json({ ok: true, query: cleanText(raw, MAX_ID), reached: true, found: false, market: null } satisfies MarketLookup, 200, { "cache-control": "no-store" })
  const cache = deps.cache === undefined ? ((globalThis as { caches?: { default?: EdgeCache } }).caches?.default ?? null) : deps.cache
  const key = new Request(`https://mcp.djzs.ai/try/market?v=3&id=${encodeURIComponent(cands.map((c) => `${c.venue}:${c.id}`).sort().join(","))}`)
  if (cache) {
    try { const hit = await cache.match(key); if (hit) return hit } catch { /* a cache that cannot be read is skipped */ }
  }
  const body = await lookupMarket(raw, deps.get ?? httpGet, (deps.now ?? (() => new Date()))())
  const res = json(body, 200, { "cache-control": body.reached ? `public, max-age=${TRY_MARKET_TTL_SECONDS}` : "no-store" })
  if (cache && body.reached) {
    try { await cache.put(key, res.clone()) } catch { /* not kept this time */ }
  }
  return res
}
