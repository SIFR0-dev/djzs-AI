# The verdict rule on chain (DJZS-VR-v1.1)

Written 2026-09-27. Status: built and tested, not deployed. Nothing in production changes until the
deploy order below runs; until then every receipt lands under EAS schema v2 exactly as before.

## What it is

The deterministic engine ends with one rule: given the fired codes, the count of scored fields the
extraction left unknown, and whether the bet or position was bounded (LF: and stated a thesis),
derive the risk score and the verdict. That rule now exists in three places and is held together
by one fixture:

| Copy | Where | Held by |
| --- | --- | --- |
| The engine, inline | `server/engine-v2/deterministic-engine.ts` (now also emits `tally`) | the exhaustive sweeps in CI |
| The rule alone, TypeScript | `server/engine-v2/verdict-rule.ts` (`verdictFromTally`) | `tests/verdict-rule-fixtures.ts`: every input of both sweeps, 59,157, must derive the engine's verdict and risk |
| The rule on Base | `contracts/DJZSVerdictRule.sol` (`score`) | `test/DJZSVerdictRule.test.cjs`: replays `tests/fixtures/verdict-rule.json`, the 267 distinct tallies the engine produces, plus hand-pinned cases and refusals |

The rule: FAIL when any fired code is CRITICAL or the weights reach the ruleset threshold
(DJZS-PM-v1.0: 25, DJZS-LF-v1.3: 50); otherwise PASS when the intent is clean (PM: no code fired and
bounded; LF: bounded with a thesis present, advisory codes riding along); otherwise WAIT when any
scored field is unknown; otherwise PASS. v1.1 (2026-11-26, with DJZS-LF-v1.3) changed only the LF
clean rung, which under v1.0 also required that no code fired; v1.0 knew DJZS-LF-v1.2.
Weights and severities are the frozen taxonomies; the contract's constructor refuses to deploy if
they do not sum to 100 and 200. An unknown ruleset, an unknown code, or a duplicate code reverts:
a tally the rule cannot read is refused, never scored as zero.

`contracts/DJZSVerdictResolver.sol` is an EAS schema resolver. Schema v3 is the v2 schema plus the
rest of the tally:

```
bytes32 intentHash,string verdict,uint8 riskScore,string[] flags,string rulesetVersion,
uint8 unknownCount,bool bounded,bool thesisPresent,bytes32 policyHash,bytes32 sourcesHash,
bytes32 settlementCheckHash
```

`policyHash` is reserved for the operator's policy: a hash the operator computes over the policy its
agent ran under, `bytes32(0)` when none was given. The resolver records it and indexes it in
`VerdictChecked`, so an operator can find every verdict checked under its policy. The rule never
reads it, so it cannot change a verdict or a risk score. It was added before v3 was registered,
because a registered schema cannot change.

`sourcesHash` and `settlementCheckHash` were added for the same reason (2026-12-29 and 2026-12-30). Each
commits to one of the two unscored checks the receipt shows, `sources` and `settlement_check`: sha256 over
`{"block": <the block>, "intent": <the intent as the caller sent it>}` as JSON, keys sorted at every level,
no whitespace; `bytes32(0)` when the receipt has no such block. Recorded, never scored. Without them a result
can be edited or cut out of a copied receipt and djzs.ai/verify still answers "Receipt verified", because
nothing on the record speaks about it. They cover the page reader's name like any other field, so changing
readers needs no new schema. The rule is `djzs-trust-mcp/src/advisory-hash.ts`.

The intent is in the hash so that the record does not say too much. It is public, permanent, and names the
paying wallet, and a market-rules block can be nothing but public market data and a time. Hashed alone, that
can be guessed: in a test on 2026-12-30 one CPU core recovered the market from the hash in six seconds, from
a list of 200. With the intent in it a stranger must guess the whole thesis first, and `intentHash` has always
let anyone confirm that guess.

What they do not cover: audits paid over MCP, whose record is the Irys certificate.

EAS calls the resolver on every attestation under the schema. The resolver derives the verdict from
the tally with `DJZSVerdictRule` and returns false when the stated verdict or risk score differs, and
EAS then reverts the attestation. It does not care who the attester is: the public record cannot
hold a verdict its own facts contradict, from DJZS or from anyone else who attests under the schema.
`check(bytes)` is a free view returning the same derivation, and djzs.ai/verify calls it from the
reader's browser once `DJZS_RESOLVER` is filled in.

## What it does not do

The model still detects. The rule constrains what a verdict can be given the flags, the unknown
count and the bounded state; it cannot make those true. A dishonest validator could still attest
false flags. What it can no longer do is attest a PASS over flags that say FAIL, a WAIT where
nothing is unknown and nothing fired, or a risk score that is not the sum of the weights. That is
the whole claim, and the ruleset page says so in the same words.

## Deploy order (DJ's terminal; keys never leave hardhat.config.cjs's environment)

The resolver's address is part of the schema UID, so the order is fixed: rule, resolver, schema,
then the Worker.

```sh
cd ~/djzs-om
npx hardhat test test/DJZSVerdictRule.test.cjs test/DJZSVerdictResolver.test.cjs   # 15 passing
npx tsx tests/verdict-rule-fixtures.ts --check                                       # fixture current
npx hardhat run scripts/deploy-verdict-rule.cjs --network base                       # dry: deploys rule + resolver, prints the UID, registers nothing
```

Read the printed addresses and the UID. Then register the schema and switch the Worker:

```sh
RULE_ADDRESS=0x<rule> REGISTER_SCHEMA=1 npx hardhat run scripts/deploy-verdict-rule.cjs --network base
```

That deploys a second resolver bound to the existing rule and registers schema v3 with it. (Rerun
without REGISTER_SCHEMA to deploy nothing new but print again.) Then:

1. `djzs-trust-mcp/wrangler.toml`: set `EAS_RESOLVER_ADDRESS = "0x<resolver>"` under `[vars]`, and
   `npx wrangler deploy` from `djzs-trust-mcp/`. From that version every verdict is attested under v3;
   a response's `eas_schema` is the v3 UID. Roll back by removing the var and redeploying.
2. `site/verify.html`: set `DJZS_RESOLVER` to the resolver address, lower case, and deploy the site.
   The verifier then accepts both schemas, decodes the tally, adds a "Rule on chain" row that
   calls `check` on the resolver, and compares the receipt's source check and market-rules check
   with the two hashes.
3. `site/ruleset.html`: the DJZS-VR rung goes from BUILT to LIVE with the addresses and the schema UID.
4. Record here: rule address, resolver address, schema v3 UID, registration tx, first v3 attestation.

| Item | Value |
| --- | --- |
| DJZSVerdictRule | (fill in) |
| DJZSVerdictResolver | (fill in) |
| Schema v3 UID | (fill in; `scripts/deploy-verdict-rule.cjs` prints it) |
| Registration tx | (fill in) |
| First v3 attestation | (fill in) |

## Cost

One `attest` under v3 pays the resolver call: decoding eleven fields, a keccak per code, and one
external call into the rule. Expect the attestation to cost a few tens of thousands of gas more
than v2; measure on the first v3 attestation and record it above. The attester is the same
wallet, 0xfB0e11471D41f88D1eE43A1bA38d885fb6b77824.

## Verification in CI

- `npx tsx tests/verdict-rule-fixtures.ts --check` (engine-integrity job): the rule agrees with the
  engine on every input, and the committed fixture is what the sweep renders.
- `npx hardhat test test/DJZSVerdictRule.test.cjs test/DJZSVerdictResolver.test.cjs`
  (verdict-rule-contracts job): the contract replays the fixture; the resolver accepts consistent
  attestations and refuses inconsistent ones through a mock EAS caller.
- `npx tsx test/attest-v3.test.mjs` (worker-builds job): the Worker attests under v2 with no
  resolver and under v3 with one, never silently under v2 when a resolver is set, and the engine's
  tally, once attested, derives the attested verdict.
