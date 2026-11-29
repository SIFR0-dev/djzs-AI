-- djzs-news-intake schema v1 (2026-11-29).
-- Receipts first: `calls` is the budget ledger and the record of every HTTP request; `pulls` keeps each
-- accepted page byte-for-byte (auth token redacted) with its sha256; `posts` keeps one row per post id
-- with the moment this Worker first saw it. Everything in `derived` can be thrown away and rebuilt from
-- `posts` without a single new API call. `packets` are append-only seat filings, withdrawn, never deleted.

CREATE TABLE runs (
  id            TEXT PRIMARY KEY,
  trigger       TEXT NOT NULL,              -- cron | manual
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  status        TEXT NOT NULL,              -- running | ok | seed | error | budget_refused | paused | no_token | overlap_skip | config_error
  pages_fetched INTEGER NOT NULL DEFAULT 0,
  new_posts     INTEGER NOT NULL DEFAULT 0,
  gap_open      INTEGER NOT NULL DEFAULT 0, -- 1 = the run ended without reaching a post it already had
  note          TEXT
);
CREATE INDEX runs_started_at ON runs (started_at);

CREATE TABLE calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT NOT NULL,
  page          INTEGER NOT NULL,
  attempt       INTEGER NOT NULL,
  requested_at  TEXT NOT NULL,              -- written BEFORE the request goes out: a reservation
  url_redacted  TEXT NOT NULL,
  outcome       TEXT NOT NULL,              -- pending | ok | http_error | blocked_html | parse_error | schema_error | network_error | store_error
  status        INTEGER,
  duration_ms   INTEGER,
  bytes         INTEGER,
  body_sha256   TEXT,
  detail        TEXT,
  excerpt       TEXT,
  retry_after_ms INTEGER
);
CREATE INDEX calls_requested_at ON calls (requested_at);

CREATE TABLE pulls (
  call_id       INTEGER PRIMARY KEY,        -- the call that fetched this page
  run_id        TEXT NOT NULL,
  fetched_at    TEXT NOT NULL,
  page          INTEGER NOT NULL,
  item_count    INTEGER NOT NULL,
  new_count     INTEGER NOT NULL,
  overlap_count INTEGER NOT NULL,
  body          TEXT NOT NULL,              -- the response body as received, auth token redacted
  sha256        TEXT NOT NULL               -- sha256(body), hex
);
CREATE INDEX pulls_fetched_at ON pulls (fetched_at);

CREATE TABLE posts (
  id             INTEGER PRIMARY KEY,       -- CryptoPanic post id
  title          TEXT NOT NULL,
  description    TEXT,
  kind           TEXT,
  source_title   TEXT,
  source_domain  TEXT,
  source_type    TEXT,
  source_region  TEXT,
  original_url   TEXT,
  cp_url         TEXT,
  author         TEXT,
  published_at   TEXT NOT NULL,
  created_at     TEXT,                      -- CryptoPanic's own ingest time
  instruments    TEXT NOT NULL,             -- JSON [{code,title,slug}] as first seen
  item_sha256    TEXT NOT NULL,             -- sha256(canonical(item)) as first seen
  first_seen_at  TEXT NOT NULL,             -- when this Worker first received it
  first_call_id  INTEGER NOT NULL,
  first_page     INTEGER NOT NULL,
  first_position INTEGER NOT NULL,
  last_seen_at   TEXT NOT NULL,
  last_call_id   INTEGER NOT NULL,
  seen_count     INTEGER NOT NULL DEFAULT 1,
  votes          TEXT,                      -- latest seen
  panic_score    INTEGER                    -- latest seen
);
CREATE INDEX posts_first_seen ON posts (first_seen_at, id);

CREATE TABLE derived (
  post_id         INTEGER NOT NULL,
  rule_version    TEXT NOT NULL,
  first_seen_at   TEXT NOT NULL,
  source_class    TEXT NOT NULL,            -- x | news | video | reddit | other
  tickers         TEXT NOT NULL,            -- JSON: instrument codes kept by the rules
  dropped_tags    TEXT NOT NULL,            -- JSON: instrument codes the rules rejected
  on_topic        INTEGER NOT NULL,
  promo           INTEGER NOT NULL,
  is_question     INTEGER NOT NULL,
  claim_shape     INTEGER NOT NULL,
  falsifier_shape INTEGER NOT NULL,
  venue_tie       INTEGER NOT NULL,
  signals         TEXT NOT NULL,            -- JSON: names of the patterns that matched
  tokens          TEXT NOT NULL,            -- JSON: grouping tokens
  story_key       INTEGER NOT NULL,         -- lowest post id in the post's story
  computed_at     TEXT NOT NULL,
  PRIMARY KEY (post_id, rule_version)
);
CREATE INDEX derived_story ON derived (rule_version, story_key);
CREATE INDEX derived_seen ON derived (rule_version, first_seen_at, post_id);

CREATE TABLE packets (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id            INTEGER NOT NULL,
  filed_at           TEXT NOT NULL,
  rule_version       TEXT NOT NULL,
  claim_quote        TEXT NOT NULL,
  falsifier_quote    TEXT,
  horizon_quote      TEXT,
  venue_ref          TEXT,
  quote_source       TEXT NOT NULL,         -- feed | article
  source_url         TEXT,
  source_text        TEXT,
  source_text_sha256 TEXT,
  checks             TEXT NOT NULL,         -- JSON [{source, found, query, ref, checked_at}]
  state              TEXT NOT NULL,         -- GRADEABLE | VENUE_TIED | WAIT
  missed_by_all      INTEGER NOT NULL,
  counted            INTEGER NOT NULL,
  note               TEXT,
  packet_sha256      TEXT NOT NULL,
  withdrawn_at       TEXT,
  withdrawn_reason   TEXT,
  UNIQUE (post_id, claim_quote)
);
