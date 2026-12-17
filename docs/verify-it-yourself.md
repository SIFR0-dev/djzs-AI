# Check our work yourself

Every step here runs without a DJZS key and without asking DJZS anything. If a step fails, that failure is the finding, and we want it reported (see the end of this page).

Outside reruns recorded so far: **0** (as of 2026-12-17). This page is how to be the first.

## 1. Same facts, same verdict

The engine is fixed code. These tests walk its whole input space and check that every input gets one verdict and one `verdict_hash`.

```
git clone https://github.com/SIFR0-dev/djzs-AI
cd djzs-AI
npm ci
npx tsx tests/pm-engine-integrity.ts
npx tsx tests/lf-engine-integrity.ts
npx tsx tests/verdict-rule-fixtures.ts --check
```

Each test's last line should read, as of 2026-12-17:

| Test | Last line |
| --- | --- |
| `tests/pm-engine-integrity.ts` | `PASS — 9 engine properties hold across the full PM space` |
| `tests/lf-engine-integrity.ts` | `PASS — every invariant holds across the full perp verdict space (LF-v1.3)` |
| `tests/verdict-rule-fixtures.ts --check` | `PASS - verdict rule agrees with the engine on 59157 inputs; fixture (267 distinct tallies) matches` |

## 2. The study records match their public anchors

```
npx tsx tests/q3/q3-verify.ts
```

This command checks four things:

* Every sealed study record's two hashes are recomputed from the file as committed.
* Each day's Merkle root is rebuilt.
* Each anchor is fetched from the public Irys gateway and compared.
* Kalshi prices are re-fetched from Kalshi.

Polymarket prices are re-derived from chain only when you set your own `DUNE_API_KEY`. Without one, they show as a warning, not a pass.

As of 2026-12-17 it reports 13 records and 3 anchors, and ends:

```
PASS — every hash recomputes, every anchor matches its Irys item, 5 Kalshi price(s) re-fetched from venue
```

## 3. A certificate's hash matches its own verdict

Each paid audit anchors a certificate on Irys. This script fetches one from the public gateway and recomputes its `verdict_hash` from the verdict, risk score, flags and unknown fields it states, using the hash module the engine itself uses.

```
npx tsx tests/recompute-cert-hash.ts B7jfHadHUJRnarH7YkX4ixgLgCAqakQbdcmvYDhAcyYf
```

Expect an `OK` line with `stated` and `recomputed` equal (`0x85918814…df14937` for this certificate). The same command works on any certificate id that `query_pol_certificates` returns.

## 4. A receipt matches the chain

1. Open [djzs.ai/verify](https://djzs.ai/verify).
2. Load the real receipt the page offers, and press the button.

Your browser then reads the payment and the attestation on Base, and the certificate on Irys. No DJZS server is involved. The page also checks that the certificate was signed by a DJZS key.

The stronger test is a receipt of your own: pay for one audit (2.00 USDC over x402, see [Paid check over HTTP](agents/paid-http.md)) and paste what comes back.

## 5. The on-chain identity

djzs.ai is `agentId` 29515 in the ERC-8004 Identity Registry on Base (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`). To read it, and to check the registration file it points to:

```
cd djzs-trust-mcp
npm install
node scripts/erc8004-agent-uri.mjs
```

The script prints the current owner and the current registration document, and it checks the published file. It holds no key and sends nothing.

## What these checks do not show

They show that the records are consistent and reproducible, which is narrower than it sounds. They do not show that:

* **a verdict was right about the trade.** Whether verdicts predict outcomes is not yet measured; see [What is measured](measured.md).
* **the model read a thesis well.** That needs a model call and labels from someone other than the author, and there are none yet. Re-running live extraction also needs a model key, and its results vary within the band reported on [What is measured](measured.md).

## Report what you found

Open an issue at [github.com/SIFR0-dev/djzs-AI/issues](https://github.com/SIFR0-dev/djzs-AI/issues) titled `Outside check <date>`, or email dj@djzs.ai. Include:

* the commit you ran (`git rev-parse HEAD`);
* your Node version (`node -v`);
* the last lines of each command.

A failure report is worth as much as a pass, and both get recorded in [Disclosures and corrections](disclosures.md).
