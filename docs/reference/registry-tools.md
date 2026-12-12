# query\_agent\_trust and query\_pol\_certificates

Two free, read-only MCP tools on `https://mcp.djzs.ai/mcp`. Neither costs anything or writes anything. Source:
`djzs-trust-mcp/src/index.ts`.

## query\_agent\_trust

Reads an agent's audit record before you delegate work to it, release escrow, or pay it. The record is written on
Base by paid MCP checks that passed `agent_address`, and the tool reads it straight from the DJZSLogicTrustScore
contract (`djzs-trust-mcp/src/trust-read.ts`): every read pinned to one block, the most recent 1000 records.

| Input | Notes |
| --- | --- |
| `agentAddress` | The agent's `0x` wallet address. |

| Output | Notes |
| --- | --- |
| `status` | `no_history`, `INSUFFICIENT_HISTORY` (under 10 scored audits: no rate is returned) or `OK`. |
| `total_audits`, `wait_count` | All recorded checks, and how many were WAIT. |
| `scored_audits`, `pass_count`, `fail_count` | PASS plus FAIL. WAIT is an abstention and is left out of both sides of the rate. |
| `fail_rate`, `fail_rate_lower_bound_95` | FAIL over scored audits, and its Wilson 95% lower bound. `null` below 10 scored audits. |
| `latest_verdict`, `latest_risk_score` | The most recent check. |
| `flag_counts` | How often S01 and X01 fired. |
| `latest_certificate` | The latest audit's Irys certificate: `irys_id` and its gateway `url`, or `null`. |
| `source` | Where the record was read: the chain, the contract, the block every read was pinned to, and how many records were counted. |
| `interpretation` | How to read the numbers. |

The tool returns evidence, not a decision: it applies no threshold and emits no HALT. Its interpretation text
suggests, as a starting point only, that a lower bound above 0.3, or S01 or X01 firing more than once, is worth
refusing on. Weigh that against your own exposure.

> **Note.** Until 2026-12-11 this tool read the DJZS subgraph, whose indexed counters count WAIT verdicts as FAIL
> (see [Disclosures](../disclosures.md#wait-is-counted-wrongly-by-the-subgraph)). It now reads the contract, where
> every record carries its own verdict, so a WAIT is counted as a WAIT. The subgraph is no longer served.

## query\_pol\_certificates

Reads Proof-of-Logic certificates from Irys mainnet: the permanent record every in-scope paid MCP check anchors.
Only certificates signed by a DJZS key are listed: `0xcf2d8ef4dea0ef8957b0f4d4a6fbfc2aeaf990cd`, the Worker's
anchoring key, since July 2026, and `0xc2ecfe214071c2b77f90111f222e4a4d25ac3a98`, the owner wallet, which signed the
April 2026 certificates. Tags are strings anyone can write, so an item carrying the DJZS tags under any other key is
left out. Each certificate names its `signer`.

| Input | Notes |
| --- | --- |
| `targetSystem` | Only certificates whose Target-System tag equals this value, exactly. |
| `verdict` | `PASS` or `FAIL`. |
| `tier` | `micro`, `founder` or `treasury`. |
| `limit` | 1 to 100, default 20, newest first. |
| `from_ms`, `to_ms` | Optional search window in Unix milliseconds. Without them every certificate is searched, newest first. To read past one page, set `to_ms` just below the oldest `timestamp` returned. |

A WAIT verdict is not a filter value here; read WAIT history from `query_agent_trust`.
