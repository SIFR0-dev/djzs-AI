# DJZS Audit Gate

Check the thesis under a trade before your agent places it.

For Coinbase MCP orders in Claude Code this is a gate, not advice:
**no fresh PASS for this exact order, no order.** Cancels and exits are never held.

Coinbase is the venue. It did not build this, has not reviewed it, and is not a party to it.

## Install

One command, in your shell:

```
claude plugin install djzs-audit-gate --marketplace SIFR0-dev/djzs-audit-gate
```

Or inside a Claude Code session:

```
/plugin install djzs-audit-gate --marketplace SIFR0-dev/djzs-audit-gate
```

The plugin carries three parts:

| Part | What it does |
| --- | --- |
| The skill | Tells the agent to check an order before it places it. |
| The hook | Refuses a Coinbase MCP order that has no fresh PASS of its own. |
| The DJZS server | `check_order`, the free check, at `https://mcp.djzs.ai/mcp`. No wallet, no payment. |

It does not connect Coinbase. Connect Coinbase's own MCP server the way Coinbase
documents. The hook holds its order tools under whatever name you gave that server.

Needs Claude Code 2.1.295 or later, and Node 18 or later on your PATH.

## Check that it holds

Set a Coinbase Max trade size below the size of your test order first
(coinbase.com/settings/agents): for a 10 USD test order, 1 USD. Coinbase's help
page says a limit of 0 pauses all agent orders, but on 2026-12-30 its form
refused 0 ("Enter an amount greater than zero"). An order over the limit is
refused. Coinbase lists spend limits as covering spot, futures, equities and
international derivatives orders. So run both checks with a spot or futures
order, not an event contract.

1. **The refusal.** Ask Claude Code to place a small order without checking it.
   The call must come back refused, with a line that starts `DJZS gate:`. If it
   reaches Coinbase instead, the hook is not loaded: leave the limit in place until
   this check passes.
2. **The pass.** Have it run `check_order` on that same order with your reason and
   what would prove it wrong, then place it. With a PASS the call goes past the
   hook, and Coinbase's limit should refuse it. Look in `~/.djzs-gate/`: a file
   named `audit-...json.used` means the hook read the verdict and spent it on
   that order.

To send nothing at all in check 2, decline Claude Code's own permission prompt for
the Coinbase tool, if it shows one. The hook runs before that prompt, so the file
is still written.

## How it decides

`check_order` takes the order's own arguments beside your reason, and returns
PASS, WAIT or FAIL with a sha256 over those arguments. The hook recomputes that
hash from the arguments actually sent to Coinbase. Change the amount, the price,
the stop, the product or the portfolio and it is a different order with no check.
One check covers one order, for 15 minutes.

[hooks/README.md](hooks/README.md) has the full rules: what is held, what is
never held, the settings, the install by hand, and the limits.

## What it sends

When your agent calls `check_order`, the order's arguments and your reason go to
`mcp.djzs.ai`, where a model reads them to produce the verdict.
[djzs.ai/legal](https://djzs.ai/legal) says what DJZS keeps.

The hook sends nothing. It reads the tool call and keeps small files in
`~/.djzs-gate`: the order's canonical text, its hash, the verdict and the time.
Not your reason. Records older than a day are deleted.

## Limits, in brief

- Claude Code only. Other clients have no hook, so there the skill is advice.
- It stops an agent that skips the check or checks one order and sends another.
  It does not stop one that sets out to cheat. Keep Coinbase's own spend limits
  and automatic stop set: they run on Coinbase's servers.
- A PASS says the reasoning was complete and free of the listed defects at that
  moment. It does not say the facts are true, the price is still live, or the
  trade wins.
- When DJZS cannot be reached, or the day's shared free checks are used up, no
  held order goes through. Cancels and closes do.
- It holds the three Coinbase MCP order tools. It does not see an order placed
  another way: the Coinbase CLI, an API key in a script, or the Coinbase app.

## Other clients, and other venues

The skill alone works anywhere skills load: it tells the agent to audit before it
acts, for MetaMask Agent Wallet actions and for Coinbase MCP orders. Add the
server `https://mcp.djzs.ai/mcp` to the client and load `SKILL.md`.

## Update, remove

```
claude plugin update djzs-audit-gate@djzs
claude plugin uninstall djzs-audit-gate@djzs
```

More: [djzs.ai/order-check](https://djzs.ai/order-check) · MIT license
