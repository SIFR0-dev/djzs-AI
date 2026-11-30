/** Worker bindings. Secrets arrive through the same env object as [vars]; neither is read at module scope. */
export interface Env {
  DB: D1Database;
  /** Secret. The CryptoPanic API auth_token. Absent = no call is ever made (runs record `no_token`). */
  CRYPTOPANIC_TOKEN?: string;
  /** Secret. Bearer token for every /api route. Absent = every route answers 503 (fail closed). */
  INTAKE_TOKEN?: string;
  CP_BASE?: string;
  CP_PLAN?: string;
  CP_REGIONS?: string;
  QUOTA_CALLS?: string;
  QUOTA_WINDOW_DAYS?: string;
  DAILY_CALL_CAP?: string;
  MAX_PAGES_PER_RUN?: string;
  PAGE_DELAY_MS?: string;
  RETRY_DELAY_MS?: string;
  PAUSED?: string;
  COMPARE_SOURCES?: string;
  KALSHI_BASE?: string;
  POLYMARKET_BASE?: string;
}

export interface Instrument {
  code: string;
  title: string | null;
  slug: string | null;
}

/** One post from the CryptoPanic v2 posts endpoint, normalised. `raw` is the object exactly as parsed. */
export interface CpItem {
  id: number;
  title: string;
  description: string | null;
  published_at: string;
  created_at: string | null;
  kind: string | null;
  source_title: string | null;
  source_domain: string | null;
  source_type: string | null;
  source_region: string | null;
  original_url: string | null;
  cp_url: string | null;
  author: string | null;
  instruments: Instrument[];
  votes: unknown;
  panic_score: number | null;
  raw: Record<string, unknown>;
}
