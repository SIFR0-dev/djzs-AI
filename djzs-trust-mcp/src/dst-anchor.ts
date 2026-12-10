/**
 * DST anchor: ONE implementation, used by the Worker route (POST /dst/anchor,
 * src/dst-anchor-route.ts) and by the operator harness (harness/anchor-dst.ts).
 *
 * WHAT IT ANCHORS. DST documents published on djzs.io: thesis receipts now,
 * dated-claim freezes next. A DST document is JSON holding exactly one body
 * object ("receipt" or "freeze") and a "seal". The seal carries the SHA-256 of
 * the body in RFC 8785 canonical JSON. The seal itself is outside that digest,
 * so writing seal.anchor after an anchor never changes what was anchored. The
 * anchor commits the documents' digests, the URLs they are published at and
 * the Merkle root of the digests, in one Irys item.
 *
 * SEPARATE FROM Q3 ON PURPOSE. /q3/anchor feeds a preregistered study's anchor
 * register and tags every upload application-id DJZS-Q3; a DST item sent
 * through it would sit inside that study's public record. This route has its
 * own key (DJZS_DST_ANCHOR_KEY), its own tags (Protocol DST, application-id
 * DJZS-DST) and its own register (djzs.io/anchors.json). It shares machinery
 * only: the funded IRYS_UPLOAD_KEY inside the Worker, the Merkle rule of
 * q3-anchor.ts, the canonical JSON of correction-anchor.ts. None of those files
 * is edited by this module; they are imported.
 *
 * NOT A PoL CERTIFICATE. Tagged Protocol DST, never ProofOfLogic, and never
 * application-id DJZS-Oracle, so query_pol_certificates cannot count it.
 *
 * NO TIMESTAMP IN THE PAYLOAD. The payload is fully determined by the items, so
 * the harness can compute the exact bytes the Worker must anchor and refuse
 * anything else (the corrections design). When the item existed is Irys's to
 * state, through its index timestamp, not ours to claim inside bytes we sign.
 * A consequence worth knowing: the same items produce the same signed item and
 * the same Irys id, so a retry after an unproven upload is a no-op at best and
 * an Irys 201 at worst. The harness recovers with --adopt, never a re-upload.
 *
 * KNOWN DUPLICATION, deliberate: the gateway retrievability proof below has the
 * same shape as anchorCorrection's. Folding both into one helper means editing
 * the proven corrections path, so it is its own change with its own re-test,
 * the posture CLAUDE.md section 14 takes for anchorAndScore. The error message
 * wording is kept identical on purpose: the route classifies faults by it.
 *
 * RUNTIME DUALITY: WebCrypto only, so this bundles into the Worker and runs in Node.
 */
import { EthereumSigner, createData } from "@irys/bundles/web"
import { buildIrysUploadFn, POL_GATEWAY_BASE, POL_UPLOAD_TOKEN, type UploadFn } from "./pol-certificate"
import { merkleRoot } from "./q3-anchor"
import { canonical, sha256Hex } from "./correction-anchor"

export const DST_ANCHOR_SCHEMA = "DJZS-DST-Anchor-1" as const

/** The body keys a DST document may carry. Exactly one per document. */
export const DST_DOCUMENT_KINDS = ["receipt", "freeze"] as const
export type DstDocumentKind = (typeof DST_DOCUMENT_KINDS)[number]

export const DST_MAX_ITEMS = 200

/** Where DST documents are published. A URL anywhere else is not a DST document. */
export const DST_URL = /^https:\/\/(djzs\.io|deterministic-simulation\.com)\/[A-Za-z0-9._~/-]{1,200}$/

/** Written into every anchored payload, so the item explains itself to a reader who has only Irys. */
export const DST_DIGEST_RULE =
  "Each item's sha256 is the SHA-256 of the RFC 8785 canonical JSON of that document's body " +
  "(its receipt or freeze object, without the seal). merkle_root: digests sorted ascending, " +
  "sha256(left||right) per level, last digest repeated on an odd level."

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const HEX32 = /^0x[0-9a-f]{64}$/

export interface DstAnchorItem {
  kind: DstDocumentKind
  /** Short name, normally the file stem: "T08", "T22-freeze-1". */
  id: string
  /** Where the document is published. */
  url: string
  /** 0x + 64 hex: the digest in the document's seal. */
  sha256: string
}

export interface DstAnchorRequest {
  items: DstAnchorItem[]
}

/**
 * Shape check. Error strings are fixed: nothing the caller sent is echoed back
 * (ruled 2026-10-20, error fields are codes, not echoes). Only known fields are
 * copied, so extra keys in a request can never reach the anchored bytes.
 */
export function validateDstAnchorRequest(
  b: unknown,
): { ok: true; req: DstAnchorRequest } | { ok: false; error: string } {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, error: "body must be an object" }
  const items = (b as Record<string, unknown>).items
  if (!Array.isArray(items) || items.length === 0 || items.length > DST_MAX_ITEMS) {
    return { ok: false, error: `items: 1..${DST_MAX_ITEMS} entries` }
  }
  const out: DstAnchorItem[] = []
  const urls = new Set<string>()
  for (const it of items) {
    if (!it || typeof it !== "object" || Array.isArray(it)) return { ok: false, error: "each item must be an object" }
    const r = it as Record<string, unknown>
    if (typeof r.kind !== "string" || !(DST_DOCUMENT_KINDS as readonly string[]).includes(r.kind)) {
      return { ok: false, error: "item.kind must be receipt or freeze" }
    }
    if (typeof r.id !== "string" || !ID.test(r.id)) {
      return { ok: false, error: "item.id must be 1-64 letters, digits, dots, dashes or underscores" }
    }
    if (typeof r.url !== "string" || !DST_URL.test(r.url)) {
      return { ok: false, error: "item.url must be an https URL on djzs.io or deterministic-simulation.com" }
    }
    if (typeof r.sha256 !== "string" || !HEX32.test(r.sha256.toLowerCase())) {
      return { ok: false, error: "item.sha256 must be 0x followed by 64 hex characters" }
    }
    if (urls.has(r.url)) return { ok: false, error: "item urls must be unique" }
    urls.add(r.url)
    out.push({ kind: r.kind as DstDocumentKind, id: r.id, url: r.url, sha256: r.sha256.toLowerCase() })
  }
  return { ok: true, req: { items: out } }
}

export interface DstTag { name: string; value: string }
export interface DstAnchorPayload {
  payload: Record<string, unknown>
  /** The exact bytes that get signed and uploaded. */
  body: string
  /** sha256 of body, 0x-prefixed. */
  sha256: string
  merkle_root: string
  tags: DstTag[]
}

/**
 * THE single derivation. The Worker route and the harness both call exactly
 * this, so the harness's sha check is an end-to-end comparison of bytes and not
 * two derivations that happen to agree. Item order in the request does not
 * matter: items are sorted by URL, which validation made unique.
 */
export async function buildDstAnchorPayload(req: DstAnchorRequest): Promise<DstAnchorPayload> {
  const items = req.items
    .map((i) => ({ kind: i.kind, id: i.id, url: i.url, sha256: i.sha256.toLowerCase() }))
    .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))
  const merkle_root = await merkleRoot(items.map((i) => i.sha256))
  const payload: Record<string, unknown> = {
    schema: DST_ANCHOR_SCHEMA,
    digest_rule: DST_DIGEST_RULE,
    item_count: items.length,
    items,
    merkle_root,
  }
  const body = canonical(payload)
  const sha256 = await sha256Hex(body)
  const tags: DstTag[] = [
    // NOT ProofOfLogic and NOT DJZS-Oracle: a DST anchor is not a certificate,
    // and query_pol_certificates filters on exactly those two tags.
    { name: "Protocol", value: "DST" },
    // NOT DJZS-Q3: this item must never appear in the preregistered study's record.
    { name: "application-id", value: "DJZS-DST" },
    { name: "dst-schema", value: DST_ANCHOR_SCHEMA },
    { name: "dst-root", value: merkle_root },
    { name: "dst-items", value: String(items.length) },
    { name: "payload-sha256", value: sha256 },
    { name: "Content-Type", value: "application/json" },
  ]
  return { payload, body, sha256, merkle_root, tags }
}

/**
 * The digest a DST document's seal must carry, 0x-prefixed. Used by the harness
 * to refuse any document whose published seal does not match its body, before
 * anything is sent. The Worker never computes this: it anchors digests it is
 * given, and the harness is where the published files are read.
 */
export async function dstDocumentDigest(
  doc: unknown,
): Promise<{ ok: true; kind: DstDocumentKind; digest: string } | { ok: false; error: string }> {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, error: "document must be a JSON object" }
  const d = doc as Record<string, unknown>
  const kinds = DST_DOCUMENT_KINDS.filter((k) => k in d)
  if (kinds.length !== 1) return { ok: false, error: "document must hold exactly one of: receipt, freeze" }
  const kind = kinds[0]
  const body = d[kind]
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: `${kind} must be an object` }
  const seal = d.seal
  if (!seal || typeof seal !== "object" || Array.isArray(seal)) return { ok: false, error: "document has no seal object" }
  return { ok: true, kind, digest: await sha256Hex(canonical(body)) }
}

export interface DstAnchorOptions {
  /** Injectable for tests; defaults to the real Irys POST. */
  uploadFn?: UploadFn
  /** Injectable for tests; defaults to global fetch. */
  fetchFn?: typeof fetch
  /** Gateway propagation retries. Kept small: this runs inside a request. */
  verifyAttempts?: number
  verifyDelayMs?: number
}

export interface AnchoredDst {
  irys_id: string
  gateway_url: string
  /** sha256 of the anchored bytes; the harness refuses to record anything unless it equals its own. */
  sha256: string
  merkle_root: string
  item_count: number
  /** How many gateway reads it took. Surfaced so a slow propagation is visible, not hidden. */
  verify_attempts: number
}

/**
 * Sign, upload, then PROVE RETRIEVABILITY BEFORE RETURNING SUCCESS. An anchor
 * nobody re-read is permanence asserted on the strength of a POST response.
 * Failing here leaves every file untouched, which is recoverable; recording an
 * id the gateway does not serve is not.
 */
export async function anchorDst(
  req: DstAnchorRequest,
  privateKeyHex: string,
  nodeUrl: string,
  opts: DstAnchorOptions = {},
): Promise<AnchoredDst> {
  const { body, sha256, merkle_root, tags } = await buildDstAnchorPayload(req)
  const key = privateKeyHex.startsWith("0x") ? privateKeyHex.slice(2) : privateKeyHex
  const signer = new EthereumSigner(key)
  const item = createData(body, signer, { tags })
  await item.sign(signer)

  const upload = opts.uploadFn ?? buildIrysUploadFn(nodeUrl, POL_UPLOAD_TOKEN)
  const { id } = await upload(item.getRaw())
  const gateway_url = `${POL_GATEWAY_BASE}/${id}`

  const doFetch = opts.fetchFn ?? fetch
  const attempts = opts.verifyAttempts ?? 4
  const delay = opts.verifyDelayMs ?? 1500
  let served: string | null = null
  let used = 0
  for (let i = 1; i <= attempts; i++) {
    used = i
    try {
      const r = await doFetch(gateway_url)
      if (r.ok) { served = await r.text(); break }
    } catch {
      // network hiccup during propagation; retried below
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, delay))
  }
  if (served === null) {
    throw new Error(
      `uploaded as ${id} but the gateway did not serve it in ${attempts} attempts. ` +
      `NOTHING RECORDED. Re-check ${gateway_url}; if it serves sha256 ${sha256}, the upload landed.`,
    )
  }
  const servedSha = await sha256Hex(served)
  if (servedSha !== sha256) {
    throw new Error(`gateway served different bytes for ${id}: expected ${sha256}, got ${servedSha}. NOTHING RECORDED.`)
  }
  return { irys_id: id, gateway_url, sha256, merkle_root, item_count: req.items.length, verify_attempts: used }
}
