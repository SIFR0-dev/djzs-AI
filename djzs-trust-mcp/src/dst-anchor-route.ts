/**
 * POST /dst/anchor: the handler, separated from index.ts so it can be tested
 * offline (index.ts cannot be imported from Node; see correction-route.ts for
 * the module-scope TDZ that makes it so). test/dst-anchor.test.mjs mounts THIS
 * handler and asserts the registration line in index.ts as text.
 *
 * KEY CUSTODY. IRYS_UPLOAD_KEY is a Worker secret and never leaves the Worker.
 * The operator proves intent with DJZS_DST_ANCHOR_KEY, a key of its own: the Q3
 * key does not open this route and this key does not open /q3/anchor, so DST
 * anchoring can be revoked or rotated without touching the preregistered study.
 * Same header name (X-DJZS-Anchor-Key) and the same constant-time compare.
 *
 * ORDER: configuration, then authorization, then shape, and only then anything
 * that signs or uploads. A route that signed first and checked later would spend
 * the funded key on an unauthorized caller before refusing them.
 */
import type { Context } from "hono"
import { keyMatches } from "./q3-anchor"
import { logFault, type Fault } from "./safe-error"
import { anchorDst, validateDstAnchorRequest, DST_ANCHOR_SCHEMA, type DstAnchorOptions } from "./dst-anchor"

/** The fields of index.ts's Env this route reads. Structurally compatible with it. */
export interface DstAnchorEnv {
  DJZS_DST_ANCHOR_KEY?: string
  IRYS_UPLOAD_KEY?: string
  IRYS_NODE_URL?: string
}

export const DST_ANCHOR_PATH = "/dst/anchor"

/**
 * Anchoring failures as fixed codes. All of them mean NOTHING WAS RECORDED. An
 * upload that landed but could not be proven rides along as irys_id_unverified,
 * and only if it has the shape of an Irys id, which cannot carry a URL or a key.
 *
 * THE SHAPE IS 43 OR 44 CHARACTERS. Irys mainnet ids are 44-character base58
 * (every id in tests/q3/anchors.json, and correction 001's anchor); a 43-only
 * pattern never matches one, so the id an operator needs for --adopt would be
 * silently dropped on exactly the failure it exists for.
 */
const IRYS_ID_IN_TEXT = "[A-Za-z0-9_-]{43,44}"
function anchorFault(e: unknown): { detail: Fault; irys_id_unverified?: string } {
  const m = e instanceof Error ? e.message : ""
  if (/gateway served different bytes/.test(m)) {
    const id = new RegExp(`different bytes for (${IRYS_ID_IN_TEXT}):`).exec(m)?.[1]
    return { detail: "anchor_gateway_mismatch", ...(id ? { irys_id_unverified: id } : {}) }
  }
  if (/gateway did not serve it/.test(m)) {
    const id = new RegExp(`uploaded as (${IRYS_ID_IN_TEXT}) but`).exec(m)?.[1]
    return { detail: "anchor_unretrievable", ...(id ? { irys_id_unverified: id } : {}) }
  }
  return { detail: "anchor_failed" }
}

export function makeDstAnchorHandler(defaultNodeUrl: string, opts?: DstAnchorOptions) {
  return async (c: Context<{ Bindings: DstAnchorEnv }>) => {
    const env = c.env
    if (!env.DJZS_DST_ANCHOR_KEY || !env.IRYS_UPLOAD_KEY) {
      return c.json({ error: "dst anchoring not configured" }, 503)
    }
    if (!keyMatches(c.req.header("X-DJZS-Anchor-Key"), env.DJZS_DST_ANCHOR_KEY)) {
      return c.json({ error: "unauthorized" }, 401)
    }
    let body: unknown
    try { body = await c.req.json() } catch { return c.json({ error: "invalid JSON" }, 400) }

    const v = validateDstAnchorRequest(body)
    if (!v.ok) return c.json({ error: v.error }, 400)
    try {
      const out = await anchorDst(v.req, env.IRYS_UPLOAD_KEY, env.IRYS_NODE_URL ?? defaultNodeUrl, opts)
      return c.json({ status: "anchored", dst_schema: DST_ANCHOR_SCHEMA, ...out })
    } catch (e) {
      // 502: the upload or the retrievability proof failed. No irys_id is
      // returned, deliberately: there is nothing here safe to record.
      logFault("dst.anchor", e)
      const { detail, irys_id_unverified } = anchorFault(e)
      return c.json({ status: "error", detail, ...(irys_id_unverified ? { irys_id_unverified } : {}) }, 502)
    }
  }
}
