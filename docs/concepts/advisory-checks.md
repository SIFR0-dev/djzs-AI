# Advisory checks: sources and market rules

Every verdict leads with two checks that are never scored. They report what the sources a thesis cites, and the market it names, actually say. Neither one enters extraction, `risk_score`, the verdict, `verdict_hash` or the certificate, and the attestation never states either result. A conflict sits beside the verdict, not inside it.

Why they exist: the engine can tell whether a thesis *states* a source, a stop and the market's terms. It cannot tell whether they are true. An agent can learn to include every required piece. These checks read the world instead.

Both run on the paid tools, on `POST /x402/verify_pm_trade`, and on the free check (`POST /try/verdict`, `check_thesis`). The market-rules check runs for prediction-market theses only.

## Sources (`sources`, DJZS-SRC-v0.2)

For each URL in the thesis (up to three), the check reads the page, or the source's own data for Polymarket event links and FRED series, and reports whether it carries the claim.

| Status                 | Meaning                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `supported`            | A verbatim passage was found and every figure in the claim is inside it.                  |
| `figure_not_in_source` | The source was read and a figure in the claim appears nowhere in it.                      |
| `span_figure_mismatch` | A passage was found, but a claim figure is not in that passage.                           |
| `no_supporting_span`   | The source was read, but no passage stating the claim was confirmed.                      |
| `unreachable`          | The source could not be read.                                                             |
| `not_checked`          | No source-check key is configured, or the citation is past the cap of three.              |

A language model may propose a passage. It counts only if it appears verbatim in the fetched page, and every figure is matched by exact value. `source_sha256` is the hash of what was read. Source: `djzs-trust-mcp/src/source-check.ts`.

## Market rules (`settlement_check`, DJZS-SET-v0.2)

The check finds the market the thesis names: a Kalshi or Polymarket link, a Kalshi ticker in the text, or a `market:` line. It reads the venue's public rules for that market and compares what the thesis states about settlement. No model is involved.

| Comparison                   | What it compares                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `threshold`                  | Figures in the thesis's settlement and outcome sentences against the figures and strikes in the rules. |
| `resolution_date`            | Dates in the thesis's settlement and outcome sentences against the market's close or expiration (2 days' tolerance). |
| `invalidation_date`          | Dates in the thesis's invalidation. A date after the close cannot prove the bet wrong in time.          |
| `invalidation_is_resolution` | An invalidation that is just the market settling against the position. It tests nothing before settlement. |

A settlement sentence uses the market's own words: "resolves", "settles", "pays". An outcome sentence argues the line in plain words, with a comparison word right before the figure: "the upper bound stays above 5.50%", "BTC hits $95,000". Outcome sentences were added in v0.2, after the first live probe of v0.1 argued "above 5.50%" on a market that pays above 5.75% and came back `aligned`. Two guards keep unrelated figures out: a background sentence ("was above 3% last year", "came in at") gives none, and a figure counts only within a factor of two of the market's own line (its strikes, else the figures in its question), so "jobless claims above 250,000" is never compared with a 5.75% strike.

Prices, odds, stake sizes, clock times and the market's own id are removed before figures are compared, so "buying at 62 cents" is never read as a threshold, and neither is the 5.75 inside the ticker `KXFED-27JAN-T5.75`.

| Status            | Meaning                                                                         |
| ----------------- | ------------------------------------------------------------------------------- |
| `aligned`         | At least one comparison was made and none conflicted.                           |
| `conflict`        | At least one comparison found the thesis at odds with the venue's rules.        |
| `not_engaged`     | The rules were read, but the thesis states no settlement date or figure.        |
| `market_not_open` | The venue lists the market as closed or settled.                                |
| `not_found`       | The venue has no market with that id.                                           |
| `unreachable`     | No venue answered.                                                              |
| `no_market`       | The thesis names no market the check can find.                                  |
| `not_checked`     | Venue reads are switched off (`SETTLEMENT_CHECK = "off"`).                      |

`rules_sha256` is the hash of exactly the text compared (the market's question and outcome, then its rules), and `read_at` is when it was read. A Polymarket question often carries the figure its rules point to ("the price specified in the title"), so the question is compared too. Source: `djzs-trust-mcp/src/settlement-check.ts`.

## On the public record

Receipt schema v3, which is built but not deployed, records a hash of each check, `sourcesHash` and `settlementCheckHash`, so an edited copy can be told from the original. Each is the sha256 of `{"block": …, "intent": …}` as JSON, with its keys sorted at every level and no whitespace. The block is the one on your receipt and the intent is the one you sent. They are a record, not a score.

The intent is in the hash because the record is public and names the paying wallet. A market-rules block can be nothing but public market data and a time, so hashed alone it would let a stranger work out which market you asked about.

## Why they are not scored yet

Letting either check move a verdict is a versioned ruleset change. It goes through the same acceptance bar as any extraction or taxonomy change: a measured run, a pre-registered threshold, and a published result. Until then they inform the reader and change no verdict.
