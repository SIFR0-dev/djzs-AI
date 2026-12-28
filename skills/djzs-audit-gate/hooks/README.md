# DJZS gate hook for Claude Code

The skill tells an agent to audit before it trades. This hook makes Claude Code
enforce it for Coinbase MCP orders: **no fresh PASS matching the order, no order.**

## What it does

- After every DJZS `check_thesis`, `verify_perp_trade` or `verify_pm_trade` call,
  it records the verdict and the memo that was audited.
- Before `coinbase_orders_create`, `coinbase_orders_edit` (price or size) and
  `coinbase_trading_orders_create` (buy), it looks for a recorded audit that is
  at most 15 minutes old, unused, and names the same product, side and size.
  PASS with no critical defect: the call continues to Claude Code's normal
  permission prompt. Anything else: the call is denied with the reason.
- One audit covers one order.
- Never gated: cancels, `coinbase_orders_close_position`, `reduce_only` orders,
  spot and equity sells, event-contract sells, and edits that touch only the
  attached stop or target. A gate must not stand between you and an exit.
- It never prints "allow". It only subtracts permission, so Coinbase's preview,
  spend limits and your own confirmation all still apply.
- If the hook itself breaks, the order is refused.

## Install

1. Copy `djzs-gate-hook.mjs` to `.claude/hooks/` in the project you trade from
   (or to `~/.claude/hooks/` for every project). Needs Node 18 or later.
2. Add the DJZS server to Claude Code under a name containing `djzs`:

   ```
   claude mcp add --transport http djzs https://mcp.djzs.ai/mcp
   ```

3. Merge this into `.claude/settings.json`:

   ```json
   {
     "hooks": {
       "PostToolUse": [
         {
           "matcher": "mcp__.*djzs.*__(check_thesis|verify_perp_trade|verify_pm_trade)",
           "hooks": [
             { "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/djzs-gate-hook.mjs"] }
           ]
         }
       ],
       "PreToolUse": [
         {
           "matcher": "mcp__.*__coinbase_(orders_create|orders_edit|trading_orders_create)",
           "hooks": [
             { "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/djzs-gate-hook.mjs"], "onFailure": "block" }
           ]
         }
       ]
     }
   }
   ```

   `onFailure: "block"` needs Claude Code 2.1.295 or later. Without it a hook
   that cannot start fails open, and the order would go through ungated.

4. Check it: ask Claude Code to place a small Coinbase order without auditing
   it. The call must come back refused with a line starting `DJZS gate:`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `DJZS_GATE_TTL_S` | `900` | How long an audit stays usable, in seconds. |
| `DJZS_GATE_STATE` | `~/.djzs-gate/passes.json` | Where verdicts are recorded. |
| `DJZS_GATE_SERVER` | `djzs` | Pattern the audit tool's server name must match. |

## Limits

- It stops an agent that skips or forgets the audit. It does not stop one that
  sets out to cheat: an agent with shell access can write the state file. Keep
  Coinbase's own order limit and automatic stop set; those run on Coinbase's
  servers and no agent can edit them.
- Matching is on the memo text. The product id and side must appear in the
  audited memo as they go to Coinbase, and the size must be labelled
  (`Size: 100 USD`, `Spend: 25`). A size in the asset must name it
  (`Size: 0.001 BTC`, `Contracts: 2`): a dollar figure never covers an asset
  figure, or the reverse. A bare number is never read as the size, and a memo that labels
  two different sizes covers neither: audit each order on its own.
- Units are read from tickers and a short list of unit words. A size written
  out in prose ("one bitcoin") is not read; write `Size: 1 BTC`.
- A PASS says the reasoning is complete and bounded. It does not say the trade
  will make money, and it does not check that a stated source is true.
- Claude Code only. The Claude apps, ChatGPT and other clients have no hook
  point; there the skill is advice.

## Test

```
node --test skills/djzs-audit-gate/hooks/djzs-gate-hook.test.mjs
```
