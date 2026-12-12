/**
 * Surf searches against the store: the credit budget, the automatic pass the cron runs after each pull, the
 * seat's own check, and the read side. surf.ts makes the request; this file decides whether it may be made
 * and writes what came back.
 *
 * Ordering of writes, as in pull.ts:
 *   1. the search row is reserved before the request, inside the day's credit cap, in one statement;
 *   2. an answered search is written in ONE batch: the row's answer, its body and sha256, every hit;
 *   3. a failed search writes only its row. Nothing it returned is stored as data.
 *
 * What the automatic pass searches (DJZS-SURF-v1.0). Bound to claims, never a feed:
 *   - only stories this intake holds, whose posts the DJZS-NEWS rules mark on topic, not promo, not a question,
 *     and claim-shaped, falsifier-worded or venue-tied;
 *   - once a story, once its post is SURF_MIN_AGE_MINUTES old (Surf indexes the same news within minutes) and
 *     no later than SURF_MAX_AGE_HOURS;
 *   - falsifier wording first, then a venue tie with a level or date, a claim with a level or date, a claim,
 *     a venue tie. The last two only while under half the day's credits are spent, so a quiet afternoon of weak
 *     candidates cannot use up the evening's budget;
 *   - never a story the seat already searched, and never a third try after two failures.
 */
import { dayStart } from "./budget";
import { ConfigError, readConfig, type Config } from "./config";
import { NEWS_RULE_VERSION, tokenize } from "./rules";
import { canonicalUrl, checkQueryLabel, fromDateFor, newsUrl, overlapWith, searchNews, SURF_RULE_VERSION, SURF_SORT, surfQuery, surfRef, type SurfAttempt } from "./surf";
import type { Env } from "./types";
import { isoOrNull } from "./util";

export interface SurfDeps {
  fetcher: typeof fetch;
  now: () => Date;
}
const defaultDeps: SurfDeps = { fetcher: (...a) => fetch(...a), now: () => new Date() };

/** A pending row older than this is a search that died mid-flight: it still counts as a credit, never as in-flight. */
const PENDING_STALE_MS = 10 * 60_000;
/** Tiers from here down are searched only while under half the day's credits are spent. */
const LOW_TIER = 4;

/** Credits spent today (UTC). A search with no answer yet, or a failed one, counts as one credit. */
export async function surfCreditsToday(db: D1Database, now: Date): Promise<number> {
  const r = await db.prepare(`SELECT COALESCE(SUM(COALESCE(credits_used, 1)), 0) AS c FROM surf_searches WHERE requested_at >= ?1`).bind(dayStart(now)).first<{ c: number }>();
  return r?.c ?? 0;
}

interface Reservation {
  kind: "auto" | "seat";
  runId: string | null;
  postId: number;
  storyKey: number | null;
  query: string;
  fromDate: string;
  limit: number;
}

/**
 * Reserve one search inside the day's credit cap in ONE statement: D1 serialises writes, so a cron pass and a
 * seat check cannot both take the last credit. An automatic search is also refused while its story has an
 * answered or live automatic search, so two overlapping passes cannot search one story twice.
 */
async function reserve(db: D1Database, cfg: Config, r: Reservation, now: Date): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO surf_searches (kind, run_id, post_id, story_key, rule_version, query, from_date, sort_by, result_limit, requested_at, outcome)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending'
       WHERE (SELECT COALESCE(SUM(COALESCE(credits_used, 1)), 0) FROM surf_searches WHERE requested_at >= ?11) < ?12
         AND (?1 = 'seat' OR NOT EXISTS (
           SELECT 1 FROM surf_searches WHERE kind = 'auto' AND story_key = ?4 AND (outcome = 'ok' OR (outcome = 'pending' AND requested_at >= ?13))))
       RETURNING id`,
    )
    .bind(r.kind, r.runId, r.postId, r.storyKey, SURF_RULE_VERSION, r.query, r.fromDate, SURF_SORT, r.limit, now.toISOString(), dayStart(now), cfg.surfDailyCredits, new Date(now.getTime() - PENDING_STALE_MS).toISOString())
    .first<{ id: number }>();
  return row?.id ?? null;
}

export interface StoredAnswer {
  hits: number | null;
  url_match: boolean;
  best_overlap: number | null;
}

/** Write one answer: the row and its hits in one batch, or, for a failure, the row alone. */
async function storeAnswer(db: D1Database, id: number, att: SurfAttempt, post: { title: string; original_url: string | null }): Promise<StoredAnswer> {
  if (!att.ok) {
    await db
      .prepare(`UPDATE surf_searches SET outcome = ?1, status = ?2, error_code = ?3, duration_ms = ?4, bytes = ?5, body_sha256 = ?6, detail = ?7, excerpt = ?8 WHERE id = ?9`)
      .bind(att.outcome, att.status, att.errorCode, att.ms, att.bytes, att.sha256, att.detail, att.excerpt, id)
      .run();
    return { hits: null, url_match: false, best_overlap: null };
  }
  const own = canonicalUrl(post.original_url);
  const postTokens = new Set(tokenize(post.title));
  const hits = att.hits.map((h) => ({ ...h, overlap: overlapWith(postTokens, h.title), url_match: own != null && canonicalUrl(h.url) === own ? 1 : 0 }));
  const urlMatch = hits.some((h) => h.url_match === 1);
  const best = hits.length ? Math.max(...hits.map((h) => h.overlap)) : null;
  const col = (k: string) => `json_extract(value, '$.${k}')`;
  try {
    await db.batch([
      db
        .prepare(
          `UPDATE surf_searches SET outcome = 'ok', status = ?1, duration_ms = ?2, bytes = ?3, credits_used = ?4, cached = ?5, total = ?6, empty_reason = ?7,
             hit_count = ?8, url_match = ?9, best_overlap = ?10, body = ?11, body_sha256 = ?12 WHERE id = ?13`,
        )
        .bind(att.status, att.ms, att.bytes, att.meta.credits_used, att.meta.cached == null ? null : att.meta.cached ? 1 : 0, att.meta.total, att.meta.empty_reason, hits.length, urlMatch ? 1 : 0, best, att.body, att.sha256, id),
      db
        .prepare(
          `INSERT INTO surf_hits (search_id, rank, article_id, title, source, url, published_at, overlap, url_match)
           SELECT ?1, ${col("rank")}, ${col("article_id")}, ${col("title")}, ${col("source")}, ${col("url")}, ${col("published_at")}, ${col("overlap")}, ${col("url_match")}
           FROM json_each(?2)`,
        )
        .bind(id, JSON.stringify(hits)),
    ]);
  } catch (e) {
    await db.prepare(`UPDATE surf_searches SET outcome = 'store_error', status = ?1, body_sha256 = ?2, detail = ?3 WHERE id = ?4`).bind(att.status, att.sha256, String(e).slice(0, 300), id).run();
    throw e;
  }
  return { hits: hits.length, url_match: urlMatch, best_overlap: best };
}

// ── the automatic pass ───────────────────────────────────────────────────────
export interface CandRow {
  id: number;
  title: string;
  published_at: string;
  first_seen_at: string;
  original_url: string | null;
  story_key: number;
  falsifier_shape: number;
  venue_tie: number;
  claim_shape: number;
  signals: string;
}

export function tierOf(r: Pick<CandRow, "falsifier_shape" | "venue_tie" | "claim_shape" | "signals">): number {
  const sig = JSON.parse(r.signals) as string[];
  const terms = sig.includes("level") || sig.includes("deadline");
  if (r.falsifier_shape === 1) return 1;
  if (r.venue_tie === 1 && terms) return 2;
  if (r.claim_shape === 1 && terms) return 3;
  if (r.claim_shape === 1) return 4;
  return 5;
}

const bySeen = (a: CandRow, b: CandRow) => (a.first_seen_at < b.first_seen_at ? -1 : a.first_seen_at > b.first_seen_at ? 1 : a.id - b.id);

/** Stories in the order the budget reaches them, each with the post its search is cut from. Pure, so testable. */
export function rankStories(rows: CandRow[]): { story_key: number; tier: number; post: CandRow; members: number }[] {
  const by = new Map<number, CandRow[]>();
  for (const r of rows) (by.get(r.story_key) ?? by.set(r.story_key, []).get(r.story_key)!).push(r);
  const out = [...by.entries()].map(([key, rs]) => {
    const best = rs.map((r) => ({ r, t: tierOf(r) })).sort((a, b) => a.t - b.t || bySeen(a.r, b.r))[0];
    return { story_key: key, tier: best.t, post: best.r, members: rs.length };
  });
  return out.sort((a, b) => a.tier - b.tier || b.members - a.members || bySeen(a.post, b.post));
}

const CANDIDATES = `
  SELECT p.id, p.title, p.published_at, p.first_seen_at, p.original_url, d.story_key, d.falsifier_shape, d.venue_tie, d.claim_shape, d.signals
  FROM posts p JOIN derived d ON d.post_id = p.id AND d.rule_version = ?1
  WHERE p.first_seen_at >= ?2 AND p.first_seen_at <= ?3
    AND d.on_topic = 1 AND d.promo = 0 AND d.is_question = 0
    AND (d.falsifier_shape = 1 OR d.claim_shape = 1 OR d.venue_tie = 1)
    AND d.story_key NOT IN (
      SELECT d2.story_key FROM surf_searches s JOIN derived d2 ON d2.post_id = s.post_id AND d2.rule_version = ?1
      GROUP BY d2.story_key
      HAVING SUM(s.outcome = 'ok') > 0
          OR SUM(s.kind = 'auto' AND s.outcome = 'pending' AND s.requested_at >= ?4) > 0
          OR SUM(s.kind = 'auto' AND s.outcome <> 'ok' AND NOT (s.outcome = 'pending' AND s.requested_at >= ?4)) >= 2)
  ORDER BY p.first_seen_at, p.id
  LIMIT 500`;

export type SurfPassStatus = "ok" | "paused" | "no_key" | "off" | "config_error" | "budget_refused" | "stopped";

export interface SurfPassSummary {
  status: SurfPassStatus;
  eligible_stories: number;
  searched: { id: number; post_id: number; story_key: number; tier: number; query: string; outcome: string; hits: number | null; credits: number | null; url_match: boolean; best_overlap: number | null }[];
  skipped: { no_query: number; low_tier: number; duplicate: number };
  credits_today: number | null;
  cap: number | null;
  note: string | null;
}

/**
 * One automatic pass: the cron runs it after every pull; POST /api/surf/run runs it on demand, optionally with a
 * younger minimum age. It never throws for a Surf failure: the failure is the row's outcome and the pass's note.
 */
export async function runSurfPass(env: Env, runId: string | null, opts: { minAgeMinutes?: number } = {}, deps: SurfDeps = defaultDeps): Promise<SurfPassSummary> {
  const summary: SurfPassSummary = { status: "ok", eligible_stories: 0, searched: [], skipped: { no_query: 0, low_tier: 0, duplicate: 0 }, credits_today: null, cap: null, note: null };
  let cfg: Config;
  try {
    cfg = readConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return { ...summary, status: "config_error", note: e.message };
    throw e;
  }
  summary.cap = cfg.surfDailyCredits;
  if (cfg.paused || cfg.surfPaused) return { ...summary, status: "paused", note: cfg.paused ? "PAUSED=true" : "SURF_PAUSED=true" };
  const key = env.SURF_API_KEY?.trim();
  if (!key) return { ...summary, status: "no_key", note: "SURF_API_KEY not set" };
  if (cfg.surfMaxPerRun === 0) return { ...summary, status: "off", note: "SURF_MAX_PER_RUN=0" };

  const db = env.DB;
  const now = deps.now();
  const minAge = opts.minAgeMinutes ?? cfg.surfMinAgeMinutes;
  const rows = (
    await db
      .prepare(CANDIDATES)
      .bind(NEWS_RULE_VERSION, new Date(now.getTime() - cfg.surfMaxAgeHours * 3_600_000).toISOString(), new Date(now.getTime() - minAge * 60_000).toISOString(), new Date(now.getTime() - PENDING_STALE_MS).toISOString())
      .all<CandRow>()
  ).results;
  const stories = rankStories(rows);
  summary.eligible_stories = stories.length;

  let spent = await surfCreditsToday(db, now);
  for (const s of stories) {
    if (summary.searched.length >= cfg.surfMaxPerRun) break;
    if (spent >= cfg.surfDailyCredits) {
      summary.status = "budget_refused";
      summary.note = `daily cap reached: ${spent}/${cfg.surfDailyCredits} credits`;
      break;
    }
    if (s.tier >= LOW_TIER && spent * 2 >= cfg.surfDailyCredits) {
      summary.skipped.low_tier++;
      continue;
    }
    const query = surfQuery(s.post.title);
    if (!query) {
      summary.skipped.no_query++;
      continue;
    }
    const fromDate = fromDateFor(s.post.published_at);
    const at = deps.now();
    const id = await reserve(db, cfg, { kind: "auto", runId, postId: s.post.id, storyKey: s.story_key, query, fromDate, limit: cfg.surfResults }, at);
    if (id == null) {
      spent = await surfCreditsToday(db, at);
      if (spent >= cfg.surfDailyCredits) {
        summary.status = "budget_refused";
        summary.note = `daily cap reached: ${spent}/${cfg.surfDailyCredits} credits`;
        break;
      }
      summary.skipped.duplicate++;
      continue;
    }
    const att = await searchNews(newsUrl(cfg.surfBase, query, fromDate, cfg.surfResults), key, deps.fetcher);
    const stored = await storeAnswer(db, id, att, s.post);
    spent += att.ok ? (att.meta.credits_used ?? 1) : 1;
    summary.searched.push({ id, post_id: s.post.id, story_key: s.story_key, tier: s.tier, query, outcome: att.ok ? "ok" : att.outcome, hits: stored.hits, credits: att.ok ? att.meta.credits_used : null, url_match: stored.url_match, best_overlap: stored.best_overlap });
    if (!att.ok && att.stopPass) {
      summary.status = "stopped";
      summary.note = `search ${id}: ${att.detail}`;
      break;
    }
  }
  summary.credits_today = await surfCreditsToday(db, deps.now());
  return summary;
}

// ── the seat's check ─────────────────────────────────────────────────────────
interface PostForSurf {
  id: number;
  title: string;
  published_at: string;
  original_url: string | null;
  story_key: number | null;
}

/**
 * One search with the seat's own words for one post: the trial check the terminal used to run. The answer is the
 * list to read; whether the same story is in it is the seat's call, recorded when the packet is filed.
 */
export async function seatCheck(env: Env, body: unknown, deps: SurfDeps = defaultDeps): Promise<{ status: number; body: Record<string, unknown> }> {
  let cfg: Config;
  try {
    cfg = readConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return { status: 400, body: { error: e.message } };
    throw e;
  }
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const errors: string[] = [];
  if (!Number.isSafeInteger(b.post_id) || (b.post_id as number) <= 0) errors.push("post_id must be a positive integer");
  const query = typeof b.query === "string" ? b.query.replace(/\s+/g, " ").trim() : "";
  if (query.length < 3 || query.length > 200 || /[\u0000-\u001f]/.test(query)) errors.push("query must be 3-200 characters: the words to search");
  let from: string | null = null;
  if (b.from != null) {
    if (typeof b.from !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.from) || !isoOrNull(`${b.from}T00:00:00Z`)) errors.push("from must look like 2026-11-29");
    else from = b.from;
  }
  if (errors.length) return { status: 400, body: { error: "invalid", details: errors } };
  if (cfg.paused || cfg.surfPaused) return { status: 503, body: { error: cfg.paused ? "PAUSED=true: no outside calls" : "SURF_PAUSED=true: no Surf calls" } };
  const key = env.SURF_API_KEY?.trim();
  if (!key) return { status: 503, body: { error: "SURF_API_KEY is not set on this Worker" } };

  const db = env.DB;
  const post = await db
    .prepare(`SELECT p.id, p.title, p.published_at, p.original_url, d.story_key FROM posts p LEFT JOIN derived d ON d.post_id = p.id AND d.rule_version = ?2 WHERE p.id = ?1`)
    .bind(b.post_id, NEWS_RULE_VERSION)
    .first<PostForSurf>();
  if (!post) return { status: 404, body: { error: "post not found in this intake", post_id: b.post_id } };
  const fromDate = from ?? fromDateFor(post.published_at);
  const now = deps.now();
  const id = await reserve(db, cfg, { kind: "seat", runId: null, postId: post.id, storyKey: post.story_key, query, fromDate, limit: cfg.surfResults }, now);
  if (id == null) return { status: 429, body: { error: "the day's Surf credit cap is reached; nothing was searched", credits_today: await surfCreditsToday(db, now), cap: cfg.surfDailyCredits } };
  const att = await searchNews(newsUrl(cfg.surfBase, query, fromDate, cfg.surfResults), key, deps.fetcher);
  await storeAnswer(db, id, att, post);
  const view = await readSearch(db, id, false);
  if (!att.ok) return { status: 502, body: { error: "the Surf search failed; its row is kept as the record", ...view } };
  return { status: 201, body: view ?? { id } };
}

// ── read side ────────────────────────────────────────────────────────────────
interface SearchRow {
  id: number;
  kind: string;
  post_id: number;
  query: string;
  from_date: string;
  requested_at: string;
  outcome: string;
  [k: string]: unknown;
}

/** The check a packet cites for this search: copy it, add found true or false after reading the list. */
export const checkFor = (s: Pick<SearchRow, "id" | "query" | "from_date" | "requested_at">) => ({ source: "surf_news", query: checkQueryLabel(s.query, s.from_date), ref: surfRef(s.id, s.requested_at), checked_at: s.requested_at });

const SEARCH_COLUMNS = `id, kind, run_id, post_id, story_key, rule_version, query, from_date, sort_by, result_limit, requested_at, outcome, status, error_code, duration_ms, bytes,
  credits_used, cached, total, empty_reason, hit_count, url_match, best_overlap, body_sha256, detail, excerpt`;

export async function readSearch(db: D1Database, id: number, withBody: boolean): Promise<Record<string, unknown> | null> {
  const s = await db.prepare(`SELECT ${SEARCH_COLUMNS}${withBody ? ", body" : ""} FROM surf_searches WHERE id = ?1`).bind(id).first<SearchRow>();
  if (!s) return null;
  const hits = (await db.prepare(`SELECT rank, published_at, source, title, url, overlap, url_match, article_id FROM surf_hits WHERE search_id = ?1 ORDER BY rank`).bind(id).all()).results;
  return { ...s, check: s.outcome === "ok" ? checkFor(s) : null, hits };
}

export async function listSearches(db: D1Database, postId: number | null, limit: number) {
  const rows = postId == null
    ? await db.prepare(`SELECT ${SEARCH_COLUMNS} FROM surf_searches ORDER BY id DESC LIMIT ?1`).bind(limit).all()
    : await db.prepare(`SELECT ${SEARCH_COLUMNS} FROM surf_searches WHERE post_id = ?1 ORDER BY id DESC LIMIT ?2`).bind(postId, limit).all();
  return rows.results;
}

/** The Surf block of /api/health. Never shows the key, only whether it is set. */
export async function surfHealth(db: D1Database, cfg: Config, env: Env, now: Date) {
  const [credits, last] = await Promise.all([
    surfCreditsToday(db, now),
    db.prepare(`SELECT id, kind, post_id, requested_at, outcome, status, error_code, hit_count, credits_used FROM surf_searches ORDER BY id DESC LIMIT 1`).first(),
  ]);
  return {
    rule_version: SURF_RULE_VERSION,
    key_set: Boolean(env.SURF_API_KEY?.trim()),
    paused: cfg.paused || cfg.surfPaused,
    credits_today: credits,
    daily_credit_cap: cfg.surfDailyCredits,
    max_per_run: cfg.surfMaxPerRun,
    min_age_minutes: cfg.surfMinAgeMinutes,
    max_age_hours: cfg.surfMaxAgeHours,
    results_per_search: cfg.surfResults,
    last_search: last ?? null,
  };
}
