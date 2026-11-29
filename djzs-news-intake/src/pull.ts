/**
 * One intake run: fetch page 1, keep paging only while every post on the page is new (a gap), stop at
 * the first page that reaches a post already stored, at `maxPages`, or when the budget refuses.
 *
 * Ordering of writes is the point of this file:
 *   1. the call row is reserved before the request (budget.ts);
 *   2. an accepted page is written in ONE D1 batch: the pull (body + sha256), every post, the call's ok;
 *   3. a failed page writes only its call row. Nothing it returned is stored as data.
 *   4. the derive pass runs last and separately. If it fails, or is cut short by a CPU limit, the
 *      receipts above are already committed and the next run picks the derive up where it stopped.
 */
import { reserveCall } from "./budget";
import { ConfigError, readConfig, type Config } from "./config";
import { fetchPage, postsUrl } from "./cryptopanic";
import { deriveNew } from "./derive";
import type { CpItem, Env } from "./types";
import { canonical, redact, sha256Hex, sleep } from "./util";

export interface Deps {
  fetcher: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}
const defaultDeps: Deps = { fetcher: (...a) => fetch(...a), now: () => new Date(), sleep };

export type RunStatus = "ok" | "seed" | "error" | "budget_refused" | "paused" | "no_token" | "overlap_skip" | "config_error";

export interface RunSummary {
  run_id: string;
  trigger: "cron" | "manual";
  status: RunStatus;
  pages_fetched: number;
  new_posts: number;
  gap_open: boolean;
  calls: number;
  note: string | null;
  pages: { page: number; attempts: number; outcome: string; status: number | null; items?: number; new?: number; overlap?: number; detail?: string }[];
  derive: { processed: number; remaining: number; merges: number } | { error: string } | null;
}

/** After an accepted page: stop, stop with the gap still open, or fetch the next page. */
export function afterPage(p: { page: number; maxPages: number; seed: boolean; itemCount: number; overlapCount: number }): "stop" | "stop_gap_open" | "next" {
  if (p.seed) return "stop"; // first ever run: page 1 only, no backfill
  if (p.itemCount === 0) return "stop";
  if (p.overlapCount > 0) return "stop"; // reached posts already stored: nothing between runs was missed
  if (p.page >= p.maxPages) return "stop_gap_open";
  return "next";
}

const RUN_STALE_MS = 10 * 60_000;
const RETRY_CAP_MS = 15_000;

export async function runPull(env: Env, trigger: "cron" | "manual", deps: Deps = defaultDeps): Promise<RunSummary> {
  const db = env.DB;
  const runId = crypto.randomUUID();
  const started = deps.now();
  const summary: RunSummary = { run_id: runId, trigger, status: "ok", pages_fetched: 0, new_posts: 0, gap_open: false, calls: 0, note: null, pages: [], derive: null };

  const finishEarly = async (status: RunStatus, note: string | null) => {
    summary.status = status;
    summary.note = note;
    await db
      .prepare(`INSERT INTO runs (id, trigger, started_at, finished_at, status, note) VALUES (?1, ?2, ?3, ?3, ?4, ?5)`)
      .bind(runId, trigger, started.toISOString(), status, note)
      .run();
    return summary;
  };

  let cfg: Config;
  try {
    cfg = readConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return finishEarly("config_error", e.message);
    throw e;
  }
  const busy = await db
    .prepare(`SELECT id FROM runs WHERE status = 'running' AND started_at >= ?1 LIMIT 1`)
    .bind(new Date(started.getTime() - RUN_STALE_MS).toISOString())
    .first<{ id: string }>();
  if (busy) return finishEarly("overlap_skip", `run ${busy.id} still running`);
  if (cfg.paused) return finishEarly("paused", "PAUSED=true");
  const token = env.CRYPTOPANIC_TOKEN?.trim();
  if (!token) return finishEarly("no_token", "CRYPTOPANIC_TOKEN not set");

  await db.prepare(`INSERT INTO runs (id, trigger, started_at, status) VALUES (?1, ?2, ?3, 'running')`).bind(runId, trigger, started.toISOString()).run();
  const seed = !(await db.prepare(`SELECT 1 AS x FROM posts LIMIT 1`).first());
  const notes: string[] = [];

  try {
    for (let page = 1; page <= cfg.maxPages; page++) {
      const url = postsUrl(cfg, token, page);
      const urlRedacted = redact(url, token);
      let accepted: { items: CpItem[]; overlap: number; fresh: number } | null = null;
      let refused = false;
      let lastOutcome = "none";
      let lastStatus: number | null = null;
      let lastDetail: string | undefined;
      let attempts = 0;

      for (let attempt = 1; attempt <= 2; attempt++) {
        const now = deps.now();
        const callId = await reserveCall(db, cfg, runId, page, attempt, urlRedacted, now);
        if (callId == null) {
          refused = true;
          break;
        }
        attempts = attempt;
        summary.calls++;
        const att = await fetchPage(url, token, deps.fetcher);
        if (att.ok) {
          const stored = await storePage(db, runId, callId, page, now.toISOString(), att);
          accepted = { items: att.items, overlap: stored.overlap, fresh: stored.fresh };
          lastOutcome = "ok";
          lastStatus = att.status;
          break;
        }
        await db
          .prepare(`UPDATE calls SET outcome = ?1, status = ?2, duration_ms = ?3, bytes = ?4, body_sha256 = ?5, detail = ?6, excerpt = ?7, retry_after_ms = ?8 WHERE id = ?9`)
          .bind(att.outcome, att.status, att.ms, att.bytes, att.sha256, att.detail, att.excerpt, att.retryAfterMs, callId)
          .run();
        lastOutcome = att.outcome;
        lastStatus = att.status;
        lastDetail = att.detail;
        if (!(att.retryable && attempt === 1)) break;
        await deps.sleep(Math.min(att.retryAfterMs ?? cfg.retryDelayMs, RETRY_CAP_MS));
      }

      if (refused && !accepted) {
        summary.pages.push({ page, attempts, outcome: attempts ? `${lastOutcome}+budget_refused` : "budget_refused", status: lastStatus, detail: lastDetail });
        if (page === 1 && attempts === 0) summary.status = "budget_refused";
        else if (attempts > 0) summary.status = "error";
        if (page > 1) summary.gap_open = true;
        notes.push(`budget refused page ${page}`);
        break;
      }
      if (!accepted) {
        summary.status = "error";
        if (page > 1) summary.gap_open = true;
        summary.pages.push({ page, attempts, outcome: lastOutcome, status: lastStatus, detail: lastDetail });
        notes.push(`page ${page}: ${lastOutcome}${lastStatus ? ` ${lastStatus}` : ""}`);
        break;
      }

      summary.pages_fetched++;
      summary.new_posts += accepted.fresh;
      summary.pages.push({ page, attempts, outcome: "ok", status: lastStatus, items: accepted.items.length, new: accepted.fresh, overlap: accepted.overlap });
      const step = afterPage({ page, maxPages: cfg.maxPages, seed, itemCount: accepted.items.length, overlapCount: accepted.overlap });
      if (step === "stop_gap_open") {
        summary.gap_open = true;
        notes.push(`no known post within ${cfg.maxPages} pages`);
      }
      if (step !== "next") break;
      await deps.sleep(cfg.pageDelayMs);
    }
    if (summary.status === "ok" && seed && summary.pages_fetched > 0) summary.status = "seed";
  } catch (e) {
    summary.status = "error";
    notes.push(`exception: ${redact(String(e), token).slice(0, 300)}`);
  }

  summary.note = notes.length ? notes.join("; ") : null;
  await db
    .prepare(`UPDATE runs SET finished_at = ?1, status = ?2, pages_fetched = ?3, new_posts = ?4, gap_open = ?5, note = ?6 WHERE id = ?7`)
    .bind(deps.now().toISOString(), summary.status, summary.pages_fetched, summary.new_posts, summary.gap_open ? 1 : 0, summary.note, runId)
    .run();

  try {
    summary.derive = await deriveNew(db, deps.now());
  } catch (e) {
    summary.derive = { error: redact(String(e), token).slice(0, 300) };
  }
  return summary;
}

/** Write one accepted page atomically: the pull, every post (insert or touch), and the call's ok. */
async function storePage(
  db: D1Database,
  runId: string,
  callId: number,
  page: number,
  fetchedAt: string,
  att: { status: number; body: string; sha256: string; bytes: number; ms: number; items: CpItem[] },
): Promise<{ overlap: number; fresh: number }> {
  const ids = att.items.map((i) => i.id);
  const existing = new Set<number>();
  if (ids.length) {
    const rows = await db.prepare(`SELECT id FROM posts WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ id: number }>();
    for (const r of rows.results) existing.add(r.id);
  }
  const overlap = ids.filter((id) => existing.has(id)).length;
  const fresh = ids.length - overlap;

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`INSERT INTO pulls (call_id, run_id, fetched_at, page, item_count, new_count, overlap_count, body, sha256) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`)
      .bind(callId, runId, fetchedAt, page, ids.length, fresh, overlap, att.body, att.sha256),
  ];
  for (let pos = 0; pos < att.items.length; pos++) {
    const it = att.items[pos];
    const itemSha = await sha256Hex(canonical(it.raw));
    stmts.push(
      db
        .prepare(
          `INSERT INTO posts (id, title, description, kind, source_title, source_domain, source_type, source_region, original_url, cp_url, author,
             published_at, created_at, instruments, item_sha256, first_seen_at, first_call_id, first_page, first_position, last_seen_at, last_call_id, seen_count, votes, panic_score)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?16, ?17, 1, ?20, ?21)
           ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at, last_call_id = excluded.last_call_id,
             seen_count = posts.seen_count + 1, votes = excluded.votes, panic_score = excluded.panic_score`,
        )
        .bind(
          it.id,
          it.title,
          it.description,
          it.kind,
          it.source_title,
          it.source_domain,
          it.source_type,
          it.source_region,
          it.original_url,
          it.cp_url,
          it.author,
          it.published_at,
          it.created_at,
          JSON.stringify(it.instruments),
          itemSha,
          fetchedAt,
          callId,
          page,
          pos,
          it.votes == null ? null : JSON.stringify(it.votes),
          it.panic_score,
        ),
    );
  }
  stmts.push(
    db.prepare(`UPDATE calls SET outcome = 'ok', status = ?1, duration_ms = ?2, bytes = ?3, body_sha256 = ?4 WHERE id = ?5`).bind(att.status, att.ms, att.bytes, att.sha256, callId),
  );
  try {
    await db.batch(stmts);
  } catch (e) {
    await db.prepare(`UPDATE calls SET outcome = 'store_error', status = ?1, body_sha256 = ?2, detail = ?3 WHERE id = ?4`).bind(att.status, att.sha256, String(e).slice(0, 300), callId).run();
    throw e;
  }
  return { overlap, fresh };
}
