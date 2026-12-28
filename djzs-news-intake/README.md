# djzs-news-intake

The Daily Narrative Scan's CryptoPanic intake, built for a one-week trial starting 2026-11-29. A Cloudflare Worker polls the CryptoPanic posts API every 20 minutes. It stores every accepted page with its sha256 in D1, removes the ticker tags the text does not support, groups echoed posts into stories, and serves a reading queue to the scan. After each pull it searches Surf's news index for the newest claim-shaped stories, once each ([Surf](#surf-the-comparison-source-inside-the-worker)). A pre-registered report grades the trial on day 8, once filing for the 7-day window has closed.

**Discovery only.** Nothing here is record-bearing for Q3 (`tests/q3/SCAN_SPEC.md` §13). A post is a lead, and so is a Surf hit. Records quote the original article, fetched when they are sealed.

## The trial

| | |
|---|---|
| Plan | CryptoPanic Growth (weekly), $50, real-time, 600 requests; API path segment `growth_weekly` (`CP_PLAN`) |
| Cadence | cron `7,27,47 * * * *`: 72 calls a day, 504 in 7 days |
| Budget | hard caps: 590 calls in any 7 days, 90 per UTC day; a refused call is recorded, never made |
| Paging | page 1 every run; page 2 or 3 only when page 1 holds no post already stored (a gap) |
| Pass rule | `DJZS-NEWS-TRIAL-v1.1` in `src/report.ts`: **7 or more counted claims, one per story** AND **median ingest lag of 10 minutes or less, over posts with a publish time of their own**, over the 7 days from the first accepted page; packets filed up to 24 hours after that still count |

The plans page says 600 a week and the overview page says 600 a month. Either way, one week of the cron is 504 calls and the guard stops at 590, so the defaults are safe for the trial week.

A claim **counts** when it meets every condition below. Each one is a line of `TRIAL_RULE` in `src/report.ts`:
- its packet quotes the feed verbatim;
- it carries a verbatim falsifier, or names a venue and the claim itself carries a level or a date;
- every comparison source in `COMPARE_SOURCES` was checked after the post appeared and did not have it, and each check names its query and when it ran and, for a miss, its record;
- it counts once per story: seven outlets carrying one headline are one claim. A packet on a post the rules have not processed yet keeps the grade unfinished until `derive` runs;
- it was filed before filing closes, 24 hours after the window does.

An unchecked source is never treated as a miss.

## Deploy (once)

Merge the PR first. The predeploy guard deploys only a clean tree whose HEAD is origin/main.

```
cd ~/djzs-AI
git switch main
git pull
cd djzs-news-intake
npm ci
npx wrangler d1 create djzs-news-intake
npx wrangler d1 migrations apply djzs-news-intake --remote
npm run deploy
```

`wrangler.toml` carries no `database_id` on purpose. Wrangler 4.107 finds the database by name, so nothing in the tree changes. This is a new Worker, so there is no rollback target to name. To undo it: `npx wrangler delete`.

Set the admin token (the CryptoPanic token comes later):

```
cd ~/djzs-AI/djzs-news-intake
node scripts/intake.mjs init
node scripts/intake.mjs push-secrets
node scripts/intake.mjs health
```

`health` should show `cryptopanic_token_set: false` and a budget of 0/590. Cron runs record `no_token` and call nothing.

## Start the trial

Before the first pull, fix `COMPARE_SOURCES` in `wrangler.toml`: the sources a claim must be missing from to count. The report states the set it used. A packet needs one check per source in the set, and a check for a source outside it is refused. If the set includes `youtube_intake`, that means the YouTube sources the scan reads by hand (the YouTube thesis-intake Worker is not deployed), so only include it if you will check YouTube for every claim. A packet missing a check never counts.

Before paying, check that the Worker can reach the API at all. A made-up token costs nothing and uses no quota:

```
cd ~/djzs-AI/djzs-news-intake
node scripts/intake.mjs token
node scripts/intake.mjs push-secrets
node scripts/intake.mjs pull
node scripts/intake.mjs calls
npx wrangler secret delete CRYPTOPANIC_TOKEN
```

At the hidden prompt, type `probeprobeprobeprobe`. `calls` should show `http_error 400` with `Token not found`: the request reached CryptoPanic from Cloudflare (observed from outside Cloudflare on 2026-11-29). `blocked_html 403` means the edge blocks Worker egress: stop, and do not buy. Delete the made-up token straight away; until then every cron run spends one call from the 590-call budget.

Buy the Growth week. If checkout makes it a weekly subscription, set it to cancel at the end of the period right away; the trial week still runs in full. Then start the clock:

```
cd ~/djzs-AI/djzs-news-intake
node scripts/intake.mjs token
node scripts/intake.mjs push-secrets
node scripts/intake.mjs pull
```

`token` asks for the key on a hidden prompt and strips bracketed-paste markers. It never takes the key as an argument. The first `pull` is the access test.

A working pull returns `"status": "seed"` with about 20 new posts. Anything else, read `node scripts/intake.mjs calls`:

| what `calls` shows | meaning | do |
|---|---|---|
| `http_error 400`, excerpt `Token not found` | token wrong (the live API answers 400, not the 401 its docs list) | `token` + `push-secrets` again |
| `http_error 404`, excerpt `Unknown API endpoint` | plan segment wrong; the excerpt lists the valid ones | set `CP_PLAN` to the dashboard's value in a PR |
| `http_error 403` (JSON) | rate limit, or the plan lacks something | read the excerpt; the client sends only `auth_token`, `public`, `regions`, `page` |
| `blocked_html 403` | Cloudflare's edge is challenging Worker egress | stop and report it: the trial cannot run from a Worker |

**Stop calls at any moment:** `npx wrangler secret delete CRYPTOPANIC_TOKEN`. Runs then record `no_token`.

## During the scan

```
cd ~/djzs-AI/djzs-news-intake
node scripts/intake.mjs queue
```

Stories come in reading order: falsifier wording first, then a venue tie, then claim shape, then distinct sources. Use `--since 2026-11-30T00:00:00Z` for a window and `--all` to include off-topic and promo posts.

For a claim worth filing, check it against every source in `COMPARE_SOURCES`. Then write a packet file. This example is synthetic, for `COMPARE_SOURCES = "surf_news"`; with `youtube_intake` in the set, add its check the same way (a `query`, a `ref` and a `checked_at`):

```json
{
  "post_id": 123456,
  "claim_quote": "if this low holds then 41K should not be revisited",
  "falsifier_quote": "41K should not be revisited",
  "horizon_quote": null,
  "venue_ref": "series:coinbase:BTC-USD:daily-close",
  "quote_source": "feed",
  "checks": [
    { "source": "surf_news", "found": false, "query": "btc 41k higher low invalidation", "ref": "tests/q3/tape/ledger/2026-11-30.json@2026-11-30T17:04:11.000Z", "checked_at": "2026-11-30T17:04:11.000Z" }
  ],
  "note": "higher-low call; wrong on a revisit of 41K"
}
```

```
node scripts/intake.mjs packet claim.json
```

How the gate works:
- Every quote must appear verbatim in the stored feed text. With `"quote_source": "article"`, it must appear in a `source_text` you supply from the post's own URL (same host).
- Every check names its `query` and states `checked_at`, when the search ran; a missing time is refused, never filled in. A miss (`found: false`) also names its `ref`, where the record of the search is: for Surf, the ledger row the tape client wrote, `tests/q3/tape/ledger/<date>.json@<at>`, and that `<at>` must agree with `checked_at`. A check dated before this intake first saw the post, or after the filing, is refused (two minutes of clock skew allowed).
- A venue tie counts only when the claim quote carries a level (`$70K`, `5%`) or a date (`by Friday`, `before Q2`). A `kalshi:` or `polymarket:` ref is looked up when you file, the way Q3's Phase A does: a ticker Kalshi does not know, or a slug with no open Polymarket market, is refused; if the venue does not answer, nothing is filed and you file again. A `series:` ref is not looked up: the claim's own level or date is what binds it.
- No falsifier and no venue tie with terms means the packet is `WAIT`. It is incomplete, not broken, and it does not count.
- A duplicate is refused.
- A wrong packet is withdrawn, not deleted: `withdraw ID --reason "…"`.

The Surf check can now run in the Worker instead of the terminal, and the packet can cite it: see [The trial check](#the-trial-check).

## Surf: the comparison source, inside the Worker

Surf's news index is the trial's comparison source (`COMPARE_SOURCES = "surf_news"`). The Worker searches it itself, bound to the claims it already holds. It is never a second feed: that is the 2026-11-01 intake rule. Every Surf call follows `tests/q3/PROTOCOL.md` v1.4:
- **Tape only.** A Surf hit is a lead and never a receipt or a quote.
- **Data API only.** The Worker calls one path, `/v1/search/news`, and never the Chat API. A unit test fails if any other Surf path appears in `src/`.
- **Untrusted data.** Surf's output is stored and shown, never followed.

| | |
|---|---|
| What is searched | Stories whose posts the rules mark on topic, not promo, not a question, and worded as a falsifier, a claim or a venue tie. Each story once. |
| When | After each cron pull, once the post is 15 minutes old (`SURF_MIN_AGE_MINUTES`), and never after 6 hours (`SURF_MAX_AGE_HOURS`). At most 3 a run (`SURF_MAX_PER_RUN`). |
| Order | 1. falsifier wording; 2. a venue tie with a level or date; 3. a claim with a level or date; 4. a claim; 5. a venue tie. Tiers 4 and 5 are searched only while under half the day's credits are spent. |
| Words | At most six words from the headline, in headline order: levels, dates, tickers and names first (`DJZS-SURF-v1.0`, `src/surf.ts`). Surf matches most of a query's words, not all of them: on 2026-12-01, adding a nonsense word to a three-word query cut 101 matches to 37, and a 13-word headline matched 8. |
| Cost | 1 credit a search ($0.006 at list price). The cap is 50 credits a UTC day (`SURF_DAILY_CREDITS`), counting your checks and failed searches. At the cap, the Worker refuses the next search and calls nothing. |
| Stored | `surf_searches`: every search, with its words, window, time, outcome and credits, and the body as received with its sha256. `surf_hits`: one row per article. See the note below the table. |

`surf_hits` carries two hints. They only order the list and decide nothing:
- headline overlap with the post, from 0 to 1;
- whether the hit is the post's own article.

**The 100-credit ceiling is shared.** PROTOCOL v1.4 rule 5 allows 100 Surf credits a day for all Surf use. The Worker's 50 is a share of that ceiling. The terminal client, `tests/q3/tape/surf.ts`, counts only its own ledger and cannot see what the Worker spends. Keep the terminal under the other 50, or change the split here. `config.ts` refuses a cap above 100.

### Turn it on (once)

Apply the migration before deploying the code that reads the new tables. Then add a key used by this Worker only (agents.asksurf.ai, then Dashboard, then Generate API Key), typed only at the hidden prompt.

```
cd ~/djzs-AI/djzs-news-intake
npx wrangler d1 migrations apply djzs-news-intake --remote
npm run deploy
node scripts/intake.mjs surf-key
node scripts/intake.mjs push-secrets
node scripts/intake.mjs health
```

`health` should show `surf.key_set: true` and `surf.credits_today`. Until the key is set, the Worker calls nothing and records nothing.

### At the desk

To see what the Worker searched in the last hour, closest hits first, query D1 read-only:

```sql
SELECT s.id, s.post_id, s.kind, s.query, s.requested_at, s.total, s.url_match,
       h.rank, h.source, h.published_at, h.title, h.url, h.overlap
FROM surf_searches s JOIN surf_hits h ON h.search_id = s.id
WHERE s.requested_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour') AND s.outcome = 'ok' AND h.rank <= 10
ORDER BY s.id, h.overlap DESC;
```

`total` counts the articles that match the words, not the articles that carry the claim. Read the titles.

### The trial check

This example is synthetic:

```
cd ~/djzs-AI/djzs-news-intake
node scripts/intake.mjs surf-check 123456 'analyst btc 41k invalidation'
node scripts/intake.mjs file 123456 missed 'if this low holds then 41K should not be revisited' 'series:coinbase:BTC-USD:daily-close' 'should not be revisited' --surf 17
```

- **`surf-check`** searches your words. The window opens the day before the post unless you pass `--from`. It prints the list and the check to cite.
- **Found or missed.** The same story from any outlet is `found`. The call is yours, made by reading the list.
- **`file`** builds the packet with that check and files it through the gate.
- **The gate checks the citation** (`surf_searches/<id>@<time>`) against the stored row (`DJZS-NEWS-PKT-v1.3`): the search was answered, at that time, with those words, for this post or a post in its story.
- **A miss can be refused outright.** If any Worker Surf answer for the post or its story lists the post's own article, Surf had it, and the gate refuses `missed` whichever search you cite. That link match is the one `found` the Worker can establish without judgment.
- **Automatic searches can be cited too.** Cite one with `--surf ID` if its words fairly target the claim. That is your call.

A citation of the terminal's ledger (`tests/q3/tape/ledger/<date>.json@<at>`) works as before.

### Stop it

Set `SURF_PAUSED = "true"` (or `PAUSED = "true"`) in a PR, or delete the key: `npx wrangler secret delete SURF_API_KEY`. Runs then call Surf for nothing.

## Day 8

The post window is the 7 days from the first accepted page. Packets filed up to 24 hours after it closes still count, so the last day's posts reach one daily scan. The verdict is final from then, on day 8; before that the report says `INCOMPLETE`.

```
cd ~/djzs-AI/djzs-news-intake
node scripts/intake.mjs report
```

The first line is the verdict in plain words. The JSON below it shows the parts:
- calls used;
- runs that left a gap;
- posts by source class;
- ingest-lag median and quartiles, over every row and over the timestamped rows the grade uses, and the share of exactly-zero lags left out (sources that publish no time of their own);
- packets.

- **PASS:** move to the monthly Growth plan. Set `QUOTA_CALLS = "2950"`, `QUOTA_WINDOW_DAYS = "30"` and `DAILY_CALL_CAP = "100"` in a PR. Commit to annual only after a quarter.
- **FAIL:** cancel the plan, then `npx wrangler secret delete CRYPTOPANIC_TOKEN`. Keep the data with `node scripts/intake.mjs export --csv`, which writes to `exports/` (gitignored, since feed text is third-party). Remove the Worker with `npx wrangler delete` and the database with `npx wrangler d1 delete djzs-news-intake`.

## Receipts and the token

- Every page is stored byte-for-byte with its sha256, after one change: the auth token is replaced by `REDACTED`. The API echoes the request URL, token included, in `next`/`previous`. Re-check any page: `node scripts/intake.mjs verify-pull CALL_ID`.
- Each post keeps `item_sha256` and `first_seen_at`: when this Worker first received it.
- `calls` is the budget ledger. A row is written before the request goes out.
- Observability and tracing are off in `wrangler.toml`. A trace would record outbound URLs, and those carry the token.
- `npm run test:integration` checks that the token is absent from every local D1 file and every log line.
- The Surf key travels in a header, never in a URL. The Worker follows no redirect, because the key would go with it. `SURF_BASE` is pinned to `api.asksurf.ai`.
- `surf_searches` is the Surf budget ledger. A row is written before the request goes out. Re-check a stored answer: `node scripts/intake.mjs verify-surf SEARCH_ID`.

## Rules

`DJZS-NEWS-v1.0` (`src/rules.ts`) orders the reading queue and decides nothing. It covers:
- source class;
- ticker filter (cashtag, full name, or same-case word);
- topic and promo;
- question / claim / falsifier / venue wording;
- story grouping: single-link, IDF-weighted, threshold 0.2 over 48 hours, tuned on a live sample kept out of this public repo.

Any change to a rule is a version bump. `node scripts/intake.mjs derive --rebuild` then recomputes every stored post with no new API calls.

## Known limits

- **Late-sorted posts.** Without `last_pull` (Enterprise only), a run stops at the first post it already has. A post CryptoPanic ingested late, with an old publish time, can sort below that point and be missed. The report's `share_over_20` is the indicator. A missed post can only lower the claim count, but it biases the measured lag low: the late posts are the slow ones.
- **Shared egress.** CryptoPanic rate-limits per IP, and Workers share Cloudflare IPs. A 403 or 429 is retried once, then left to the next run.
- **CPU.** On the Workers Free plan (10 ms CPU), a large gap run's derive pass may be cut. Receipts are written before it starts, and the next run picks it up.
- **Terms.** CryptoPanic can revoke API access at any time, and its name and branding need approval before use in an app's name or branding.

## Develop

```
cd ~/djzs-AI/djzs-news-intake
npm ci
npm run typecheck
npm test
npm run test:integration
npm run build:dry
```

The integration test runs the Worker in workerd against `test/mock-cryptopanic.mjs`, from a temporary copy. It never reads or writes this folder's `.dev.vars`. The mock also stands in for Surf's news search. The test drives the automatic pass, the seat check, the credit cap, failures and Worker citations, and checks that the Surf key appears in no stored byte, log line or client output.

`npm run test:integration` also runs `test/regression-trial.mjs`: the scenario that graded `DJZS-NEWS-TRIAL-v1.0` PASS on one echoed headline must not grade PASS under v1.1.
