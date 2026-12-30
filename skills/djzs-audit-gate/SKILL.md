---
name: djzs-audit-gate
description: Use BEFORE executing any capital-deploying order through the MetaMask Agent Wallet (swap, bridge, perp open/modify, prediction-market order, value transfer) or Coinbase MCP (coinbase_orders_create, coinbase_orders_edit, coinbase_trading_orders_create). Audits the thesis with DJZS and returns EXECUTE, HALT or AUDIT_ONLY before the order is placed. Hyperliquid perps run audit-only by default.
license: MIT
metadata:
  author: SIFR0-dev
  version: "1.0.6"
  product: DJZS Protocol
  pairsWith: metamask-agent-wallet
  targetsAgentWallet: "2.0.0"
---

# DJZS Audit Gate

DJZS answers **"should I take this position at all?"** It does **not** answer "is
this transaction safe to sign?" — MetaMask's mandatory pipeline (simulation →
Blockaid threat scan → Smart Transactions) owns that, downstream. Two
independent gates on two different axes. This skill is the first one.

**Invariant:** no capital-deploying action reaches the `metamask-agent-wallet`
skill until DJZS returns `EXECUTE`. On `HALT`, stop and report — do not execute.
On `AUDIT_ONLY`, report the verdict and the receipt — do not execute.

## When this fires

Any time the user's request would result in the `metamask-agent-wallet` skill
running one of: `mm swap execute`, `mm perps open` / `modify`, `mm perps deposit`,
`mm perps transfer`, `mm predict place`, `mm transfer`, `mm wallet send-transaction`.
Read-only intents (balance, price, markets, positions, quotes without execution)
do **not** require the gate.

## Coinbase MCP (Coinbase for Agents)

The gate fires before these Coinbase MCP tools: `coinbase_orders_create`,
`coinbase_orders_edit` when the edit changes the size, the price or the
attached stop or target, and a buy through `coinbase_trading_orders_create`.
It never gates `coinbase_orders_cancel`, `coinbase_orders_close_position`, a
`reduce_only` order, or a spot, equity or event-contract sell: exits and
cancels always go through.

**The audit for a Coinbase order is `check_order`, not `check_thesis`** (1.0.5).
`check_order` takes the order itself, so the verdict is about that order and no
other, and it returns `order_binding`: a hash of the order's arguments. The
enforcing hook recomputes that hash from the arguments actually sent to
Coinbase. A verdict from any other tool does not unlock a Coinbase order.
For a Coinbase order these five steps replace steps 3 to 6 of the decision
flow below; that flow's paid tools are for MetaMask actions and for receipts.

1. **Build the order once.** Write the arguments object for the Coinbase tool
   exactly as it will be sent: product, side, type, size, price. Attach the
   stop and the target to the entry (`attached_stop_loss_price`,
   `attached_take_profit_price`) so they are audited with it. Take the price
   from Coinbase's read tools (`coinbase_products_get`, `coinbase_products_ticker`,
   `coinbase_products_best_bid_ask`, `coinbase_markets_products_get`), never
   from memory.
2. **Get the reason from the user.** Why the price or the outcome should go
   that way, what would prove it wrong, and where the numbers came from. Their
   words, as stated. Coinbase has no field for any of this.
3. **Call `check_order`** on `https://mcp.djzs.ai/mcp`: `venue` `coinbase`,
   `tool` the Coinbase tool's bare name, `order` that same object, `thesis` the
   reason, `invalidation` what would prove it wrong, `data_sources` the price
   source and the time it was read. For an event contract add
   `probability_basis`. For an edit add `instrument` and `side` (long or short)
   of the open order, read from `coinbase_orders_get`.
4. **Read the answer.**
   - `OK` with verdict `PASS` and no critical flag: `EXECUTE`.
   - `OK` with `WAIT` or `FAIL`: `HALT`. Report what it named. Fix and check again.
   - `NOT_GATED`: the order is an exit, or an edit that sets nothing. No check
     was needed; proceed.
   - `INVALID`: the order object is malformed as named. Nothing was checked.
   - `LIMIT_REACHED` or `UNAVAILABLE`: `HALT`. No verdict is not a PASS.
5. **Hand off on EXECUTE.** `coinbase_orders_preview` with the same object,
   show the preview, get the user's yes, then the Coinbase tool with the same
   object. Change nothing in between. Any change except the idempotency key
   (`client_order_id`, `clientOrderId`) is a different order and needs its own
   check. One check covers one order, for 15 minutes.

- **Exits.** To leave a futures position use `coinbase_orders_close_position`;
  to drop an open order use `coinbase_orders_cancel`. Neither is ever held. A
  plain futures sell is held, because it can open a short.
- **Edits.** An edit that moves, removes or adds an open order's attached stop
  or target is held like a new order, and so is one that changes its size or
  price. After the edit the order is not the one that was checked, and the edit
  alone does not show which way it moved. Check that exact edit with
  `check_order` first. `order_facts` in the answer says when an edit leaves the
  order without a stop: Coinbase's tool says an attached edit replaces both
  legs, so send both prices to keep both.
- **Prediction markets in the Claude web, desktop and mobile apps: audit-only.**
  Those apps block Kalshi orders. Report the verdict and "Not placed: this app
  blocks prediction-market orders." Claude Code and the Coinbase CLI are not
  affected.
- **Receipts.** `check_order` is free and writes no receipt. For one, post the
  `intent` it returned, unchanged, to the paid route it names
  (`/x402/verify_perp_trade` or `/x402/verify_pm_trade`): the receipt then
  commits to the same order. That is 2.00 USDC, needs the user's approval for
  that payment, and needs an x402 or MPP wallet that is not Coinbase:
  `coinbase_x402_fetch` pays only Coinbase's own catalog and
  `coinbase_x402_pay` is not for this. Never pay DJZS through Coinbase.
- **DJZS places nothing.** It does not place, route, preview or hold an order,
  and it holds no Coinbase credential. Coinbase's spend limits and automatic
  stop still apply and are not this skill's to change.
- **Coinbase is a venue, not a party.** Never set `target_system` to Coinbase
  unsigned, and never word a report as if Coinbase took part (Correction
  Record 001).
- **Enforcement in Claude Code.** This file is advice to the agent. The hook in
  `hooks/` makes it a rule: Claude Code refuses a Coinbase order unless a fresh
  `check_order` PASS carries that exact order's hash. Installed as the Claude
  Code plugin (1.0.6), the hook and the DJZS server are already in place. By
  hand, setup is in [hooks/README.md](hooks/README.md).

## Free check (added 1.0.4)

`check_thesis` on `https://mcp.djzs.ai/mcp` (HTTP: `POST /try/verdict`) runs
the same engine and rules with no wallet and no payment. It writes no receipt:
nothing is attested and nothing can be shown to a counterparty. It draws on
one shared daily pool across all callers.

- Use it to gate when no wallet is configured, or while the memo is still
  being sharpened. It needs no payment approval.
- `EXECUTE` on a free check still means PASS and zero CRITICAL flags. Say in
  the report that the verdict is free and unattested.
- When the pool is used up, the result says so: stop and report it. Do not
  treat an exhausted pool as a PASS.
- The paid tools remain the only source of a receipt, and still need explicit
  per-action approval at 2.00 USDC.

For a Coinbase order use `check_order` instead (see above): the same engine and
the same daily pool, with the verdict bound to the order.

This section supersedes any line below that says no free path exists.

## Audit-only mode (Hyperliquid perps)

**Default: ON.** Every Hyperliquid perp action (`mm perps open`, `modify`,
`deposit`, `transfer` with `--venue hyperliquid`, any `--dex`, HIP-3 markets
included) runs audit-only unless the operator has stated, in this session, that
they are outside every region where MetaMask says perps trading is not available.

Why: MetaMask's own support page says "Perpetual trading isn't available to users
in the following regions: USA, UK, Ontario (Canada), Belgium" and countries on the
USA sanctions list, and names Hyperliquid as the provider. This skill does not
judge legality; it refuses to be the step that places an order the operator may
not be allowed to place. An unknown region is treated as restricted.

In audit-only mode:

1. **Build the memo from read-only commands only.** `mm perps markets`,
   `mm perps quote`, `mm perps balance`, `mm perps positions` are allowed for the
   mark price, fees and leverage limits. Never call `mm perps open`, not even with
   `--dry-run`: one wrong flag on that command places a real order. If `mm perps`
   refuses read-only commands in the operator's region, take the mark from
   Hyperliquid's public info API (`POST https://api.hyperliquid.xyz/info`,
   `{"type":"metaAndAssetCtxs"}`) and record the timestamp.
2. **Audit as normal.** Same tool choice, same per-action approval, same
   2.00 USDC, same permanent certificate. The audit is a paid call on Base; it is
   not a perp trade.
3. **Return `AUDIT_ONLY`, never `EXECUTE`.** Report the verdict, risk score, the
   rules that fired, the receipt (verdict hash, EAS attestation, settlement tx),
   and one line: "Not placed: Hyperliquid perps run audit-only for this operator."
   A PASS is reported as "would pass", never as "approved to trade".
4. **Never hand off to `metamask-agent-wallet` for the order.** No `open`,
   `modify`, `deposit` or `transfer` to the perp venue, whatever the verdict.

To turn it off, the operator must say plainly that they are outside the listed
regions. Do not infer it from a timezone, an IP, a language or a wallet. Record
the statement in the action record next to the receipt.

## Decision flow

1. **Readiness** (first gated action of a session only). Confirm the environment
   is wired. See [references/readiness.md](references/readiness.md). If anything
   is missing, surface it and stop — do not improvise around a broken setup.
2. **Capture the intent.** Build the trade as: action, chain, asset(s), size,
   direction/leverage if any, the **thesis** (why), and the **exit plan / stop**.
   A trade with no articulated thesis or no stated exit is itself signal — pass
   it through as stated; never invent an exit the user did not give.
3. **Check the mode.** A Hyperliquid perp action is audit-only unless the
   section above says otherwise. Decide this before paying, and tell the user
   which mode the call runs in.
4. **Pick the tool by vertical.** The gate has two paid tools and they do not
   substitute for each other (see the endpoint table below). A prediction-market
   order goes to `verify_pm_trade`; a perp, spot, swap or transfer thesis goes to
   `verify_perp_trade`. Sending a perp memo to the PM tool returns a free
   scope refusal with **no verdict** — that is not a HALT and not a PASS; it is
   a misrouted call. Route it correctly and call once.
5. **Audit.** Send the composed memo to the DJZS oracle. See
   [references/gate.md](references/gate.md) for the exact call and payment.
   **The receipt path is paid; the free check is described in "Free check" above.** Every in-scope audit costs 2.00 USDC
   over x402 on Base mainnet and mints a permanent ProofOfLogic certificate.
   There is no unpaid dry-run route on the Worker — see the safety rule below
   for what to do instead when you are still iterating.
6. **Gate on the verdict.**
   - Audit-only mode: always `AUDIT_ONLY`. Report and stop.
   - Otherwise `EXECUTE` ⟺ verdict is `PASS` **and** zero `CRITICAL` flags. Hand
     off to `metamask-agent-wallet` with the original intent.
   - Otherwise `HALT`. Report the verdict, risk score, and fired flag codes.
     Do not execute. Do not soften or re-frame a HALT into a partial action.
7. **Carry the proof.** On a production audit, attach the returned Irys
   certificate URL and logic hash to the action record, so the executed (or
   audit-only) trade is backed by a permanent, public audit.

A returned `EXECUTE` is necessary but **not sufficient** for the trade to land:
MetaMask's Guard policy may still pause it for 2FA (out-of-allowlist, outflow
limit). Treat MetaMask's `AWAITING_MFA` / `pollingId` as a normal pending state,
not a DJZS failure.

## Endpoints by vertical

| Vertical | MCP tool on `https://mcp.djzs.ai/mcp` | HTTP x402 route | Taxonomy |
| --- | --- | --- | --- |
| Prediction-market order (`mm predict place`) | `verify_pm_trade` | `POST https://mcp.djzs.ai/x402/verify_pm_trade` (canonical; `/x402/verify` is the legacy alias) | DJZS-M, 4/4 live |
| Perp open/modify, spot swap, transfer | `verify_perp_trade` | `POST https://mcp.djzs.ai/x402/verify_perp_trade` | DJZS-LF-v1.3, 4/11 live (E01, I01, X01, S01) |

Both are 2.00 USDC on Base mainnet (`eip155:8453`), same payment rail, same
certificate and trust pipeline. The MCP tools take `intent` as one free-text
string; the HTTP routes take a structured `intent` object whose exact schema is
carried in the live 402 challenge — read the challenge, it is authoritative over
this file. `references/gate.md` predates the perp route and lists only the PM
endpoints; where it and this table disagree, this table and the live endpoint win.

For a Hyperliquid HIP-3 market (`dex:coin`), the deployer runs the price oracle,
not Hyperliquid. Name the deployer's oracle in the memo's data sources; if the
memo does not, say so in the report.

## Safety rule (non-negotiable)

Every audit is a paid call: it spends real USDC over x402 on Base mainnet.
**Never trigger an audit without explicit, per-action user approval.** State the
price (2.00 USDC) and the mode (normal or audit-only), get a clear yes, then call.

**The free path is `check_thesis`, and it writes no receipt (see "Free check"). The rest of this paragraph predates it.** Earlier versions of this skill told
you to "default to the dry-run for anything exploratory". That route does not
exist and never did — the Worker serves `/mcp`, `/x402/verify_pm_trade`,
`/x402/verify` and `/x402/verify_perp_trade`, all paid, plus free registry and
health tools that do not audit. Telling a user you will "just dry-run it"
promises something the system cannot do.

What to do while iterating, instead:
- **Sharpen the memo before spending, not after.** Most HALTs are the taxonomy
  finding a missing falsification condition, an unsourced probability, or (on
  the perp path) a missing stop or thesis. You can see those in the memo
  yourself; fix them first and pay once.
- **An out-of-scope submission is refused without charge.** That is a scope
  refusal, not a dry run, and it returns no verdict — never use it as a probe.
- If payment is not configured, **say so and stop.** Do not retry, do not
  improvise a free route, and do not present a HALT you did not obtain.

**The certificate is permanent.** A paid audit anchors an immutable record. Get
the memo right before you spend — see Correction Record 001 in
[references/gate.md](references/gate.md) for what a careless field costs.

## Routing

| Intent | Action | Reference |
| --- | --- | --- |
| Verify the gate environment is ready | `mm doctor` + oracle health | [readiness.md](references/readiness.md) |
| Audit a prediction-market order (`mm predict place`) | DJZS-M path, fully live, 2.00 USDC, tool `verify_pm_trade` | [gate.md](references/gate.md) |
| Audit a perp / swap / transfer | DJZS-LF path, partially live, 2.00 USDC, tool `verify_perp_trade` (endpoint table above) | [gate.md](references/gate.md) |
| Audit a Hyperliquid perp | Audit-only by default: read-only `mm perps` commands for the memo, `verify_perp_trade`, return `AUDIT_ONLY` | this file, "Audit-only mode" |
| Hand off an approved trade | defer to `metamask-agent-wallet` skill (never in audit-only mode) | (that skill's routing) |

Prediction markets run against the complete live taxonomy. The other verticals
run against a partially-activated one — fewer codes fire, so a PASS carries
less discrimination. Report that distinction; never present a thin PASS as a
thorough one. On the perp path a WAIT (fields unresolvable from the memo) is the
common HALT; it is still HALT.

## What this skill does not do

- It does not run `mm` commands that move value. After `EXECUTE`, the
  `metamask-agent-wallet` skill constructs and runs the command. In audit-only
  mode nothing is handed off.
- It does not decide whether trading is legal where the operator is. It defaults
  Hyperliquid perps to audit-only and leaves the region statement to the operator.
- It does not replicate MetaMask's threat scan, simulation, or policy. Those run
  downstream regardless.
- It does not change MetaMask wallet policy. Policy (allowlists, outflow limits)
  is who/where/how-much; DJZS audits why. Different axes.

## Changelog

### 1.0.6 — 2026-12-29

- **One install for Claude Code.** This folder is now a Claude Code plugin:
  the skill, the gate hook and the DJZS server (`https://mcp.djzs.ai/mcp`) in
  one step, `claude plugin install djzs-audit-gate --marketplace
  SIFR0-dev/djzs-audit-gate`. It does not connect Coinbase; the user does.
- No rule changed. The hook, the hash and what is held are as in 1.0.5.

### 1.0.5 — 2026-12-28

- **Coinbase orders are audited with `check_order`.** The caller sends the
  order's own arguments; the server writes the memo's order lines from them and
  returns a hash of the order (`order_binding`, DJZS-OB-v1). 1.0.4 had the
  agent write the order into the memo and the hook read it back out of the
  prose, which was wrong three ways in one day (a bare number read as the size,
  two labelled sizes, a dollar size covering an asset size).
- **The hook matches on that hash.** It recomputes it from the arguments sent
  to Coinbase. No memo wording is read. `check_thesis` and the paid tools no
  longer unlock a Coinbase order.
- **An edit of an open order's attached stop or target is held.** 1.0.4 let it
  through as an exit. It is not one: an order that passed with a stop could
  have that stop moved away or removed by the next call.
- Receipts for a Coinbase order: post the returned `intent` to the paid route.

### 1.0.4 — 2026-12-27

- **Coinbase MCP added as a second venue.** The gate fires before Coinbase
  order-opening tools, builds the memo from Coinbase read tools, hands off to
  Coinbase's own preview and confirmation, and never gates exits or cancels.
  Kalshi orders through Coinbase run audit-only in the Claude apps.
- **Enforcing hook for Claude Code** in `hooks/`: an order with no fresh,
  matching PASS is refused before it reaches Coinbase.
- **Free check documented.** `check_thesis` and `POST /try/verdict` exist in
  production; earlier versions said no free path existed.
- Perp ruleset corrected to DJZS-LF-v1.3.
- Coinbase is named as a venue only, never as `target_system`.

### 1.0.3 — 2026-11-05

- **Audit-only mode for Hyperliquid perps, on by default.** MetaMask's support
  page lists the USA, UK, Ontario and Belgium as regions where its perps trading
  is not available. Every Hyperliquid perp action now gets the audit, the
  verdict and the receipt, and returns `AUDIT_ONLY` instead of `EXECUTE`; nothing
  is handed to `metamask-agent-wallet`. The memo is built from read-only
  commands only (`markets`, `quote`, `balance`, `positions`); `mm perps open` is
  never called, not even with `--dry-run`. The operator turns the mode off only
  by stating plainly that they are outside the listed regions.
- `mm perps deposit` and `mm perps transfer` now fire the gate.
- PM HTTP route in the endpoint table is now the canonical
  `/x402/verify_pm_trade`; `/x402/verify` is noted as the legacy alias.
- HIP-3 note: the deployer, not Hyperliquid, runs the oracle; name it in the memo.

### 1.0.2 — 2026-10-20

- **Named the perp endpoint.** v1.0.1 routed every audit through
  `verify_pm_trade` / `/x402/verify`, which is PM-only: a perp memo sent there
  is refused free with no verdict. Added the "Endpoints by vertical" table
  (`verify_perp_trade`, `POST /x402/verify_perp_trade`) and a routing step that
  picks the tool before paying. `references/gate.md` still lists only the PM
  endpoints; the table here and the live 402 challenge win.
- Noted the structured HTTP body vs free-text MCP `intent`, and that a perp
  WAIT is the common HALT.

### 1.0.1 — 2026-09-13

- **Removed the dry-run path.** v1.0.0 described a "dry-run (unpaid signal)"
  and told you to default to it while iterating. **That route does not exist
  and never did** — the Worker serves `/mcp` and `/x402/verify`, both paid,
  plus free registry and health tools that never audit. Replaced with what to
  actually do while iterating, and an explicit instruction to stop rather than
  improvise a free route.
- **Added the two reference files.** `references/gate.md` and
  `references/readiness.md` were linked from v1.0.0 but did not exist.
- **Priced the routing table.** 2.00 USDC, stated where the decision is made.
- **Added the permanence warning and Correction Record 001**, so the cost of a
  careless field on an immutable certificate is on the page that tells you to
  spend.
