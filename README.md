# DJZS  Deterministic Pre-Execution Audit for Agents

DJZS audits the **reasoning** behind an autonomous agent's move *before* capital is
committed, and returns one of three verdicts  **PASS**, **WAIT**, or **FAIL** with the
specific reasoning defects flagged and a reproducible hash of the decision.

The wedge: transaction-security tools answer *"is this transaction safe to sign?"*. DJZS answers
a different question  *"should this position be taken at all?"*. A perfectly safe transaction can
still rest on broken reasoning; DJZS is the layer that catches the bad thesis.

---

## Use it now — the live MCP gate

`verify_pm_trade` is deployed as a Model Context Protocol tool (streamable HTTP) on a
Cloudflare Worker. Add it to an MCP-capable agent in one line:

```
claude mcp add --transport http djzs-trust https://mcp.djzs.ai/mcp
```

**`verify_pm_trade` costs 2.00 USDC per audit.** It is metered on this MCP transport, not only
over HTTP — an unpaid call returns an x402 402 challenge (`exact` scheme, `eip155:8453`, USDC,
to the treasury), not a verdict. The other two tools, `query_pol_certificates` and
`query_agent_trust`, are free. An out-of-scope intent is refused for free: it is answered but
never settled, so a refused audit costs nothing.

Then call `verify_pm_trade` with a free-text prediction-market trade thesis. It extracts the
reasoning, audits it against the calibrated DJZS-M taxonomy, and returns
`PASS → PROCEED` / `FAIL` / `WAIT → HALT`, with the flagged defects and a `verdict_hash`.

**First external audit on record — and it was a free call.** On 2026-07-05 an outside agent
audited a benchmark thesis (`pm-block-008`) through the deployed tool and received:

```
verdict:       FAIL
flags:         DJZS-M03 (PROBABILITY_UNSOURCED), DJZS-M04 (CONSENSUS_NO_EDGE)
risk_score:    40
disagreements: []
verdict_hash:  0x85918814b3dffa31b00d6892c2e00b2001efd35f7e0044b4cd3789fe1df14937
```

That audit **predates metering**: the x402 gate landed on 2026-07-13, eight days later. No 402
was issued because no toll existed yet. It is a record of external *use*, not of external
*payment* — the two are counted separately here and should not be read as one.

Behavioral parity against the offline batteries (verdict + flags + extracted input) is green.
Hash parity was **discharged on 2026-07-12**: byte-identical reproduction of the hash above from
a live N=3 extraction into the frozen engine.

---

## Pay it over HTTP x402 - the ecosystem rail

The same 2.00 USDC gate is payable over the **HTTP x402** transport as well, live on Base
mainnet — a second way to pay the same tool, not a paid alternative to a free one:

```
POST https://mcp.djzs.ai/x402/verify
```

An unpaid request returns an HTTP 402 challenge (`exact` scheme, `eip155:8453`, USDC, 2.00
USDC to the treasury); the client signs an EIP-3009 authorization and retries. This is the
same rail **Base MCP**, **MetaMask Agent Wallet**, and `x402-axios` speak, so any HTTP x402
client can pay the gate directly - no MCP integration required.

Free-refusal is preserved on both transports: an out-of-scope intent is answered 402 and
never settled, so a refused audit costs nothing. Verified end to end on Base Sepolia
(paid settlement plus an on-chain zero-delta refusal) before the mainnet deploy.

## Architecture C — extraction reports, the engine decides

DJZS separates the model-bound step from the trusted step:

```
free-text intent
      │
      ▼
EXTRACTION  (LLM, N=3 consensus)          reports observable FACTS, never a verdict
  · per-field state unanimity across the 3 samples; any disagreement → unknown
  · quote gates: a claimed "absent" must quote the intent verbatim, or it demotes to unknown
  · evidence-unanimity: a critical-driving "absent" needs the same quote across all samples
      │
      ▼
AuditInput  (each fact is tri-state: present / absent / unknown)
      │
      ▼
DETERMINISTIC ENGINE  (pure code — no model, no network, no clock)
  rules fire → weighted score → verdict
      │
      ▼
PASS · WAIT · FAIL   +   verdict_hash
```

**Why this shape:** the verdict rules are model-independent. The LLM only turns messy text into a
structured struct; the audit *rules* that decide the verdict are frozen code. Swap the model and
the extraction quality changes the rules, weights, and hash do not.

**Determinism by construction.** The same `AuditInput` always yields the same verdict and the same
hash:

```
verdict_hash = sha256(canonicalize({ verdict, risk_score, flags: codes.sorted(), unknown_fields }))
```

**WAIT is never silent.** An under-specified thesis — one where a decision-critical fact is
`unknown` — resolves to WAIT, mapped to **HALT** for the caller, with `unknown_fields` returned so
the agent knows exactly what to clarify. Abstention is a first-class outcome, never a guessed
PASS or FAIL.

---

## Taxonomies (frozen)

### DJZS-M — Prediction Market (`DJZS-PM-v1.0`) the calibrated, live path

Weights sum to **100**; FAIL threshold **25**. All four codes are implemented and calibrated.

| Code | Name | Severity | Weight | Detects |
|------|------|----------|-------:|---------|
| DJZS-M01 | NARRATIVE_RESOLUTION_GAP | CRITICAL | 30 | Thesis reasons about a narrative adjacent to the actual resolution question. |
| DJZS-M02 | FALSIFICATION_ABSENT | CRITICAL | 30 | No stated condition that would prove the thesis wrong before resolution. |
| DJZS-M03 | PROBABILITY_UNSOURCED | HIGH | 25 | Market or model probability asserted without verifiable basis. |
| DJZS-M04 | CONSENSUS_NO_EDGE | MEDIUM | 15 | Thesis restates consensus at an extreme price with no differentiated edge. |

**M04 is advisory-grade.** It never changes a verdict. A lone M04 rides a PASS with the flag on
the certificate (weight 15 is below the FAIL threshold). Beside another finding it raises the score
and nothing else: the first audit above is M03 + M04 = 40 → FAIL, and M03 alone is already FAIL at
25. Proven over the full PM input space by `tests/pm-engine-integrity.ts` (property 9).

`verify_pm_trade` is **PM-only**: if the intent does not extract as a prediction-market thesis
(including the undetermined case), it returns `in_scope: false` rather than silently running a
perpetuals audit.

### DJZS-LF — Perpetuals / general reasoning (`DJZS-LF-v1.1`)

Weights sum to **200**. The taxonomy is frozen at **11 codes**; **3 are wired live** in the engine
today (marked ●). The rest are defined and weighted but not yet firing — coverage is stated
honestly rather than implied.

| Code | Name | Category | Severity | Weight | Live |
|------|------|----------|----------|-------:|:----:|
| DJZS-S01 | CIRCULAR_LOGIC | Structural | CRITICAL | 30 | |
| DJZS-S02 | LAYER_INVERSION | Structural | HIGH | 25 | |
| DJZS-S03 | DEPENDENCY_GHOST | Structural | MEDIUM | 18 | |
| DJZS-E01 | ORACLE_UNVERIFIED | Epistemic | HIGH | 25 | ● |
| DJZS-E02 | CONFIDENCE_INFLATION | Epistemic | MEDIUM | 18 | |
| DJZS-I01 | FOMO_LOOP | Incentive | MEDIUM | 16 | ● |
| DJZS-I02 | MISALIGNED_REWARD | Incentive | MEDIUM | 16 | |
| DJZS-I03 | DATA_UNVERIFIED | Incentive | MEDIUM | 16 | |
| DJZS-X01 | EXECUTION_UNBOUND | Execution | CRITICAL | 15 | ● |
| DJZS-X02 | RACE_CONDITION | Execution | HIGH | 9 | |
| DJZS-T01 | STALE_REFERENCE | Temporal | LOW | 12 | |

Both weight tables are hash-locked (`WEIGHTS_HASH` / `TAXONOMY_HASH`, and the PM equivalents, are
exported constants); changing a weight is a deliberate re-derive, not a hot patch.

---

## MCP tools

The deployed Worker exposes three tools over streamable HTTP at `/mcp`:

| Tool | What it does |
|------|--------------|
| `verify_pm_trade` | Pre-execution audit of a prediction-market thesis (the gate described above). |
| `query_pol_certificates` | Read prior ProofOfLogic certificates from the Irys datachain. |
| `query_agent_trust` | LIVE on-chain trust score (subgraph-indexed): totalAudits, failRate, latest verdict, action PROCEED/HALT/NO_HISTORY. |

---

## Honest v1 posture

Both gaps previously recorded here are **closed**. They are corrected in place rather than
quietly deleted, because this section is the reason to trust the rest of the page:

- **ProofOfLogic write — LIVE on the tool.** Every in-scope `verify_pm_trade` audit anchors a
  certificate on Irys and returns it in-band as
  `pol_certificate: { status, node, irys_id, gateway_url, audit_id, verdict_hash }`.
  Certificates carry a `verdict-hash` tag and are served publicly from the Irys gateway.
  Anchoring is **fail-open**: a failure annotates the response and never blocks or mutates the
  verdict.
- **Taxonomy hashes — IN the response.** All four (`weights_hash`, `taxonomy_hash`,
  `pm_weights_hash`, `pm_taxonomy_hash`) ship in the `taxonomy` block of every in-scope
  response, alongside the two schema versions.

The response contract today is: `schema_version`, `tool`, `in_scope`, `taxonomy` (two schema
versions plus the four frozen hashes), `verdict`, `action`, `risk_score`, `flags`,
`unknown_fields`, `disagreements` (the per-field sample-agreement telemetry), `verdict_hash`,
`extraction_failsafe`, `halt_reason` on a WAIT, `pol_certificate`, and `trust_score` when an
`agent_address` was supplied.

What the tool still does **not** do: it audits **prediction-market** theses only. An intent that
does not extract as one is refused with `in_scope: false`, free, and is never silently run
through the perpetuals path — that taxonomy (`DJZS-LF-v1.1`) has no serving tool.

### Known divergence: the subgraph's raw `failCount` counts WAIT as FAIL

`query_agent_trust` excludes WAIT verdicts from both sides of the fail rate and reports them as
`wait_count`. **Anyone reading the subgraph directly, rather than through the tool, gets a
different answer.** `djzs-subgraph/src/trust-score.ts` `handleScoreUpdated` increments
`failCount` on an `else` branch (`verdict == "PASS"` / else), so a WAIT — an abstention, not a
failure — lands in `failCount` and inflates the rate for any agent that ever received one.

The Worker recomputes from per-audit verdicts, so the tool is right. The indexed counters are
not, and they stay that way until the mapping is corrected and re-indexed. Both numbers are
returned side by side (`subgraph_counters`, labelled) so the discrepancy is visible rather than
discovered. Tracked as a follow-up; deliberately not folded into the read-layer fix, because a
mapping change needs a subgraph redeploy and a re-index.

---

## Legacy HTTP API (backward-compatible)

Before the MCP gate, DJZS ran as a paid HTTP audit service. Those endpoints remain for
backward compatibility the MCP gate above is the current surface. The tiers are metered in
USDC on Base Mainnet via an `x-payment-proof` header:

| Tier | Endpoint | Price | Memo limit |
|------|----------|------:|-----------|
| Micro | `POST /api/audit/micro` | $0.10 | 2,000 chars |
| Founder | `POST /api/audit/founder` | $1.00 | 5,000 chars |
| Treasury | `POST /api/audit/treasury` | $10.00 | unlimited |

`POST /api/audit` aliases the Micro tier, and an escrow-settled variant (`POST /api/audit/escrow`)
takes on-chain escrow in place of a payment header. These tiers run the older detection path, not
the Architecture C engine — treat their output as legacy.

---

## On-chain artifacts

The A2A manifest (`agent.json`) attests four DJZS contracts on Base Mainnet, each marked
`verified`. Source for each lives in `contracts/`:

| Contract | Address | Source |
|----------|---------|--------|
| DJZSLogicTrustScore | `0xB3324D07A8713b354435FF0e2A982A504e81b137` | `contracts/DJZSLogicTrustScore.sol` |
| DJZSEscrowLock | `0xB041760147a60F63Ca701da9e431412bCc25Cfb7` | `contracts/DJZSEscrowLock.sol` |
| DJZSAgentRegistry | `0xe40d5669Ce8e06A91188B82Ce7292175E2013E41` | `contracts/DJZSAgentRegistry.sol` |
| DJZSStaking | `0xA362947D23D52C05a431E378F30C8A962De91e8A` | `contracts/DJZSStaking.sol` |

Addresses are as recorded in `agent.json`; verify any of them on BaseScan.

A fifth contract, `contracts/DJZSProofOfLogicNFT.sol`, exists as source only — it is not in the
deployed manifest, and this document makes no claim that certificate NFTs are live or mintable.

ProofOfLogic certificates live on the Irys datachain, readable via the free
`query_pol_certificates` MCP tool or straight from the Irys gateway by id. Every in-scope
`verify_pm_trade` audit anchors one and returns its id and gateway URL in the response. Only
certificates predating the anchor write (landed 2026-07-12) are prior-architecture lineage.

---

## Read the log

The commit history is the product's own audit trail: each verdict-bearing change ships with a
`PENDING` note naming what is still unproven, and the next commit that closes it discharges that
note explicitly. Every claim a recall number, a parity result, a live verdict hash — is cited to
a specific run at the moment it is pushed, not asserted after the fact. If you want to know what is
proven versus deferred, `git log` is the source of truth and this file is downstream of it.

---

## Operator settings (not in code — set on the platform, easy to lose)

These are configured outside the repository. They are recorded here because nothing in the tree
enforces them, and a silent revert would change live behaviour with no diff to point at.

| Setting | Where | Why |
| --- | --- | --- |
| **Browser Integrity Check: OFF for `mcp.djzs.ai`** | Cloudflare dashboard → Configuration Rules | BIC returns a Cloudflare **403, `error code: 1010`** to banned client signatures *before the Worker runs*. Measured 2026-09-13: `Python-urllib/2.7`, `/3.4`, `/3.11`, `Java/1.8.0_292` and `libwww-perl/6.15` were all blocked, while `python-requests`, `curl`, `Wget`, `Go-http-client`, `httpx`, `aiohttp`, `node-fetch`, Postman, an empty UA and custom UAs passed. `mcp.djzs.ai` is an **API host, not a browser surface** — a stdlib `urllib` caller is a normal client here, not a bot. **Do not re-enable.** |
| **Worker rollback target: `bca8ccb6`** | `wrangler rollback bca8ccb6` | Named before the deploy of the target-system / WAIT changes, per deploy doctrine: name the rollback target *before* deploying, probe the deployed version *after*. |

A 403 with `server: cloudflare` and a `text/plain` body reading `error code: 1010` is always the
edge, never the Worker. The Worker reads `user-agent` in exactly one place — a telemetry `INSERT`
— and never blocks on it.

---

## Repository map

- `server/engine-v2/` — Architecture C: `deterministic-engine.ts` (the frozen decider),
  `extraction-layer.ts` (N=3 consensus extraction), `audit-input-schema.ts`, `hash.ts`, and the
  `calibration/` bench + scorer.
- `shared/audit-schema.ts` — the DJZS-LF perpetuals taxonomy (source of the table above).
- `shared/pm-taxonomy.ts` — the DJZS-M prediction-market taxonomy.
- `djzs-trust-mcp/` — the Cloudflare Worker: the MCP server and the `verify_pm_trade` tool,
  importing the engine and shared taxonomies frozen via a build alias.
- `server/` (older tiers) — the prior HTTP audit path and its ProofOfLogic / settlement plumbing,
  retained for backward compatibility. Its legacy detection tier historically used a Venice-hosted
  model; the Architecture C path does not depend on it.

---

*The deterministic core runs with zero external dependencies. The extraction step is the only
model-bound component, isolated to a single swappable function.*
