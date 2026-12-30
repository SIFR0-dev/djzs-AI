/**
 * settlement-check.ts — DJZS-SET-v0.2: does the thesis argue the market's own settlement terms?
 *
 * WHY. The engine can tell whether a thesis ENGAGES resolution (M01) and names what would prove it wrong (M02).
 * It cannot tell whether what the thesis says about resolution matches the market it is betting on. An agent can
 * write "resolves YES if the upper bound is 4.25% on December 17" about a market that pays on 0bps on December 9,
 * and every field the engine reads is present. As agents learn to include every required piece, presence stops
 * telling good reasoning from bad. This module reads the venue's own rules for the market the intent names and
 * compares the dates and figures the intent states about settlement and invalidation with them.
 *
 * DOCTRINE — no model at all:
 *   - The market is found by parsing the intent (a Kalshi or Polymarket URL, a Kalshi ticker, or a `market:` line
 *     of a rendered intent object). No model decides which market was meant.
 *   - The terms are the venue's public record for that id, read at audit time: the market's own question (a Polymarket
 *     question often carries the figure the rules point to, "the price specified in the title") and its rules
 *     (Kalshi title, outcome, rules_primary, rules_secondary and strikes; Polymarket question, description and
 *     resolution source). rules_sha256 is the sha256 of exactly that compared text, so anyone holding the venue's
 *     record can confirm what the check read.
 *   - TypeScript decides, by exact comparison: a figure matches when the venue's text states it (equal, or equal at
 *     the precision the thesis states); a date matches when it falls within DATE_TOLERANCE_DAYS of the market's close
 *     or expiration.
 *
 * WIRE NAME. The block travels as `settlement_check`, never `settlement`: on the legacy /x402/verify route `settlement`
 * already means the PAYMENT settlement (transaction + network), and a reader must never confuse the two.
 *
 * v0.2 (2026-12-17). v0.1 compared figures only in sentences that use settlement words ("resolves", "settles",
 * "pays"). A thesis that argues a different line in plain words passed with no comparison: the first live probe
 * after deploy wrote "the upper bound stays above 5.50%" about KXFED-27JAN-T5.75, a market that pays above 5.75%,
 * and got `aligned`. v0.2 also reads OUTCOME sentences: a comparison word directly before a figure ("stays above
 * 5.50%", "hits $95,000"). Two guards keep unrelated figures out: a background sentence (past tense, "last month")
 * gives none, and a figure counts only within a factor of two of the market's own line (its strikes, else the
 * figures in its question), so "jobless claims above 250,000" is never compared with a 5.75% strike.
 *
 * NOT SCORED (v0.2). The block rides beside the verdict like `sources` (DJZS-SRC) and the perp `mechanics` block: it
 * never enters extraction, risk_score, the verdict, verdict_hash or the PoL certificate. The EAS attestation never
 * states its result either; under receipt schema v3 it carries a hash of this block (advisory-hash.ts), as a record.
 * Letting a status move the verdict is a versioned taxonomy change and goes through the Q2 acceptance bar first.
 * Every failure is fail-soft: the audit is never blocked, delayed past the budget, or altered.
 *
 * Statuses, in precedence order (first that applies):
 *   error            the check itself failed; nothing is claimed
 *   not_checked      venue reads are switched off (SETTLEMENT_CHECK="off")
 *   no_market        the intent names no Kalshi or Polymarket market the check can find
 *   unreachable      a market was named but no venue answered
 *   not_found        the venue answered and has no such market
 *   market_not_open  the market is closed or settled (the venue's own status)
 *   conflict         at least one comparison found the thesis at odds with the venue's rules
 *   aligned          at least one comparison was made and none conflicted
 *   not_engaged      the rules were read, but the thesis states no settlement date or figure to compare
 *
 * Comparisons (each reported only when the thesis gives something to compare):
 *   threshold                  figures in the thesis's settlement and outcome sentences vs figures in the rules and strikes
 *   resolution_date            dates in the thesis's settlement and outcome sentences vs the market's close / expiration
 *   invalidation_date          dates in the thesis's invalidation sentences: after the close, it cannot fire in time
 *   invalidation_is_resolution the stated invalidation is the market settling against the position, which no one
 *                              can observe before settlement, so it tests nothing
 */
import { sha256Hex } from "../../server/engine-v2/hash"
import { extractCitations, figuresIn } from "./source-check"
import { candidates } from "./try-market-lookup"

export const SETTLEMENT_CHECK_CONTRACT = "DJZS-SET-v0.2" as const

const KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
const POLYMARKET = "https://gamma-api.polymarket.com"
const TIMEOUT_MS = 6_000
const MAX_EXCERPT_CHARS = 280 // a short excerpt of the venue's rule, never the whole record
const MAX_RULES_CHARS = 8_000
const MAX_EVENT_MARKETS = 40
/** A stated date matches the market when it is this close to its close or expiration (time zones, announcement lag). */
export const DATE_TOLERANCE_DAYS = 2

export type SettlementStatus =
  | "error"
  | "not_checked"
  | "no_market"
  | "unreachable"
  | "not_found"
  | "market_not_open"
  | "conflict"
  | "aligned"
  | "not_engaged"

export type SettlementCheckName = "threshold" | "resolution_date" | "invalidation_date" | "invalidation_is_resolution"

export interface SettlementComparison {
  check: SettlementCheckName
  result: "match" | "conflict"
  /** The intent's sentence the comparison read, whitespace collapsed. */
  thesis: string
  /** What the venue's record says on the same point (figures, dates, or the rule excerpt). */
  venue: string
}

export interface SettlementMarket {
  venue: "kalshi" | "polymarket"
  id: string
  level: "market" | "event"
  title: string
  state: "open" | "closed" | "settled"
  /** ISO day trading closes, from the venue. Empty when the venue gives none. */
  closes: string
  url: string
}

export interface SettlementBlock {
  contract: typeof SETTLEMENT_CHECK_CONTRACT
  scored: false
  status: SettlementStatus
  /** How the market was found in the intent: a venue URL, a ticker in the text, or a `market:` line. */
  found_by: "url" | "ticker" | "market_line" | null
  market: SettlementMarket | null
  /** The venue's rule, first sentences only. */
  rule_excerpt: string | null
  /** sha256 of exactly the text the comparisons read: the market's question and outcome, then its rules. */
  rules_sha256: string | null
  read_at: string | null
  comparisons: SettlementComparison[]
  rule: string
}

const RULE =
  "Advisory and never scored. Compares the settlement dates and figures the thesis states with the venue's own rules " +
  "for the market it names, read at audit time. A conflict means the thesis argues terms the market does not pay on. " +
  "It does not change the verdict, verdict_hash or the certificate. Under receipt schema v3 the attestation carries a hash of this block, as a record only."

// ─── Venue I/O (the only network I/O) ───────────────────────────────────────

/** One fetch, JSON or null. `status` separates "no such record" (404 or an empty list) from "could not reach". */
export type VenueGetter = (url: string) => Promise<{ status: number; data: unknown } | null>

export function buildVenueGetter(fetchImpl: typeof fetch = fetch, timeoutMs = TIMEOUT_MS): VenueGetter {
  return async (url) => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const r = await fetchImpl(url, { headers: { accept: "application/json" }, signal: ctrl.signal })
      let data: unknown = null
      try { data = await r.json() } catch { /* a body that is not JSON is no record */ }
      return { status: r.status, data }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}

// ─── Finding the market in the intent (deterministic) ───────────────────────

const KALSHI_TICKER_RE = /\bKX[A-Z0-9]{2,}(?:-[A-Z0-9.]+){1,3}\b/g
const MARKET_LINE_RE = /^\s*(?:market|market_id|ticker|market_slug|slug)\s*:\s*(\S+)\s*$/gim

export type MarketRef = { venue: "kalshi" | "polymarket"; id: string; found_by: "url" | "ticker" | "market_line" }

/** The market references in an intent, in the order they should be tried. URLs first, then tickers, then market lines. */
export function marketRefs(intent: string): MarketRef[] {
  const out: MarketRef[] = []
  // A Hyperliquid perp has no settlement rules, so only the two prediction-market venues are kept.
  const push = (refs: { venue: string; id: string }[], found_by: MarketRef["found_by"]) => {
    for (const r of refs) if ((r.venue === "kalshi" || r.venue === "polymarket") && !out.some((o) => o.venue === r.venue && o.id === r.id)) out.push({ venue: r.venue, id: r.id, found_by })
  }
  for (const url of extractCitations(intent)) {
    let host = ""
    try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, "") } catch { continue }
    if (host === "kalshi.com" || host === "polymarket.com" || host === "polymarket.us") push(candidates(url), "url")
  }
  for (const m of intent.matchAll(KALSHI_TICKER_RE)) push(candidates(m[0]).filter((c) => c.venue === "kalshi"), "ticker")
  for (const m of intent.matchAll(MARKET_LINE_RE)) push(candidates(m[1]), "market_line")
  return out
}

// ─── Reading the venue record (pure) ────────────────────────────────────────

interface VenueRecord {
  market: SettlementMarket
  /** The venue's rules alone, for the excerpt a reader sees. */
  rules: string
  /** Everything compared: the market's question and outcome, then the rules (concatenated, capped). Hashed as rules_sha256. */
  compared: string
  /** Strike values the venue states as numbers (Kalshi floor/cap strikes). */
  strikes: number[]
  /** Dates the market can settle on: close and expiration, ISO days. */
  settleDays: string[]
}

const str = (v: unknown): string => (typeof v === "string" ? v : "")
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
const collapse = (s: string) => s.replace(/\s+/g, " ").trim()
const day = (v: unknown): string => {
  const t = Date.parse(str(v))
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : ""
}
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}
function excerpt(text: string): string {
  const t = collapse(text)
  if (t.length <= MAX_EXCERPT_CHARS) return t
  const cut = t.slice(0, MAX_EXCERPT_CHARS - 1)
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "))
  return (end > 80 ? cut.slice(0, end + 1) : cut) + (end > 80 ? "" : "…")
}

function kalshiState(status: string, result: string): SettlementMarket["state"] {
  const s = status.toLowerCase()
  if (result || s === "finalized" || s === "settled" || s === "determined") return "settled"
  return s === "active" || s === "open" || s === "initialized" ? "open" : "closed"
}

function kalshiMarketRules(m: Record<string, unknown>): string {
  return [str(m.rules_primary), str(m.rules_secondary)].filter(Boolean).join("\n")
}

export function fromKalshiMarketRecord(data: unknown): VenueRecord | null {
  const m = rec(rec(data)?.market)
  const id = str(m?.ticker)
  if (!m || !id) return null
  const series = str(m.event_ticker).split("-")[0].toLowerCase()
  const strikes = [num(m.floor_strike), num(m.cap_strike)].filter((n): n is number => n !== null)
  return {
    market: {
      venue: "kalshi", id, level: "market", title: collapse(str(m.title)).slice(0, 160),
      state: kalshiState(str(m.status), str(m.result)), closes: day(m.close_time),
      url: series ? `https://kalshi.com/markets/${series}` : "https://kalshi.com",
    },
    rules: kalshiMarketRules(m).slice(0, MAX_RULES_CHARS),
    compared: [str(m.title), str(m.yes_sub_title), kalshiMarketRules(m)].filter(Boolean).join("\n").slice(0, MAX_RULES_CHARS),
    strikes,
    settleDays: [day(m.close_time), day(m.expiration_time), day(m.expected_expiration_time)].filter(Boolean),
  }
}

export function fromKalshiEventRecord(data: unknown): VenueRecord | null {
  const d = rec(data)
  const e = rec(d?.event)
  const id = str(e?.event_ticker)
  if (!e || !id) return null
  const markets = (Array.isArray(d?.markets) ? (d!.markets as unknown[]) : []).map(rec).filter(Boolean).slice(0, MAX_EVENT_MARKETS) as Record<string, unknown>[]
  const states = markets.map((m) => kalshiState(str(m.status), str(m.result)))
  const state: SettlementMarket["state"] = states.includes("open") ? "open" : states.length && states.every((s) => s === "settled") ? "settled" : states.length ? "closed" : "open"
  const closes = markets.map((m) => day(m.close_time)).filter(Boolean).sort().pop() ?? ""
  return {
    market: { venue: "kalshi", id, level: "event", title: collapse(str(e.title)).slice(0, 160), state, closes, url: `https://kalshi.com/markets/${id.split("-")[0].toLowerCase()}` },
    rules: markets.map(kalshiMarketRules).filter(Boolean).join("\n").slice(0, MAX_RULES_CHARS),
    compared: [str(e.title), ...markets.flatMap((m) => [str(m.title), str(m.yes_sub_title), kalshiMarketRules(m)])].filter(Boolean).join("\n").slice(0, MAX_RULES_CHARS),
    strikes: markets.flatMap((m) => [num(m.floor_strike), num(m.cap_strike)]).filter((n): n is number => n !== null),
    settleDays: [...new Set(markets.flatMap((m) => [day(m.close_time), day(m.expiration_time)]).filter(Boolean))],
  }
}

function polyState(o: Record<string, unknown>): SettlementMarket["state"] {
  if (o.closed === true) return str(o.umaResolutionStatus) === "resolved" || o.archived === true ? "settled" : "closed"
  return o.active === false ? "closed" : "open"
}

export function fromPolymarketRecord(data: unknown, level: "market" | "event"): VenueRecord | null {
  const o = Array.isArray(data) ? rec(data[0]) : null
  const id = str(o?.slug)
  if (!o || !id) return null
  const title = collapse(str(level === "market" ? o.question : o.title)).slice(0, 160)
  const subs = level === "event" && Array.isArray(o.markets) ? (o.markets as unknown[]).map(rec).filter(Boolean).slice(0, MAX_EVENT_MARKETS) as Record<string, unknown>[] : []
  const rules = [str(o.description), str(o.resolutionSource)].filter(Boolean).join("\n")
  const compared = [str(level === "market" ? o.question : o.title), ...subs.map((m) => str(m.question)), rules].filter(Boolean).join("\n")
  return {
    market: {
      venue: "polymarket", id, level, title, state: polyState(o), closes: day(o.endDate),
      url: level === "event" ? `https://polymarket.com/event/${id}` : `https://polymarket.com/market/${id}`,
    },
    rules: rules.slice(0, MAX_RULES_CHARS),
    compared: compared.slice(0, MAX_RULES_CHARS),
    strikes: [],
    settleDays: [day(o.endDate), ...subs.map((m) => day(m.endDate))].filter(Boolean),
  }
}

/** Try the market id, then the event id, on the ref's venue. `reached` once any venue answered at all. */
export async function readVenue(ref: MarketRef, get: VenueGetter): Promise<{ reached: boolean; record: VenueRecord | null }> {
  const tries: [string, (d: unknown) => VenueRecord | null][] = ref.venue === "kalshi"
    ? [[`${KALSHI}/markets/${encodeURIComponent(ref.id)}`, fromKalshiMarketRecord], [`${KALSHI}/events/${encodeURIComponent(ref.id)}`, fromKalshiEventRecord]]
    : [[`${POLYMARKET}/markets?slug=${encodeURIComponent(ref.id)}&limit=1`, (d) => fromPolymarketRecord(d, "market")], [`${POLYMARKET}/events?slug=${encodeURIComponent(ref.id)}&limit=1`, (d) => fromPolymarketRecord(d, "event")]]
  let reached = false
  for (const [url, read] of tries) {
    const r = await get(url)
    if (!r) continue
    if (r.status === 200 || r.status === 404) reached = true
    if (r.status !== 200) continue
    const record = read(r.data)
    if (record) return { reached: true, record }
  }
  return { reached, record: null }
}

// ─── The intent's settlement and invalidation sentences (deterministic) ─────

/** Sentence ends: `.` `!` `?` followed by whitespace, or a newline. Dots inside numbers and URLs never end one. */
export function sentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const end = text[i] === "\n" || (/[.!?;]/.test(text[i]) && (i + 1 >= text.length || /\s/.test(text[i + 1])))
    if (end) {
      const s = collapse(text.slice(start, i + 1))
      if (s.replace(/[^\p{L}\p{N}]/gu, "").length > 0) out.push(s)
      start = i + 1
    }
  }
  const tail = collapse(text.slice(start))
  if (tail.replace(/[^\p{L}\p{N}]/gu, "").length > 0) out.push(tail)
  return out
}

const INVALIDATION_RE = /\b(wrong if|invalid(?:ated)? if|invalidation|invalidates?|i'?m wrong|i am wrong|proves? (?:me|this|it) wrong|would prove|exit if|close (?:the position|it) if|cut (?:the position|it) if|stop(?:s)? out|thesis (?:breaks|fails|is dead) if|falsif)/i
const SETTLEMENT_RE = /\b(resolv\w*|settl\w*|pays? out|pays (?:yes|no)|strike|yes if|no if|market (?:asks|pays|rules?)|per the (?:market'?s )?rules?|according to the rules?)\b/i
/** The invalidation is just the market going the other way: nothing to observe before settlement. */
const INVALIDATION_IS_RESOLUTION_RE = /\b(?:wrong|invalid\w*|i'?m wrong|out)\b[^.]{0,40}\bif\b[^.]{0,30}\b(?:it|the market|this(?: market)?|the contract|the bet)\s+(?:resolv\w*|settl\w*|closes?)\s+(?:to\s+|as\s+|at\s+)?(?:yes|no)\b/i

// ─── Dates (deterministic) ──────────────────────────────────────────────────

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
}
const MONTH_ALT = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?"
const ISO_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g
const MDY_RE = new RegExp(`\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d{2}))?\\b`, "gi")
const DMY_RE = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_ALT})\\.?(?:,?\\s+(20\\d{2}))?\\b`, "gi")
/** Clock times are not thresholds either (v0.2): "the first 2:05 PM ET" must not offer 2 or 5. */
const TIME_RE = /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?(?:\s*(?:ET|EST|EDT|CT|CST|CDT|PT|PST|PDT|UTC|GMT)\b)?/gi

export interface StatedDate { iso: string; raw: string; year_inferred: boolean }

function isoOf(y: number, m: number, d: number): string | null {
  const t = Date.UTC(y, m - 1, d)
  const dt = new Date(t)
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return dt.toISOString().slice(0, 10)
}

/**
 * Calendar dates written in a text. A date without a year takes `fallbackYear` (the market's close year) and is
 * marked year_inferred. Relative dates ("next week") are not dates here.
 */
export function datesIn(text: string, fallbackYear: number): StatedDate[] {
  const out: StatedDate[] = []
  const add = (iso: string | null, raw: string, inferred: boolean) => {
    if (iso && !out.some((o) => o.iso === iso)) out.push({ iso, raw: collapse(raw), year_inferred: inferred })
  }
  for (const m of text.matchAll(ISO_RE)) add(isoOf(Number(m[1]), Number(m[2]), Number(m[3])), m[0], false)
  for (const m of text.matchAll(MDY_RE)) {
    const mon = MONTHS[m[1].toLowerCase().replace(/\.$/, "")]
    if (!mon) continue
    add(isoOf(m[3] ? Number(m[3]) : fallbackYear, mon, Number(m[2])), m[0], !m[3])
  }
  for (const m of text.matchAll(DMY_RE)) {
    const mon = MONTHS[m[2].toLowerCase().replace(/\.$/, "")]
    if (!mon) continue
    add(isoOf(m[3] ? Number(m[3]) : fallbackYear, mon, Number(m[1])), m[0], !m[3])
  }
  return out
}

const dayDiff = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000)

// ─── Figures that are about settlement, not about price or odds ─────────────

/** Remove what is a price, a probability or a date, so the figures left are thresholds the market could pay on. */
export function settlementFigureText(sentence: string): string {
  return sentence
    // v0.2: the market's own id is not a figure the thesis argues: "KXFED-27JAN-T5.75" offered 27 and 5.75, and a
    // Polymarket slug offers its threshold and year, so a sentence naming the market matched whatever else it said.
    .replace(/https?:\/\/\S+/g, " ")
    .replace(KALSHI_TICKER_RE, " ")
    .replace(TIME_RE, " ")
    .replace(ISO_RE, " ")
    .replace(MDY_RE, " ")
    .replace(DMY_RE, " ")
    .replace(/\$?\d+(?:\.\d+)?\s*(?:c\b|¢|cents?\b)/gi, " ") // contract prices
    .replace(/\b(?:at|for|paying|pay|bought|buy|buying|sell|selling)\s+\$?0?\.\d+\b/gi, " ") // "buy at 0.62"
    .replace(/\d+(?:\.\d+)?\s*%\s*(?:odds|chance|probability|likel\w*|implied)/gi, " ")
    .replace(/\b(?:odds|chance|probability|likelihood|implied(?: probability)?)\s+(?:of|at|is|are|near|around)?\s*\d+(?:\.\d+)?\s*%/gi, " ")
    .replace(/\b\d+(?:\.\d+)?\s*(?:x|×)\b/gi, " ") // leverage-like multipliers
    .replace(/\b(?:size|stake|staking|risk(?:ing)?|position|bet(?:ting)?|wager(?:ing)?|allocat\w*)\s+(?:of\s+)?\$\s?\d[\d,]*(?:\.\d+)?\s*(?:k|m)?\b/gi, " ") // stake sizes
    .replace(/\$\s?\d[\d,]*(?:\.\d+)?\s*(?:k|m)?\s+(?:position|stake|bet|wager|size|ticket)\b/gi, " ")
}

/** Does the venue's text state figure f? Equal, or equal at the precision the thesis states; a percent also matches its fraction. */
function venueStates(f: { value: number; percent: boolean; canonical: string }, venueValues: number[]): boolean {
  const decimals = (/\.(\d+)/.exec(f.canonical)?.[1].length ?? 0)
  const k = 10 ** decimals
  const same = (v: number, target: number) => Math.abs(v - target) < 1e-9 || Math.abs(Math.round(v * k + 1e-9) / k - target) < 1e-9
  return venueValues.some((v) => same(v, f.value) || (f.percent && same(v * 100, f.value)))
}

// ─── Outcome sentences (v0.2) ───────────────────────────────────────────────

type Fig = { value: number; percent: boolean; canonical: string }

const OUTCOME_WORDS = "above|below|over|under|at least|at most|more than|less than|greater than|higher than|lower than|exceed(?:s|ing)?|top(?:s|ping)?|reach(?:es|ing)?|hit(?:s|ting)?|cross(?:es|ing)?|break(?:s|ing)?|beat(?:s|ing)?"
/** A number that cannot be cut short ("30 days" never yields 3), with an optional unit. */
const OUTCOME_NUMBER = String.raw`\$?\s?\d[\d,]*(?:\.\d+)?(?![\d,.]?\d)(?:\s*(?:%|percent\b|pct\b|bps\b|k\b|mn?\b|million\b|bn\b|billion\b))?`
/** A count of time or bars is a span, not a line the market pays on: "over 3 weeks", "above 20 candles". */
const NOT_A_SPAN = String.raw`(?!\s*(?:days?|weeks?|months?|years?|hours?|minutes?|meetings?|sessions?|quarters?|times?|candles?|bars?)\b)`
const OUTCOME_FIGURE_RE = new RegExp(
  String.raw`\b(?:${OUTCOME_WORDS})\s+(?:the\s+)?(${OUTCOME_NUMBER})${NOT_A_SPAN}|(?:>=?|≥|<=?|≤)\s*(${OUTCOME_NUMBER})${NOT_A_SPAN}`,
  "gi",
)
/** Background, not the bet: "was above 5.50% last year", "CPI came in above 3%". */
const BACKGROUND_RE = /\b(?:last|previous|prior)\s+(?:week|month|quarter|year|meeting|print|reading|close|session|cycle)\b|\bcame in\b|\byesterday\b|\b(?:was|were|has been|had been)\b/i

/** "$95,000" → 95000, "150k" → 150000, "$1.2bn" → 1.2e9, "5.50%" → 5.5 percent. "5m" without "$" is a chart interval: none. */
function outcomeValue(raw: string): Fig | null {
  const t = raw.trim()
  const m = /^\$?\s?(\d[\d,]*(?:\.\d+)?)\s*(%|percent|pct|bps|k|mn?|million|bn|billion)?$/i.exec(t)
  if (!m) return null
  if (m[1].includes(",") && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(m[1])) return null
  let value = Number(m[1].replaceAll(",", ""))
  if (!Number.isFinite(value)) return null
  const unit = (m[2] ?? "").toLowerCase()
  const dollar = t.startsWith("$")
  if (unit === "k") value *= 1e3
  else if (unit === "m" || unit === "mn" || unit === "million") { if (!dollar) return null; value *= 1e6 }
  else if (unit === "bn" || unit === "billion") { if (!dollar) return null; value *= 1e9 }
  const percent = unit === "%" || unit === "percent" || unit === "pct"
  return { value, percent, canonical: String(value) + (percent ? "%" : "") }
}

/** Figures a sentence argues the outcome against: a comparison word directly before each. Background sentences give none. */
export function outcomeFigures(sentence: string): Fig[] {
  if (BACKGROUND_RE.test(sentence)) return []
  const out: Fig[] = []
  for (const m of sentence.matchAll(OUTCOME_FIGURE_RE)) {
    const f = outcomeValue(m[1] ?? m[2] ?? "")
    if (f) out.push(f)
  }
  return out
}

/** The market's own line: its strikes, else the figures in its question. */
function marketLine(record: VenueRecord): number[] {
  if (record.strikes.length) return record.strikes
  return figuresIn(record.market.title.replace(TIME_RE, " ").replace(ISO_RE, " ").replace(MDY_RE, " ").replace(DMY_RE, " ")).map((f) => f.value)
}

/** Within a factor of two of the market's line: a figure further away is about something else. */
function nearLine(f: Fig, line: number[]): boolean {
  const candidates = f.percent ? [f.value, f.value / 100] : [f.value]
  return line.some((r) => r > 0 && candidates.some((v) => v > 0 && v / r >= 0.5 && v / r <= 2))
}

// ─── Decide (pure) ──────────────────────────────────────────────────────────

/** Pure: (intent, venue record, now) → the comparisons. No I/O. */
export function compareWithRules(intent: string, record: VenueRecord): SettlementComparison[] {
  const comparisons: SettlementComparison[] = []
  const closeYear = Number((record.market.closes || new Date().toISOString()).slice(0, 4))
  // Dates and clock times in the rules are not thresholds: "December 09, 2026" must not offer 9, nor "2:05 PM ET" 5.
  const ruleFigs = figuresIn(record.compared.replace(TIME_RE, " ").replace(ISO_RE, " ").replace(MDY_RE, " ").replace(DMY_RE, " "))
  const venueValues = [...ruleFigs.map((f) => f.value), ...record.strikes]
  const venueFigureList = [...new Set([...ruleFigs.map((f) => f.canonical), ...record.strikes.map(String)])]
  const settleDays = record.settleDays.length ? record.settleDays : record.market.closes ? [record.market.closes] : []
  const ruleExcerpt = excerpt(record.rules)
  const line = marketLine(record)
  const resolutionDate = (s: string) => {
    const dates = datesIn(s, closeYear)
    if (dates.length && settleDays.length) {
      const near = dates.some((d) => settleDays.some((sd) => Math.abs(dayDiff(d.iso, sd)) <= DATE_TOLERANCE_DAYS))
      comparisons.push({
        check: "resolution_date", result: near ? "match" : "conflict", thesis: s,
        venue: `The venue settles on ${settleDays.join(" / ")}; the thesis states ${dates.map((d) => d.iso + (d.year_inferred ? " (year inferred)" : "")).join(", ")}.`,
      })
    }
  }

  for (const s of sentences(intent)) {
    const isInvalidation = INVALIDATION_RE.test(s)
    const isSettlement = !isInvalidation && SETTLEMENT_RE.test(s)

    if (isInvalidation) {
      if (INVALIDATION_IS_RESOLUTION_RE.test(s)) {
        comparisons.push({
          check: "invalidation_is_resolution", result: "conflict", thesis: s,
          venue: "Losing the bet is not an invalidation: it can only be observed when the market settles.",
        })
      }
      const dates = datesIn(s, closeYear)
      if (dates.length && record.market.closes) {
        const late = dates.filter((d) => dayDiff(d.iso, record.market.closes) > DATE_TOLERANCE_DAYS)
        comparisons.push({
          check: "invalidation_date", result: late.length ? "conflict" : "match", thesis: s,
          venue: late.length
            ? `Trading closes ${record.market.closes}; ${late.map((d) => d.iso).join(", ")} is after it, so this invalidation cannot fire before settlement.`
            : `Trading closes ${record.market.closes}; the invalidation is dated on or before it.`,
        })
      }
      continue
    }

    if (!isSettlement) {
      // v0.2: an outcome sentence argues a line in plain words ("stays above 5.50%"); compare it like a settlement sentence.
      const outcome = venueValues.length ? outcomeFigures(s).filter((f) => nearLine(f, line)) : []
      if (!outcome.length) continue
      resolutionDate(s)
      const stated = outcome.filter((f) => venueStates(f, venueValues))
      comparisons.push({
        check: "threshold", result: stated.length ? "match" : "conflict", thesis: s,
        venue: stated.length
          ? `The rules state ${[...new Set(stated.map((f) => f.canonical))].join(", ")}.`
          : `The thesis argues ${[...new Set(outcome.map((f) => f.canonical))].join(", ")}; the market pays on ${venueFigureList.slice(0, 12).join(", ") || "no figures"}. Rule: ${ruleExcerpt}`,
      })
      continue
    }

    resolutionDate(s)

    const figs = figuresIn(settlementFigureText(s))
    if (figs.length && venueValues.length) {
      const stated = figs.filter((f) => venueStates(f, venueValues))
      comparisons.push({
        check: "threshold", result: stated.length ? "match" : "conflict", thesis: s,
        venue: stated.length
          ? `The rules state ${[...new Set(stated.map((f) => f.canonical))].join(", ")}.`
          : `None of ${[...new Set(figs.map((f) => f.canonical))].join(", ")} appears in the rules (${venueFigureList.slice(0, 12).join(", ") || "no figures"}). Rule: ${ruleExcerpt}`,
      })
    }
  }
  return comparisons
}

function emptyBlock(status: SettlementStatus, extra: Partial<SettlementBlock> = {}): SettlementBlock {
  return {
    contract: SETTLEMENT_CHECK_CONTRACT, scored: false, status, found_by: null, market: null,
    rule_excerpt: null, rules_sha256: null, read_at: null, comparisons: [], rule: RULE, ...extra,
  }
}

/**
 * Check the first market the intent names that the venue can read (at most three tried). `get` null = venue reads
 * switched off: not_checked. Never throws.
 */
export async function runSettlementCheck(intent: string, get: VenueGetter | null, now: Date = new Date()): Promise<SettlementBlock> {
  try {
    const refs = marketRefs(intent)
    if (refs.length === 0) return emptyBlock("no_market")
    if (!get) return emptyBlock("not_checked", { found_by: refs[0].found_by })
    let reached = false
    for (const ref of refs.slice(0, 3)) {
      const { reached: r, record } = await readVenue(ref, get)
      reached = reached || r
      if (!record) continue
      const base: Partial<SettlementBlock> = {
        found_by: ref.found_by,
        market: record.market,
        rule_excerpt: record.rules ? excerpt(record.rules) : null,
        rules_sha256: record.compared ? sha256Hex(record.compared) : null,
        read_at: now.toISOString(),
      }
      if (record.market.state !== "open") return emptyBlock("market_not_open", { ...base, comparisons: compareWithRules(intent, record) })
      const comparisons = record.compared || record.strikes.length ? compareWithRules(intent, record) : []
      const status: SettlementStatus = comparisons.some((c) => c.result === "conflict") ? "conflict" : comparisons.length ? "aligned" : "not_engaged"
      return emptyBlock(status, { ...base, comparisons })
    }
    return emptyBlock(reached ? "not_found" : "unreachable", { found_by: refs[0].found_by })
  } catch {
    return emptyBlock("error")
  }
}

/** Env-driven entry point for the Worker. SETTLEMENT_CHECK="off" disables venue reads. Started beside extraction. */
export function startSettlementCheck(env: { SETTLEMENT_CHECK?: string }, intent: string): Promise<SettlementBlock> {
  const off = String(env.SETTLEMENT_CHECK ?? "").toLowerCase() === "off"
  return runSettlementCheck(intent, off ? null : buildVenueGetter())
}
