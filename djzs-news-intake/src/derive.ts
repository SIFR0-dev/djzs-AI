/**
 * The derive pass: apply the current rules (rules.ts) to every stored post that has no row yet for the
 * current NEWS_RULE_VERSION, oldest first, and keep story keys consistent across runs.
 *
 * Five queries per call whatever the batch size (pending, window, one json_each insert, at most one
 * json_each update, remaining), so a cron invocation stays far inside D1's per-invocation query limit.
 * Posts are always processed as an ordered prefix of (first_seen_at, id): an incremental run and a full
 * rebuild therefore assign the same stories.
 */
import { features, NEWS_RULE_VERSION, STORY_WINDOW_MS, StoryWindow } from "./rules";
import type { Instrument } from "./types";

interface PendingRow {
  id: number;
  title: string;
  description: string | null;
  kind: string | null;
  source_type: string | null;
  source_domain: string | null;
  instruments: string;
  first_seen_at: string;
}

export interface DeriveResult {
  processed: number;
  remaining: number;
  merges: number;
}

const UNDERIVED = `FROM posts p LEFT JOIN derived d ON d.post_id = p.id AND d.rule_version = ?1 WHERE d.post_id IS NULL`;

export async function countUnderived(db: D1Database): Promise<number> {
  const r = await db.prepare(`SELECT COUNT(*) AS n ${UNDERIVED}`).bind(NEWS_RULE_VERSION).first<{ n: number }>();
  return r?.n ?? 0;
}

export async function deriveNew(db: D1Database, now: Date, limit = 200): Promise<DeriveResult> {
  const V = NEWS_RULE_VERSION;
  const pending = (
    await db
      .prepare(`SELECT p.id, p.title, p.description, p.kind, p.source_type, p.source_domain, p.instruments, p.first_seen_at ${UNDERIVED} ORDER BY p.first_seen_at, p.id LIMIT ?2`)
      .bind(V, limit)
      .all<PendingRow>()
  ).results;
  if (!pending.length) return { processed: 0, remaining: 0, merges: 0 };

  const from = new Date(Date.parse(pending[0].first_seen_at) - STORY_WINDOW_MS).toISOString();
  const win = (
    await db
      .prepare(`SELECT post_id, first_seen_at, tokens, story_key FROM derived WHERE rule_version = ?1 AND first_seen_at >= ?2 ORDER BY first_seen_at, post_id`)
      .bind(V, from)
      .all<{ post_id: number; first_seen_at: string; tokens: string; story_key: number }>()
  ).results;
  const sw = new StoryWindow();
  for (const r of win) sw.load({ id: r.post_id, seenMs: Date.parse(r.first_seen_at), tokens: JSON.parse(r.tokens) as string[], key: r.story_key });

  const parent = new Map<number, number>(); // a story key merged away -> the key it merged into
  const resolve = (k: number) => {
    while (parent.has(k)) k = parent.get(k)!;
    return k;
  };
  const rows: Record<string, string | number>[] = [];
  let merges = 0;
  for (const p of pending) {
    const f = features({ ...p, instruments: JSON.parse(p.instruments) as Instrument[] });
    const g = sw.add({ id: p.id, seenMs: Date.parse(p.first_seen_at), tokens: f.tokens });
    for (const m of g.merged) {
      parent.set(m, g.key);
      merges++;
    }
    rows.push({
      post_id: p.id,
      first_seen_at: p.first_seen_at,
      source_class: f.source_class,
      tickers: JSON.stringify(f.tickers),
      dropped_tags: JSON.stringify(f.dropped_tags),
      on_topic: f.on_topic ? 1 : 0,
      promo: f.promo ? 1 : 0,
      is_question: f.is_question ? 1 : 0,
      claim_shape: f.claim_shape ? 1 : 0,
      falsifier_shape: f.falsifier_shape ? 1 : 0,
      venue_tie: f.venue_tie ? 1 : 0,
      signals: JSON.stringify(f.signals),
      tokens: JSON.stringify(f.tokens),
      story_key: g.key,
    });
  }
  for (const r of rows) r.story_key = resolve(r.story_key as number);
  const mapping = [...parent.keys()].map((k) => ({ from: k, to: resolve(k) })).filter((m) => m.from !== m.to);

  const col = (k: string) => `json_extract(value, '$.${k}')`;
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO derived (post_id, rule_version, first_seen_at, source_class, tickers, dropped_tags, on_topic, promo, is_question, claim_shape, falsifier_shape, venue_tie, signals, tokens, story_key, computed_at)
         SELECT ${col("post_id")}, ?1, ${col("first_seen_at")}, ${col("source_class")}, ${col("tickers")}, ${col("dropped_tags")}, ${col("on_topic")}, ${col("promo")},
                ${col("is_question")}, ${col("claim_shape")}, ${col("falsifier_shape")}, ${col("venue_tie")}, ${col("signals")}, ${col("tokens")}, ${col("story_key")}, ?2
         FROM json_each(?3) WHERE true
         ON CONFLICT (post_id, rule_version) DO NOTHING`,
      )
      .bind(V, now.toISOString(), JSON.stringify(rows)),
  ];
  if (mapping.length) {
    stmts.push(
      db
        .prepare(
          `UPDATE derived SET story_key = (SELECT json_extract(m.value, '$.to') FROM json_each(?2) AS m WHERE json_extract(m.value, '$.from') = derived.story_key)
           WHERE rule_version = ?1 AND story_key IN (SELECT json_extract(value, '$.from') FROM json_each(?2))`,
        )
        .bind(V, JSON.stringify(mapping)),
    );
  }
  await db.batch(stmts);
  return { processed: rows.length, remaining: await countUnderived(db), merges };
}

/** Drop every derived row of the current version. The next deriveNew calls rebuild it from posts. */
export async function resetDerived(db: D1Database): Promise<number> {
  const r = await db.prepare(`DELETE FROM derived WHERE rule_version = ?1`).bind(NEWS_RULE_VERSION).run();
  return r.meta.changes ?? 0;
}
