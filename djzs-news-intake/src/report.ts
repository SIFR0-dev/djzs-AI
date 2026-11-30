/**
 * The trial grade (final on day 8, when filing for the 7-day window closes). The rule below was written down on 2026-11-29, before the first pull, and is a
 * constant so that changing it is a visible commit, not a setting someone flips after seeing the data.
 */
import type { Config } from "./config";
import { missedByAll, type PacketCheck } from "./packets";
import { NEWS_RULE_VERSION } from "./rules";
import { minutesBetween, quantile, round } from "./util";

export const TRIAL_RULE = Object.freeze({
  version: "DJZS-NEWS-TRIAL-v1.1",
  registered: "2026-11-29",
  // v1.0 graded PASS on one headline echoed by seven outlets, misses nobody evidenced, a venue nothing
  // checked, a packet filed after the window closed, and a median carried by zero-lag rows (reproduced
  // in workerd by test/regression-trial.mjs). v1.1 was registered the same day, before the first pull.
  amended_from: "DJZS-NEWS-TRIAL-v1.0",
  window_days: 7,
  filing_grace_hours: 24,
  claims_min: 7,
  latency_median_max_minutes: 10,
  claims_counted_when: [
    "a packet on a post first seen inside the window, not withdrawn, that carries a verbatim falsifier or a venue tie that binds (the claim names a level or a date, and a Kalshi or Polymarket ref resolves on the venue), and that every comparison source was checked for and did not have",
    "counted once per story: packets on posts the DJZS-NEWS rules group into one story are one claim, and a packet on a post the rules have not processed yet keeps the grade INCOMPLETE",
    "filed before filing closes, 24 hours after the window does, so the last day's posts can reach one daily scan; the grade is final only once filing has closed",
  ],
  latency_measured_as:
    "median of (created_at - published_at), in minutes, over posts first seen inside the window whose created_at is later than published_at; rows with zero lag (no publish time of their own, so both stamps match) or negative lag (a misdated source) are reported and left out, because they would carry the median whatever the real lag is",
  window_starts_at: "the first accepted page (the first call with outcome ok), unless ?from is given",
});

/** A packet as the grade reads it. `story_key` is null when the post has not been through the derive pass. */
export interface GradePacket {
  id: number;
  post_id: number;
  state: string;
  checks: string;
  withdrawn_at: string | null;
  filed_at: string;
  story_key: number | null;
}

/**
 * Count the trial's claims. Pure, so the rule is testable without a database. A story counts once
 * however many outlets carried it: seven echoes of one headline are one claim, not seven.
 */
export function gradePackets(packets: GradePacket[], compareSources: string[], filingClosesAt: string) {
  let open = 0;
  let withdrawn = 0;
  let unchecked = 0;
  let qualifying = 0;
  let awaitingDerive = 0;
  let filedLate = 0;
  const byState: Record<string, number> = {};
  const stories = new Set<number>();
  for (const k of packets) {
    if (k.withdrawn_at) {
      withdrawn++;
      continue;
    }
    open++;
    byState[k.state] = (byState[k.state] ?? 0) + 1;
    if (k.filed_at >= filingClosesAt) {
      filedLate++;
      continue;
    }
    const checks = JSON.parse(k.checks) as PacketCheck[];
    if (!compareSources.every((s) => checks.some((c) => c.source === s))) unchecked++;
    if (k.state === "WAIT" || !missedByAll(checks, compareSources)) continue;
    if (k.story_key == null) {
      awaitingDerive++;
      continue;
    }
    qualifying++;
    stories.add(k.story_key);
  }
  return {
    open,
    withdrawn,
    by_state: byState,
    missing_a_comparison_check: unchecked,
    filed_after_filing_closed: filedLate,
    qualifying_packets: qualifying,
    awaiting_derive: awaitingDerive,
    counted: stories.size,
    counted_story_keys: [...stories].sort((a, b) => a - b),
  };
}

/** The latency the grade uses: only rows with a publish time of their own (lag > 0). Pure, so it is testable. */
export function latencyForGrade(lags: number[]): { median: number | null; rows_used: number; rows_left_out: number } {
  const timed = lags.filter((l) => l > 0);
  return { median: quantile(timed, 0.5), rows_used: timed.length, rows_left_out: lags.length - timed.length };
}

const CRON_FIRES_PER_HOUR = 3; // wrangler.toml: "7,27,47 * * * *"

interface PostRow {
  id: number;
  published_at: string;
  created_at: string | null;
  first_seen_at: string;
  source_type: string | null;
  source_title: string | null;
  source_domain: string | null;
  source_class: string | null;
  on_topic: number | null;
  promo: number | null;
  story_key: number | null;
}

function stats(xs: number[]) {
  return {
    n: xs.length,
    median: round(quantile(xs, 0.5)),
    p25: round(quantile(xs, 0.25)),
    p75: round(quantile(xs, 0.75)),
    p90: round(quantile(xs, 0.9)),
  };
}

export async function buildReport(db: D1Database, cfg: Config, now: Date, fromQ?: string | null, toQ?: string | null): Promise<Record<string, unknown>> {
  let from = fromQ ?? null;
  if (!from) {
    const r = await db.prepare(`SELECT MIN(requested_at) AS t FROM calls WHERE outcome = 'ok'`).first<{ t: string | null }>();
    from = r?.t ?? null;
  }
  if (!from) return { trial_rule: TRIAL_RULE, status: "NOT_STARTED", plain: "No page has been accepted yet, so the trial window has not started." };
  const to = toQ ?? new Date(Date.parse(from) + TRIAL_RULE.window_days * 86_400_000).toISOString();
  const filingCloses = new Date(Date.parse(to) + TRIAL_RULE.filing_grace_hours * 3_600_000).toISOString();
  const windowClosed = now.toISOString() >= to;
  const complete = now.toISOString() >= filingCloses;
  const effectiveEnd = windowClosed ? to : now.toISOString();

  const calls = (await db.prepare(`SELECT outcome, status, COUNT(*) AS n FROM calls WHERE requested_at >= ?1 AND requested_at < ?2 GROUP BY outcome, status`).bind(from, to).all<{ outcome: string; status: number | null; n: number }>()).results;
  const runs = (await db.prepare(`SELECT trigger, status, COUNT(*) AS n, SUM(gap_open) AS gaps FROM runs WHERE started_at >= ?1 AND started_at < ?2 GROUP BY trigger, status`).bind(from, to).all<{ trigger: string; status: string; n: number; gaps: number }>()).results;
  const posts = (
    await db
      .prepare(
        `SELECT p.id, p.published_at, p.created_at, p.first_seen_at, p.source_type, p.source_title, p.source_domain, d.source_class, d.on_topic, d.promo, d.story_key
         FROM posts p LEFT JOIN derived d ON d.post_id = p.id AND d.rule_version = ?3
         WHERE p.first_seen_at >= ?1 AND p.first_seen_at < ?2`,
      )
      .bind(from, to, NEWS_RULE_VERSION)
      .all<PostRow>()
  ).results;
  const packets = (
    await db
      .prepare(
        `SELECT k.id, k.post_id, k.state, k.checks, k.withdrawn_at, k.filed_at, d.story_key
         FROM packets k JOIN posts p ON p.id = k.post_id LEFT JOIN derived d ON d.post_id = k.post_id AND d.rule_version = ?3
         WHERE p.first_seen_at >= ?1 AND p.first_seen_at < ?2`,
      )
      .bind(from, to, NEWS_RULE_VERSION)
      .all<GradePacket>()
  ).results;

  // calls and runs
  const callTotals: Record<string, number> = {};
  let callCount = 0;
  for (const c of calls) {
    const k = c.outcome === "ok" ? "ok" : `${c.outcome}${c.status ? `_${c.status}` : ""}`;
    callTotals[k] = (callTotals[k] ?? 0) + c.n;
    callCount += c.n;
  }
  const runTotals: Record<string, number> = {};
  let cronRuns = 0;
  let gapRuns = 0;
  for (const r of runs) {
    runTotals[r.status] = (runTotals[r.status] ?? 0) + r.n;
    if (r.trigger === "cron") cronRuns += r.n;
    gapRuns += r.gaps ?? 0;
  }
  const hours = Math.max(0, (Date.parse(effectiveEnd) - Date.parse(from)) / 3_600_000);
  const cronExpected = Math.floor(hours * CRON_FIRES_PER_HOUR);

  // latency
  const lag: number[] = [];
  const pollLag: number[] = [];
  const endToEnd: number[] = [];
  const lagByClass: Record<string, number[]> = {};
  let zero = 0;
  let negative = 0;
  let over20 = 0;
  for (const p of posts) {
    endToEnd.push(minutesBetween(p.published_at, p.first_seen_at));
    if (!p.created_at) continue;
    const l = minutesBetween(p.published_at, p.created_at);
    lag.push(l);
    pollLag.push(minutesBetween(p.created_at, p.first_seen_at));
    if (l === 0) zero++;
    if (l < 0) negative++;
    if (l > 20) over20++;
    const cls = p.source_class ?? "underived";
    (lagByClass[cls] ??= []).push(l);
  }
  const share = (n: number) => (lag.length ? round(n / lag.length, 3) : null);

  // posts and stories
  const byClass: Record<string, number> = {};
  const storyKeys = new Set<number>();
  const storySources = new Map<number, Set<string>>();
  let onTopic = 0;
  let promo = 0;
  let underived = 0;
  for (const p of posts) {
    if (p.source_class == null) {
      underived++;
      continue;
    }
    byClass[p.source_class] = (byClass[p.source_class] ?? 0) + 1;
    if (p.promo) promo++;
    if (p.on_topic) {
      onTopic++;
      storyKeys.add(p.story_key!);
      const s = storySources.get(p.story_key!) ?? new Set<string>();
      s.add(`${p.source_type ?? ""}:${p.source_title ?? p.source_domain ?? ""}`);
      storySources.set(p.story_key!, s);
    }
  }
  const multiSource = [...storySources.values()].filter((s) => s.size >= 2).length;

  // packets
  const g = gradePackets(packets, cfg.compareSources, filingCloses);
  const counted = g.counted;

  const lat = latencyForGrade(lag);
  const median = lat.median;
  const claimsPass = counted >= TRIAL_RULE.claims_min;
  const latencyPass = median != null && median <= TRIAL_RULE.latency_median_max_minutes;
  const waitingOnDerive = complete && g.awaiting_derive > 0;
  const result = !complete || waitingOnDerive ? "INCOMPLETE" : claimsPass && latencyPass ? "PASS" : "FAIL";
  const medTxt = median == null ? "no latency data from timestamped posts" : `median ingest lag ${round(median)} min over timestamped posts (max ${TRIAL_RULE.latency_median_max_minutes})`;
  const claimTxt = `${counted} counted claims, one per story (need ${TRIAL_RULE.claims_min})`;
  const plain = waitingOnDerive
    ? `Not final: ${g.awaiting_derive} packets are on posts the rules have not processed. Run: node scripts/intake.mjs derive, then report again.`
    : result === "INCOMPLETE"
      ? `So far: ${claimTxt}, ${medTxt}. Posts count until ${to}; packets filed until ${filingCloses}.`
      : result === "PASS"
        ? `PASS: ${claimTxt} and ${medTxt}. Move to the monthly Growth plan; commit to annual only after a quarter.`
        : `FAIL: ${claimTxt} and ${medTxt}. Cancel the plan.`;

  return {
    trial_rule: TRIAL_RULE,
    news_rule_version: NEWS_RULE_VERSION,
    comparison_sources: cfg.compareSources,
    window: { from, to, filing_closes: filingCloses, complete, measured_until: effectiveEnd },
    verdict: {
      result,
      plain,
      claims: { counted, min: TRIAL_RULE.claims_min, pass: claimsPass },
      latency: { median_minutes: round(median), max_minutes: TRIAL_RULE.latency_median_max_minutes, pass: latencyPass, rows_used: lat.rows_used, rows_left_out: lat.rows_left_out },
    },
    calls: { total: callCount, by_outcome: callTotals },
    coverage: {
      runs_by_status: runTotals,
      cron_runs: cronRuns,
      cron_fires_expected: cronExpected,
      runs_with_gap_open: gapRuns,
      note: gapRuns ? "A run with the gap open ended without reaching a post it already had, so posts may be missing between runs. Missing posts can only lower the claim count." : null,
    },
    posts: { first_seen_in_window: posts.length, underived, by_source_class: byClass, on_topic: onTopic, promo, on_topic_stories: storyKeys.size, stories_with_2plus_sources: multiSource },
    latency_minutes: {
      ingest_lag: { ...stats(lag), share_exactly_zero: share(zero), share_negative: share(negative), share_over_20: share(over20) },
      ingest_lag_timestamped: stats(lag.filter((l) => l > 0)),
      ingest_lag_median_by_source_class: Object.fromEntries(Object.entries(lagByClass).map(([k, v]) => [k, round(quantile(v, 0.5))])),
      poll_lag: stats(pollLag),
      end_to_end: stats(endToEnd),
      notes: [
        "ingest_lag = created_at - published_at, over every row: how long CryptoPanic took to list a post. The pass rule reads ingest_lag_timestamped, the rows with lag above zero.",
        "poll_lag = first_seen_at - created_at: how long this Worker took to see it, bounded by the 20-minute cron.",
        "share_exactly_zero is the rows left out: sources with no publish time of their own, which CryptoPanic stamps the same twice. Past half, they alone would make the median 0.",
        "If the feed sorts by publish time, a post CryptoPanic lists late can sort below the post where a run stops and never be seen, so the measured lag leans low; share_over_20 is the indicator.",
      ],
    },
    packets: g,
  };
}
