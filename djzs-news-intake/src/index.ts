/**
 * djzs-news-intake — the Daily Narrative Scan's CryptoPanic intake (trial, from 2026-11-29).
 *
 * DISCOVERY ONLY. Nothing this Worker stores is record-bearing for Q3 (tests/q3/SCAN_SPEC.md §13): no
 * price, criterion, grade or source.text comes from here. A post is a lead; the scan reads the original
 * article and quotes that.
 *
 * Every route is behind `Authorization: Bearer <INTAKE_TOKEN>`. There is no public page: this is an
 * internal tool, not a surface. scripts/intake.mjs is the client.
 *
 * Surf (surf.ts, surfcheck.ts) is the comparison source, bound to the claims stored here: after each cron pull
 * the Worker searches Surf's news index for the newest claim-shaped stories, once each. Tape only, like the feed.
 */
import { Hono } from "hono";
import { budgetState } from "./budget";
import { ConfigError, readConfig } from "./config";
import { countUnderived, deriveNew, resetDerived } from "./derive";
import { createPacket, PACKET_RULE_VERSION, withdrawPacket } from "./packets";
import { runPull } from "./pull";
import { readExport, readQueue, toCsv } from "./queue";
import { buildReport, TRIAL_RULE } from "./report";
import { NEWS_RULE_VERSION } from "./rules";
import { SURF_RULE_VERSION } from "./surf";
import { listSearches, readSearch, runSurfPass, seatCheck, surfHealth } from "./surfcheck";
import type { Env } from "./types";
import { isoOrNull, redactSecrets, safeEqual } from "./util";
import { WORKER_VERSION } from "./version";

const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", async (c, next) => {
  const expected = c.env.INTAKE_TOKEN?.trim();
  if (!expected) return c.json({ error: "INTAKE_TOKEN is not set on this Worker" }, 503);
  const m = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("authorization") ?? "");
  if (!m || !safeEqual(m[1], expected)) return c.json({ error: "unauthorized" }, 401);
  await next();
});

const cfgOr400 = (env: Env) => {
  try {
    return { cfg: readConfig(env) };
  } catch (e) {
    if (e instanceof ConfigError) return { error: e.message };
    throw e;
  }
};

const intParam = (v: string | undefined, dflt: number, min: number, max: number) => {
  const n = Number(v);
  return v && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

app.get("/api/health", async (c) => {
  const now = new Date();
  const r = cfgOr400(c.env);
  if ("error" in r) return c.json({ ok: false, config_error: r.error }, 400);
  const { cfg } = r;
  const [budget, lastRun, lastOk, posts, underived, surf] = await Promise.all([
    budgetState(c.env.DB, cfg, now),
    c.env.DB.prepare(`SELECT id, trigger, started_at, finished_at, status, pages_fetched, new_posts, gap_open, note FROM runs ORDER BY started_at DESC LIMIT 1`).first(),
    c.env.DB.prepare(`SELECT MAX(requested_at) AS t FROM calls WHERE outcome = 'ok'`).first<{ t: string | null }>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM posts`).first<{ n: number }>(),
    countUnderived(c.env.DB),
    surfHealth(c.env.DB, cfg, c.env, now),
  ]);
  return c.json({
    ok: true,
    worker_version: WORKER_VERSION,
    rule_versions: { news: NEWS_RULE_VERSION, packet: PACKET_RULE_VERSION, trial: TRIAL_RULE.version, surf: SURF_RULE_VERSION },
    config: { plan: cfg.plan, regions: cfg.regions, quota_calls: cfg.quotaCalls, quota_window_days: cfg.quotaWindowDays, daily_cap: cfg.dailyCap, max_pages_per_run: cfg.maxPages, paused: cfg.paused, compare_sources: cfg.compareSources },
    cryptopanic_token_set: Boolean(c.env.CRYPTOPANIC_TOKEN?.trim()),
    budget,
    last_run: lastRun,
    last_ok_call_at: lastOk?.t ?? null,
    posts_total: posts?.n ?? 0,
    posts_underived: underived,
    surf,
  });
});

app.post("/api/pull", async (c) => c.json(await runPull(c.env, "manual")));

app.post("/api/derive", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { rebuild?: unknown; limit?: unknown };
  const limit = Number.isInteger(body.limit) ? Math.min(500, Math.max(1, body.limit as number)) : 200;
  const cleared = body.rebuild === true ? await resetDerived(c.env.DB) : 0;
  return c.json({ rule_version: NEWS_RULE_VERSION, cleared, ...(await deriveNew(c.env.DB, new Date(), limit)) });
});

app.get("/api/queue", async (c) => {
  const since = isoOrNull(c.req.query("since")) ?? new Date(Date.now() - 24 * 3_600_000).toISOString();
  return c.json(await readQueue(c.env.DB, since, c.req.query("all") === "1", intParam(c.req.query("limit"), 50, 1, 200)));
});

app.get("/api/export", async (c) => {
  const to = isoOrNull(c.req.query("to")) ?? new Date().toISOString();
  const from = isoOrNull(c.req.query("from")) ?? new Date(Date.parse(to) - 24 * 3_600_000).toISOString();
  const rows = await readExport(c.env.DB, from, to);
  if (c.req.query("format") === "csv") return c.body(toCsv(rows), 200, { "content-type": "text/csv; charset=utf-8" });
  return c.json({ from, to, rule_version: NEWS_RULE_VERSION, count: rows.length, posts: rows });
});

app.get("/api/pulls/:callId", async (c) => {
  const id = Number(c.req.param("callId"));
  if (!Number.isSafeInteger(id)) return c.json({ error: "callId must be an integer" }, 400);
  const row = await c.env.DB.prepare(`SELECT call_id, run_id, fetched_at, page, item_count, new_count, overlap_count, sha256, body FROM pulls WHERE call_id = ?1`).bind(id).first();
  return row ? c.json(row) : c.json({ error: "no pull for that call" }, 404);
});

app.get("/api/calls", async (c) => {
  const rows = await c.env.DB.prepare(`SELECT id, run_id, page, attempt, requested_at, outcome, status, duration_ms, bytes, body_sha256, detail, excerpt, retry_after_ms FROM calls ORDER BY id DESC LIMIT ?1`)
    .bind(intParam(c.req.query("limit"), 20, 1, 200))
    .all();
  return c.json({ calls: rows.results });
});

app.get("/api/runs", async (c) => {
  const rows = await c.env.DB.prepare(`SELECT * FROM runs ORDER BY started_at DESC LIMIT ?1`).bind(intParam(c.req.query("limit"), 20, 1, 200)).all();
  return c.json({ runs: rows.results });
});

app.post("/api/packets", async (c) => {
  const r = cfgOr400(c.env);
  if ("error" in r) return c.json({ error: r.error }, 400);
  const body = await c.req.json().catch(() => null);
  const out = await createPacket(c.env.DB, r.cfg, body, new Date());
  return c.json(out.body, out.status as 201);
});

app.get("/api/packets", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT k.id, k.post_id, k.filed_at, k.state, k.counted, k.missed_by_all, k.claim_quote, k.falsifier_quote, k.horizon_quote, k.venue_ref, k.quote_source, k.source_url, k.checks, k.note, k.packet_sha256, k.venue_check, k.withdrawn_at, k.withdrawn_reason, p.title, p.original_url
     FROM packets k JOIN posts p ON p.id = k.post_id ORDER BY k.id DESC LIMIT ?1`,
  )
    .bind(intParam(c.req.query("limit"), 100, 1, 500))
    .all();
  return c.json({ packets: rows.results });
});

app.post("/api/packets/:id/withdraw", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id)) return c.json({ error: "id must be an integer" }, 400);
  const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
  const out = await withdrawPacket(c.env.DB, id, body.reason, new Date());
  return c.json(out.body, out.status as 200);
});

// Surf. A pass on demand (`min_age_minutes: 0` reaches stories the cron would leave for its next run), the seat's
// own check for one post, and the stored searches with their hits.
app.post("/api/surf/run", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { min_age_minutes?: unknown };
  const m = body.min_age_minutes;
  if (m !== undefined && !(Number.isInteger(m) && (m as number) >= 0 && (m as number) <= 1440)) return c.json({ error: "min_age_minutes must be an integer in [0, 1440]" }, 400);
  return c.json(await runSurfPass(c.env, null, { minAgeMinutes: m as number | undefined }));
});

app.post("/api/surf/check", async (c) => {
  const out = await seatCheck(c.env, await c.req.json().catch(() => null));
  return c.json(out.body, out.status as 201);
});

app.get("/api/surf/searches", async (c) => {
  const p = c.req.query("post_id");
  const postId = p && /^\d+$/.test(p) ? Number(p) : null;
  if (p && postId == null) return c.json({ error: "post_id must be an integer" }, 400);
  return c.json({ searches: await listSearches(c.env.DB, postId, intParam(c.req.query("limit"), 20, 1, 200)) });
});

app.get("/api/surf/searches/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id)) return c.json({ error: "id must be an integer" }, 400);
  const row = await readSearch(c.env.DB, id, c.req.query("body") === "1");
  return row ? c.json(row) : c.json({ error: "no Surf search with that id" }, 404);
});

app.get("/api/report", async (c) => {
  const r = cfgOr400(c.env);
  if ("error" in r) return c.json({ error: r.error }, 400);
  return c.json(await buildReport(c.env.DB, r.cfg, new Date(), isoOrNull(c.req.query("from")), isoOrNull(c.req.query("to"))));
});

app.notFound((c) => c.json({ error: "not found" }, 404));
app.onError((err, c) => {
  const msg = redactSecrets(String(err), c.env);
  console.error(JSON.stringify({ evt: "error", path: new URL(c.req.url).pathname, msg: msg.slice(0, 500) }));
  return c.json({ error: "internal", detail: msg.slice(0, 300) }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    let runId: string | null = null;
    try {
      const s = await runPull(env, "cron");
      runId = s.run_id;
      console.log(JSON.stringify({ evt: "run", run_id: s.run_id, status: s.status, pages: s.pages_fetched, new_posts: s.new_posts, gap_open: s.gap_open, calls: s.calls, note: s.note, derive: s.derive }));
    } catch (e) {
      console.error(JSON.stringify({ evt: "run_failed", msg: redactSecrets(String(e), env).slice(0, 500) }));
    }
    // After the pull, on its own: a Surf failure never touches the CryptoPanic receipts, and a failed pull still
    // leaves earlier stories to search.
    try {
      const p = await runSurfPass(env, runId);
      console.log(JSON.stringify({ evt: "surf", run_id: runId, status: p.status, eligible: p.eligible_stories, searched: p.searched.map((x) => ({ id: x.id, post_id: x.post_id, outcome: x.outcome, hits: x.hits })), skipped: p.skipped, credits_today: p.credits_today, note: p.note }));
    } catch (e) {
      console.error(JSON.stringify({ evt: "surf_failed", msg: redactSecrets(String(e), env).slice(0, 500) }));
    }
  },
};
