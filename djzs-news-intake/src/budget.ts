/**
 * Call budget. Two hard caps, both counted from the `calls` ledger:
 *   - at most `quotaCalls` calls in ANY trailing window of `quotaWindowDays` days;
 *   - at most `dailyCap` calls per UTC day.
 * A trailing-window cap at or under the plan's quota can never overrun the plan, whatever day the
 * provider's own billing period starts on. Retries count: every request is a call.
 *
 * The reservation is ONE statement: the row is inserted only if both counts are under their caps, and
 * D1 serialises writes, so a cron run and a manual pull cannot both slip past the same last slot.
 * The row is written before the request goes out, so a request that dies mid-flight is still counted.
 */
import type { Config } from "./config";

export function windowStart(cfg: Config, now: Date): string {
  return new Date(now.getTime() - cfg.quotaWindowDays * 86_400_000).toISOString();
}
export const dayStart = (now: Date): string => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

export async function reserveCall(db: D1Database, cfg: Config, runId: string, page: number, attempt: number, urlRedacted: string, now: Date): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO calls (run_id, page, attempt, requested_at, url_redacted, outcome)
       SELECT ?1, ?2, ?3, ?4, ?5, 'pending'
       WHERE (SELECT COUNT(*) FROM calls WHERE requested_at >= ?6) < ?7
         AND (SELECT COUNT(*) FROM calls WHERE requested_at >= ?8) < ?9
       RETURNING id`,
    )
    .bind(runId, page, attempt, now.toISOString(), urlRedacted, windowStart(cfg, now), cfg.quotaCalls, dayStart(now), cfg.dailyCap)
    .first<{ id: number }>();
  return row?.id ?? null;
}

export interface BudgetState {
  window_used: number;
  window_cap: number;
  window_days: number;
  today_used: number;
  today_cap: number;
}

export async function budgetState(db: D1Database, cfg: Config, now: Date): Promise<BudgetState> {
  const r = await db
    .prepare(`SELECT (SELECT COUNT(*) FROM calls WHERE requested_at >= ?1) AS w, (SELECT COUNT(*) FROM calls WHERE requested_at >= ?2) AS d`)
    .bind(windowStart(cfg, now), dayStart(now))
    .first<{ w: number; d: number }>();
  return { window_used: r?.w ?? 0, window_cap: cfg.quotaCalls, window_days: cfg.quotaWindowDays, today_used: r?.d ?? 0, today_cap: cfg.dailyCap };
}
