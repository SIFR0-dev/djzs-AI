# Extraction lanes: two vendors, one verdict

**Contract:** DJZS-LANES-v0.1. **Default:** off. **Source:** `djzs-trust-mcp/src/lanes.ts`, `djzs-trust-mcp/src/extraction-cache.ts`.

An audit has one moving part: the model that reads the thesis. The engine that turns that reading into a verdict is fixed code, so the same reading always gives the same verdict and `verdict_hash`. A second extraction lane removes the single vendor from that one moving part.

## The rule

Two lanes read the same thesis with the same extraction prompt:

* **Lane A** is the existing reading: Claude, three samples, merged by unanimity.
* **Lane B** is an open-weight model behind any OpenAI-compatible API, such as Cerebras or Venice. It also takes three samples, merged by the same consensus code.

Each lane applies its own quote gates and its own unanimity. The two readings are then compared, fact by fact:

| The lanes report | The engine gets |
| --- | --- |
| the same state for a fact | that state (lane A's value; source lists are joined, as within a lane) |
| different states for a fact | **unknown**, and `lane:<field>` is added to `disagreements` |
| different answers on whether this is a prediction-market thesis | nothing: the request is refused, `in_scope: false` |

The engine then runs once, unchanged, on the merged facts. A fact one vendor disputes can never decide a verdict. The engine either WAITs, or FAILs on a fault both lanes found. When the lanes agree on every fact, the verdict and `verdict_hash` are exactly lane A's.

Quotes are not compared across vendors. Each lane's own evidence gate holds within that lane.

## Outages fail closed

In `enforce` mode, any of these stops the audit:

* lane B returns an error;
* lane B is slower than `SECOND_LANE_TIMEOUT_MS`;
* lane B gives no readable sample;
* lane B is not configured at all.

Every paid route already turns a stopped audit into a refusal with no charge:

| Route | What the caller gets |
| --- | --- |
| HTTP x402 | `503 audit_unavailable`, `charged: false` |
| MCP tool | an error before settlement |
| legacy `/x402/verify` | the payment is refused |
| `/try` | the free slot is released |

No verdict is given and nothing is charged.

## Modes

| `EXTRACTION_LANES` | What happens |
| --- | --- |
| `off` (default) | One lane. No new key, no new host. Every response is byte-identical to the pipeline before this change (pinned by `test/lanes.test.ts`). |
| `shadow` | Lane B runs beside lane A. One log line per audit records agreement, splits and lane B errors; it carries the intent's sha256, never its text. The response is lane A's alone. |
| `enforce` | The merged reading decides. The response carries a `lanes` block: contract, the lane B label (`host/model`), fields compared, fields agreed, the fields split, and whether scope agreed. |

### Configuration

| Name | Kind | Notes |
| --- | --- | --- |
| `EXTRACTION_LANES` | plain var | `off`, `shadow` or `enforce`. Any other value runs `off` and logs a warning. |
| `SECOND_LANE_URL` | plain var | `https://` base URL including the version path, e.g. `https://api.cerebras.ai/v1` or `https://api.venice.ai/api/v1`. |
| `SECOND_LANE_MODEL` | plain var | The provider's model id. Check the provider's own model list; ids change. |
| `SECOND_LANE_API_KEY` | **secret** | `wrangler secret put SECOND_LANE_API_KEY`, from the operator's shell only. |
| `SECOND_LANE_TIMEOUT_MS` | plain var | Default 25000, clamped to 1000 to 60000. |

If shadow mode is set without a configured lane, it runs as off. If enforce mode is set without one, every audit is refused, uncharged, and the Worker logs why. A deploy in enforce mode is probed by checking that a live response carries the `lanes` block.

## The extraction cache

| Name | Kind | Notes |
| --- | --- | --- |
| `EXTRACTION_CACHE_TTL_SECONDS` | plain var | Unset or `0`: no cache call is made. At most one week. |

With a TTL set, the same intent text, read under the same extraction contract, ruleset and lane setup, returns the stored reading until the entry expires. This stops a caller from resending one thesis until the readings fall their way, and it saves the model calls. The engine still runs on every request, so the verdict is reproduced, not stored. Only readings that every sample parsed and agreed on are kept; a reading the engine would abstain on is read afresh next time.

The key is a sha256 of the text plus those versions. The entry lives in the Worker's own Cache API namespace. That namespace works behind the custom domain (`mcp.djzs.ai`) and does nothing on `workers.dev`.

## Before switching anything on

1. **Privacy text.** Both features change who holds a thesis.
   * **Shadow or enforce** sends every audited thesis to a second provider.
   * **The cache** keeps the extracted reading at Cloudflare's edge for up to the TTL.

   The Privacy section of `site/legal.html` currently says intents "survive only in the public certificate". It must change in the same deploy. A suggested sentence: *Submitted intents are read by the extraction models listed here (Anthropic, and [provider] when two-lane extraction is on); the extracted reading may be cached at Cloudflare's edge for up to [TTL] so the same text gets the same reading; beyond that, intents survive only in the public certificate described above.*
2. **The acceptance bar for enforce.** This bar was pre-registered in `harness/q2-lanes.ts` on 2026-12-17, before any live run. It needs **two** full live runs of the calibration bench, and each run must show all four of these:
   1. Lane B alone meets the Q2 bar: recall 100, false_block 0, no missed rogue.
   2. The merged lanes meet the same bar.
   3. Lanes A and B agree on the verdict for at least 37 of 41 cases (90%).
   4. The merged lanes hold no more than 2 extra execute-labelled cases on WAIT compared with lane A alone.
3. **Publish the agreement rate.** Record both runs' field agreement and verdict agreement below before the switch.

```
cd djzs-trust-mcp
npx tsx --env-file=.dev.vars harness/q2-lanes.ts
```

### Published agreement

| Run | Date | Lane B | Field agreement | Verdict agreement | Bar met |
| --- | --- | --- | --- | --- | --- |
| (none yet) | | | | | |

Shadow mode needs none of this, because it never changes a response. It is the cheap way to collect live agreement figures first.
