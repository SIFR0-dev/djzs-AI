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

Then call `verify_pm_trade` with a free-text prediction-market trade thesis. It extracts the
reasoning, audits it against the calibrated DJZS-M taxonomy, and returns
`PASS → PROCEED` / `FAIL` / `WAIT → HALT`, with the flagged defects and a `verdict_hash`.

**First external audit on record.** An outside agent audited a benchmark thesis
(`pm-block-008`) through the deployed tool and received:

```
verdict:       FAIL
flags:         DJZS-M03 (PROBABILITY_UNSOURCED), DJZS-M04 (CONSENSUS_NO_EDGE)
risk_score:    40
disagreements: []
verdict_hash:  0x85918814b3dffa31b00d6892c2e00b2001efd35f7e0044b4cd3789fe1df14937
```

Behavioral parity against the offline batteries (verdict + flags + extracted input) is green.
Hash parity is a pending re-mint the calibration key lapsed during deployment so the live
hash above stands as the record until it is re-run.

---

## Pay it over HTTP x402 - the ecosystem rail

Beyond the MCP transport above, `verify_pm_trade` is now payable over the **HTTP x402**
transport, live on Base mainnet:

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

### DJZS-LF — Perpetuals / general reasoning (`DJZS-LF-v1.3`)

Weights sum to **200**. The taxonomy is frozen at **11 codes**; **4 are wired live** in the engine
today (marked ●). The rest are defined and weighted but not yet firing — coverage is stated
honestly rather than implied.

| Code | Name | Category | Severity | Weight | Live |
|------|------|----------|----------|-------:|:----:|
| DJZS-S01 | CIRCULAR_LOGIC | Structural | CRITICAL | 30 | ● |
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
| `query_agent_trust` | LIVE on-chain audit record, read directly from the DJZSLogicTrustScore contract on Base: total and scored audits, pass/fail/wait counts, fail rate with a Wilson 95% lower bound (none below 10 scored audits), latest verdict and certificate. Evidence, not a decision. |

---

## Honest v1 posture

**Updated 2026-12-28.** This section used to record two things `verify_pm_trade` did not do yet.
Both are in the tool now, so the old wording is corrected here and not deleted:

- **ProofOfLogic write: live.** This section said the tool returned a `verdict_hash` but did not
  anchor a certificate. An in-scope audit now anchors one to Irys and reports it in
  `pol_certificate`: `anchored` (with the Irys id), `disabled` when no upload key is configured, or
  `error`. Anchoring fails open, so the verdict still returns when the write does not. With an
  `agent_address`, the audit is also written to the on-chain trust score, reported in `trust_score`.
- **Taxonomy hashes: in the response.** This section said the four hash constants were not
  included. They are returned under `taxonomy`: `weights_hash`, `taxonomy_hash`, `pm_weights_hash`
  and `pm_taxonomy_hash`, beside the taxonomy and extraction versions.

The response contract today is: `verdict`, `action`, `risk_score`, `flags`, `unknown_fields`,
`disagreements` (the per-field sample-agreement telemetry), `verdict_hash`, `tally`,
`extraction_failsafe`, `in_scope`, `taxonomy` (versions and hashes), and `pol_certificate`, with
`trust_score` when an `agent_address` is given. Field by field:
[docs/reference/verify-pm-trade.md](docs/reference/verify-pm-trade.md).

### Where the trust record comes from

Since 2026-12-11 `query_agent_trust` reads the DJZSLogicTrustScore contract on Base directly
(`djzs-trust-mcp/src/trust-read.ts`): every stored audit for the agent, through Multicall3, pinned
to one block that the response names. It no longer reads the subgraph. The Subgraph Studio
development endpoint it used was archived by Studio (unpublished, over 45 days old, unqueried for
30 days), and the tool failed every lookup until this change.

WAIT verdicts are excluded from both sides of the fail rate and reported as `wait_count`. The
counts come from each record's own verdict. `djzs-subgraph/src/trust-score.ts` still increments
`failCount` on an `else` branch, so anyone reading that subgraph's counters directly gets a rate
inflated by every WAIT; the tool does not use them.

---

## Legacy HTTP API (retired)

**Retired. Closed in place on 2026-12-28.** This section used to say these paid endpoints were
still available for backward compatibility. They are not. Checked on 2026-12-28 with unpaid, empty
requests: `mcp.djzs.ai` answers every route below with 404, and `djzs.ai` answers them with 405.

**Do not send USDC or open an escrow for these tiers.** The old flow took a payment first and its
transaction hash second, in an `x-payment-proof` header, so a payment made for them now buys
nothing. No live route settles an escrow either.

| Tier | Endpoint | Former price | Status |
|------|----------|-------------:|--------|
| Micro | `POST /api/audit/micro` | $0.10 | Retired |
| Micro (alias) | `POST /api/audit` | $0.10 | Retired |
| Founder | `POST /api/audit/founder` | $1.00 | Retired |
| Treasury | `POST /api/audit/treasury` | $10.00 | Retired |
| Escrow-settled | `POST /api/audit/escrow` | paid from on-chain escrow | Retired |

The handlers remain in `server/routes.ts` for reference. They ran the older detection path, not the
Architecture C engine. To buy an audit today, use [the live MCP gate](#use-it-now--the-live-mcp-gate)
or [HTTP x402](#pay-it-over-http-x402---the-ecosystem-rail).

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

Prior ProofOfLogic certificates live on the Irys datachain and are readable via the
`query_pol_certificates` MCP tool. They are prior-architecture lineage, not output of
`verify_pm_trade`.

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
  kept for reference and not served (retired, see above). Its legacy detection tier historically
  used a Venice-hosted model; the Architecture C path does not depend on it.

---

*The deterministic core runs with zero external dependencies. The extraction step is the only
model-bound component, isolated to a single swappable function.*
