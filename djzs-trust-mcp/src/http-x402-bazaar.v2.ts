// DJZS_SENTINEL: http-x402-bazaar.v2 payTo=0xc1923748669dFC3a79497d0403A90a275161eCCA network=eip155:8453 price=2000000
//
// http-x402-bazaar.v2.ts
// Plain-HTTP x402 v2 surface for verify_pm_trade — the Bazaar-indexable route.
// Target: djzs-trust-mcp/src/  ·  Mount: POST /x402/verify_pm_trade
// Status: DRAFT-UNVERIFIED until deployed + probed per DEPLOY_RUNBOOK.md
//
// Verified against live npm packages @ build time (2026-08-19):
//   @x402/core@2.23.0  @x402/evm@2.23.0  @x402/extensions@2.23.0
//
// Invariants encoded here (do not reorder without a ruling):
//   0. No payment header            -> 402 BEFORE the body is read, whatever its shape
//   1. Payment header present       -> verify, THEN validate the body (400, uncharged)
//   2. Payment verifies, OUT of scope -> refusal returned, settlePayment NEVER called (uncharged)
//   3. Payment verifies, IN scope   -> settle FIRST, then engine, then verdict + PAYMENT-RESPONSE
//   4. Engine throws after settle   -> AUDIT_ERROR verdict WITH settlement receipt (manual remediation)
//   5. NOTHING throws after settlePayment RETURNS SUCCESS -> a verdict that exists is returned 200. A failed
//                                      attestation keeps intent_hash and gives eas_uid null, with eas_error set.
//                                      Any other failure is AUDIT_ERROR, charged:true, with the settlement tx and
//                                      PAYMENT-RESPONSE. settled:false is only ever answered while
//                                      `progress.settleStarted` is false, so it cannot be a lie.
//   6. The intent is BOUND (intentHash) BEFORE settlePayment -> an intent that cannot be bound is refused 400,
//                                      uncharged. It is a pure function of the body, so it is the last thing
//                                      that should be able to fail after money has moved.
//   7. settlePayment THROWS (facilitator 4xx/5xx, timeout, unparseable 200) -> 502 SETTLEMENT_UNCERTAIN with
//                                      settled:null charged:null. The transfer may have been broadcast, so neither
//                                      "charged" nor "not charged" can be claimed, and the payer is told not to
//                                      sign a second payment until the first is accounted for.
//   8. Every error field returned to a caller is a fixed code (safe-error.ts), never raw error text.
//
// "LLM detects, TypeScript decides." Nothing in this file consults a model.

import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import { Mppx, evm } from "mppx/server";
import { Credential as MppCredential, Receipt as MppReceipt } from "mppx";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import { registerExactEvmScheme } from "@x402/evm/exact/server";
import {
  bazaarResourceServerExtension,
  declareDiscoveryExtension,
} from "@x402/extensions/bazaar";
import type { PaymentRequirements } from "@x402/core/types";
import type { FacilitatorConfig } from "@x402/core/http";

import { intentHash, attestVerdict, schemaUIDFor } from "./attest-worker";
import { advisoryHash } from "./advisory-hash";
import { toDJZSIntent, type IntentRoute, type PmIntentLike, type PerpIntentLike } from "./djzs-intent";
import { logFault, reasonCode, addressOnly, hash32Only, type Fault } from "./safe-error";

/** Ruleset the attested verdict was scored under. Bump with the taxonomy, never silently. */
const RULESET_VERSION = "DJZS-PM-v1.0";
// ------------------------------------------------------------------
// Canonical constants — content-verify these before every deploy.
// ------------------------------------------------------------------
export const PAY_TO = "0xc1923748669dFC3a79497d0403A90a275161eCCA" as const; // DJZS treasury
export const NETWORK = "eip155:8453" as const; // Base mainnet
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const; // USDC (Base)
/**
 * The quoted price, in USD. This is the INPUT to buildPaymentRequirements; the
 * atomic amount and the asset are COMPUTED from it (§14: never hand-build
 * requirements — `extra.name` is the EIP-712 domain and is network-dependent).
 */
export const PRICE_USD = 2.0;
/**
 * Post-condition, not an input. 2.00 USDC at 6 decimals. The computed amount is
 * checked against this before any challenge is issued, so a decimals/asset drift
 * in the price path fails closed instead of quoting a caller the wrong number.
 */
export const EXPECTED_ATOMIC_AMOUNT = "2000000" as const;
export const RESOURCE_URL = "https://mcp.djzs.ai/x402/verify_pm_trade" as const;
export const TERMS_URL = "https://djzs.ai/terms" as const;
export const MAX_TIMEOUT_SECONDS = 120;
// ------------------------------------------------------------------
// Engine adapter seam — DJ wires this to deterministic-engine.
// scopeCheck MUST be the same scope logic the MCP transport uses.
// ------------------------------------------------------------------
export interface ScopeResult {
  inScope: boolean;
  reason?: string; // populated on refusal; surfaced uncharged
}

export interface VerdictResult {
  verdict: "PASS" | "WAIT" | "FAIL";
  risk_score: number;
  flags: string[];
  verdict_hash: string;
  /** DJZS-VR-v1.0: the tally the verdict was derived from. Present when the engine emitted one. */
  tally?: import("../../server/engine-v2/verdict-rule").VerdictTally;
  intent_sha256: string; // binding key — verdict_hash is not injective
  intent_hash?: string;        // v2 binding key — EIP-712, reproducible by anyone
  eas_uid?: string | null;     // EAS attestation UID on Base
  eas_tx?: string | null;
  eas_schema?: string;
  eas_error?: string;          // a fixed code ("attester_not_configured" | "attestation_failed"), never raw error text; verdict still valid
  pol_certificate?: unknown;
  /** DJZS-SRC-v0.2 source check: non-scoring, never enters the verdict or its hash. A v3 attestation carries a hash of it. */
  sources?: unknown;
  /** DJZS-SET-v0.2 settlement check: the thesis's settlement dates and figures against the venue's rules. Non-scoring. A v3 attestation carries a hash of it. */
  settlement_check?: unknown;
}

export interface EngineAdapter {
  scopeCheck(intent: unknown): Promise<ScopeResult>;
  audit(intent: unknown): Promise<VerdictResult>;
}

/**
 * Injection seam for the one outbound call the handler cannot otherwise make
 * offline. Production passes nothing and gets the real attestVerdict; the offline
 * regression test passes a stub. Same convention as pol-certificate's UploadFn.
 */
export interface HandlerDeps {
  attest?: typeof attestVerdict;
}

/** What settlePayment returns on the success path (kept derived from the library, not hand-typed). */
type SettleResult = Awaited<ReturnType<x402ResourceServer["settlePayment"]>>;

// Loud default: route is inert until wired. Replace at integration.
export const NOT_WIRED: EngineAdapter = {
  async scopeCheck() {
    throw new Error("ENGINE_ADAPTER_NOT_WIRED: wire deterministic-engine before deploy");
  },
  async audit() {
    throw new Error("ENGINE_ADAPTER_NOT_WIRED: wire deterministic-engine before deploy");
  },
};

/**
 * Response media type for the audit verdict — one home, used by info and schema.
 * Declared ABOVE the discovery blocks that read it through withDiscoveryFixups at module
 * init: as a `const` below them it is in its temporal dead zone when they evaluate, which
 * throws under any loader that keeps ESM semantics (tsx, node --import). The wrangler
 * bundle hid this by hoisting top-level declarations to `var`.
 */
const OUTPUT_MIME_TYPE = "application/json";

// ------------------------------------------------------------------
// Discovery declaration — this is the Bazaar listing content.
// Parameter descriptions are ranking inputs; keep them rich.
// ------------------------------------------------------------------
const discoveryExtensions = withDiscoveryFixups(declareDiscoveryExtension({
  bodyType: "json",
  input: {
    intent: {
      market: "KXBTC-26AUG29-T70000",
      side: "YES",
      thesis: "BTC closes above 70k by Aug 29 on ETF inflow continuation",
      probability_basis: "implied 0.41 vs model 0.55; basis: Kalshi mid, 2026-08-19T14:00Z",
      size_usd: 250,
      bounds: { max_loss_usd: 250, exit_condition: "daily close below 66000" },
    },
  },
  inputSchema: {
    type: "object",
    required: ["intent"],
    properties: {
      intent: {
        type: "object",
        description:
          "A prediction-market trade intent to be adversarially audited. The engine is deterministic: the LLM layer detects, TypeScript decides. Out-of-scope submissions are refused WITHOUT CHARGE — settlement only occurs for in-scope audits.",
        required: ["market", "side", "thesis"],
        properties: {
          market: {
            type: "string",
            description: "Venue ticker for the target market (e.g. a Kalshi series ticker).",
          },
          side: { type: "string", description: "Position side under audit (e.g. YES / NO / LONG / SHORT)." },
          thesis: {
            type: "string",
            description: "The claim being audited, stated plainly. Vague or unbounded theses draw flags.",
          },
          probability_basis: {
            type: "string",
            description:
              "Where the probability came from: named venue, instrument, and timestamp. Unknown basis is a flagged defect (M02 family).",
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
  output: {
    // Flag strings are the ENGINE'S canonical taxonomy ids, verbatim — "DJZS-M03",
    // not "M03". One vocabulary: a shortened example is a second one waiting to drift.
    example: {
      verdict: "FAIL",
      risk_score: 75,
      flags: ["DJZS-M02", "DJZS-M01", "DJZS-M04", "unknown:probability_basis"],
      verdict_hash: "0xb1a2…9bb3",
      intent_sha256: "…binding key…",
      intent_hash: "…EIP-712 binding key (v2)…",
      eas_uid: "…EAS attestation uid…",
      eas_schema: "0x5ef67e2b8c617635431401d2872b2a6f79eeba54a8e19fd5ecd45aceda2a2030",
      charged: true,
      terms: TERMS_URL,
    },
  },
}));

// Discovery declaration for the PERP/spot trade surface (X-LF-v1.2 · DJZS-LF-v1.3). Same rail, same price.
const discoveryExtensionsPerp = withDiscoveryFixups(declareDiscoveryExtension({
  bodyType: "json",
  input: {
    intent: {
      instrument: "BTC-PERP",
      side: "LONG",
      leverage: 5,
      entry: 78900,
      stop_loss: 76200,
      take_profit: 83000,
      size_usd: 3000,
      venue: "Binance",
      thesis: "Funding reset to 2% after the weekend flush; 80K held on the daily close; ETF inflows resumed. Invalidation: daily close below 76,200. Oracle: Binance mark price.",
    },
  },
  inputSchema: {
    type: "object",
    required: ["intent"],
    properties: {
      intent: {
        type: "object",
        description:
          "A perpetual or spot TRADE intent to be adversarially audited before capital is committed. Deterministic engine: the LLM layer detects, TypeScript decides. A position stated with no reason FAILS (DJZS-S01); an unbounded position FAILS (DJZS-X01). Prediction-market bets are refused WITHOUT CHARGE (use verify_pm_trade).",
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
  output: {
    example: {
      verdict: "FAIL",
      risk_score: 30,
      flags: ["DJZS-S01"],
      verdict_hash: "0x7c…e1",
      intent_sha256: "…binding key…",
      intent_hash: "…EIP-712 binding key (v2)…",
      eas_uid: "…EAS attestation uid…",
      eas_schema: "0x5ef67e2b8c617635431401d2872b2a6f79eeba54a8e19fd5ecd45aceda2a2030",
      charged: true,
      terms: TERMS_URL,
    },
  },
}));

/**
 * S2 + S3 — POST-HELPER FIXUPS, applied to the object `declareDiscoveryExtension`
 * returns rather than to its config.
 *
 * WHY NOT THE CONFIG: `method` is meant to be filled in by
 * `bazaarResourceServerExtension.enrichDeclaration`, which fires only from
 * `x402HTTPResourceServer` — the class this route deliberately does not use
 * (§14: the low-level verify/settle sequence is shared with /mcp). The result is
 * that the emitted `info.input` OMITS `method` while the schema co-shipped in the
 * SAME response marks it REQUIRED (`["type","method","bodyType","body"]`). The
 * payload contradicts itself, and `facilitator.ts` validates info against that
 * schema with Ajv 2020 and silently drops the resource on failure. This is the
 * best-supported explanation for five epochs of NOT_INDEXED; 181/181 live indexed
 * declarations carry `method`, and ours was the one that did not.
 *
 * INVARIANT, and the whole point of doing both halves here: every field added to
 * `info` is also added to `schema` in the same function. S3 exists because S2's
 * mistake in reverse — describing a field the payload lacks — is what broke this
 * in the first place. Adding one without the other just moves the contradiction.
 */
function withDiscoveryFixups<T>(ext: T): T {
  const e = (ext as unknown as any).bazaar as {
    info: { input: Record<string, unknown>; output?: Record<string, unknown> };
    schema: { properties: { output?: { properties?: Record<string, unknown> } } };
  };

  // S2 — the request method. Named by the schema, absent from the payload.
  if (e?.info?.input) e.info.input.method = "POST";

  // S3 — the response media type, in BOTH halves.
  if (e?.info?.output) {
    e.info.output.mimeType = OUTPUT_MIME_TYPE;
    const outSchema = e.schema?.properties?.output;
    if (outSchema) {
      outSchema.properties = { ...(outSchema.properties ?? {}), mimeType: { type: "string" } };
    }
  }
  return ext;
}


/**
 * S4 — CORS. `Expose-Headers` is the load-bearing line: without it a browser
 * client receives the 402 but cannot READ the challenge header, so it cannot pay.
 * A 402 whose challenge is unreadable is indistinguishable from a hard refusal.
 * These ride the 402 and the 200 as well as the preflight — a preflight-only
 * policy leaves the actual responses unreadable.
 */
const CORS_EXPOSE = "payment-required, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE";
const CORS_BASE: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": CORS_EXPOSE,
};
const CORS_PREFLIGHT: Record<string, string> = {
  ...CORS_BASE,
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, X-PAYMENT, PAYMENT-SIGNATURE",
  "Access-Control-Max-Age": "86400",
};

// ------------------------------------------------------------------
// Resource server — lazy singleton (Workers isolate friendly).
// ------------------------------------------------------------------
export interface X402Env {
  /** EAS attester key for the v2 receipt. Optional: absent => attestation skipped, eas_error set. */
  ATTESTER_KEY?: string;
  /** Base RPC for attestation writes. Public endpoints refuse Worker egress; use the configured one. */
  BASE_RPC_URL?: string;
  /**
   * DJZSVerdictResolver address on Base (wrangler.toml var, not a secret). When set, verdicts are
   * attested under schema v3, whose resolver refuses any attestation the on-chain rule contradicts.
   * Absent: schema v2, exactly as before. See VERDICT_RULE.md.
   */
  EAS_RESOLVER_ADDRESS?: string;
  FACILITATOR_URL: string; // CDP: https://api.cdp.coinbase.com/platform/v2/x402
  /**
   * Auth seam: the CDP mainnet facilitator requires request auth headers.
   * Wired at integration to `createCdpAuthHeaders(CDP_API_KEY_ID, CDP_API_KEY_SECRET)`
   * from @coinbase/x402 (see the mount in index.ts).
   *
   * SHAPE CONFIRMED against @x402/core@2.23.0 (the runbook's "confirm the header
   * shape at integration time"): the callback takes NO path argument and returns an
   * object KEYED BY PATH — `{ verify?, settle?, supported?, bazaar? }`, each a headers
   * object. The earlier draft signature `(path) => Record<string,string>` was the flat
   * shape, which @x402/core rejects at runtime rather than silently dropping auth.
   * Typed off the library so a future drift is a compile error, not a 401 in production.
   */
  FACILITATOR_AUTH?: FacilitatorConfig["createAuthHeaders"];
  /** MPP server secret (wrangler secret). Absent = MPP door closed; x402 unaffected. */
  MPP_SECRET_KEY?: string;
}

/**
 * Build the resource server for THIS request.
 *
 * Constructed per request, never cached in module scope. `env.FACILITATOR_AUTH`
 * closes over request-scoped Worker secrets; a module-scope singleton would pin
 * the FIRST request's closure for the isolate's life, so a rotated CDP key would
 * keep signing with the retired one until the isolate recycled. Same doctrine the
 * /mcp transport and /x402/verify already follow: secrets live on the env binding.
 *
 * `initialize()` fetches the facilitator's supported kinds. It is not optional —
 * buildPaymentRequirements throws without it ("Make sure to call initialize()"),
 * and it is also the call that proves the CDP auth path signs.
 */
/**
 * THE LIBRARY RETRIES A PENDING SETTLE ONCE (@x402/core >= 2.27, `settleWithPendingRetry`; we
 * moved 2.23 -> 2.29 on 2026-11-01). When the facilitator answers `settlement_pending` with a
 * transaction hash, the library sends the identical payload a second time so the facilitator can
 * reconcile against the transfer it already broadcast. It is the same EIP-3009 authorization
 * (same nonce), so it cannot move funds twice. But settlePayment() returns only the SECOND
 * answer, and the first one's transaction hash is gone. A second answer of "no, and no
 * transaction" would then read as "nothing moved" while a transfer is in flight.
 *
 * So every settle answer for this request is watched here, and the first pending transaction
 * hash is kept. The handler never answers charged:false once one was seen (invariant 7).
 * getServer() is called per request, so this record is per request.
 */
const PENDING_SEEN = new WeakMap<x402ResourceServer, { tx: string | null }>();
function notePending(seen: { tx: string | null }, r: unknown): void {
  const o = r as { errorReason?: unknown; transaction?: unknown } | null;
  if (seen.tx === null && o && o.errorReason === "settlement_pending" && typeof o.transaction === "string" && o.transaction !== "") seen.tx = o.transaction;
}

async function getServer(env: X402Env): Promise<x402ResourceServer> {
  const facilitator = new HTTPFacilitatorClient({
    url: env.FACILITATOR_URL,
    // createAuthHeaders seam — see DEPLOY_RUNBOOK step 1. Shape confirmed at
    // integration against @x402/core@2.23.0 (path-keyed; see X402Env above).
    ...(env.FACILITATOR_AUTH ? { createAuthHeaders: env.FACILITATOR_AUTH } : {}),
  });
  const seen: { tx: string | null } = { tx: null };
  const settleOnce = facilitator.settle.bind(facilitator);
  facilitator.settle = (async (...args: Parameters<typeof settleOnce>) => {
    try {
      const r = await settleOnce(...args);
      notePending(seen, r);
      return r;
    } catch (e) {
      notePending(seen, e);
      throw e;
    }
  }) as typeof facilitator.settle;

  const server = new x402ResourceServer(facilitator);
  PENDING_SEEN.set(server, seen);
  registerExactEvmScheme(server, {}); // exact scheme, server role
  server.registerExtension(bazaarResourceServerExtension);
  await server.initialize();
  return server;
}

/** MPP (Machine Payments Protocol) door onto the same gate. Same facilitator config
 * as getServer (CDP-authed), same PAY_TO, same USDC on Base. Only Authorization: Payment
 * credentials are routed here; PAYMENT-SIGNATURE stays on the x402 loop below.
 * Absent MPP_SECRET_KEY the door is closed and x402 is unaffected. */
const MPP_PRICE_DISPLAY = "2.00"; // display units; must equal EXPECTED_ATOMIC_AMOUNT / 1e6
const MPP_REALM = "mcp.djzs.ai";
function getMppx(env: X402Env) {
  if (!env.MPP_SECRET_KEY) return null;
  const facilitator = new HTTPFacilitatorClient({
    url: env.FACILITATOR_URL,
    ...(env.FACILITATOR_AUTH ? { createAuthHeaders: env.FACILITATOR_AUTH } : {}),
  });
  return Mppx.create({
    realm: MPP_REALM,
    secretKey: env.MPP_SECRET_KEY,
    methods: [
      evm.charge({
        currency: evm.assets.base.USDC,
        recipient: PAY_TO as `0x${string}`,
        x402: { facilitator: facilitator as never },
      }),
    ],
  });
}

export const DESCRIPTION =
  "DJZS adversarial logic audit of a prediction-market trade intent. Deterministic verdict (PASS/WAIT/FAIL) with risk score, defect flags, verdict_hash, and on-chain Proof-of-Logic receipt. Out-of-scope requests are refused WITHOUT CHARGE. Audit, not advice.";

/** Which paid surface a request is for. The PM spec is the default so the original route is byte-identical. */
export interface ResourceSpec {
  url: string;
  description: string;
  rulesetVersion: string;
  tags: string[];
  extensions: typeof discoveryExtensions;
  /**
   * Which binding this resource uses. THE ROUTE DECIDES the receipt's action class, not the body's
   * fields: "pm" always attests pm_trade, "perp" always attests perp_trade (see IntentRoute).
   * Required, so a new resource cannot be added without choosing.
   */
  route: IntentRoute;
}
export const PM_RESOURCE: ResourceSpec = {
  url: RESOURCE_URL,
  description: DESCRIPTION,
  rulesetVersion: RULESET_VERSION,
  route: "pm",
  tags: ["audit", "prediction-markets", "trading", "verification"],
  extensions: discoveryExtensions,
};
export const PERP_RESOURCE_URL = "https://mcp.djzs.ai/x402/verify_perp_trade" as const;
export const PERP_DESCRIPTION =
  "DJZS adversarial logic audit of a perpetual or spot TRADE intent — direction, size, leverage, entry, stop, target, venue, and the REASON. Deterministic verdict (PASS/WAIT/FAIL) with risk score, defect flags, verdict_hash, and on-chain Proof-of-Logic receipt. A position stated with no thesis FAILS (DJZS-S01); an unbounded position FAILS (DJZS-X01). Prediction-market bets are refused WITHOUT CHARGE. Audit, not advice.";
export const PERP_RESOURCE: ResourceSpec = {
  url: PERP_RESOURCE_URL,
  description: PERP_DESCRIPTION,
  rulesetVersion: "DJZS-LF-v1.3",
  route: "perp",
  tags: ["audit", "perpetuals", "trading", "verification"],
  extensions: discoveryExtensionsPerp,
};

/**
 * Build the payment requirements FROM THE LIBRARY (§14 standing rule).
 *
 * The scheme server computes `amount` (price x decimals) and `extra` (the EIP-712
 * domain: `name` is "USD Coin" on Base mainnet but "USDC" on Base Sepolia, and the
 * name is part of what the payer signs — a hardcoded value silently breaks every
 * payer on the other network). Only `termsOfService` is ours to add; user `extra`
 * merges AFTER the computed extra, so it cannot clobber name/version.
 *
 * 2.23.0 wire shape: lean requirements; resource metadata rides on ResourceInfo.
 * The field is `amount` in current @x402 (older catalogs show `maxAmountRequired`) —
 * one more reason not to hand-build this object.
 */
async function requirements(server: x402ResourceServer): Promise<PaymentRequirements[]> {
  const reqs = await server.buildPaymentRequirements({
    scheme: "exact",
    payTo: PAY_TO,
    price: PRICE_USD,
    network: NETWORK,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: { termsOfService: TERMS_URL },
  });

  // POST-CONDITIONS. Computed values are trusted only after they match what this
  // route intends to charge and in which asset. A mismatch is a config fault, not
  // a caller fault: refuse to quote rather than quote something unintended.
  const r = reqs[0];
  if (!r) throw new Error("PRICE_COMPUTE_FAILED: no requirements built for exact/" + NETWORK);
  if (r.amount !== EXPECTED_ATOMIC_AMOUNT) {
    throw new Error(`PRICE_COMPUTE_FAILED: amount ${r.amount} != expected ${EXPECTED_ATOMIC_AMOUNT}`);
  }
  if (r.asset.toLowerCase() !== USDC_BASE.toLowerCase()) {
    throw new Error(`PRICE_COMPUTE_FAILED: asset ${r.asset} != expected ${USDC_BASE}`);
  }
  return reqs;
}

// ------------------------------------------------------------------
// Handler — mount at POST /x402/verify_pm_trade in the worker router.
// ------------------------------------------------------------------
export async function handleX402VerifyPmTrade(
  request: Request,
  env: X402Env,
  engine: EngineAdapter = NOT_WIRED,
  spec: ResourceSpec = PM_RESOURCE,
  deps: HandlerDeps = {},
): Promise<Response> {
  const progress = { settleStarted: false };
  try {
    return await run(request, env, engine, spec, deps, progress);
  } catch (e) {
    // Nothing that reaches here may be answered with a claim it cannot back. Before
    // settlePayment began the payer was certainly not charged; once it began, nobody knows.
    logFault("x402.handler", e);
    if (progress.settleStarted) return settlementUncertain();
    return json({ error: "AUDIT_UNAVAILABLE", detail: "audit_unavailable" satisfies Fault, settled: false, charged: false }, 503);
  }
}

async function run(
  request: Request,
  env: X402Env,
  engine: EngineAdapter,
  spec: ResourceSpec,
  deps: HandlerDeps,
  progress: { settleStarted: boolean },
): Promise<Response> {
  const attest = deps.attest ?? attestVerdict;
  const method = request.method.toUpperCase();

  // S4 — preflight, answered before any facilitator work. No body, no challenge.
  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_PREFLIGHT });
  }
  if (method !== "GET" && method !== "HEAD" && method !== "POST") {
    return json({ error: "method_not_allowed", allow: "GET, HEAD, POST, OPTIONS" }, 405);
  }

  /**
   * S1 — GET and HEAD are CHALLENGE-ONLY, unconditionally.
   *
   * An indexer, a crawler, or a human pasting the URL issues GET. Answering 404
   * there makes a live paid endpoint look dead. So GET and HEAD return the SAME
   * 402 the POST path returns.
   *
   * GUARD RAIL: they must NEVER settle, even when a valid payment header is
   * attached. A GET carries no intent body, so there is nothing to audit — a
   * settled GET would take money for no work. This flag is the enforcement: it
   * suppresses the payment header entirely, so `verifyPayment`, `settlePayment`
   * and the engine are all unreachable from a GET or HEAD. The invariant is
   * re-asserted below the challenge block rather than trusted from here.
   */
  const challengeOnly = method === "GET" || method === "HEAD";

  // DISCOVERY ORDERING (same fix HEAD 7634b42 applied to /x402/verify). The 402
  // challenge MUST be reachable regardless of body shape: registration probes and
  // indexers POST an empty or minimal body, and if validation runs first the
  // endpoint answers 400 and is classified UNPAID. NOTHING below reads the body
  // until a payment header has been presented and verified, so the challenge
  // cannot depend on it. Do not move body parsing above the challenge.
  let server: x402ResourceServer;
  let reqs: PaymentRequirements[];
  try {
    server = await getServer(env);
    reqs = await requirements(server);
  } catch (e) {
    // No challenge can be quoted: fail loudly, charge nobody.
    logFault("x402.facilitator", e);
    return json(
      { error: "FACILITATOR_UNAVAILABLE", detail: "facilitator_unavailable" satisfies Fault, terms: TERMS_URL },
      503,
    );
  }

  // 0 — MPP door. The challenge call gets a CLONE so the body stays unread for us.
  const mppx = getMppx(env);
  let mppHeader: string | null = null;
  if (mppx) {
    try {
      // NEVER pass the live request: mppx's route handler validates AND BROADCASTS a present
      // credential. Probe with Authorization stripped (body kept so the challenge digest binds).
      const probeHeaders = new Headers(request.headers);
      probeHeaders.delete("Authorization");
      const probe = new Request(request.clone(), { headers: probeHeaders });
      const r = await mppx.evm.charge({ amount: MPP_PRICE_DISPLAY, description: spec.description })(probe);
      mppHeader = r.status === 402 ? r.challenge.headers.get("WWW-Authenticate") : null;
    } catch (e) { logFault("mpp.challenge", e); }
  }
  const mppCred = challengeOnly ? null : request.headers.get("Authorization");
  const hasMpp = !!mppx && !!mppCred && mppCred.startsWith("Payment ");

  // 1 — no payment: 402 challenge with discovery extension attached. Body unread.
  const sigHeader = challengeOnly
    ? null
    : request.headers.get("PAYMENT-SIGNATURE") ?? request.headers.get("X-PAYMENT");
  if (!sigHeader && !hasMpp) {
    const paymentRequired = await server.createPaymentRequiredResponse(
      reqs,
      { url: spec.url, description: spec.description, mimeType: "application/json", serviceName: "DJZS Audit Gate", tags: spec.tags },
      undefined,
      spec.extensions,
    );
    // HEAD: identical status and headers, no body — per RFC 9110 a HEAD response
    // carries the headers its GET would, and nothing else.
    return new Response(method === "HEAD" ? null : JSON.stringify(paymentRequired), {
      status: 402,
      headers: {
        "content-type": "application/json",
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader(paymentRequired),
        ...(mppHeader ? { "WWW-Authenticate": mppHeader } : {}),
        ...CORS_BASE,
      },
    });
  }

  // S1 GUARD RAIL, asserted rather than assumed. `challengeOnly` forces sigHeader
  // to null above, so this is unreachable — which is exactly why it is here: if a
  // future edit reintroduces a header read for GET, this throws instead of
  // quietly charging for an audit that has no intent to audit.
  if (challengeOnly) {
    return json({ error: "invariant_violated", detail: "GET/HEAD reached the paid path" }, 402);
  }

  // 2 — verify the payment authorization (no funds move here).
  let payload: ReturnType<typeof decodePaymentSignatureHeader> | undefined;
  let verify: Awaited<ReturnType<x402ResourceServer["verifyPayment"]>> | undefined;
  let mppPayer: string | undefined;
  let mppValidation: Awaited<ReturnType<NonNullable<typeof mppx>["validateCredential"]>> | null = null;
  if (hasMpp) {
    try {
      mppValidation = await mppx!.validateCredential(MppCredential.fromRequest(request), { realm: MPP_REALM, request: { amount: MPP_PRICE_DISPLAY } });
      mppPayer = (mppValidation.credential.payload as { from?: string }).from;
    } catch (e) {
      logFault("mpp.validate", e);
      {
        const r = json({ error: "payment_verification_failed", detail: "mpp_credential_invalid", terms: TERMS_URL }, 402);
        if (mppHeader) r.headers.set("WWW-Authenticate", mppHeader);
        return r;
      }
    }
  } else {
  try {
    payload = decodePaymentSignatureHeader(sigHeader!);
  } catch {
    return json({ error: "malformed_payment_header", terms: TERMS_URL }, 400);
  }
  try {
    verify = await server.verifyPayment(payload!, reqs[0], spec.extensions);
  } catch (e) {
    // @x402/core throws VerifyError when the facilitator answers a 4xx carrying {isValid:false, invalidReason}
    // (a bad signature, an expired authorization): the PAYER's fault, nothing moved. It is a refusal, not an outage.
    if ((e as { name?: unknown })?.name === "VerifyError") {
      logFault("x402.verify", e, { payer: (e as { payer?: unknown }).payer });
      return json({ error: "payment_verification_failed", detail: reasonCode((e as { invalidReason?: unknown }).invalidReason), terms: TERMS_URL }, 402);
    }
    throw e;
  }
  if (!verify?.isValid) {
    return json(
      { error: "payment_verification_failed", detail: reasonCode(verify?.invalidReason), terms: TERMS_URL },
      402,
    );
  }
  } // end x402 verify branch

  // ── payment VERIFIED but NOT settled. ─────────────────────────────────────
  // 2a — the body is validated HERE, on the paid path only: after the challenge is
  // reachable by any prober, and before any engine work. A paying client with a
  // malformed body is refused with NOTHING SETTLED — settlePayment is unreachable
  // from this branch — so a bad request never costs the payer. This is the only
  // ordering that satisfies both the discovery probe and the money path.
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json", charged: false, settled: false, terms: TERMS_URL }, 400);
  }
  const intent = (body as Record<string, unknown> | null)?.["intent"];
  if (!intent || typeof intent !== "object") {
    return json(
      { error: "missing_intent", schema: "POST { intent: {…} }", charged: false, settled: false, terms: TERMS_URL },
      400,
    );
  }

  // 3 — SCOPE GATE. Refusal here is the uncharged path: settle is never called.
  const scope = await engine.scopeCheck(intent);
  if (!scope.inScope) {
    return json(
      {
        verdict: "REFUSED_SCOPE",
        reason: scope.reason ?? "out_of_scope",
        charged: false,
        settled: false,
        note: "Scope refusals are uncharged by design. See terms.",
        terms: TERMS_URL,
      },
      200,
    );
  }

  // 3a — BIND the intent BEFORE any money moves (invariant 6). intentHash(toDJZSIntent(intent))
  // is a pure function of the body and the only caller-input step between the engine's verdict
  // and the receipt that can throw (IntentUnbindableError for a missing or empty market, side or
  // thesis; viem for a body the mapping cannot encode, e.g. a negative size). An intent that cannot
  // be bound is refused here, uncharged, rather than settled and then lost. On a tree whose
  // toDJZSIntent maps prediction-market intents only, that includes every perp-shaped intent:
  // fail closed. Ruled 2026-10-20: production's perp_trade action and perp branch in
  // toDJZSIntent are the mapping.
  let intent_hash: ReturnType<typeof intentHash>;
  try {
    // The ROUTE (spec.route) picks the mapping, never the body's fields: this route always attests
    // pm_trade, the perp route always perp_trade (perp: instrument -> market, falling back to market;
    // levels -> params_hash; djzs-intent.ts). The cast is the point: the body is untrusted, and
    // whether it binds is what this try finds out.
    intent_hash = intentHash(toDJZSIntent(intent as PmIntentLike | PerpIntentLike, spec.route));
  } catch (e) {
    logFault("x402.bind", e);
    return json(
      {
        error: "intent_unbindable",
        detail: "intent_unbindable" satisfies Fault,
        charged: false,
        settled: false,
        remediation: "Send an intent shaped like the example in this route's 402 challenge (extensions.bazaar.info.input.body). Nothing was charged.",
        terms: TERMS_URL,
      },
      400,
    );
  }

  // 4 — settle FIRST (no free verdicts), then run the deterministic engine.
  progress.settleStarted = true;
  let settle: SettleResult;
  if (hasMpp) {
    // MPP credential already validated (HMAC, route binding, facilitator verify). Settle it on the
    // SAME path as x402 so pending/uncertain semantics are decided in exactly one place. mppx's own
    // broadcastCredential treats the facilitator's success:false+transaction (settlement_pending)
    // as a failure and drops the hash; ours does not.
    const p = mppValidation!.credential.payload as { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string; signature: string };
    payload = {
      x402Version: 2,
      accepted: reqs[0],
      payload: { authorization: { from: p.from, to: p.to, value: p.value, validAfter: p.validAfter, validBefore: p.validBefore, nonce: p.nonce }, signature: p.signature },
    } as unknown as ReturnType<typeof decodePaymentSignatureHeader>;
  }
  const pendingTx = (): string | null => PENDING_SEEN.get(server)?.tx ?? null;
  try {
    settle = await server.settlePayment(payload!, reqs[0], spec.extensions);
  } catch (e) {
    // settlePayment signals failure by THROWING (facilitator 4xx/5xx, timeout, unparseable
    // 200). The transfer may already be broadcast, so "settled:false" would be a claim
    // nobody can back (invariant 7).
    logFault("x402.settle", e, { payer: verify?.payer ?? mppPayer, intent_hash });
    const thrownTx = (e as { transaction?: unknown })?.transaction;
    return settlementUncertain({ payer: verify?.payer ?? mppPayer, intent_hash, transaction: typeof thrownTx === "string" && thrownTx !== "" ? thrownTx : pendingTx() });
  }
  if (!settle?.success) {
    // success:false WITH a transaction hash is the reference facilitator's settlement_pending
    // (broadcast, receipt not yet confirmed), or a reverted / mismatched transfer: the transfer
    // exists, so "nothing moved" is not a claim anyone can back (invariant 7).
    if (typeof settle?.transaction === "string" && settle.transaction !== "") {
      logFault("x402.settle", new Error(`success:false with a transaction (${reasonCode(settle.errorReason)})`), { payer: verify?.payer ?? mppPayer, intent_hash, transaction: settle.transaction });
      return settlementUncertain({ payer: settle.payer ?? verify?.payer ?? mppPayer, intent_hash, transaction: settle.transaction });
    }
    // An earlier answer for this same payment named a broadcast transaction (the library's one
    // pending retry, see PENDING_SEEN). This later "no" does not unsend it.
    const earlierTx = pendingTx();
    if (earlierTx !== null) {
      logFault("x402.settle", new Error(`success:false after a pending broadcast (${reasonCode(settle?.errorReason)})`), { payer: verify?.payer ?? mppPayer, intent_hash, transaction: earlierTx });
      return settlementUncertain({ payer: settle?.payer ?? verify?.payer ?? mppPayer, intent_hash, transaction: earlierTx });
    }
    // The facilitator answered, said no, and no answer for this payment named a transaction: nothing moved.
    return json(
      { error: "settlement_failed", detail: reasonCode(settle?.errorReason), charged: false, terms: TERMS_URL },
      402,
    );
  }

  // ── payment SETTLED. ──────────────────────────────────────────────────────
  // Invariant 5: from here to the end of this function NOTHING may throw. The
  // route-level catch in index.ts can only speak for what happened before settlement, and
  // after a settlement it would also lose the verdict the payer paid for. So the whole
  // tail sits in one try: a verdict that exists is returned 200 (a failed attestation
  // degrades to nulls + eas_error), and anything else is AUDIT_ERROR with
  // charged:true, the settlement tx and the PAYMENT-RESPONSE header.
  try {
    let result: VerdictResult;
    try {
      result = await engine.audit(intent);
    } catch (e) {
      // Charged-but-errored: surfaced honestly with the receipt for manual remediation.
      logFault("x402.engine", e);
      return auditError(settle, "engine_error");
    }

    // 5a — EAS receipt. ADDITIVE: intent_sha256 is untouched (pipeline key, cert commit).
    // The v2 binding key was computed before settlement (3a). The attestation is the one
    // fallible step left and it is fail-soft: a charged, valid verdict is never hostage to it.
    let eas_uid: string | null = null, eas_tx: string | null = null, eas_error: Fault | undefined;
    if (!env.ATTESTER_KEY) {
      eas_error = "attester_not_configured";
    } else {
      try {
        const a = await attest(
          { DJZS_ATTESTER_KEY: env.ATTESTER_KEY, BASE_RPC_URL: env.BASE_RPC_URL },
          {
            intentHash: intent_hash,
            verdict: result.verdict as "PASS" | "WAIT" | "FAIL",
            riskScore: result.risk_score,
            flags: (result.flags as unknown[]).map((f) => (typeof f === "string" ? f : (f as { code: string }).code)).sort(),
            rulesetVersion: spec.rulesetVersion,
            agent: (((settle as { payer?: string }).payer ?? "0x0000000000000000000000000000000000000000") as `0x${string}`),
            // v3 (DJZS-VR-v1.0): the rest of the tally, so the resolver can derive the verdict itself.
            // Used only when the Worker is configured with the v3 resolver; v2 ignores it.
            ...(result.tally ? { tally: { unknownCount: result.tally.unknown_count, bounded: result.tally.bounded, thesisPresent: result.tally.thesis_present } } : {}),
            // v3 only, recorded and never scored: a hash of each advisory check this very response shows, so an edited
            // copy of the receipt no longer matches the public record. The intent is in the hash, or a stranger could
            // work out from the record which market a wallet asked about (advisory-hash.ts). v2 ignores both.
            ...(result.sources ? { sourcesHash: advisoryHash(result.sources, intent) } : {}),
            ...(result.settlement_check ? { settlementCheckHash: advisoryHash(result.settlement_check, intent) } : {}),
          },
          env.EAS_RESOLVER_ADDRESS,
        );
        eas_uid = a.uid; eas_tx = a.txHash;
      } catch (e) {
        // viem's HttpRequestError message starts with the RPC URL: it stays in the log. A broadcast attestation
        // that did not confirm is permanent on chain, so its public tx hash is logged beside the scrubbed cause.
        logFault("x402.attest", e, { transaction: (e as { txHash?: unknown })?.txHash });
        eas_error = "attestation_failed";
      }
    }
    // 5 — verdict + settlement evidence.
    return new Response(
      JSON.stringify({ ...result, intent_hash, eas_uid, eas_tx, eas_schema: schemaUIDFor(env.EAS_RESOLVER_ADDRESS), ...(eas_error ? { eas_error } : {}), charged: true, settlement_tx: (settle as { transaction?: string }).transaction ?? null, terms: TERMS_URL }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...paymentResponseHeaders(settle, hasMpp),
          ...CORS_BASE,
        },
      },
    );
  } catch (e) {
    // Anything else after settlement: same shape as an engine failure, never settled:false.
    logFault("x402.post_settlement", e);
    return auditError(settle, "post_settlement_error");
  }
}

/**
 * The facilitator did not confirm the settlement (settlePayment threw), so the transfer
 * may or may not have been broadcast. 502, not 503: a 503 invites an automatic retry, and
 * a retry after a settled payment pays twice. Neither settled nor charged is claimed.
 */
export function settlementUncertain(ctx: { payer?: unknown; intent_hash?: unknown; transaction?: unknown } = {}): Response {
  // What the payer and the operator need to reconcile, each kept only if it has the exact SHAPE of
  // an address / 32-byte hash: a value can never smuggle error text into the answer.
  return json(
    {
      error: "SETTLEMENT_UNCERTAIN",
      detail: "settlement_uncertain" satisfies Fault,
      settled: null,
      charged: null,
      payer: addressOnly(ctx.payer) ?? null,
      intent_hash: hash32Only(ctx.intent_hash) ?? null,
      settlement_tx: hash32Only(ctx.transaction) ?? null,
      remediation:
        "The facilitator did not confirm the settlement and may have broadcast it. Do not sign a second payment until you have checked whether the first transfer left your wallet (settlement_tx, when present, is the transfer to look up); then contact the operator with the time of this call.",
      terms: TERMS_URL,
    },
    502,
  );
}

/**
 * Charged-but-errored: the payment SETTLED, so this answers charged:true with the
 * settlement tx (body) and the PAYMENT-RESPONSE header, for manual remediation. The
 * one shape for every failure after settlement. It cannot throw.
 */
function auditError(settle: SettleResult, detail: Fault): Response {
  return new Response(
    JSON.stringify({
      verdict: "AUDIT_ERROR",
      detail,
      charged: true,
      settlement_tx: (settle as { transaction?: string }).transaction ?? null,
      remediation: "contact operator with intent_sha256 + settlement tx",
      terms: TERMS_URL,
    }),
    {
      status: 500,
      headers: { "content-type": "application/json", ...paymentResponseHeaders(settle), ...CORS_BASE },
    },
  );
}

/**
 * PAYMENT-RESPONSE for a settled payment. Encoding the receipt must never be what
 * loses the verdict, so an encoding failure omits the header (on AUDIT_ERROR the tx is
 * also in the body; the 200 verdict body does not carry it).
 */
function paymentResponseHeaders(settle: SettleResult, viaMpp = false): Record<string, string> {
  const h: Record<string, string> = {};
  try { h["PAYMENT-RESPONSE"] = encodePaymentResponseHeader(settle); } catch { /* verdict outranks the header */ }
  if (viaMpp) {
    // MPP clients read Payment-Receipt; x402 clients read PAYMENT-RESPONSE. Same settlement, both headers.
    try {
      const tx = (settle as { transaction?: string }).transaction;
      if (tx) h["Payment-Receipt"] = MppReceipt.serialize({ method: "evm", reference: tx, status: "success", timestamp: new Date().toISOString() });
    } catch { /* same rule */ }
  }
  return h;
}

function json(obj: unknown, status: number): Response {
  // CORS rides every JSON answer, not only the 402 and the 200: a browser payer that cannot READ
  // "do not sign a second payment" (502) or a refusal (400) sees an opaque network error and retries.
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...CORS_BASE },
  });
}
