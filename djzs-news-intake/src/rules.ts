/**
 * DJZS-NEWS rules: what the intake derives from a stored post. Pure functions, no I/O.
 *
 * Everything here orders the scan's reading queue. Nothing here is a verdict: a flag is a reason to
 * read a post first, never a reason to believe it. Changing ANY rule, list or threshold below is a
 * version bump (NEWS_RULE_VERSION), and `POST /api/derive {rebuild:true}` recomputes every stored post
 * under the new version without a single new API call. Old versions' rows stay until deleted.
 */
import type { Instrument } from "./types";

export const NEWS_RULE_VERSION = "DJZS-NEWS-v1.0";

/** Typographic quotes and odd spaces folded to ASCII before any pattern runs. */
export function normText(s: string): string {
  return s
    .normalize("NFC")
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[  -​  　]/g, " ");
}

// ── source class ─────────────────────────────────────────────────────────────
export type SourceClass = "x" | "news" | "video" | "reddit" | "other";

export function sourceClass(p: { kind: string | null; source_type: string | null; source_domain: string | null }): SourceClass {
  const t = (p.source_type ?? "").toLowerCase();
  const k = (p.kind ?? "").toLowerCase();
  const d = (p.source_domain ?? "").toLowerCase();
  if (t === "twitter" || k === "twitter" || /(^|\.)(x|twitter)\.com$/.test(d)) return "x";
  if (t === "reddit" || k === "reddit" || /(^|\.)reddit\.com$/.test(d)) return "reddit";
  if (t === "media" || k === "media" || /(^|\.)(youtube\.com|youtu\.be)$/.test(d)) return "video";
  if (t === "feed" || t === "blog" || k === "news" || k === "blog") return "news";
  return "other";
}

// ── instrument tags ──────────────────────────────────────────────────────────
// CryptoPanic tags instruments by string match, so ordinary words become tickers: "JUST IN" → IN
// (Infinit), "THE" → THENA, "US" → Talus, an all-caps "BITCOIN" → a memecoin whose code is BITCOIN.
// A tag is KEPT only when the text itself supports it:
//   1. a cashtag `$CODE` is in the text; or
//   2. the instrument's full name is in the text (case-insensitive), the name being 4+ characters and
//      not an ordinary word; or
//   3. the code is in the text as a whole word in the SAME case, the code is 2+ characters with a
//      letter in it and is not an ordinary word, and the title is not shouting (in an all-caps
//      headline every word looks like a ticker). Majors skip the shouting and ordinary-word checks.
// Everything else is recorded in `dropped_tags`, never silently lost.

export const MAJOR_TICKERS = new Set([
  "BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "ADA", "TRX", "TON", "AVAX", "LINK", "DOT", "LTC", "BCH", "XLM", "XMR", "HBAR",
  "SUI", "APT", "NEAR", "ICP", "FIL", "ATOM", "ARB", "OP", "INJ", "TIA", "SEI", "HYPE", "USDT", "USDC", "DAI", "PEPE", "SHIB",
  "WIF", "BONK", "UNI", "AAVE", "MKR", "LDO", "ENA", "ZEC", "ETC", "ALGO", "XTZ", "KAS", "FET", "TAO", "WLD", "JUP", "PYTH",
  "STX", "IMX", "ONDO", "PENDLE", "GRT", "CRV", "SNX", "COMP", "SAND", "MANA", "AXS", "FLOKI", "WLFI", "USD1", "CRO", "OKB",
  "LEO", "MNT", "POL", "MATIC", "VET", "EGLD", "MINA", "QNT", "RUNE", "KAVA", "JTO", "W", "ZRO", "EIGEN", "VIRTUAL", "AERO",
]);

export const ORDINARY_WORDS = new Set([
  "A", "B", "C", "D", "E", "I", "AI", "AN", "AS", "AT", "BE", "BY", "DO", "GO", "HE", "IF", "IN", "IS", "IT", "ME", "MY",
  "NO", "OF", "OK", "ON", "OR", "SO", "TO", "UP", "US", "WE", "ALL", "AND", "ANY", "ARE", "BUT", "CAN", "FOR", "GET", "HAS",
  "HER", "HIM", "HIS", "HOW", "ITS", "NEW", "NOT", "NOW", "OFF", "OLD", "ONE", "OUR", "OUT", "OWN", "SAY", "SEE", "SHE",
  "THE", "TOP", "TWO", "WAY", "WHO", "WHY", "WIN", "YES", "YET", "YOU", "ACT", "ACE", "AGE", "AIR", "ART", "BIG", "BIT",
  "BOX", "CAT", "CAR", "DOG", "END", "EYE", "FUN", "GAS", "HOT", "JOB", "KEY", "LAW", "MAX", "NET", "PAY", "PET", "RAW",
  "RED", "RUN", "SUN", "TAX", "TEA", "TOY", "VIA", "WAR", "ABLE", "ALSO", "BANK", "BASE", "BEST", "BOND", "BOOK", "BULL",
  "BEAR", "CALL", "CARE", "CASH", "CITY", "COIN", "CORE", "CYBER", "DATA", "DEAL", "DOWN", "DUMP", "EDGE", "FAST", "FREE",
  "FROM", "FUND", "GAME", "GOLD", "GOOD", "HELP", "HERE", "HIGH", "HOLD", "HOME", "HOPE", "HYPE", "IDEA", "INTO", "JUST",
  "KING", "LAND", "LAST", "LIFE", "LIKE", "LIVE", "LONG", "LOVE", "MAKE", "MEME", "MOON", "MORE", "MOST", "MOVE", "NEXT",
  "NICE", "ONLY", "OPEN", "OVER", "PLAY", "POWER", "PUMP", "REAL", "RISE", "SAFE", "SELL", "SHOW", "SPACE", "STABLE",
  "STAR", "STRIKE", "TEAM", "THAT", "THEM", "THEN", "THIS", "TIME", "TRUE", "TRUMP", "TURBO", "VOTE", "WAVE", "WELL", "WHAT",
  "WHEN", "WILL", "WITH", "WORK", "YEAR", "ZERO", "MEDIA", "NEWS", "TRADE", "TOKEN", "CHAIN",
]);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when a headline is shouting: at least 12 letters and 60% or more of them uppercase. */
export function isShouty(title: string): boolean {
  const letters = title.match(/\p{L}/gu) ?? [];
  if (letters.length < 12) return false;
  const upper = letters.filter((c) => c === c.toUpperCase() && c !== c.toLowerCase()).length;
  return upper / letters.length >= 0.6;
}

export function filterTickers(title: string, description: string | null, instruments: Instrument[]): { kept: string[]; dropped: string[] } {
  const text = normText(`${title} ${description ?? ""}`);
  const shouty = isShouty(normText(title));
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const ins of instruments) {
    const code = ins.code.trim();
    if (!code || kept.includes(code) || dropped.includes(code)) continue;
    const up = code.toUpperCase();
    const cashtag = new RegExp(`\\$${escapeRe(code)}(?![\\p{L}\\p{N}])`, "iu").test(text);
    const name = (ins.title ?? "").trim();
    const nameOk = name.length >= 4 && !ORDINARY_WORDS.has(name.toUpperCase()) && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(name)}(?![\\p{L}\\p{N}])`, "iu").test(text);
    const major = MAJOR_TICKERS.has(up);
    const codeShape = code.length >= 2 && /\p{L}/u.test(code);
    const bareWord = codeShape && new RegExp(`(?<![\\p{L}\\p{N}$])${escapeRe(code)}(?![\\p{L}\\p{N}])`, "u").test(text);
    const bareOk = bareWord && (major || (!shouty && !ORDINARY_WORDS.has(up)));
    (cashtag || nameOk || bareOk ? kept : dropped).push(code);
  }
  return { kept, dropped };
}

// ── topic, promotion, question ───────────────────────────────────────────────
const CRYPTO_TERMS =
  /\b(bitcoin|btc|ether(eum)?|eth|crypto(currenc(y|ies))?|blockchains?|on-?chain|stablecoins?|tokeni[sz](ed|ation|e|ing)|tokens?|altcoins?|memecoins?|defi|nfts?|web3|dao|dex|staking|pre-staking|airdrops?|wallets?|miners?|mining|hash ?rate|halving|satoshis?|hodl|whales?|liquidations?|perps?|perpetuals?|funding rates?|open interest|etfs?|tvl|layer[- ]?2|solana|xrp|ripple|cardano|dogecoin|tether|usdc|usdt|binance|coinbase|kraken|okx|bybit|kucoin|bitfinex|ftx|bitmex|deribit|hyperliquid|uniswap|aave|chainlink|polkadot|avalanche|tron|cbdcs?|sec|cftc|fear (&|and) greed|clarity act|genius act|market structure|strategic bitcoin reserve|world liberty|cz|changpeng|saylor|vitalik|buterin|justin sun|bankman-fried|sbf|do kwon|lummis)\b/i;
const MACRO_TERMS =
  /\b(fomc|federal reserve|the fed|fed (chair|rate|cut|hike|decision|meeting|minutes)|powell|rate (cut|hike)s?|interest rates?|cpi|ppi|pce|inflation|jobs report|nonfarm|payrolls|unemployment rate|gdp|recession|treasur(y|ies)|bond yields?|yields|nasdaq|s&p|dow jones|equities|stocks?|tariffs?|dxy|dollar index|prediction markets?|kalshi|polymarket|ipo|earnings)\b/i;
const PROMO =
  /\b(black friday|cyber monday|giveaway|sale (ends|through|now on|is live)|discount code|promo code|use code|subscribe|newsletter|link in bio|sign up|register now|join us|watch this|every trader should|shop (now|mags|merch|our)|merch|sponsored|partner content|press release)\b/i;
const ENGAGEMENT = /\b(what would you do|what's your|do you think|would you rather|comment below|let us know|vote below|tag a friend|are you (buying|selling))\b/i;

export const isQuestion = (title: string): boolean => /\?\s*$/.test(title.trim()) || /^[^.!]{0,200}\?/.test(title.trim());

// ── claim shape ──────────────────────────────────────────────────────────────
const FORWARD =
  /\b(will|won't|could|would|should|may|might|set to|poised to|expected to|expects?|likely to|unlikely to|on track to|predicts?|predicted|forecasts?|projects?|targets?|sees|warns?|bets?|plans? to|going to|about to|heading (to|for)|potentially)\b/i;

/** Wording that states what would prove a claim wrong, or a level/close it is bound to. */
export const FALSIFIER_PATTERNS: [string, RegExp][] = [
  ["invalidation", /\binvalidat(e[sd]?|ion|ing)\b/i],
  ["should_not", /\b(should|must|will) not be (revisited|lost|broken|reclaimed|retested|tested|seen again)\b|\bshouldn't (be )?(revisit|lose|break|see)/i],
  ["unless", /\bunless\b/i],
  ["if_then", /\bif\b[^.?!]{3,120}?\b(then|fails?|loses?|breaks?|holds?|closes? (below|above|under|over)|reclaims?|flips?)\b/i],
  ["wrong_if", /\b(i'm|i am|we're|we are|this is|thesis is|call is) (wrong|invalid(ated)?) if\b|\bproves? (me|us|it) wrong\b/i],
  ["close_level", /\b(close|closes|closing) (below|above|under|over)\s+\$?\d/i],
  ["stop_level", /\b(stop(-loss)?|stops) (at|below|above|under|over)\s+\$?\d/i],
];

/** Wording that ties a claim to something a venue or a public series settles. */
export const VENUE_PATTERNS: [string, RegExp][] = [
  ["prediction_market", /\b(kalshi|polymarket|prediction markets?|odds)\b/i],
  ["fed", /\b(fomc|federal reserve|fed (chair|rate|cut|hike|decision|meeting|minutes)|rate (cut|hike)s?|powell)\b/i],
  ["macro_print", /\b(cpi|ppi|pce|inflation|jobs report|nonfarm|payrolls|unemployment rate|gdp)\b/i],
  ["etf_decision", /\betfs?\b[^.?!]{0,60}\b(approv\w*|decision|deadline|launch\w*|filing|files|filed|denied|reject\w*)\b|\b(approv\w*|decision|deadline|launch\w*|filing|files|filed|denied|reject\w*)\b[^.?!]{0,60}\betfs?\b/i],
  ["legislation", /\b(act|bill|cloture|senate|congress|signed into law|veto)\b/i],
  ["court", /\b(court|judge|ruling|lawsuit|sue|sues|sued|verdict|settlement|defamation)\b/i],
  ["series_close", /\b(daily|weekly|monthly) (close|candle)\b/i],
  ["election", /\b(election|primary|ballot)\b/i],
];

export const DEADLINE =
  /\b(by|before|until|within|no later than|through)\s+(the\s+)?(end of\s+)?(\d{4}|q[1-4]|(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*|year[- ]end|eoy|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next (week|month|year|quarter)|\d+\s+(hours?|days?|weeks?|months?|years?))\b|\bover the next \d+\s+(hours?|days?|weeks?)\b|\bon (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
export const LEVEL = /\$\s?\d[\d,]*(\.\d+)?\s?(k|m|b|t|bn|million|billion|trillion)?\b|\b\d+(\.\d+)?\s?%/i;

// ── grouping tokens ──────────────────────────────────────────────────────────
export const HYPE_PREFIX =
  /^[\p{Extended_Pictographic}\p{Regional_Indicator}️‍\s]*(?:(?:just in|breaking|intel|update|new|insight|markets?|wow|huge|interesting|alert|report|latest|now|news|watch|today|exclusive)\s*[:!\-–]\s*)+/iu;

export const STOP = new Set(
  (
    "a an the and or but if then than so to of in on at by for from with without into onto over under after before since amid as about against " +
    "between through during per via vs is are was were be been being am has have had do does did doing it its this that these those there here " +
    "their them they he she his her him we our us you your i me my who whom whose which what when where why how all any some more most other such " +
    "no not only own same too very can could will would should may might must shall just now new also up down out off again further once still yet " +
    "even ever each every both few many much one two three first last next says said say saying report reports reported according news today week " +
    "weeks day days hour hours month months year years time price prices prediction market markets crypto cryptocurrency token tokens coin coins " +
    "following latest big major sees set get gets got make makes made like know think see look going come comes here's what's whats heres let let's " +
    "being because while where's who's it's that's there's don't doesn't didn't isn't aren't wasn't won't can't amp via"
  ).split(" "),
);

function compactNumber(n: number): string {
  const fmt = (x: number) => String(Math.round(x * 100) / 100);
  if (n >= 1e12) return `${fmt(n / 1e12)}t`;
  if (n >= 1e9) return `${fmt(n / 1e9)}b`;
  if (n >= 1e6) return `${fmt(n / 1e6)}m`;
  if (n >= 1e3) return `${fmt(n / 1e3)}k`;
  return fmt(n);
}
const MULT: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9, t: 1e12, million: 1e6, billion: 1e9, trillion: 1e12 };

export function stem(w: string): string {
  let s = w;
  if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ies")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 4 && s.endsWith("es")) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 4 && s.endsWith("e")) s = s.slice(0, -1);
  return s;
}

/** Grouping tokens: hype prefixes off, money and percentages normalised ($60,000 = $60K = 60k), stop words out, light stemming. */
export function tokenize(title: string): string[] {
  let t = normText(title).replace(HYPE_PREFIX, "");
  t = t.replace(/https?:\/\/\S+/g, " ");
  // Numbers are normalised only when they stand alone: `web3`, `L2` or `m28w0` keep their digits.
  t = t.replace(/(?<![\p{L}\p{N}.])(\d+(?:\.\d+)?)\s?%/gu, (_m, n) => ` ${n}pct `);
  t = t.replace(/(?<![\p{L}\p{N}.])\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s?(k|m|bn|b|t|million|billion|trillion)?(?![\p{L}\p{N}])/giu, (m, whole: string, frac: string | undefined, unit: string | undefined) => {
    // A bare number with no $, unit or thousands separator (a year, a count) is left as written.
    if (!m.includes("$") && !unit && !whole.includes(",")) return ` ${whole}${frac ? `.${frac}` : ""} `;
    const n = Number(`${whole.replace(/,/g, "")}${frac ? `.${frac}` : ""}`) * (unit ? MULT[unit.toLowerCase()] ?? 1 : 1);
    return ` ${compactNumber(n)} `;
  });
  t = t.toLowerCase().replace(/(\w)'s\b/g, "$1");
  const out = new Set<string>();
  for (const raw of t.split(/[^\p{L}\p{N}_.]+/u)) {
    const w = raw.replace(/^\.+|\.+$/g, "");
    if (w.length < 2 || STOP.has(w)) continue;
    if (/^\d+$/.test(w) && w.length < 2) continue;
    out.add(/^[\p{L}_]+$/u.test(w) ? stem(w) : w);
  }
  return [...out].sort();
}

// ── per-post features ────────────────────────────────────────────────────────
export interface PostIn {
  id: number;
  title: string;
  description: string | null;
  kind: string | null;
  source_type: string | null;
  source_domain: string | null;
  instruments: Instrument[];
}

export interface Features {
  source_class: SourceClass;
  tickers: string[];
  dropped_tags: string[];
  on_topic: boolean;
  promo: boolean;
  is_question: boolean;
  claim_shape: boolean;
  falsifier_shape: boolean;
  venue_tie: boolean;
  signals: string[];
  tokens: string[];
}

export function features(p: PostIn): Features {
  const title = normText(p.title);
  const text = normText(`${p.title} ${p.description ?? ""}`);
  const { kept, dropped } = filterTickers(p.title, p.description, p.instruments);
  const signals: string[] = [];
  const promoHit = PROMO.test(text);
  const engagementHit = ENGAGEMENT.test(text);
  const words = title.split(/\s+/).filter(Boolean).length;
  const lowInfo = words <= 2 && kept.length === 0;
  if (promoHit) signals.push("promo");
  if (engagementHit) signals.push("engagement");
  if (lowInfo) signals.push("low_info");
  const promo = promoHit || engagementHit || lowInfo;
  const onTopic = !promo && (kept.length > 0 || CRYPTO_TERMS.test(text) || MACRO_TERMS.test(text));
  const question = isQuestion(title);
  if (question) signals.push("question");
  const forward = !question && FORWARD.test(text);
  const deadline = DEADLINE.test(text);
  const level = LEVEL.test(text);
  if (deadline) signals.push("deadline");
  if (level) signals.push("level");
  const claim = forward && (deadline || level || /\bwill\b/i.test(text));
  if (claim) signals.push("claim");
  let falsifier = false;
  if (!question) for (const [name, re] of FALSIFIER_PATTERNS) if (re.test(text)) { falsifier = true; signals.push(`falsifier:${name}`); }
  let venue = false;
  for (const [name, re] of VENUE_PATTERNS) if (re.test(text)) { venue = true; signals.push(`venue:${name}`); }
  return {
    source_class: sourceClass(p),
    tickers: kept,
    dropped_tags: dropped,
    on_topic: onTopic,
    promo,
    is_question: question,
    claim_shape: claim,
    falsifier_shape: falsifier,
    venue_tie: venue,
    signals,
    tokens: tokenize(p.title),
  };
}

// ── stories ──────────────────────────────────────────────────────────────────
// Single-link grouping over a sliding window. A post joins every earlier post in the window it shares
// at least MIN_SHARED tokens with at an IDF-weighted Jaccard of THETA or more; a story's key is the
// lowest post id in it, so a key is stable no matter which run computed it. Posts are processed in
// (first_seen_at, id) order, the same order whether incrementally or in a full rebuild, so the two
// produce the same stories.
export const STORY_WINDOW_MS = 48 * 3_600_000;
export const STORY_THETA = 0.2;
export const STORY_MIN_SHARED = 2;

export interface WindowDoc {
  id: number;
  seenMs: number;
  tokens: string[];
  key: number;
}

export class StoryWindow {
  private docs: WindowDoc[] = []; // in (seen, id) order, for eviction
  private postings = new Map<string, Set<WindowDoc>>(); // token -> docs carrying it; its size is the token's df
  private head = 0; // docs before this index are evicted (avoids O(n) shifts)
  constructor(
    readonly windowMs = STORY_WINDOW_MS,
    readonly theta = STORY_THETA,
    readonly minShared = STORY_MIN_SHARED,
  ) {}

  /** Seed with an already-derived post (no linking): its stored key stands. */
  load(d: WindowDoc): void {
    this.evict(d.seenMs);
    this.index({ ...d });
  }

  /** Add a new post; returns its story key and the older keys it merged into that key. */
  add(d: { id: number; seenMs: number; tokens: string[] }): { key: number; merged: number[] } {
    this.evict(d.seenMs);
    const own = new Set(d.tokens);
    const n = this.docs.length - this.head + 1;
    const cache = new Map<string, number>(); // one log per distinct token per added post
    const idf = (t: string) => {
      let w = cache.get(t);
      if (w === undefined) {
        w = Math.log((n + 1) / ((this.postings.get(t)?.size ?? 0) + (own.has(t) ? 1 : 0) + 1)) + 1;
        cache.set(t, w);
      }
      return w;
    };
    // Only a post sharing MIN_SHARED tokens can link, so only those are scored.
    const sharedCount = new Map<WindowDoc, number>();
    for (const t of own) for (const q of this.postings.get(t) ?? []) sharedCount.set(q, (sharedCount.get(q) ?? 0) + 1);
    let ownWeight = 0;
    for (const t of own) ownWeight += idf(t);
    const linked = new Set<number>();
    for (const [q, shared] of sharedCount) {
      if (shared < this.minShared) continue;
      let inter = 0;
      let union = ownWeight;
      for (const t of q.tokens) {
        if (own.has(t)) inter += idf(t);
        else union += idf(t);
      }
      if (union > 0 && inter / union >= this.theta) linked.add(q.key);
    }
    const key = Math.min(d.id, ...linked);
    const merged = [...linked].filter((k) => k !== key);
    if (merged.length) for (let i = this.head; i < this.docs.length; i++) if (merged.includes(this.docs[i].key)) this.docs[i].key = key;
    this.index({ id: d.id, seenMs: d.seenMs, tokens: [...own], key });
    return { key, merged };
  }

  private index(doc: WindowDoc): void {
    this.docs.push(doc);
    for (const t of doc.tokens) {
      let s = this.postings.get(t);
      if (!s) this.postings.set(t, (s = new Set()));
      s.add(doc);
    }
  }

  private evict(nowMs: number): void {
    while (this.head < this.docs.length && this.docs[this.head].seenMs < nowMs - this.windowMs) {
      const d = this.docs[this.head++];
      for (const t of d.tokens) {
        const s = this.postings.get(t);
        s?.delete(d);
        if (s && !s.size) this.postings.delete(t);
      }
    }
    if (this.head > 1024 && this.head * 2 > this.docs.length) {
      this.docs = this.docs.slice(this.head);
      this.head = 0;
    }
  }
}
