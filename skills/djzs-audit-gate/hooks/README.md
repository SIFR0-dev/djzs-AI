# DJZS gate hook for Claude Code

The skill tells an agent to audit before it trades. This hook makes Claude Code
enforce it for Coinbase MCP orders: **no fresh PASS for this exact order, no order.**

## How it decides

- The agent audits an order with the DJZS tool `check_order`, sending the
  order's own arguments beside the user's reason. The answer carries a hash of
  those arguments (`order_binding`, scheme DJZS-OB-v1).
- After each `check_order` call, the hook hashes the same arguments itself and
  records the verdict under that hash.
- Before `coinbase_orders_create`, `coinbase_orders_edit` (any change of size,
  price, or the attached stop or target) and a buy through
  `coinbase_trading_orders_create`, the hook hashes the arguments about to be
  sent and looks for that hash among the audits of the last 15 minutes.
  - Found, PASS, no critical defect: the call continues to Claude Code's normal
    permission prompt.
  - Anything else: the call is denied, and the reason says what to do.
- The match is arithmetic. No memo wording is read. Change the size, the price,
  the stop, the target, the product, the order type or the portfolio and it is
  a different order with no audit. The same order written another way
  (`"100"`, `"100.00"`, `100`, or with a different `client_order_id`) is the
  same order.
- One audit covers one order. If several calls race for one audit, exactly one
  gets it.

## What it never holds

Cancels, `coinbase_orders_close_position`, `reduce_only` orders, spot and equity
sells, and event-contract sells. A gate must not stand between you and an exit.

An edit is not an exit. An order that passed with a stop could have that stop
moved away or removed by the next call, so an edit that sets a size, a price,
or an attached stop or target is held until `check_order` passes that exact
edit. The hook cannot see the order being edited, so it holds the edit whichever
way it moves: tightening a stop needs a check too. Cancelling the order and
closing the position never do.

It never prints "allow". It only subtracts permission, so Coinbase's preview,
spend limits and your own confirmation all still apply. If the hook itself
breaks, the order is refused.

## Install

### One step: the plugin

```
claude plugin install djzs-audit-gate --marketplace SIFR0-dev/djzs-audit-gate
```

Inside a session, `/plugin install djzs-audit-gate --marketplace SIFR0-dev/djzs-audit-gate`
does the same. The plugin adds this hook, the skill and the DJZS server
(`https://mcp.djzs.ai/mcp`). It does not connect Coinbase: connect Coinbase's
own MCP server the way Coinbase documents. Needs Claude Code 2.1.295 or later
and Node 18 or later on your PATH. Then go to "Check it".

### By hand

1. Copy `djzs-gate-hook.mjs` to `.claude/hooks/` in the project you trade from
   (or to `~/.claude/hooks/` for every project). Needs Node 18 or later.
2. Add the DJZS server to Claude Code under a name containing `djzs`:

   ```
   claude mcp add --transport http djzs https://mcp.djzs.ai/mcp
   ```

   Keep `djzs` in the name: the hook only counts a `check_order` answer from a
   server whose name matches `DJZS_GATE_SERVER` (below). The server's tool list
   must include `check_order`. If it does not, the server has not been updated
   yet and every Coinbase order will be refused.

3. Merge this into `.claude/settings.json`:

   ```json
   {
     "hooks": {
       "PostToolUse": [
         {
           "matcher": "mcp__.*__check_order",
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

### Check it

Set a Coinbase Max trade size below the size of your test order first
(coinbase.com/settings/agents): for a 10 USD test order, 1 USD. Coinbase's help
page says a limit of 0 pauses all agent orders, but on 2026-12-30 its form
refused 0 ("Enter an amount greater than zero"). An order over the limit is
refused. Coinbase lists spend limits as covering spot, futures, equities and
international derivatives orders. So run both checks with a spot or futures
order, not an event contract.

1. The refusal: ask Claude Code to place a small order without auditing it.
   The call must come back refused with a line starting `DJZS gate:`. If it
   reaches Coinbase instead, the hook is not loaded: leave the limit in place
   until this check passes.
2. The pass: have it run `check_order` on that same order with a reason and
   what would prove it wrong, then place it. With a PASS the call goes past
   the hook, and Coinbase's limit should refuse it. Look in `~/.djzs-gate/`: a
   file named `audit-...json.used` means the hook read the verdict and spent
   it on that order. A file named `last-unread.json` and no `audit-` file means
   Claude Code handed the hook the result in a shape it does not know: the file
   holds the outline of that shape (types and key names only), which is what to
   send back so the hook can be taught it.

To send nothing at all in check 2, decline Claude Code's own permission prompt
for the Coinbase tool, if it shows one. The hook runs before that prompt, so
the file is still written.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `DJZS_GATE_TTL_S` | `900` | How long an audit stays usable, in seconds. |
| `DJZS_GATE_DIR` | `~/.djzs-gate` | Where verdicts are recorded, one small file each. |
| `DJZS_GATE_SERVER` | `djzs` | Pattern the audit tool's full name must match. |

A record holds the order's canonical text, its hash, the verdict and the time.
It does not hold the reason. Records older than a day are deleted.

## Limits

- It stops an agent that skips or forgets the audit, or audits one order and
  places another. It does not stop one that sets out to cheat: an agent with
  shell access can write a record file. Keep Coinbase's own order limit and
  automatic stop set; those run on Coinbase's servers and no agent can edit them.
- It holds the three Coinbase MCP order tools. It does not see an order placed
  another way: the Coinbase CLI, an API key in a script, or the Coinbase app.
  It does not hold conversions, transfers, staking or leverage settings.
- It cannot see your positions or your open orders. So it cannot tell a
  futures sell that closes a long from one that opens a short, and holds both:
  exit with `coinbase_orders_close_position`. It cannot tell an edit that
  tightens a stop from one that removes it, or one that cuts a size from one
  that raises it, and holds them all. Attach the stop and target to the entry,
  where they are audited with it.
- When DJZS cannot be reached, or the day's free checks are used up, no held
  order or edit goes through. Cancel and close still do, and so does anything
  you do yourself in Coinbase.
- It treats a spot, equity or event-contract sell as an exit. If the venue lets
  such a sell open a new position, that order is not held.
- If Coinbase rejects an order the gate let through, the audit is spent. Run
  the check again before the retry.
- A PASS says the reasoning is complete and bounded. It does not say the trade
  will make money, and it does not check that a stated source is true.
- It counts a `check_order` answer from any connected server whose name
  matches `DJZS_GATE_SERVER`. Connect only `https://mcp.djzs.ai/mcp` under such
  a name.
- Without Node on the PATH the hook cannot start. On Claude Code 2.1.295 or
  later every held order is then refused; on an older one it goes through.
- Claude Code only. The Claude apps, ChatGPT and other clients have no hook
  point; there the skill is advice.

## The hash, if you want to check it yourself

`order_binding.canonical` in a `check_order` answer is the exact text that was
hashed: the order's arguments with keys sorted, the idempotency key removed and
decimal fields written one way. `sha256` over its UTF-8 bytes is the hash:

```
printf '%s' '<canonical>' | sha256sum
```

`order-binding.vectors.json` holds the worked cases both implementations (this
hook and the DJZS server) are tested against.

## Test

```
node --test skills/djzs-audit-gate/hooks/djzs-gate-hook.test.mjs
node --test skills/djzs-audit-gate/hooks/plugin.test.mjs
```
