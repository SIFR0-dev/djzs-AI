// DJZS_SENTINEL: discovery-surfaces.v1 host=mcp.djzs.ai routes=llms.txt,robots.txt,.well-known/x402.json,.well-known/x402,agent-card,root
import { PERP_RESOURCE_URL, PERP_DESCRIPTION } from "./http-x402-bazaar.v2";
//
// discovery-surfaces.ts
// Agent-facing discovery surfaces served FROM THE RESOURCE HOST (mcp.djzs.ai).
// Target: djzs-trust-mcp/src/  ·  Mount: first in the worker router, before other routes
// Status: DRAFT-UNVERIFIED until deployed + probed per ENRICHMENT_RUNBOOK.md
//
// WHY THIS EXISTS
// The listing is registered by every documented condition (CDP facilitator settlement,
// discovery extension registered and emitted, CDP-linked payee) and is still not indexed
// at T+5d. The one untested variable on our side: facilitator metadata-enrichment engines
// are documented (for at least one production facilitator) to probe the MERCHANT DOMAIN
// roughly daily for llms.txt, agent well-knowns, and OpenGraph fields. mcp.djzs.ai
// currently serves none of them — the apex djzs.ai carries the manifest, the resource
// host carries nothing. This module closes that gap.
//
// Whether CDP's pipeline probes at all is HYPOTHESIS-GRADE. The fix is zero-regret
// regardless: llms.txt, a host-local manifest, an agent card, and OG metadata are pure
// gain for x402scan, the 402 Index, B402, and any future indexer.
//
// NO DRIFT BY CONSTRUCTION
// Every price, address, network and URL below is imported from http-x402-bazaar.v2.
// The advertised manifest cannot disagree with the live 402 challenge — a change to the
// route changes these surfaces in the same compile.

import {
  PAY_TO,
  NETWORK,
  USDC_BASE,
  EXPECTED_ATOMIC_AMOUNT as PRICE_ATOMIC,
  PRICE_USD,
  RESOURCE_URL,
  TERMS_URL,
  DESCRIPTION,
} from "./http-x402-bazaar.v2";
// The free route's caps come from the route itself, so the free-endpoint line cannot drift from what it enforces.
import { TRY_DAILY_LIMIT, TRY_ANON_DAILY_LIMIT } from "./try-route";

// ------------------------------------------------------------------
// Config
// ------------------------------------------------------------------
// Root landing is CONTENT-NEGOTIATED at "/". It does not claim the path.
//
// "/" IS TAKEN (verified at integration 2026-08-25): index.ts registers
//   app.get("/", (c) => c.json({ name: "djzs-trust-mcp", version, status: "operational" }))
// as its liveness surface, and that JSON is load-bearing for anything already
// probing the host root. So the default at "/" is unchanged and is never
// shadowed: handleDiscoverySurfaces returns null for "/" and the existing
// handler answers.
//
// The ONE exception is a caller that explicitly announces text/html in its
// Accept header — a browser, or an enrichment engine fetching OpenGraph. Those
// get the landing; everyone else, including every JSON prober, gets the status
// JSON exactly as before. Crucially `Accept: */*` — curl's default, and what
// most machine probers send — does NOT count as announcing html. Neither does
// an absent or empty Accept. The negotiated response carries `Vary: Accept` so
// an edge cache cannot serve a browser's html to the next JSON prober.
//
// Nearly additive, but not strictly — and the exception is worth knowing. Any
// caller that already sent a browser-shaped Accept to "/" now gets html where it
// used to get the status JSON. Uptime monitors are the realistic case: several
// send `Accept: text/html,...` to look like a browser, and one asserting on
// `application/json` or on a body field would start failing at this deploy. If a
// monitor watches the host root, either point it at /health/x402 (which is what
// it should have been watching) or set its Accept to application/json.
export const NEGOTIATE_ROOT_LANDING = true;

export const HOST = "https://mcp.djzs.ai" as const;
export const APEX = "https://djzs.ai" as const;
export const SERVICE_NAME = "DJZS Audit Gate" as const;

// Real receipt from the 2026-08-20 production settlement. Both values are
// on-chain / response-verified. intent_sha256 is deliberately omitted rather
// than reproduced from a truncated log — no invented evidence.
const REAL_VERDICT_HASH =
  "0x343e465210b7367621553359e57da9ef32fcb7a2dae6f001b5cb513179e09908" as const;
const REAL_SETTLE_TX =
  "0x792ec25081910a6a4cb236705fa38e5349bcfbeb7149fc37bd2b1249c9676724" as const;

/**
 * Human-readable price. DERIVED, not restated — the "no drift by construction"
 * rule covers the prose too, including the public og:description below. A reprice
 * changes PRICE_USD in http-x402-bazaar.v2 and every rendered surface follows in
 * the same compile. toFixed(2) reproduces the previous literal exactly ("2.00 USDC").
 */
const PRICE_HUMAN = `${PRICE_USD.toFixed(2)} USDC`;

// -------------------------------------------------------------------
// /llms.txt — llmstxt.org convention
// ------------------------------------------------------------------
function llmsTxt(): string {
  return `# ${SERVICE_NAME}

> Deterministic adversarial logic audit for trade intents: prediction-market orders, and perpetual or spot trades. Free check with no receipt; paid audit with a receipt over x402 or MPP (${PRICE_HUMAN} on Base). Out-of-scope requests are refused WITHOUT CHARGE. Audit, not advice.

Submit a trade intent; receive a verdict (PASS, WAIT, or FAIL) with a risk score, defect flags and a hash of the submitted intent. A paid audit adds an on-chain Proof-of-Logic receipt. A detection layer reads the intent, a deterministic TypeScript layer decides. One scope check governs both transports, so the MCP tool and the HTTP endpoint cannot drift apart.

The gate audits the internal logic of what you submitted. It does not predict whether a trade will make money.

## MCP server

- [Streamable HTTP MCP](${HOST}/mcp): Add ${HOST}/mcp to any MCP client. No key and no account. Tools: check_thesis (free: the same engine and rules, no payment, no receipt, a shared daily pool), check_order (free: the same check for one Coinbase order, sent exactly as it will be placed; the verdict carries order_binding, a sha256 of the order, so a gate in front of the venue can match the order placed to the order checked; DJZS places and holds nothing), verify_pm_trade and verify_perp_trade (${PRICE_HUMAN} each, with a receipt), query_pol_certificates and query_agent_trust (free registry reads).

## Paid endpoints

- [POST /x402/verify_pm_trade](${RESOURCE_URL}): Adversarial audit of one prediction-market trade intent. ${PRICE_HUMAN}, x402 exact scheme, network ${NETWORK}, asset USDC (${USDC_BASE}), paid to ${PAY_TO}. Body: {"intent":{"market","side","thesis","probability_basis","size_usd","bounds"}}. Unpaid requests receive a 402 challenge carrying the full input schema.
- [POST /x402/verify_perp_trade](${PERP_RESOURCE_URL}): Adversarial audit of one perpetual or spot TRADE intent (direction, size, leverage, entry, stop, target, venue, and the reason). Same price and rail: 2.00 USDC, x402 exact scheme, network eip155:8453. Body: {"intent":{"instrument","side","thesis","leverage","entry","stop_loss","take_profit","invalidation","size_usd","venue","data_sources"}}; instrument, side, and thesis are required. A position stated with no thesis FAILS (DJZS-S01); an unbounded position FAILS (DJZS-X01). Prediction-market bets sent here are refused without charge. Ruleset DJZS-LF-v1.3, four codes live (E01, I01, X01, S01).
- Two payment protocols on the two routes above, one 402: x402 v2 (PAYMENT-REQUIRED header, PAYMENT-SIGNATURE credential) and MPP (WWW-Authenticate: Payment challenge, Authorization: Payment credential; method evm, intent charge, currency USDC ${USDC_BASE}, amount ${PRICE_ATOMIC} atomic, chain 8453). One settlement path, the CDP facilitator to ${PAY_TO}; the MPP 200 adds a Payment-Receipt header beside PAYMENT-RESPONSE. No-code client: npx mppx ${PERP_RESOURCE_URL} --protocol mpp -J '{"intent":{...}}'. Settled on Base mainnet 2026-11-02. The legacy alias /x402/verify is x402-only.

## Free endpoint

- [POST /try/verdict](${HOST}/try/verdict): The same audit, unpaid and unattested; no funds move. Two ways to call it. Anon: a 32-character lowercase hex id you generate once and keep, ${TRY_ANON_DAILY_LIMIT} per id per UTC day, body {"kind":"pm"|"perp","intent":{...},"anon":"<id>"}. Wallet: ${TRY_DAILY_LIMIT} per wallet per UTC day, body {"kind":"pm"|"perp","intent":{...},"address":"0x...","day":"YYYY-MM-DD","signature":"0x..."}, where the signature is EIP-191 over the exact text served by [GET /try/quota](${HOST}/try/quota?address=0x...) (address, UTC day, sha256 of the rendered intent). A global daily cap applies to all callers. The response carries the paid route's offer. Browser flow: https://djzs.ai/try

## Discovery

- [x402 manifest](${HOST}/.well-known/x402.json): Machine-readable resource, price, and schema declaration. The only copy: ${HOST}/.well-known/x402 serves the same document, and ${APEX}/.well-known/x402.json redirects here.
- [Agent card](${HOST}/.well-known/agent-card.json): A2A-style capability descriptor.
- [Terms of service](${TERMS_URL}): Binding on human and autonomous callers alike.

## How the money behaves

- Unpaid request -> HTTP 402 carrying both challenges, x402 (PAYMENT-REQUIRED) and MPP (WWW-Authenticate: Payment). No body required.
- Payment verifies but the intent is out of scope -> refusal returned, settlement never executed, no funds move. This is structural, not discretionary: the settle call is unreachable on the refusal path.
- Payment verifies and the intent is in scope -> settlement first, then the audit, then the verdict with a PAYMENT-RESPONSE receipt header (plus Payment-Receipt when the credential was MPP).

## Receipts

A production audit settled on 2026-08-20 returned WAIT with risk 0 and the single flag unknown:invalidation_condition: the engine declined to clear its own advertised example intent because the invalidation condition did not resolve. Verdict hash ${REAL_VERDICT_HASH}; settlement ${REAL_SETTLE_TX} on ${NETWORK}.

## Operator

DJZS AI, LLC (California). Contact: legal@djzs.ai. Site: ${APEX}.
`;
}

// ------------------------------------------------------------------
// Second paid surface: verify_perp_trade (DJZS-LF-v1.3). Field list mirrors the live 402 challenge's bazaar schema.
function perpResourceEntry(): unknown {
  return {
    type: "http",
    resource: PERP_RESOURCE_URL,
    accepts: [
      {
        scheme: "exact",
        network: NETWORK,
        asset: USDC_BASE,
        payTo: PAY_TO,
        amount: PRICE_ATOMIC,
        maxAmountRequired: PRICE_ATOMIC,
        maxTimeoutSeconds: 120,
        mimeType: "application/json",
        resource: PERP_RESOURCE_URL,
        description: PERP_DESCRIPTION,
        outputSchema: {
          input: {
            method: "POST",
            type: "http",
            bodySchema: {
              type: "object",
              required: ["intent"],
              properties: {
                intent: {
                  type: "object",
                  required: ["instrument", "side", "thesis"],
                  properties: {
                    instrument: { type: "string", description: "Instrument, e.g. BTC-PERP, ETH-USD spot." },
                    side: { type: "string", description: "LONG or SHORT." },
                    thesis: { type: "string", description: "The REASON the price should move the chosen way. Direction, size and levels alone are not a thesis." },
                    leverage: { type: "number", description: "Leverage multiplier (1 for spot)." },
                    entry: { type: "number", description: "Intended entry price." },
                    stop_loss: { type: "number", description: "Stop level. A position with neither a stop nor an invalidation condition cannot PASS." },
                    take_profit: { type: "number", description: "Target level." },
                    invalidation: { type: "string", description: "The condition that proves the thesis wrong, if not a price stop." },
                    size_usd: { type: "number", description: "Notional in USD." },
                    venue: { type: "string", description: "Execution venue; also the mark-price oracle unless stated otherwise." },
                    data_sources: { type: "string", description: "Where the inputs came from. Social/sentiment-only sourcing is flagged (DJZS-I01), not blocked." },
                  },
                },
              },
            },
          },
          output: {
            example: { verdict: "FAIL", risk_score: 30, flags: ["DJZS-S01"], charged: true, terms: TERMS_URL },
          },
        },
        extra: {
          name: "USD Coin",
          version: "2",
          termsOfService: TERMS_URL,
          unchargedScopeRefusal: true,
        },
      },
    ],
  };
}

// /.well-known/x402.json (and the bare /.well-known/x402): THE manifest, derived from route constants
// ------------------------------------------------------------------
// One copy since 2026-12-19. djzs.ai used to serve its own hand-kept file at the same path. It drifted (last
// edited 2026-09-09, no perp `data_sources` field) while this file's note said the two could not disagree. The
// apex file is gone and both of its paths 308 here (site/_redirects). The bare path is the one the x402
// well-known Internet-Draft names (draft-hawkins-x402-dns-discovery: individual, informational, not ratified):
// the same document, so a client that follows the draft and one that reads the .json name get the same bytes.
// test/x402-manifest.test.mjs holds all of it, including the input schemas against the 402 challenge's own
// discovery declaration (field names and required sets), since those two are typed in separate places.
export const MANIFEST_PATHS = ["/.well-known/x402.json", "/.well-known/x402"] as const;
export function wellKnownX402(): unknown {
  const doc = {
    x402Version: 2,
    publisher: "DJZS AI, LLC",
    canonical: `${HOST}/.well-known/x402.json`,
    termsOfService: TERMS_URL,
    lastUpdated: "2026-12-19",
    resources: [
      {
        type: "http",
        resource: RESOURCE_URL,
        accepts: [
          {
            scheme: "exact",
            network: NETWORK,
            asset: USDC_BASE,
            payTo: PAY_TO,
            amount: PRICE_ATOMIC,
            maxAmountRequired: PRICE_ATOMIC, // legacy catalogs read this name
            maxTimeoutSeconds: 120,
            mimeType: "application/json",
            resource: RESOURCE_URL,
            description: DESCRIPTION,
            outputSchema: {
              input: {
                method: "POST",
                type: "http",
                bodySchema: {
                  type: "object",
                  required: ["intent"],
                  properties: {
                    intent: {
                      type: "object",
                      required: ["market", "side", "thesis"],
                      properties: {
                        market: { type: "string", description: "Venue ticker for the target market." },
                        side: { type: "string", description: "Position side under audit." },
                        thesis: { type: "string", description: "The claim being audited, stated plainly." },
                        probability_basis: {
                          type: "string",
                          description: "Named venue, instrument, and timestamp the probability came from.",
                        },
                        size_usd: { type: "number", description: "Intended position size in USD." },
                        bounds: {
                          type: "object",
                          description: "Loss bound and exit condition. Unbounded intents cannot PASS.",
                        },
                      },
                    },
                  },
                },
              },
              output: {
                example: {
                  verdict: "WAIT",
                  risk_score: 0,
                  flags: ["unknown:invalidation_condition"],
                  verdict_hash: REAL_VERDICT_HASH,
                  charged: true,
                  settlement_tx: REAL_SETTLE_TX,
                },
              },
            },
            extra: {
              name: "USD Coin",
              version: "2",
              termsOfService: TERMS_URL,
              unchargedScopeRefusal: true,
            },
          },
        ],
      },
    ],
    notes:
      `One copy. ${HOST}/.well-known/x402 serves this same document; ${APEX}/.well-known/x402.json and ${APEX}/.well-known/x402 redirect here (308). Price, pay-to, network, asset, resource URLs and descriptions are imported from the constants the live 402 challenge is built from; the input schemas carry the challenge's field names and required fields.`,
  };
  (doc.resources as unknown[]).push(perpResourceEntry());
  return doc;
}

// ------------------------------------------------------------------
// /robots.txt: open to every crawler, on purpose. The paid routes answer GET and HEAD with their 402 offer
// so an indexer can read the price and input schema without paying (the S1-S6 discovery fix, 2026-08-29),
// and /mcp is what MCP registries probe. A Disallow on either would undo that for every crawler that obeys
// robots.txt, which costs more than the 402s and stream timeouts a site auditor counts as errors. Those are
// excluded in the auditor's own settings, not here.
// ------------------------------------------------------------------
export function robotsTxt(): string {
  return `# ${HOST}: DJZS audit gate. Crawlers are welcome everywhere: the paid routes answer GET with
# their x402 offer (price and input schema), so they can be read without paying.
# Discovery: /llms.txt /.well-known/x402.json /.well-known/agent-card.json /openapi.json
User-agent: *
Allow: /
`;
}

// ------------------------------------------------------------------
// /.well-known/agent-card.json — A2A-style descriptor
// DRAFT-UNVERIFIED against the current A2A schema; verify field names before
// relying on it for A2A interop. Harmless as a discovery breadcrumb regardless.
// ------------------------------------------------------------------
// -------------------------------------------------------------------
// /.well-known/agent-registration.json — ERC-8004 registration file
// -------------------------------------------------------------------
/**
 * The on-chain identity, read from Base on 2026-12-17: agentId 29515 in the canonical ERC-8004 Identity
 * Registry, owned by the DJZS owner wallet (registered via The Synthesis, tx 0x99b9fc...1ce23, then
 * transferred, tx 0x874517...89cc9). Served here so the MCP endpoint's domain is verifiable (EIP-8004
 * "Endpoint domain verification"), and byte-identical to site/.well-known/agent-registration.json, the
 * file the on-chain agentURI is to point at (test/agent-registration.test.mjs keeps the two equal).
 * Nothing here changes the on-chain record: setAgentURI is the owner's transaction, from the owner's wallet.
 */
export const ERC8004_AGENT_ID = 29515 as const;
export const ERC8004_IDENTITY_REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" as const;
export function agentRegistration(): Record<string, unknown> {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "djzs.ai",
    description:
      `Deterministic pre-execution audit for agent trades. Send a prediction-market or perp thesis; get PASS, WAIT or FAIL with the defects found and a reproducible verdict_hash. A model extracts the facts, fixed code decides the verdict. Free check_thesis; paid audits ${PRICE_HUMAN} via x402 on Base, with a receipt. Audit, not advice.`,
    image: `${APEX}/favicon-512.png`,
    services: [
      { name: "MCP", endpoint: `${HOST}/mcp`, version: "2025-11-25" },
      { name: "web", endpoint: `${APEX}/` },
    ],
    x402Support: true,
    active: true,
    registrations: [{ agentId: ERC8004_AGENT_ID, agentRegistry: `eip155:8453:${ERC8004_IDENTITY_REGISTRY}` }],
    supportedTrust: ["reputation"],
  };
}

function agentCard(): unknown {
  return {
    name: SERVICE_NAME,
    description: DESCRIPTION,
    url: HOST,
    provider: { organization: "DJZS AI, LLC", url: APEX },
    version: "1.0.0",
    documentationUrl: `${HOST}/llms.txt`,
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    // Every tool the MCP server lists has an entry here, the free ones first: until 2026-12-27 the card named only
    // the two paid audits, so an agent that read it never learned it could try the check without paying.
    // test/mcp-metadata.bundle.test.mjs compares these ids with a live tools/list. The free caps are the route's own.
    skills: [
      {
        id: "check_thesis",
        name: "Check a trade thesis for free",
        description:
          `Free pre-trade check for a prediction-market bet or a perp or spot trade: the same rules and engine as the paid audits, with no wallet, no payment and no receipt. Returns PASS/WAIT/FAIL and the reasons. Two ways to call it: the MCP tool check_thesis at ${HOST}/mcp (one daily pool shared by all callers), or POST ${HOST}/try/verdict (${TRY_ANON_DAILY_LIMIT} a day per anon id, ${TRY_DAILY_LIMIT} per wallet that signs). Audit, not advice.`,
        tags: ["audit", "free", "prediction-markets", "perpetuals", "spot", "trading"],
        examples: [
          'POST /try/verdict {"kind":"pm","anon":"<32 lowercase hex characters, kept by the caller>","intent":{"thesis":"<the venue and market, your side and price, where your odds come from and when you read them, and what would prove you wrong>"}}',
        ],
      },
      {
        id: "query_agent_trust",
        name: "Look up an agent's audit record",
        description:
          `Free, read-only: an agent's DJZS audit history from the trust contract on Base. Returns PASS, FAIL and WAIT counts and the fail rate with a lower bound, or no rate when there are too few audits to judge. Evidence, not a decision. MCP tool at ${HOST}/mcp.`,
        tags: ["free", "read-only", "trust", "agents"],
        examples: ["Before paying or delegating to a wallet, look up its audit record by address."],
      },
      {
        id: "query_pol_certificates",
        name: "Look up ProofOfLogic certificates",
        description:
          `Free, read-only: the DJZS certificates stored on Irys, newest first. Lists only certificates a DJZS key signed. MCP tool at ${HOST}/mcp.`,
        tags: ["free", "read-only", "certificates", "verification"],
        examples: ["List the newest certificates for one agent or project, or only the FAIL verdicts."],
      },
      {
        id: "verify_pm_trade",
        name: "Verify prediction-market trade intent",
        description:
          "Pre-trade check for a Polymarket or Kalshi bet that audits the REASON behind it, not the odds. Flags odds with no source and a bet with no condition that would prove it wrong. Returns PASS/WAIT/FAIL, a risk score and the reasons, with an on-chain receipt on Base. Out-of-scope requests refused without charge. Audit, not advice.",
        tags: ["audit", "prediction-markets", "trading", "verification", "x402"],
        examples: [
          'POST {"intent":{"market":"KXBTC-26AUG29-T70000","side":"YES","thesis":"BTC closes above 70k by Aug 29 on ETF inflow continuation","probability_basis":"Kalshi mid 0.41 vs model 0.55, 2026-08-19T14:00Z","size_usd":250,"bounds":{"max_loss_usd":250,"exit_condition":"daily close below 66000"}}}',
        ],
      },
      {
        id: "verify_perp_trade",
        name: "Verify perpetual or spot trade intent",
        description:
          "Pre-trade check for AI trading agents that audits the REASON for a perp or spot trade, not the market. A bounded position with no reason FAILS (S01). A position with no stop and no invalidation FAILS (X01). Returns PASS/WAIT/FAIL, a risk score and the reasons, with an on-chain receipt on Base. Run it alongside any slippage, funding or token-safety check. Prediction-market bets refused without charge. Audit, not advice.",
        tags: ["audit", "perpetuals", "spot", "trading", "verification", "x402"],
        examples: [
          'POST {"intent":{"instrument":"BTC-PERP","side":"LONG","leverage":5,"entry":78900,"stop_loss":76200,"take_profit":83000,"size_usd":3000,"venue":"Binance","thesis":"Funding reset to 2% after the weekend flush; 80K held on the daily close; ETF inflows resumed. Invalidation: daily close below 76,200. Oracle: Binance mark price."}}',
        ],
      },
      // Free, and listed last for now: move it up beside the other free tools once the card names them.
      {
        id: "check_order",
        name: "Check one Coinbase order for free",
        description:
          `Free pre-trade check of one Coinbase order, sent exactly as it will be placed: the same rules and engine as the paid audits, with no wallet, no payment and no receipt. Returns PASS/WAIT/FAIL with the reasons and order_binding, a sha256 of the order's arguments, so a gate in front of the venue can match the order placed to the order checked. Exits are never gated. DJZS places, routes and holds nothing. MCP tool at ${HOST}/mcp, on the same shared daily pool as check_thesis.`,
        tags: ["audit", "free", "perpetuals", "spot", "prediction-markets", "trading"],
        examples: [
          'check_order {"venue":"coinbase","tool":"coinbase_orders_create","order":{"product_id":"BTC-USDC","side":"BUY","type":"limit","quote_size":"100","limit_price":"48640","attached_stop_loss_price":"47090"},"thesis":"<why the price should go that way, in the user\'s own words>","invalidation":"<what would prove it wrong>"}',
        ],
      },
    ],
    payments: {
      protocol: "x402",
      version: 2,
      scheme: "exact",
      network: NETWORK,
      asset: USDC_BASE,
      payTo: PAY_TO,
      amount: PRICE_ATOMIC,
      resource: RESOURCE_URL,
      resources: [RESOURCE_URL, PERP_RESOURCE_URL],
      termsOfService: TERMS_URL,
      alsoAccepts: [
        {
          protocol: "mpp",
          method: "evm",
          intent: "charge",
          chainId: 8453,
          currency: USDC_BASE,
          amount: PRICE_ATOMIC,
          challengeHeader: "WWW-Authenticate: Payment",
          credentialHeader: "Authorization: Payment",
          receiptHeader: "Payment-Receipt",
          resources: [RESOURCE_URL, PERP_RESOURCE_URL],
        },
      ],
    },
  };
}

// ------------------------------------------------------------------
// / (negotiated) and /index.html — OpenGraph landing. Enrichment engines pull
// title/description here. See NEGOTIATE_ROOT_LANDING: at "/" this is served only
// to callers that explicitly announce text/html; /index.html serves it outright.
// og:image deliberately omitted: a fabricated or 404 image URL is worse than none.
// ------------------------------------------------------------------
function landingHtml(): string {
  const title = `${SERVICE_NAME} — deterministic trade-intent audit over x402`;
  const desc = `Pay-per-call adversarial logic audit for prediction-market trade intents. ${PRICE_HUMAN} on Base via x402. Out-of-scope requests refused without charge. Audit, not advice.`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${desc}">
<link rel="canonical" href="${HOST}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SERVICE_NAME}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:url" content="${HOST}/">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${desc}">
<style>
:root{--bg:#0a0a0a;--fg:#e6e6e6;--muted:#6e6e6e;--accent:#3dff88;--border:#1c1c1c;
--mono:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
*{box-sizing:border-box;margin:0;padding:0}
html{background:var(--bg)}
body{font-family:var(--mono);background:var(--bg);color:var(--fg);font-size:14px;
line-height:1.7;padding:48px 20px 96px;max-width:760px;margin:0 auto}
a{color:var(--accent);text-decoration:none}
a:hover,a:focus-visible{text-decoration:underline;outline:1px solid var(--accent);outline-offset:2px}
.boot{border:1px solid var(--border);padding:18px 22px;color:var(--muted);font-size:12.5px;
white-space:pre-wrap;margin-bottom:48px}
.boot b{color:var(--accent);font-weight:600}
h1{font-size:20px;font-weight:600;text-transform:uppercase;letter-spacing:.02em;margin-bottom:10px}
.sub{color:var(--muted);font-size:12.5px;margin-bottom:44px}
h2{font-size:14px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;margin-bottom:12px}
section{border-top:1px solid var(--border);padding:28px 0}
p{margin-bottom:12px}
p:last-child{margin-bottom:0}
.hard{border-left:2px solid var(--accent);padding-left:14px}
code{color:var(--accent);font-size:12.5px}
.end{margin-top:36px;color:var(--muted);font-size:12.5px}
</style>
</head>
<body>
<div class="boot"><b>// SYS_ID:</b> DJZS_AUDIT_GATE
<b>// PROTOCOL:</b> x402 v2 · exact · ${NETWORK} · MPP evm/charge
<b>// PRICE:</b> ${PRICE_HUMAN} per audit
<b>// STATUS:</b> LIVE</div>

<h1>${SERVICE_NAME}</h1>
<p class="sub">A deterministic adversarial audit for prediction-market trade intents. Machines welcome; no account, no key, no subscription.</p>
<section>
<h2>What it does</h2>
<p>Submit a trade intent. Receive a verdict — PASS, WAIT, or FAIL — with a risk score, defect flags, a hash of the submitted intent, and an on-chain Proof-of-Logic receipt. A detection layer reads the intent; a deterministic TypeScript layer decides.</p>
<p class="hard">It audits the internal logic of what you submitted. It does not predict whether a trade will make money.</p>
</section>

<section>
<h2>How to call it</h2>
<p><code>POST ${RESOURCE_URL}</code></p>
<p>An unpaid request returns HTTP 402 with the full payment challenge and input schema — no body required. Pay with any x402 v2 exact-scheme client, or any MPP client (mppx), on Base and retry.</p>
</section>

<section>
<h2>Refusals are free</h2>
<p class="hard">If your intent is out of scope, the gate refuses and settlement is never executed — your signed authorization goes unredeemed and no funds move. This is structural: the settle call is unreachable on the refusal path, not withheld by courtesy.</p>
</section>

<section>
<h2>Receipts</h2>
<p>A production audit settled 2026-08-20 returned WAIT, risk 0, flag <code>unknown:invalidation_condition</code> — the engine declined to clear its own advertised example because the invalidation condition did not resolve. Settlement <code>${REAL_SETTLE_TX}</code>.</p>
</section>

<section>
<h2>Machine-readable</h2>
<p><a href="/llms.txt">/llms.txt</a> · <a href="/.well-known/x402.json">/.well-known/x402.json</a> · <a href="/.well-known/agent-card.json">/.well-known/agent-card.json</a> · <a href="${TERMS_URL}">terms of service</a></p>
</section>

<p class="end">DJZS AI, LLC · legal@djzs.ai · END_TRANSMISSION. //</p>
</body>
</html>
`;
}

// ------------------------------------------------------------------
// Handler — returns null for any path this module does not own,
// so it can be mounted first without shadowing existing routes.
// ------------------------------------------------------------------
export function handleDiscoverySurfaces(request: Request): Response | null {
  const url = new URL(request.url);
  const path = url.pathname;
  const isRead = request.method === "GET" || request.method === "HEAD";

  if (!isRead) return null;

  if (path === "/llms.txt") {
    return text(llmsTxt(), "text/plain; charset=utf-8");
  }
  if (path === "/robots.txt") {
    return text(robotsTxt(), "text/plain; charset=utf-8");
  }
  if ((MANIFEST_PATHS as readonly string[]).includes(path)) {
    return json(wellKnownX402());
  }
  if (path === "/.well-known/agent-card.json" || path === "/.well-known/agent.json") {
    return json(agentCard());
  }
  if (path === "/.well-known/agent-registration.json") {
    return json(agentRegistration());
  }
  // /index.html is unclaimed and is itself an explicit request for html, so it
  // serves the landing outright — no header games needed to see the page, and
  // nothing to shadow. NEGOTIATE_ROOT_LANDING governs "/" only.
  if (path === "/index.html") {
    return text(landingHtml(), HTML_CONTENT_TYPE);
  }

  // "/" is claimed by index.ts's status JSON. Hand back the landing ONLY to a
  // caller that explicitly announced html; otherwise return null and let the
  // existing handler answer. Vary: Accept is not optional here — without it a
  // shared cache can hand a browser's html to the next JSON prober.
  if (NEGOTIATE_ROOT_LANDING && path === "/" && acceptsHtml(request)) {
    return text(landingHtml(), HTML_CONTENT_TYPE, { vary: "Accept" });
  }

  return null;
}

/**
 * Does this request explicitly announce text/html?
 *
 * Word-boundary, case-insensitive. Deliberately NOT a wildcard match: a bare
 * wildcard Accept — curl's default, and what most machine probers send — is
 * false, which is the whole point. Announcing "anything" is not announcing html,
 * and treating it as such would shadow the status JSON for exactly the callers
 * that need it. An absent or empty Accept is likewise false and falls through.
 *
 * The literal has no /g flag: a global regex carries lastIndex between calls and
 * would make this return alternating answers for identical requests.
 */
const HTML_ACCEPT = /\btext\/html\b/i;

function acceptsHtml(request: Request): boolean {
  const accept = request.headers.get("accept");
  if (!accept) return false;
  return HTML_ACCEPT.test(accept);
}

const CACHE = "public, max-age=300";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8" as const;

/**
 * `extra` is merged last so a negotiated response can add `Vary: Accept` without
 * a second near-identical helper. Everything this module serves is cacheable and
 * carries the x-djzs-surface marker, which is what post-deploy probe E1 greps for
 * to prove these paths are answered here and not by some other route.
 */
function text(body: string, contentType: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": CACHE,
      "x-djzs-surface": "discovery",
      ...extra,
    },
  });
}

function json(obj: unknown): Response {
  return new Response(JSON.stringify(obj, null, 2), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": CACHE,
      "access-control-allow-origin": "*",
      "x-djzs-surface": "discovery",
    },
  });
}
