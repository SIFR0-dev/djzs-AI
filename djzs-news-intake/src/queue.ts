/**
 * Read side for the scan seat: the reading queue (stories, ranked) and the raw export.
 * Ranking is an order to read in, nothing more: falsifier wording first, then a venue tie, then claim
 * shape, then how many distinct sources carried the story.
 */
import { NEWS_RULE_VERSION } from "./rules";

interface Row {
  id: number;
  title: string;
  description: string | null;
  source_title: string | null;
  source_domain: string | null;
  source_type: string | null;
  original_url: string | null;
  cp_url: string | null;
  published_at: string;
  created_at: string | null;
  first_seen_at: string;
  item_sha256: string;
  first_call_id: number;
  source_class: string;
  tickers: string;
  dropped_tags: string;
  on_topic: number;
  promo: number;
  is_question: number;
  claim_shape: number;
  falsifier_shape: number;
  venue_tie: number;
  signals: string;
  story_key: number;
}

const SELECT_JOINED = `SELECT p.id, p.title, p.description, p.source_title, p.source_domain, p.source_type, p.original_url, p.cp_url, p.published_at, p.created_at,
  p.first_seen_at, p.item_sha256, p.first_call_id, d.source_class, d.tickers, d.dropped_tags, d.on_topic, d.promo, d.is_question, d.claim_shape,
  d.falsifier_shape, d.venue_tie, d.signals, d.story_key
  FROM posts p JOIN derived d ON d.post_id = p.id AND d.rule_version = ?1`;

const sourceId = (r: Pick<Row, "source_type" | "source_title" | "source_domain">) => `${r.source_type ?? ""}:${r.source_title ?? r.source_domain ?? ""}`;

export async function readQueue(db: D1Database, since: string, includeAll: boolean, limit: number) {
  const fresh = (await db.prepare(`SELECT DISTINCT d.story_key FROM posts p JOIN derived d ON d.post_id = p.id AND d.rule_version = ?1 WHERE p.first_seen_at >= ?2`).bind(NEWS_RULE_VERSION, since).all<{ story_key: number }>()).results;
  if (!fresh.length) return { since, rule_version: NEWS_RULE_VERSION, stories: [] };
  const members = (await db.prepare(`${SELECT_JOINED} WHERE d.story_key IN (SELECT value FROM json_each(?2)) ORDER BY p.published_at`).bind(NEWS_RULE_VERSION, JSON.stringify(fresh.map((f) => f.story_key))).all<Row>()).results;
  const byKey = new Map<number, Row[]>();
  for (const m of members) (byKey.get(m.story_key) ?? byKey.set(m.story_key, []).get(m.story_key)!).push(m);

  const stories = [...byKey.entries()].map(([key, rows]) => {
    const firstPub = rows.reduce((a, r) => (r.published_at < a ? r.published_at : a), rows[0].published_at);
    const sources = new Set(rows.map(sourceId));
    const firstHour = new Set(rows.filter((r) => Date.parse(r.published_at) - Date.parse(firstPub) <= 3_600_000).map(sourceId));
    const tickers = new Set<string>();
    for (const r of rows) for (const t of JSON.parse(r.tickers) as string[]) tickers.add(t);
    const any = (k: keyof Row) => rows.some((r) => r[k] === 1);
    return {
      story_key: key,
      flags: { falsifier: any("falsifier_shape"), venue: any("venue_tie"), claim: any("claim_shape"), on_topic: any("on_topic"), promo_only: rows.every((r) => r.promo === 1) },
      posts: rows.length,
      distinct_sources: sources.size,
      sources_in_first_hour: firstHour.size,
      first_published_at: firstPub,
      last_seen_at: rows.reduce((a, r) => (r.first_seen_at > a ? r.first_seen_at : a), rows[0].first_seen_at),
      tickers: [...tickers].sort(),
      members: rows.map((r) => ({
        id: r.id,
        title: r.title,
        source: r.source_title ?? r.source_domain,
        source_class: r.source_class,
        original_url: r.original_url,
        published_at: r.published_at,
        first_seen_at: r.first_seen_at,
        signals: JSON.parse(r.signals) as string[],
      })),
    };
  });
  const kept = includeAll ? stories : stories.filter((s) => s.flags.on_topic && !s.flags.promo_only);
  kept.sort(
    (a, b) =>
      Number(b.flags.falsifier) - Number(a.flags.falsifier) ||
      Number(b.flags.venue) - Number(a.flags.venue) ||
      Number(b.flags.claim) - Number(a.flags.claim) ||
      b.distinct_sources - a.distinct_sources ||
      (a.last_seen_at < b.last_seen_at ? 1 : a.last_seen_at > b.last_seen_at ? -1 : 0),
  );
  return { since, rule_version: NEWS_RULE_VERSION, total_stories: stories.length, shown: Math.min(kept.length, limit), stories: kept.slice(0, limit) };
}

export const EXPORT_COLUMNS = [
  "id", "first_seen_at", "published_at", "created_at", "ingest_lag_min", "source_class", "source_type", "source", "title", "original_url", "cp_url",
  "tickers", "dropped_tags", "on_topic", "promo", "is_question", "claim_shape", "falsifier_shape", "venue_tie", "signals", "story_key", "item_sha256", "first_call_id",
] as const;

export async function readExport(db: D1Database, from: string, to: string) {
  const rows = (await db.prepare(`${SELECT_JOINED} WHERE p.first_seen_at >= ?2 AND p.first_seen_at < ?3 ORDER BY p.first_seen_at, p.id LIMIT 20000`).bind(NEWS_RULE_VERSION, from, to).all<Row>()).results;
  return rows.map((r) => ({
    id: r.id,
    first_seen_at: r.first_seen_at,
    published_at: r.published_at,
    created_at: r.created_at,
    ingest_lag_min: r.created_at ? Math.round(((Date.parse(r.created_at) - Date.parse(r.published_at)) / 60_000) * 100) / 100 : null,
    source_class: r.source_class,
    source_type: r.source_type,
    source: r.source_title ?? r.source_domain,
    title: r.title,
    original_url: r.original_url,
    cp_url: r.cp_url,
    tickers: JSON.parse(r.tickers) as string[],
    dropped_tags: JSON.parse(r.dropped_tags) as string[],
    on_topic: r.on_topic === 1,
    promo: r.promo === 1,
    is_question: r.is_question === 1,
    claim_shape: r.claim_shape === 1,
    falsifier_shape: r.falsifier_shape === 1,
    venue_tie: r.venue_tie === 1,
    signals: JSON.parse(r.signals) as string[],
    story_key: r.story_key,
    item_sha256: r.item_sha256,
    first_call_id: r.first_call_id,
  }));
}

export function toCsv(rows: Record<string, unknown>[]): string {
  const esc = (v: unknown) => {
    const s = v == null ? "" : Array.isArray(v) ? v.join(" ") : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [EXPORT_COLUMNS.join(","), ...rows.map((r) => EXPORT_COLUMNS.map((c) => esc(r[c])).join(","))].join("\n") + "\n";
}
