import type { Env } from "./types";

// The live API names its valid paths in its own 404 (2026-11-29): /api/{growth|growth_weekly|enterprise}/v2/.
// The docs page still lists "developer", which the server no longer serves. The weekly trial plan is growth_weekly.
export const PLANS = ["growth_weekly", "growth", "enterprise"] as const;
export type Plan = (typeof PLANS)[number];

export interface Config {
  base: string;
  plan: Plan;
  regions: string;
  /** Hard cap on calls in any trailing window of `quotaWindowDays`. Set it just under the plan quota. */
  quotaCalls: number;
  quotaWindowDays: number;
  /** Hard cap on calls per UTC day. */
  dailyCap: number;
  maxPages: number;
  pageDelayMs: number;
  retryDelayMs: number;
  paused: boolean;
  /** Sources a packet must be checked against before it counts toward the trial (report.ts). */
  compareSources: string[];
  /** Venue lookups for a packet's venue_ref (packets.ts): the public endpoints Q3's Phase A uses. */
  kalshiBase: string;
  polymarketBase: string;
}

export class ConfigError extends Error {}

/** An https base URL with no trailing slash; plain http only for a localhost mock. */
function baseUrl(v: string | undefined, dflt: string, name: string): string {
  const base = (v ?? dflt).replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new ConfigError(`${name} must be https (plain http is allowed only for a localhost mock)`);
  return base;
}

function int(v: string | undefined, dflt: number, min: number, max: number, name: string): number {
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(v)}`);
  return n;
}

/**
 * Every value has a default that is safe for the one-week Growth trial. A malformed value throws
 * rather than falling back, so a typo in wrangler.toml stops the Worker instead of overspending.
 */
export function readConfig(env: Env): Config {
  const base = baseUrl(env.CP_BASE, "https://cryptopanic.com/api", "CP_BASE");
  const kalshiBase = baseUrl(env.KALSHI_BASE, "https://api.elections.kalshi.com/trade-api/v2", "KALSHI_BASE");
  const polymarketBase = baseUrl(env.POLYMARKET_BASE, "https://gamma-api.polymarket.com", "POLYMARKET_BASE");

  const plan = (env.CP_PLAN ?? "growth_weekly") as Plan;
  if (!PLANS.includes(plan)) throw new ConfigError(`CP_PLAN must be one of ${PLANS.join(", ")}`);

  const regions = env.CP_REGIONS ?? "en";
  if (!/^[a-z]{2}(,[a-z]{2})*$/.test(regions)) throw new ConfigError("CP_REGIONS must be comma-separated two-letter codes");

  const compareSources = (env.COMPARE_SOURCES ?? "surf_news,youtube_intake").split(",").map((s) => s.trim()).filter(Boolean);
  if (!compareSources.length || compareSources.some((s) => !/^[a-z0-9_]{2,40}$/.test(s))) throw new ConfigError("COMPARE_SOURCES must be comma-separated lowercase ids");

  const paused = (env.PAUSED ?? "false").toLowerCase();
  if (paused !== "true" && paused !== "false") throw new ConfigError("PAUSED must be true or false");

  return {
    base,
    plan,
    regions,
    quotaCalls: int(env.QUOTA_CALLS, 590, 1, 1_000_000, "QUOTA_CALLS"),
    quotaWindowDays: int(env.QUOTA_WINDOW_DAYS, 7, 1, 31, "QUOTA_WINDOW_DAYS"),
    dailyCap: int(env.DAILY_CALL_CAP, 90, 1, 100_000, "DAILY_CALL_CAP"),
    maxPages: int(env.MAX_PAGES_PER_RUN, 3, 1, 10, "MAX_PAGES_PER_RUN"),
    pageDelayMs: int(env.PAGE_DELAY_MS, 1100, 0, 10_000, "PAGE_DELAY_MS"),
    retryDelayMs: int(env.RETRY_DELAY_MS, 5000, 0, 15_000, "RETRY_DELAY_MS"),
    paused: paused === "true",
    compareSources,
    kalshiBase,
    polymarketBase,
  };
}
