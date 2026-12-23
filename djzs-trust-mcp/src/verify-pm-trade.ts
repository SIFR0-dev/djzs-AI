/**
 * verify_pm_trade — the deterministic PM-trade audit pipeline, factored OUT of the
 * MCP/Hono wiring so it is exercisable offline with a stubbed model (no network,
 * no key, no MCP SDK). index.ts imports this; the offline contract harness imports
 * this. Nothing here touches the MCP SDK.
 *
 * The engine + extraction are imported across the package boundary by RELATIVE
 * path (../../server/...). Their transitive `@shared/*` imports resolve:
 *   - at BUILD time via the esbuild alias in wrangler.toml ([alias] @shared → ../../shared)
 *   - at TYPECHECK time via the "@shared/*" paths entry in this package's tsconfig
 * No file under server/ or shared/ is modified — the seam is the injectable ModelFn.
 */
import {
  EXTRACTION_CONTRACT_VERSION,
  type ModelFn,
} from "../../server/engine-v2/extraction-layer";
import { extractConsensus, SCOPE_SPLIT_REASON, type PipelineOptions } from "./lanes";
import { runDeterministicAudit } from "../../server/engine-v2/deterministic-engine";
import { SCHEMA_VERSION, WEIGHTS_HASH, TAXONOMY_HASH } from "@shared/audit-schema";
import { PM_SCHEMA_VERSION, PM_WEIGHTS_HASH, PM_TAXONOMY_HASH } from "@shared/pm-taxonomy";

import { z } from "zod";
import { EXTRACTION_MODEL } from "./extraction-model";
import type { AuditInput } from "../../server/engine-v2/audit-input-schema";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

/** The tool's input shape — shared by the MCP registration and the offline harness. */
export const VERIFY_PM_TRADE_INPUT = {
  intent: z
    .string()
    .min(10, "intent must be at least 10 characters")
    .describe("The prediction-market bet as the user or upstream agent stated it, in plain text: the market, the side, the reason, the probability and where it comes from, the size, and what would prove the bet wrong. Send the original wording; the audit judges only what is written"),
};

/**
 * Request-scoped model function. Mirrors claude-client.callClaudeText's request
 * shape exactly, but reads the key from the passed-in `apiKey` (the Worker's
 * request-time env binding) rather than module-scope process.env — the one thing
 * that made the shared client Worker-incompatible.
 */
export function buildAnthropicModelFn(apiKey: string): ModelFn {
  return async (prompt: string): Promise<string> => {
    const response = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: EXTRACTION_MODEL,
        max_tokens: 1024,
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!response.ok) {
      throw new Error(`Claude API error ${response.status}: ${await response.text()}`);
    }
    const data = (await response.json()) as { content?: { text?: string }[] };
    return data.content?.[0]?.text ?? "";
  };
}

export type VerifyPmTradeResult = Record<string, unknown>;

/**
 * Pure audit pipeline: (intent, modelFn) → ratified contract object.
 * The only I/O is via modelFn (N=3 consensus extraction); the engine is pure.
 * Every paid transport calls this; its output is unchanged by runVerifyPmTradeDetailed.
 */
export async function runVerifyPmTrade(
  intent: string,
  modelFn: ModelFn,
  opts: PipelineOptions = {},
): Promise<VerifyPmTradeResult> {
  return (await runVerifyPmTradeDetailed(intent, modelFn, opts)).result;
}

/**
 * The same pipeline, also returning the three raw readings it was decided from
 * (ConsensusExtractionResult.raw). The free /try route reads them to name the
 * sentence a WAIT is about (unsettled.ts), and the merged facts to list what was read
 * (explain.ts). `result` is the object runVerifyPmTrade
 * returns, built once, here.
 */
export async function runVerifyPmTradeDetailed(
  intent: string,
  modelFn: ModelFn,
  opts: PipelineOptions = {},
): Promise<{ result: VerifyPmTradeResult; raw: string; input: AuditInput }> {
  // opts = {} is extractAuditInputConsensus(intent, modelFn, 3), the call made here before DJZS-LANES-v0.1.
  const r = await extractConsensus(intent, modelFn, undefined, opts);

  // DJZS-LANES-v0.1 enforce: the two lanes disagree on scope. Refused, never audited either way.
  if (r.scopeSplit) {
    return {
      result: {
        schema_version: "DJZS-ENGINE-V2",
        tool: "verify_pm_trade",
        in_scope: false,
        reason: SCOPE_SPLIT_REASON,
        verdict: null,
        ...(r.lanes ? { lanes: r.lanes } : {}),
      },
      raw: r.raw,
      input: r.input,
    };
  }

  // PM-ONLY SCOPE (ratified): never silently run a perp audit on a non-PM intent.
  if (r.input.audit_context !== "prediction_market") {
    return {
      result: {
        schema_version: "DJZS-ENGINE-V2",
        tool: "verify_pm_trade",
        in_scope: false,
        reason:
          "PM-only tool: the intent did not extract as a prediction-market thesis. Perp auditing ships separately.",
        verdict: null,
      },
      raw: r.raw,
      input: r.input,
    };
  }

  const result = runDeterministicAudit(r.input);
  const action =
    result.verdict === "PASS" ? "PROCEED" : result.verdict === "FAIL" ? "FAIL" : "HALT";

  const response: VerifyPmTradeResult = {
    schema_version: "DJZS-ENGINE-V2",
    tool: "verify_pm_trade",
    in_scope: true,
    taxonomy: {
      perp: SCHEMA_VERSION,
      pm: PM_SCHEMA_VERSION,
      weights_hash: WEIGHTS_HASH,
      taxonomy_hash: TAXONOMY_HASH,
      pm_weights_hash: PM_WEIGHTS_HASH,
      pm_taxonomy_hash: PM_TAXONOMY_HASH,
      extraction: EXTRACTION_CONTRACT_VERSION,
    },
        verdict: result.verdict,
    action,
    risk_score: result.risk_score,
    flags: result.flags, // full objects — a solo M04 advisory rides a PASS here by design
    unknown_fields: result.unknown_fields,
    disagreements: r.disagreements, // ratified telemetry; "(evidence)" variants included
    verdict_hash: result.verdict_hash,
    // DJZS-VR-v1.0: the tally the verdict was derived from. The x402 adapter forwards it into the
    // v3 EAS attestation, where the resolver re-derives the verdict on chain. Without this line the
    // engine computed a tally nobody attested (found 2026-09-27 by the /try route test).
    tally: result.tally,
    extraction_failsafe: r.failsafe, // true only when ALL samples failsafed
  };

  if (action === "HALT") {
    response.halt_reason =
      `WAIT: ${result.unknown_fields.length} field(s) unresolvable from intent — ` +
      `[${result.unknown_fields.join(", ")}]. Clarify intent and re-audit.`;
  }
  // DJZS-LANES-v0.1 enforce only: which lanes read the thesis and what they split on. Absent otherwise.
  if (r.lanes) response.lanes = r.lanes;

  return { result: response, raw: r.raw, input: r.input };
}
