-- djzs-news-intake schema v3 (2026-12-01, DJZS-SURF-v1.0): Surf news searches, bound to claims in this intake.
-- `surf_searches` is the Surf budget ledger and the receipt of every search, like `calls` is for CryptoPanic: the row
-- is written before the request goes out, and an answered search keeps its body byte-for-byte with its sha256.
-- `surf_hits` is the same answer, one row per article, so the desk can read it with plain SQL. Every Surf field is a
-- LEAD, never a receipt (PROTOCOL v1.4 rules 1 and 3): titles are Surf's rendering, and nothing here is quoted.

CREATE TABLE surf_searches (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL,              -- auto: the DJZS-SURF rule chose the story and the words · seat: a person's own words
  run_id        TEXT,                       -- the cron run that made an auto search; null otherwise
  post_id       INTEGER NOT NULL,           -- the post the search is for
  story_key     INTEGER,                    -- that post's story when it was searched
  rule_version  TEXT NOT NULL,              -- DJZS-SURF-v1.0
  query         TEXT NOT NULL,              -- the words sent as q
  from_date     TEXT NOT NULL,              -- YYYY-MM-DD sent as from
  sort_by       TEXT NOT NULL,              -- relevance
  result_limit  INTEGER NOT NULL,
  requested_at  TEXT NOT NULL,              -- written BEFORE the request: the reservation, and when the search ran
  outcome       TEXT NOT NULL,              -- pending | ok | http_error | parse_error | schema_error | network_error | too_large | store_error
  status        INTEGER,
  error_code    TEXT,                       -- Surf's error.code on a refusal (UNAUTHORIZED, PAID_BALANCE_ZERO, RATE_LIMITED, ...)
  duration_ms   INTEGER,
  bytes         INTEGER,
  credits_used  INTEGER,                    -- meta.credits_used; NULL until answered, and the budget counts NULL as 1
  cached        INTEGER,
  total         INTEGER,                    -- meta.total: articles matching the WORDS, not articles carrying the claim
  empty_reason  TEXT,
  hit_count     INTEGER,
  url_match     INTEGER,                    -- hint: 1 when a hit links the post's own original_url
  best_overlap  REAL,                       -- hint: the closest headline overlap among the hits, 0 to 1
  body          TEXT,                       -- the response body as received (the key never appears in it; redacted if it did)
  body_sha256   TEXT,                       -- sha256(body), hex
  detail        TEXT,
  excerpt       TEXT
);
CREATE INDEX surf_searches_requested_at ON surf_searches (requested_at);
CREATE INDEX surf_searches_post ON surf_searches (post_id);
CREATE INDEX surf_searches_story ON surf_searches (story_key);

CREATE TABLE surf_hits (
  search_id     INTEGER NOT NULL,
  rank          INTEGER NOT NULL,           -- 1-based, in Surf's order (best match first)
  article_id    TEXT,
  title         TEXT NOT NULL,              -- Surf's rendering of the headline: a lead, never a quote
  source        TEXT,                       -- the outlet as Surf names it
  url           TEXT,
  published_at  TEXT,                       -- ISO UTC, from Surf's unix seconds
  overlap       REAL NOT NULL,              -- hint: headline overlap with the post, 0 to 1
  url_match     INTEGER NOT NULL,           -- hint: 1 when this is the post's own article
  PRIMARY KEY (search_id, rank)
);
CREATE INDEX surf_hits_url ON surf_hits (url);
