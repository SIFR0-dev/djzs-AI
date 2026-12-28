/**
 * How big a request the gate will read.
 *
 * Anyone can call /mcp for free, so what one request can cost has to be bounded. Cloudflare gives a server
 * 128 MB, shared by every call it is holding, and the free lookups go to Irys and Base, which the paid audits
 * depend on.
 *
 * Three limits, because each one covers what the others cannot see:
 *
 *   MAX_REQUEST_BYTES        every route, before the body is parsed. The MCP library caps bodies only in its
 *                            own transports; the gate uses @hono/mcp, which has no cap (checked to 0.4.3).
 *   MAX_BATCH_MESSAGES       /mcp accepts a JSON-RPC array and runs every message in it. A small body can
 *                            hold thousands.
 *   MAX_TOOL_INPUT_ELEMENTS  list items plus object keys in one tool call, counted before validation. The
 *                            library has this since 1.32.0 and leaves it OFF unless it is set, so updating
 *                            the package is not enough (GHSA-46jr-4wx8-v453).
 *
 * Nothing here changes what a request costs or how it is judged: the unpaid 402 still does not depend on
 * the body, and a body within the limit reaches its route unchanged.
 */
import type { Context } from "hono"
import { bodyLimit } from "hono/body-limit"

/** 256 KiB, about 40,000 words. The longest thesis on file is 1,303 bytes; the free check stops at 4,096. */
export const MAX_REQUEST_BYTES = 256 * 1024
/** The library's own transports allow 100. The MCP specification dropped batches in 2025-06-18. */
export const MAX_BATCH_MESSAGES = 20
/** The largest input a tool defines has 14 fields (verify_perp_trade with a full bracket). The rest is room to grow. */
export const MAX_TOOL_INPUT_ELEMENTS = 200

const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0" as const, error: { code, message }, id: null })

/**
 * Refuses a body over MAX_REQUEST_BYTES with a 413. A declared Content-Length is enough to refuse without
 * reading anything; a body sent without one is counted as it arrives and dropped at the limit.
 */
export const requestSizeLimit = bodyLimit({
  maxSize: MAX_REQUEST_BYTES,
  onError: (c: Context) =>
    c.req.path === "/mcp"
      ? c.json(rpcError(-32000, `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BYTES} bytes`), 413)
      : c.json({ error: "request_too_large", max_bytes: MAX_REQUEST_BYTES }, 413),
})

/**
 * The refusal for a JSON-RPC batch over MAX_BATCH_MESSAGES, or null to carry on. A body that is not JSON is
 * the transport's to answer. Hono keeps the text it read, so the transport reads the same body again.
 */
export async function refuseLongBatch(c: Context): Promise<Response | null> {
  if (c.req.method !== "POST") return null
  const body: unknown = await c.req.json().catch(() => null)
  if (!Array.isArray(body) || body.length <= MAX_BATCH_MESSAGES) return null
  return c.json(rpcError(-32600, `Invalid Request: Batch must not exceed ${MAX_BATCH_MESSAGES} messages`), 400)
}
