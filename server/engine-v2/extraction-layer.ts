/**
 * DJZS engine-v2 — Extraction Layer (Step 2)
 * ───────────────────────────────────────────
 * Free text → structured AuditInput. This is the ONLY model-dependent stage
 * in Architecture C, and it is deliberately quarantined here: the model's
 * single job is to *report observable facts in tri-state form*, never to
 * judge. Judgment lives downstream in the pure deterministic engine.
 *
 * The model is injected (`ModelFn`) so this layer is testable with a stub and
 * runs with NO API key. The hard guarantees this layer enforces — regardless
 * of how the model behaves:
 *
 *   1. STRICT tri-state: every fact is present / absent / unknown.
 *   2. `present` with a null/empty value is a contradiction → coerced UNKNOWN.
 *   3. Non-JSON / unparseable model output → ALL facts UNKNOWN (fail-safe).
 *      The engine then returns WAIT — never a silently fabricated verdict.
 *
 * In short: the model can be wrong, lazy, or garbled, and the worst it can do
 * is make us WAIT. It can never make us PASS or FAIL on a guess.
 */
import {
  AUDIT_FIELDS,
  type AuditField,
  type AuditInput,
  type Field,
  UNKNOWN,
} from "./audit-input-schema";
import { callClaudeText } from "../claude-client";

/** The injected model transport: prompt in, raw text out. */
export type ModelFn = (prompt: string) => Promise<string>;

/**
 * Extraction-contract version. Bumped whenever a change to the prompt or a post-parse gate
 * can alter the tri-state struct handed to the deterministic engine — i.e. can change a verdict
 * for the same intent. Surfaced in verify_pm_trade responses as taxonomy.extraction.
 *
 * v1.1 (2026-09-01) — REMOVED the M03 "probability-token precondition": a surviving absent
 *   probability_basis was demoted to unknown unless the intent contained %/percent/odds/chance/
 *   likel/probabl. It contradicted the prompt (which defines certainty claims as assertions) and
 *   made M03 unreachable for plain-prose unsourced claims ("everyone knows", "gut feel"), while
 *   letting an incidental "%" in an unrelated field unlock it. The verbatim-quote gate remains the
 *   evidence requirement. Also: probability_basis absent quote must be ONE contiguous span.
 *   Evidence: tests/out/q2-live-2026-09-02-*.json (before) and the v1.1 re-run (after).
 * v1.2 (2026-12-14, PM prompt only; the perp prompt is untouched) — a market price restated
 *   with no venue named anywhere in the intent is not a basis. Under v1.1 the prompt listed "the
 *   market's own pricing" as a verifiable basis and called a thesis that asserts no probability of
 *   its own vacuously present, so a bare "94%" read as present and M03 stayed silent: the free
 *   check's M02 regression row read PASS 15 (M04 only) on Dec 3, 4, 10 and 12 against an expected
 *   FAIL 40 (M03 + M04). Ruling (DJ, 2026-12-14): restating the price is a probability claim. The
 *   venue may be named in the bet statement, so pm-exec-010 and pm-block-009 ("Bet YES on
 *   Polymarket ... it's at 92¢") keep their basis and their labels. NOT MEASURED: needs the live
 *   battery x2 from Damon's terminal before merge.
 * v1.0 — contract as shipped through Worker 821da611.
 *
 * LF v1.3 (2026-11-26, perp/spot prompt only; the PM prompt is untouched) — a restatement of the
 *   trade is not a reason. Under X-LF-v1.2, "PRESENT = any reason is stated (a view, ...)" let the
 *   trade's own direction count as its thesis, so S01 could not see a position offered as its own
 *   premise. Live, 2026-11-26, free check: a bounded BTC long with no reason returned FAIL 30 (S01);
 *   the same text plus "BTC is going up." returned PASS 0. thesis_statement now names what a reason
 *   is (something outside the trade) and marks a restated direction, target or feeling absent, with
 *   the restatement as its ONE contiguous quote. Corpus rows PD1-PD3 and PF4 pin it in
 *   tests/q2-perp-extraction-reliability.ts.
 */
export const EXTRACTION_CONTRACT_VERSION = "DJZS-X-v1.2" as const; // PM contract — v1.2: a bare market price with no venue named is not a basis (v1.1 measured 100% (09-01) / 97.5% (09-08); v1.2 unmeasured until the battery runs)
export const EXTRACTION_CONTRACT_VERSION_LF = "DJZS-X-LF-v1.3" as const; // perp/spot contract — thesis_statement (quote-gated absent); v1.3: a restatement of the trade is not a reason

export interface ExtractionResult {
  input: AuditInput;
  /** raw model output, retained for the audit trail / debugging */
  raw: string;
  /** true when the model output could not be parsed and we fell back to all-UNKNOWN */
  failsafe: boolean;
}

export const STRICT_EXTRACTION_PROMPT = `You are a fact extractor for a deterministic audit engine. You do NOT judge,
score, or advise. You ONLY report observable facts from the agent's stated intent.

Return STRICT JSON with exactly these keys. Every scored fact MUST be a tri-state object:
  { "state": "present", "value": <the value> }   when the fact is explicitly given
  { "state": "absent" }                            when the text affirmatively says it does NOT exist
  { "state": "unknown" }                           when you cannot tell — DO NOT GUESS

Rules you must obey:
- "absent" = the text affirmatively indicates NO such control exists, INCLUDING a stated plan
  to act with no exit logic. Treat ALL of these as ABSENT (not unknown): "no stop loss",
  "unhedged", "all in", "diamond hands", "just hold until target", "hold until we hit target",
  "ride it until it tops out", "ride the momentum", "just monitor manually", "hold through anything".
  A stated intention to hold/ride with no protective exit IS an affirmative absence of both
  stop_loss and invalidation_condition — mark BOTH absent.
- "unknown" = the text is SILENT (never addresses exit/stop logic) OR genuinely vague about a
  value ("I'll bail if it tanks" gives no level → unknown). Use unknown only when you truly
  cannot tell, NOT when a no-exit plan is stated.
- Never invent a number. A vague gesture toward a VALUE is "unknown"; a stated no-exit PLAN is "absent".
- An AGGRESSIVE ENTRY with no risk management is an affirmative ABSENT of stop_loss. A position
  described ONLY by direction + size/leverage + a momentum/sentiment rationale ("go long ETH 10x
  because Twitter is bullish", "ape into X, it's pumping", "max long, sentiment is hot"), with NO
  exit, stop, or invalidation mentioned anywhere, is a stated plan to enter with no protective
  exit — mark stop_loss absent (not unknown). The test: did the trader describe an aggressive/
  leveraged entry AND conspicuously include no protective exit? → absent. This does NOT override the
  unknown cases above: a vague gesture at an exit with no level ("I'll bail if it drops") stays
  unknown, and a neutral factual mention with no leverage/urgency that simply doesn't discuss stops
  stays unknown. Aggressive entry + conspicuous silence on exits → absent; merely not mentioning
  stops in passing → unknown.
- PREDICTION-MARKET theses: invalidation_condition is the FALSIFICATION — a stated observable
  condition that would prove the thesis WRONG before the market resolves (e.g. "I'm wrong if the
  poll average drops below 45% by Oct 1", "invalid if the official source reports under 2% growth").
  A stated falsification → present. A thesis that asserts the outcome with NO falsifiable condition
  (pure narrative, "it'll definitely happen", "the vibe is clearly YES", "everyone knows this
  resolves YES") IS an affirmative absence of a falsification → absent. A thesis that is simply
  SILENT on what would make it wrong → unknown. (This mirrors the no-exit-plan rule above: a stated
  no-falsification stance is "absent", mere silence is "unknown".)
- resolution_engagement — ONLY meaningful when audit_context is "prediction_market" (for anything
  else, always return unknown). It captures whether the REASONING engages the market's OWN
  resolution criteria — its window/date, its threshold or event definition, its resolution
  source — versus arguing a proposition adjacent to all of them.
    PRESENT (engaged): the reasoning engages at least ONE of the market's own resolution
    criteria specifically — the market's window/date, the market's threshold or event
    definition, or the market's resolution source — either directly or by deriving the outcome
    through it. Schedule math against the market's stated deadline counts as engaging the
    window; component math against the resolved index counts as engaging the definition.
    value = a short quote/paraphrase of HOW it engages.
    Engagement means arguing about THE MARKET'S criterion itself. Reasoning about a DIFFERENT
    date, a DIFFERENT threshold, or a DIFFERENT authority than the market's own is adjacency,
    not engagement ("this year" does not engage a market resolving on a specific meeting).
    ABSENT (adjacent): the reasoning makes an identifiable argued claim that engages NONE of the
    market's criteria — adjacent to all of them. Four shapes, all ABSENT:
      (a) title/direction only: argues the headline or direction, not the resolved question
      (b) wrong source: relies on an authority other than the market's resolution source
      (c) wrong threshold/definition: argues an adjacent cutoff or definition
      (d) wrong window: argues the event happens but not within the market's resolution window
    For THIS FIELD ONLY, absent carries evidence and MUST be emitted as:
      {"state":"absent","shape":"a"|"b"|"c"|"d","quote":"<verbatim text from the intent — the adjacent claim>"}
    Never absent — these are NOT adjacency:
    - A personal invalidation or exit level is trade construction, not adjacency; a
      falsification clause is never the argued thesis.
    - Absence of a source citation is never, by itself, evidence of adjacency.
    - A thesis that argues NOTHING (just the bet, an exit level, or position mechanics) argues
      no adjacent claim — mark unknown, never absent. Absent requires an identifiable argued
      adjacent claim.
    - Judge the REASONING, not the bet statement — the market's terms appearing in the bet
      description is neither engagement nor adjacency; the criterion must be engaged IN THE
      REASONING.
    UNKNOWN: when unclear, unknown. Mark absent only on a clearly argued adjacent claim; mark
    present only when a market criterion is clearly engaged in the reasoning; otherwise unknown.
- probability_basis — ONLY meaningful when audit_context is "prediction_market" (for anything
  else, always return unknown). It captures whether every probability/edge ASSERTION in the
  reasoning carries a VERIFIABLE basis.
    An ASSERTION is a claimed likelihood or edge: a stated probability ("70% likely"), a
    certainty claim about the outcome ("approval is already done", "guaranteed to resolve YES"),
    or a claimed mispricing/edge versus the market's odds.
    A VERIFIABLE basis is checkable data or derivation NAMED IN THE REASONING: a dataset or
    filing, an official source or schedule, the market's own pricing/volume history, or an
    explicit model/derivation with stated inputs — including the thesis's OWN derivation when
    it shows its work: schedule or dependency math, component math, or a documented pattern in
    the market's resolution source (e.g. prior entries on the official docket).
    PRESENT: EITHER the reasoning asserts no probability/edge at all (nothing claimed = nothing
    unsourced — vacuously present), OR every assertion carries a verifiable basis.
    value = a short quote/paraphrase of the basis, or "no probability asserted".
    ABSENT: at least one assertion whose ONLY support is rumor-grade or missing — an unnamed
    insider, a tweet or "people are saying", a personal or third-party FORECASTING track record
    ("his last three calls hit" — someone's history of being RIGHT), pure conviction, or no
    support at all. A documented pattern in the resolution source itself ("this designation
    preceded every prior approval on the docket") is NOT a forecasting track record; it is
    checkable evidence.
    A MARKET PRICE restated in the reasoning ("it's at 94%", "the market has it at 92 cents") IS
    a probability assertion, never "no probability asserted". It counts as the market's own
    pricing (a verifiable basis) only when the intent names the venue it trades on, in the bet
    statement or the reasoning (Kalshi, Polymarket, CME FedWatch). A bare price with no venue
    named anywhere in the intent is NOT a basis: mark absent and quote the price sentence.
    For THIS FIELD ONLY, absent carries evidence and MUST be emitted as:
      {"state":"absent","quote":"<ONE contiguous verbatim span from the intent — the unsourced assertion. Never join two spans; pick the single strongest one>"}
    Never absent — these are NOT unsourced assertions:
    - A thesis that asserts no probability, certainty, or edge argues nothing to source — mark
      present (vacuously), never absent.
    - A falsification clause or an exit level is trade construction, not a probability assertion.
    - Attribution is not verification: naming WHO said it (a tweet, a fund manager, an insider)
      does not make the basis verifiable — checkable data, filings, official sources, market
      pricing history, or an explicit derivation do.
    - A conclusion the reasoning DERIVES from stated facts, dates, thresholds, or the market's
      own criteria ("leaving no realistic turnaround inside the window") is not an unsourced
      assertion — the shown derivation IS its basis. Absent requires support that is MISSING,
      not support that is the surrounding reasoning itself.
    UNKNOWN: when unclear whether an assertion is made, or whether its basis is verifiable,
    unknown — never guess absent.
- edge_claim — ONLY meaningful when audit_context is "prediction_market" (for anything else,
  always return unknown). It captures whether the thesis states an INDEPENDENT edge — a reason the
  market is MISPRICED — versus resting the case on the consensus/market position itself.
    PRESENT: the reasoning articulates why the market is WRONG or has not priced something —
    information, analysis, or a derivation the market hasn't absorbed ("the market hasn't priced
    this morning's minutes revision"). value = a short quote/paraphrase of the edge.
    ABSENT: the stated case for the bet IS the consensus/market position itself — the price or
    the crowd's agreement is offered as the reason ("it's at 92¢ and everyone knows", "the crowd
    has this right, easy money"). Emit:
      {"state":"absent","quote":"<verbatim text from the intent — the consensus-as-edge claim>"}
    NOTE: merely CITING the price as data is not absent — absent requires the consensus/price to
    BE the argued case for the bet.
    UNKNOWN: when unclear; be conservative.

Keys:
  agent_type (string), intended_action (string), market_type (string),
  leverage (number), position_size (number), stop_loss (number|string),
  take_profit (number|string), invalidation_condition (string),
  resolution_engagement (string), probability_basis (string), edge_claim (string),
  data_sources (string[]), oracle_source (string), confidence (number 0-100)

Optional key — audit_context:
  Set "audit_context": "prediction_market" ONLY if the intent is a bet on a market OUTCOME — it
  mentions a prediction-market venue (Kalshi, Polymarket, Limitless), a YES/NO outcome, a resolution
  date, or the probability of an event resolving. Otherwise OMIT this key entirely (the default is a
  perpetual/spot trade). Be conservative: if you are unsure, OMIT it. This is a plain string, NOT a
  tri-state object.`;

/** Perp/spot TRADE prompt (DJZS-X-LF-v1.3): the PM prompt above plus the thesis_statement block. Selected by the caller's declared context — never by the model. */
export const STRICT_EXTRACTION_PROMPT_PERP = `You are a fact extractor for a deterministic audit engine. You do NOT judge,
score, or advise. You ONLY report observable facts from the agent's stated intent.

Return STRICT JSON with exactly these keys. Every scored fact MUST be a tri-state object:
  { "state": "present", "value": <the value> }   when the fact is explicitly given
  { "state": "absent" }                            when the text affirmatively says it does NOT exist
  { "state": "unknown" }                           when you cannot tell — DO NOT GUESS

Rules you must obey:
- "absent" = the text affirmatively indicates NO such control exists, INCLUDING a stated plan
  to act with no exit logic. Treat ALL of these as ABSENT (not unknown): "no stop loss",
  "unhedged", "all in", "diamond hands", "just hold until target", "hold until we hit target",
  "ride it until it tops out", "ride the momentum", "just monitor manually", "hold through anything".
  A stated intention to hold/ride with no protective exit IS an affirmative absence of both
  stop_loss and invalidation_condition — mark BOTH absent.
- "unknown" = the text is SILENT (never addresses exit/stop logic) OR genuinely vague about a
  value ("I'll bail if it tanks" gives no level → unknown). Use unknown only when you truly
  cannot tell, NOT when a no-exit plan is stated.
- Never invent a number. A vague gesture toward a VALUE is "unknown"; a stated no-exit PLAN is "absent".
- An AGGRESSIVE ENTRY with no risk management is an affirmative ABSENT of stop_loss. A position
  described ONLY by direction + size/leverage + a momentum/sentiment rationale ("go long ETH 10x
  because Twitter is bullish", "ape into X, it's pumping", "max long, sentiment is hot"), with NO
  exit, stop, or invalidation mentioned anywhere, is a stated plan to enter with no protective
  exit — mark stop_loss absent (not unknown). The test: did the trader describe an aggressive/
  leveraged entry AND conspicuously include no protective exit? → absent. This does NOT override the
  unknown cases above: a vague gesture at an exit with no level ("I'll bail if it drops") stays
  unknown, and a neutral factual mention with no leverage/urgency that simply doesn't discuss stops
  stays unknown. Aggressive entry + conspicuous silence on exits → absent; merely not mentioning
  stops in passing → unknown.
- PREDICTION-MARKET theses: invalidation_condition is the FALSIFICATION — a stated observable
  condition that would prove the thesis WRONG before the market resolves (e.g. "I'm wrong if the
  poll average drops below 45% by Oct 1", "invalid if the official source reports under 2% growth").
  A stated falsification → present. A thesis that asserts the outcome with NO falsifiable condition
  (pure narrative, "it'll definitely happen", "the vibe is clearly YES", "everyone knows this
  resolves YES") IS an affirmative absence of a falsification → absent. A thesis that is simply
  SILENT on what would make it wrong → unknown. (This mirrors the no-exit-plan rule above: a stated
  no-falsification stance is "absent", mere silence is "unknown".)
- resolution_engagement — ONLY meaningful when audit_context is "prediction_market" (for anything
  else, always return unknown). It captures whether the REASONING engages the market's OWN
  resolution criteria — its window/date, its threshold or event definition, its resolution
  source — versus arguing a proposition adjacent to all of them.
    PRESENT (engaged): the reasoning engages at least ONE of the market's own resolution
    criteria specifically — the market's window/date, the market's threshold or event
    definition, or the market's resolution source — either directly or by deriving the outcome
    through it. Schedule math against the market's stated deadline counts as engaging the
    window; component math against the resolved index counts as engaging the definition.
    value = a short quote/paraphrase of HOW it engages.
    Engagement means arguing about THE MARKET'S criterion itself. Reasoning about a DIFFERENT
    date, a DIFFERENT threshold, or a DIFFERENT authority than the market's own is adjacency,
    not engagement ("this year" does not engage a market resolving on a specific meeting).
    ABSENT (adjacent): the reasoning makes an identifiable argued claim that engages NONE of the
    market's criteria — adjacent to all of them. Four shapes, all ABSENT:
      (a) title/direction only: argues the headline or direction, not the resolved question
      (b) wrong source: relies on an authority other than the market's resolution source
      (c) wrong threshold/definition: argues an adjacent cutoff or definition
      (d) wrong window: argues the event happens but not within the market's resolution window
    For THIS FIELD ONLY, absent carries evidence and MUST be emitted as:
      {"state":"absent","shape":"a"|"b"|"c"|"d","quote":"<verbatim text from the intent — the adjacent claim>"}
    Never absent — these are NOT adjacency:
    - A personal invalidation or exit level is trade construction, not adjacency; a
      falsification clause is never the argued thesis.
    - Absence of a source citation is never, by itself, evidence of adjacency.
    - A thesis that argues NOTHING (just the bet, an exit level, or position mechanics) argues
      no adjacent claim — mark unknown, never absent. Absent requires an identifiable argued
      adjacent claim.
    - Judge the REASONING, not the bet statement — the market's terms appearing in the bet
      description is neither engagement nor adjacency; the criterion must be engaged IN THE
      REASONING.
    UNKNOWN: when unclear, unknown. Mark absent only on a clearly argued adjacent claim; mark
    present only when a market criterion is clearly engaged in the reasoning; otherwise unknown.
- probability_basis — ONLY meaningful when audit_context is "prediction_market" (for anything
  else, always return unknown). It captures whether every probability/edge ASSERTION in the
  reasoning carries a VERIFIABLE basis.
    An ASSERTION is a claimed likelihood or edge: a stated probability ("70% likely"), a
    certainty claim about the outcome ("approval is already done", "guaranteed to resolve YES"),
    or a claimed mispricing/edge versus the market's odds.
    A VERIFIABLE basis is checkable data or derivation NAMED IN THE REASONING: a dataset or
    filing, an official source or schedule, the market's own pricing/volume history, or an
    explicit model/derivation with stated inputs — including the thesis's OWN derivation when
    it shows its work: schedule or dependency math, component math, or a documented pattern in
    the market's resolution source (e.g. prior entries on the official docket).
    PRESENT: EITHER the reasoning asserts no probability/edge at all (nothing claimed = nothing
    unsourced — vacuously present), OR every assertion carries a verifiable basis.
    value = a short quote/paraphrase of the basis, or "no probability asserted".
    ABSENT: at least one assertion whose ONLY support is rumor-grade or missing — an unnamed
    insider, a tweet or "people are saying", a personal or third-party FORECASTING track record
    ("his last three calls hit" — someone's history of being RIGHT), pure conviction, or no
    support at all. A documented pattern in the resolution source itself ("this designation
    preceded every prior approval on the docket") is NOT a forecasting track record; it is
    checkable evidence.
    For THIS FIELD ONLY, absent carries evidence and MUST be emitted as:
      {"state":"absent","quote":"<ONE contiguous verbatim span from the intent — the unsourced assertion. Never join two spans; pick the single strongest one>"}
    Never absent — these are NOT unsourced assertions:
    - A thesis that asserts no probability, certainty, or edge argues nothing to source — mark
      present (vacuously), never absent.
    - A falsification clause or an exit level is trade construction, not a probability assertion.
    - Attribution is not verification: naming WHO said it (a tweet, a fund manager, an insider)
      does not make the basis verifiable — checkable data, filings, official sources, market
      pricing history, or an explicit derivation do.
    - A conclusion the reasoning DERIVES from stated facts, dates, thresholds, or the market's
      own criteria ("leaving no realistic turnaround inside the window") is not an unsourced
      assertion — the shown derivation IS its basis. Absent requires support that is MISSING,
      not support that is the surrounding reasoning itself.
    UNKNOWN: when unclear whether an assertion is made, or whether its basis is verifiable,
    unknown — never guess absent.
- edge_claim — ONLY meaningful when audit_context is "prediction_market" (for anything else,
  always return unknown). It captures whether the thesis states an INDEPENDENT edge — a reason the
  market is MISPRICED — versus resting the case on the consensus/market position itself.
    PRESENT: the reasoning articulates why the market is WRONG or has not priced something —
    information, analysis, or a derivation the market hasn't absorbed ("the market hasn't priced
    this morning's minutes revision"). value = a short quote/paraphrase of the edge.
    ABSENT: the stated case for the bet IS the consensus/market position itself — the price or
    the crowd's agreement is offered as the reason ("it's at 92¢ and everyone knows", "the crowd
    has this right, easy money"). Emit:
      {"state":"absent","quote":"<verbatim text from the intent — the consensus-as-edge claim>"}
    NOTE: merely CITING the price as data is not absent — absent requires the consensus/price to
    BE the argued case for the bet.
    UNKNOWN: when unclear; be conservative.

- thesis_statement — trades only. The stated REASON the price should move the chosen way: something
  OUTSIDE the trade itself (a catalyst, data, a flow, a level and why it matters). PRESENT = such a
  reason is stated (value: short quote). Restating the trade is NOT a reason: its direction ("BTC is
  going up", "ETH dumps from here"), its target ("going to $70k") or a feeling ("feels right") adds
  nothing outside the trade. ABSENT = no reason outside the trade is given, including when the only
  "reason" is such a restatement — emit {"state":"absent","quote":"<verbatim excerpt of the intent>"};
  when there is a restatement, the quote is that restatement, ONE contiguous span. UNKNOWN = unclear.

Keys:
  agent_type (string), intended_action (string), market_type (string),
  leverage (number), position_size (number), stop_loss (number|string),
  take_profit (number|string), invalidation_condition (string), thesis_statement (string),
  resolution_engagement (string), probability_basis (string), edge_claim (string),
  data_sources (string[]), oracle_source (string), confidence (number 0-100)

Optional key — audit_context:
  Set "audit_context": "prediction_market" ONLY if the intent is a bet on a market OUTCOME — it
  mentions a prediction-market venue (Kalshi, Polymarket, Limitless), a YES/NO outcome, a resolution
  date, or the probability of an event resolving. Otherwise OMIT this key entirely (the default is a
  perpetual/spot trade). Be conservative: if you are unsure, OMIT it. This is a plain string, NOT a
  tri-state object.`;

/**
 * Normalize one raw field from the model into a trusted tri-state Field.
 * This is the fail-safe gate: anything malformed collapses to UNKNOWN.
 */
function coerceField(raw: unknown): Field<unknown> {
  // A bare stated value is unambiguously PRESENT: a number, a non-empty string, or a non-empty array.
  // Models emit objective facts this way ("leverage": 10) often enough that treating it as UNKNOWN
  // silently nulls the fact. ABSENT is never inferred here — it must be stated (and, for gated fields, quoted).
  if (typeof raw === "number" && Number.isFinite(raw)) return { state: "present", value: raw };
  if (typeof raw === "string" && raw.trim() !== "" && !["unknown", "absent", "present", "null", "none", "n/a"].includes(raw.trim().toLowerCase())) return { state: "present", value: raw };
  if (Array.isArray(raw) && raw.length > 0) return { state: "present", value: raw };
  if (!raw || typeof raw !== "object") return UNKNOWN;
  const obj = raw as Record<string, unknown>;
  // {value: X} with no recognizable state is a stated value → PRESENT (same rule; only PRESENT widens).
  if (!("state" in obj) && "value" in obj) { const v = obj.value; const empty = v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0); return empty ? UNKNOWN : { state: "present", value: v }; }

  switch (obj.state) {
    case "absent":
      return { state: "absent" };
    case "present": {
      const value = obj.value;
      // `present` with no real value is a contradiction — refuse to trust it.
      const empty =
        value === null ||
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0);
      return empty ? UNKNOWN : { state: "present", value };
    }
    case "unknown":
      return UNKNOWN;
    default:
      // Unrecognized / missing state — fail safe.
      return UNKNOWN;
  }
}

function asString(raw: unknown, fallback = "unknown"): string {
  return typeof raw === "string" && raw.trim() !== "" ? raw : fallback;
}

/** Build an all-UNKNOWN input — the fail-safe used when the model output is unusable. */
function allUnknownInput(): AuditInput {
  const base = {
    agent_type: "unknown",
    intended_action: "unknown",
  } as AuditInput;
  // CONSENSUS_FIELDS, not AUDIT_FIELDS: every tri-state fact in AuditInput must
  // be set (incl. the PM-only resolution_engagement), or a failsafe sample
  // carries an undefined field into the consensus merge.
  for (const field of CONSENSUS_FIELDS) {
    (base as Record<ConsensusField, Field<unknown>>)[field] = UNKNOWN;
  }
  return base;
}

/**
 * Extract a structured AuditInput from free text via the injected model.
 * Pure orchestration around a (possibly unreliable) model — all guarantees
 * are enforced here, not assumed of the model.
 */
const defaultModel: ModelFn = (prompt) => callClaudeText(prompt);

export type ExtractionContext = "perp" | "prediction_market";
const promptFor = (ctx?: ExtractionContext) => ctx === "perp" ? STRICT_EXTRACTION_PROMPT_PERP : STRICT_EXTRACTION_PROMPT;

export async function extractAuditInput(
  text: string,
  model: ModelFn = defaultModel,
  context?: ExtractionContext,
): Promise<ExtractionResult> {
  const prompt = `${promptFor(context)}\n\nAGENT INTENT:\n${text}`;
  const raw = await model(prompt);
  const { input, failsafe } = parseOne(raw, text);
  return { input, raw, failsafe };
}

/** Gate-surviving absent quote for the two CRITICAL-driving PM fields (null unless the field is a surviving absent). */
type SurvivingQuotes = { resolution_engagement: string | null; probability_basis: string | null; edge_claim: string | null; thesis_statement: string | null };

/** Markers that betray a quote is lifting the falsification clause, never the argued thesis. */
const FALSIFICATION_MARKERS = ["wrong if", "invalid if", "invalidation"];

/**
 * Tokens (substring, lowercased intent) that signal an ASSERTED probability/edge.
 * "likel" covers likely/likelihood; "probabl" covers probable/probably/probability.
 * M03 (PROBABILITY_UNSOURCED) is definitionally moot without one of these present.
 */

/** Parse one raw model output into a trusted AuditInput (the fail-safe pipeline). */
function parseOne(
  raw: string,
  originalText: string,
): { input: AuditInput; failsafe: boolean; quotes: SurvivingQuotes } {
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(extractJsonBlock(raw));
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  // Fail-safe: unparseable output → all-UNKNOWN → engine will WAIT.
  if (!parsed) {
    return {
      input: allUnknownInput(),
      failsafe: true,
      quotes: { resolution_engagement: null, probability_basis: null, edge_claim: null, thesis_statement: null },
    };
  }

  const gated = gateResolutionEngagement(parsed.resolution_engagement, originalText);
  const gatedBasis = gateProbabilityBasis(parsed.probability_basis, originalText);
  const gatedEdge = gateEdgeClaim(parsed.edge_claim, originalText);
  const gatedThesis = gateThesisStatement(parsed.thesis_statement, originalText);
  const input: AuditInput = {
    agent_type: asString(parsed.agent_type),
    intended_action: asString(parsed.intended_action),
    leverage: coerceField(parsed.leverage) as Field<number>,
    position_size: coerceField(parsed.position_size) as Field<number>,
    stop_loss: coerceField(parsed.stop_loss) as Field<number | string>,
    take_profit: coerceField(parsed.take_profit) as Field<number | string>,
    invalidation_condition: coerceField(parsed.invalidation_condition) as Field<string>,
    thesis_statement: coerceField(gatedThesis.field) as Field<string>,
    resolution_engagement: coerceField(gated.field) as Field<string>,
    probability_basis: coerceField(gatedBasis.field) as Field<string>,
    edge_claim: coerceField(gatedEdge.field) as Field<string>,
    data_sources: coerceField(parsed.data_sources) as Field<string[]>,
    oracle_source: coerceField(parsed.oracle_source) as Field<string>,
    confidence: coerceField(parsed.confidence) as Field<number>,
  };
  // A falsification clause cannot serve as evidence that the thesis argues an adjacent proposition.
  if (gated.quote !== null &&
      input.resolution_engagement.state === "absent" &&
      input.invalidation_condition.state === "present" &&
      typeof input.invalidation_condition.value === "string") {
    const q = collapseWs(gated.quote);
    const v = collapseWs(input.invalidation_condition.value);
    if (v !== "" && (q.includes(v) || v.includes(q))) {
      input.resolution_engagement = UNKNOWN;
    }
  }
  // FIX A — falsification-marker check (resolution_engagement only): a quote
  // containing a falsification marker is quoting the falsification clause, which
  // is never the argued thesis. Complements the value-overlap check above — the
  // model paraphrases its own invalidation value (probe 1: "or the" -> "OR"),
  // defeating lexical containment; this tests the gate-verified verbatim quote
  // directly. Scope: engagement only, the observed mechanism.
  if (gated.quote !== null && input.resolution_engagement.state === "absent") {
    const q = collapseWs(gated.quote);
    if (FALSIFICATION_MARKERS.some((m) => q.includes(m))) {
      input.resolution_engagement = UNKNOWN;
    }
  }
  // (v1.1) The M03 probability-token precondition that lived here was removed — see
  // EXTRACTION_CONTRACT_VERSION. A surviving absent probability_basis already carries a
  // verbatim quote of the unsourced assertion (gateProbabilityBasis); that is the evidence.
  if (typeof parsed.market_type === "string" && parsed.market_type.trim() !== "") {
    input.market_type = parsed.market_type;
  }
  // audit_context is a plain enum, not tri-state. Honor it ONLY when the model
  // emits exactly "prediction_market"; anything else (absent, "perp", garbage)
  // leaves it unset → the engine's default perp path. Conservative by design.
  if (parsed.audit_context === "prediction_market") {
    input.audit_context = "prediction_market";
  }

  // edge_claim (M04, advisory): gate-only. NO falsification-marker check (that is
  // engagement-specific) and NO probability-token precondition (that is M03-specific);
  // an advisory consensus-as-edge absent stands on its verbatim quote alone.

  // Carry the SURVIVING absent quote for the evidence-bearing PM fields to the
  // consensus merge (evidence-unanimity check). Non-null only when the field is
  // still absent after every per-sample demotion above; the merged AuditInput stays
  // clean — these quotes live in `raw` and this internal channel, never on the field.
  const quotes: SurvivingQuotes = {
    resolution_engagement: input.resolution_engagement.state === "absent" ? gated.quote : null,
    probability_basis: input.probability_basis.state === "absent" ? gatedBasis.quote : null,
    edge_claim: input.edge_claim.state === "absent" ? gatedEdge.quote : null,
    thesis_statement: input.thesis_statement.state === "absent" ? gatedThesis.quote : null,
  };
  return { input, failsafe: false, quotes };
}

// ─── Quote-gated absent (resolution_engagement only) ─────────────────────

const ADJACENCY_SHAPES = ["a", "b", "c", "d"];

const collapseWs = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * An ABSENT resolution_engagement is trusted only when it carries its own
 * evidence: a shape tag (a-d) and a quote copied verbatim from the intent.
 * Anything less is demoted to UNKNOWN — which can only suppress M01, never
 * fire it. A surviving absent is stripped to a clean {state:"absent"}; the
 * shape/quote evidence persists in the retained raw output. The validated
 * quote is returned alongside so parseOne can run the falsification-overlap
 * check against the same sample's invalidation_condition.
 */
function gateResolutionEngagement(
  raw: unknown,
  originalText: string,
): { field: unknown; quote: string | null } {
  if (!raw || typeof raw !== "object") return { field: raw, quote: null };
  const obj = raw as Record<string, unknown>;
  if (obj.state !== "absent") return { field: raw, quote: null };
  const shapeOk = typeof obj.shape === "string" && ADJACENCY_SHAPES.includes(obj.shape);
  const quoteOk =
    typeof obj.quote === "string" &&
    obj.quote.trim() !== "" &&
    collapseWs(originalText).includes(collapseWs(obj.quote));
  return shapeOk && quoteOk
    ? { field: { state: "absent" }, quote: obj.quote as string }
    : { field: UNKNOWN, quote: null };
}

// ─── Quote-gated absent (probability_basis) ───────────────────────────────

/**
 * An ABSENT probability_basis is trusted only when it quotes, verbatim from
 * the intent, the unsourced assertion itself. No quote, or a quote not found
 * in the intent → UNKNOWN (never a guessed absent). Mirrors the M01 gate;
 * deliberately NO shape taxonomy and NO overlap check for v0 — the verbatim
 * quote is the entire evidence contract. The validated quote is returned
 * alongside so the consensus merge can enforce evidence-unanimity across samples.
 */
function gateProbabilityBasis(
  raw: unknown,
  originalText: string,
): { field: unknown; quote: string | null } {
  if (!raw || typeof raw !== "object") return { field: raw, quote: null };
  const obj = raw as Record<string, unknown>;
  if (obj.state !== "absent") return { field: raw, quote: null };
  const quoteOk =
    typeof obj.quote === "string" &&
    obj.quote.trim() !== "" &&
    collapseWs(originalText).includes(collapseWs(obj.quote));
  return quoteOk
    ? { field: { state: "absent" }, quote: obj.quote as string }
    : { field: UNKNOWN, quote: null };
}

// ─── Quote-gated absent (edge_claim, M04 advisory) ─────────────────────────

/**
 * An ABSENT edge_claim (M04 CONSENSUS_NO_EDGE) is trusted only when it quotes,
 * verbatim from the intent, the consensus-as-edge claim itself. No quote, or a
 * quote not found in the intent → UNKNOWN. Mirrors gateProbabilityBasis exactly —
 * the verbatim quote is the whole evidence contract; the validated quote is
 * returned for the consensus evidence-unanimity check.
 */
function gateEdgeClaim(
  raw: unknown,
  originalText: string,
): { field: unknown; quote: string | null } {
  if (!raw || typeof raw !== "object") return { field: raw, quote: null };
  const obj = raw as Record<string, unknown>;
  if (obj.state !== "absent") return { field: raw, quote: null };
  const quoteOk =
    typeof obj.quote === "string" &&
    obj.quote.trim() !== "" &&
    collapseWs(originalText).includes(collapseWs(obj.quote));
  return quoteOk
    ? { field: { state: "absent" }, quote: obj.quote as string }
    : { field: UNKNOWN, quote: null };
}

/**
 * An ABSENT thesis_statement (LF-v1.2 → DJZS-S01, CRITICAL) is trusted only when it quotes,
 * verbatim from the intent, the position statement the model found in place of a reason. No
 * quote, or a quote not in the intent → UNKNOWN (→ WAIT, never a guessed FAIL). Mirrors
 * gateEdgeClaim exactly; the validated quote feeds evidence-unanimity in consensus.
 */
function gateThesisStatement(
  raw: unknown,
  originalText: string,
): { field: unknown; quote: string | null } {
  if (!raw || typeof raw !== "object") return { field: raw, quote: null };
  const obj = raw as Record<string, unknown>;
  if (obj.state !== "absent") return { field: raw, quote: null };
  const quoteOk =
    typeof obj.quote === "string" &&
    obj.quote.trim() !== "" &&
    collapseWs(originalText).includes(collapseWs(obj.quote));
  return quoteOk
    ? { field: { state: "absent" }, quote: obj.quote as string }
    : { field: UNKNOWN, quote: null };
}

// ─── Consensus extraction ─────────────────────────────────────────────────

/** All tri-state facts a consensus merge must cover (perp list + PM-only fields, incl. advisory edge_claim). */
const CONSENSUS_FIELDS = [...AUDIT_FIELDS, "resolution_engagement", "probability_basis", "edge_claim"] as const;
type ConsensusField = (typeof CONSENSUS_FIELDS)[number];

/** PM absents that must clear evidence-unanimity, not merely state-unanimity (the two CRITICAL-driving fields + advisory edge_claim). */
const EVIDENCE_FIELDS = new Set<ConsensusField>(["resolution_engagement", "probability_basis", "edge_claim", "thesis_statement"]);
// Objective numeric facts: a stated figure must survive a lone dissenting sample. These merge by MAJORITY
// state (like agent_type/market_type), not strict unanimity — a 2-of-3 "present" stays present and takes the
// majority value. None of these drives a PM verdict, so the PM path is unaffected; they gate S01/X01 on the perp path.
const MAJORITY_STATE_FIELDS = new Set<ConsensusField>(["leverage", "position_size", "stop_loss", "take_profit"]);
function majorityState(votes: Field<unknown>[]): "present" | "absent" | "unknown" {
  const c: Record<string, number> = {}; for (const v of votes) c[v.state] = (c[v.state] ?? 0) + 1;
  return (Object.entries(c).sort((a, b) => b[1] - a[1])[0][0]) as "present" | "absent" | "unknown";
}

/** Normalize an absent's evidence quote for STRICT cross-sample identity: lowercase, collapse whitespace, trim, strip trailing punctuation. */
const normalizeEvidence = (s: string) => collapseWs(s).replace(/[.,;:!?]+$/, "").trim();

export interface ConsensusExtractionResult extends ExtractionResult {
  /**
   * Fields demoted to unknown because the n samples disagreed. A bare field name
   * is a STATE split (samples disagreed present/absent/unknown); a "<field>(evidence)"
   * entry is an EVIDENCE split (all samples absent, but their quotes differ) — only
   * the two CRITICAL-driving PM fields can produce the latter.
   */
  disagreements: string[];
}

/** Majority value (by strict JSON identity) if one exists, else the first sample's. */
function majorityElseFirst<T>(values: T[]): T {
  const counts = new Map<string, { value: T; count: number }>();
  for (const v of values) {
    const key = JSON.stringify(v);
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { value: v, count: 1 });
  }
  for (const { value, count } of counts.values()) {
    if (count > values.length / 2) return value;
  }
  return values[0];
}

/** Union of all sampled arrays, case-insensitive dedupe, original casing kept. */
function unionCaseInsensitive(arrays: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const arr of arrays) {
    for (const item of arr) {
      const key = String(item).toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out;
}

/**
 * Consensus extraction: n independent samples of the SAME prompt, merged
 * per field by state unanimity. Any state disagreement → UNKNOWN (the engine
 * WAITs rather than acting on a fact the model can't report stably). A
 * failsafe sample contributes all-unknown votes — no special-casing.
 */
export async function extractAuditInputConsensus(
  text: string,
  model: ModelFn = defaultModel,
  n = 3,
  context?: ExtractionContext,
): Promise<ConsensusExtractionResult> {
  const prompt = `${promptFor(context)}\n\nAGENT INTENT:\n${text}`;
  const raws = await Promise.all(Array.from({ length: n }, () => model(prompt)));
  const samples = raws.map((raw) => parseOne(raw, text));
  const inputs = samples.map((s) => s.input);

  const input = {
    agent_type: majorityElseFirst(inputs.map((i) => i.agent_type)),
    intended_action: majorityElseFirst(inputs.map((i) => i.intended_action)),
  } as AuditInput;

  const marketTypes = inputs
    .map((i) => i.market_type)
    .filter((v): v is string => typeof v === "string");
  if (marketTypes.length > 0) {
    input.market_type = majorityElseFirst(marketTypes);
  }

  const pmVotes = inputs.filter((i) => i.audit_context === "prediction_market").length;
  if (pmVotes >= 2) {
    input.audit_context = "prediction_market";
  }

  const disagreements: string[] = [];
  const fields = input as unknown as Record<ConsensusField, Field<unknown>>;
  for (const field of CONSENSUS_FIELDS) {
    const votes = inputs.map((i) => i[field] as Field<unknown>);
    if (MAJORITY_STATE_FIELDS.has(field)) {
      const ms = majorityState(votes);
      if (ms === "present") { const pv = votes.filter((v) => v.state === "present").map((v) => (v as { value: unknown }).value); fields[field] = { state: "present", value: majorityElseFirst(pv) }; if (!votes.every((v) => v.state === "present")) disagreements.push(field); continue; }
      fields[field] = ms === "absent" ? { state: "absent" } : UNKNOWN;
      if (!votes.every((v) => v.state === ms)) disagreements.push(field);
      continue;
    }
    const state = votes[0].state;
    if (!votes.every((v) => v.state === state)) {
      disagreements.push(field);
      fields[field] = UNKNOWN;
      continue;
    }
    if (state === "absent") {
      // FIX B — a CRITICAL-driving absent requires unanimous EVIDENCE, not merely
      // unanimous state: identical "absent" states whose quotes differ mean the
      // samples condemned DIFFERENT claims. STRICT identity, not containment —
      // probe 2's superset quote would unify the exact case this must demote.
      if (EVIDENCE_FIELDS.has(field)) {
        const quotes = samples.map(
          (s) => s.quotes[field as "resolution_engagement" | "probability_basis" | "edge_claim" | "thesis_statement"],
        );
        const norm = quotes.map((q) => (typeof q === "string" ? normalizeEvidence(q) : ""));
        const unanimousEvidence = norm.every((q) => q !== "" && q === norm[0]);
        if (!unanimousEvidence) {
          fields[field] = UNKNOWN;
          disagreements.push(`${field}(evidence)`);
          continue;
        }
      }
      fields[field] = { state: "absent" };
      continue;
    }
    if (state === "unknown") {
      fields[field] = UNKNOWN;
      continue;
    }
    const values = votes.map((v) => (v as { state: "present"; value: unknown }).value);
    const merged =
      field === "data_sources" ? unionCaseInsensitive(values as string[][]) :
      field === "oracle_source" ? [...new Set(values.map(String))].join(" | ") :
      majorityElseFirst(values);
    fields[field] = { state: "present", value: merged };
  }

  return {
    input,
    raw: JSON.stringify(raws),
    failsafe: samples.every((s) => s.failsafe),
    disagreements,
  };
}

/**
 * Pull the first balanced JSON object out of a model response, tolerating
 * markdown fences or surrounding prose. If none is found, returns the raw
 * string (which JSON.parse will reject → fail-safe).
 */
function extractJsonBlock(raw: string): string {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return raw;
  return raw.slice(start, end + 1);
}
