/**
 * Anchor DST documents (thesis receipts, claim freezes): operator shell.
 *
 * Run from djzs-trust-mcp/. The Worker signs and uploads with IRYS_UPLOAD_KEY,
 * which never leaves it. This script proves the Worker anchored exactly the
 * documents named, then records the anchor in the djzs.io checkout.
 *
 * HOW THE PROOF WORKS (as in anchor-correction.ts). Both sides call the SAME
 * buildDstAnchorPayload (src/dst-anchor.ts). The harness computes the payload
 * sha locally, POSTs the items to /dst/anchor, and writes NOTHING unless the sha
 * the Worker returns equals its own.
 *
 * EVERY DOCUMENT MUST ALREADY BE SEALED: its seal.sha256 must equal the digest
 * of its body as the file stands. A document whose seal does not match is
 * refused before anything is sent; anchoring it would commit a digest the
 * published file cannot reproduce.
 *
 * Modes (exactly one):
 *   --dry-run            Compute and print the payload, its sha, the root and the tags.
 *                        No key, no network, no writes.
 *   --via-worker         POST to the Worker, check the sha, then write the anchor into
 *                        <site>/public/anchors.json (the DST anchor register, served at
 *                        djzs.io/anchors.json) and into seal.anchor of each document. The
 *                        seal is outside every digest, so this changes no hash.
 *   --adopt <irys_id>    Recovery after anchor_unretrievable: the upload may have landed but
 *                        the Worker could not prove it in time. Writes back only if the
 *                        gateway now serves exactly the local payload AND the DJZS signer
 *                        signed it. Never re-upload instead: the same documents produce the
 *                        same signed item, so a second upload adds nothing.
 *   --inspect <irys_id>  READ-ONLY. What the gateway serves, who signed it, its tags and its
 *                        Irys timestamp. With --site, whether the published documents still
 *                        hash to what was anchored.
 *   --probe              POSTs an empty request with NO key and prints what the route says:
 *                        404 = not deployed, 503 = deployed without its key, 401 = deployed
 *                        and keyed. It can never anchor anything.
 *
 * Options:
 *   --site <path>        your djzs.io checkout; documents are read from <site>/public/<file>
 *   --expect-sha 0x...   refuse before any network call unless the local payload sha equals this
 *   --url <base>         Worker base URL, default https://mcp.djzs.ai
 *
 * The key is DJZS_DST_ANCHOR_KEY from the environment or from .dev.vars in this folder
 * (harness/dst-anchor-key.ts writes it there). It is never printed.
 *
 *   npx tsx harness/anchor-dst.ts --site /path/to/djzs.io receipts/T08.json --dry-run
 *   npx tsx harness/anchor-dst.ts --site /path/to/djzs.io receipts/T08.json --via-worker --expect-sha 0x...
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  buildDstAnchorPayload, dstDocumentDigest, validateDstAnchorRequest,
  DST_ANCHOR_SCHEMA, type DstAnchorItem,
} from "../src/dst-anchor"
import { DST_ANCHOR_PATH } from "../src/dst-anchor-route"
import { inspectIrysItem } from "../src/correction-anchor"
import { DJZS_IRYS_SIGNER } from "../src/corrections"

class Halt extends Error {}
/** Throws rather than exiting: one exit path, so a failure can never fall through to a write. */
function die(msg: string): never { throw new Halt(msg) }

const DEFAULT_URL = "https://mcp.djzs.ai"
const SITE_ORIGIN = "https://djzs.io"
const REGISTER_FILE = "anchors.json"
const REGISTER_URL = `${SITE_ORIGIN}/${REGISTER_FILE}`
/** 43 or 44 characters: Irys mainnet ids are 44-character base58 (see tests/q3/anchors.json). */
const IRYS_ID = /^[A-Za-z0-9_-]{43,44}$/
const VALUE_FLAGS = new Set(["--site", "--url", "--inspect", "--adopt", "--expect-sha"])

const REGISTER_ABOUT =
  "Anchors of DST documents on Irys. Each entry commits the seal digests of the documents it lists, " +
  "and their Merkle root, in one item signed by the key named in signer. Irys's own timestamp on the item " +
  "says when it existed. To check an entry: fetch gateway_url, confirm the bytes hash to payload_sha256, " +
  "confirm the item's signer, and confirm each document's body still hashes to its listed sha256."

interface RegisterEntry {
  irys_id: string
  gateway_url: string
  payload_sha256: string
  merkle_root: string
  schema: string
  items: DstAnchorItem[]
  recorded_at: string
}
interface Register {
  type: "dst-anchor-register"
  schema: "0.1"
  about: string
  signer: string
  anchors: RegisterEntry[]
}

interface Loaded {
  rel: string
  abs: string
  doc: Record<string, unknown>
  seal: Record<string, unknown>
  item: DstAnchorItem
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith("--")) return args[i + 1]
  const inline = args.find((a) => a.startsWith(`${name}=`))
  return inline ? inline.slice(name.length + 1) : undefined
}

/** DJZS_DST_ANCHOR_KEY from the environment, else from ./.dev.vars. Never printed. */
function anchorKey(): string | undefined {
  if (process.env.DJZS_DST_ANCHOR_KEY) return process.env.DJZS_DST_ANCHOR_KEY
  try {
    for (const line of readFileSync(".dev.vars", "utf8").split("\n")) {
      const m = line.match(/^\s*DJZS_DST_ANCHOR_KEY\s*=\s*"?([^"\n]+)"?\s*$/)
      if (m) return m[1].trim()
    }
  } catch { /* no .dev.vars: the caller reports the missing key */ }
  return undefined
}

function relOf(file: string): string {
  return file.replace(/^\.?\/+/, "").replace(/^public\//, "")
}

async function loadDocuments(site: string, files: string[]): Promise<Loaded[]> {
  const out: Loaded[] = []
  for (const f of files) {
    const rel = relOf(f)
    const abs = path.join(site, "public", rel)
    if (!existsSync(abs)) die(`${rel}: not found under ${path.join(site, "public")}`)
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(abs, "utf8")) } catch { die(`${rel}: not valid JSON`) }
    const d = await dstDocumentDigest(parsed)
    if (!d.ok) die(`${rel}: ${d.error}`)
    const doc = parsed as Record<string, unknown>
    const seal = doc.seal as Record<string, unknown>
    const sealed = typeof seal.sha256 === "string" ? "0x" + seal.sha256.toLowerCase().replace(/^0x/, "") : ""
    if (sealed !== d.digest) {
      die(`${rel}: seal.sha256 does not match the document body.\n  seal  ${sealed || "(empty)"}\n  body  ${d.digest}\n` +
          `Re-seal the document before anchoring it.`)
    }
    if (seal.anchor != null) {
      die(`${rel}: already anchored (seal.anchor is set). A re-issued document carries a new seal and gets a new anchor.`)
    }
    out.push({ rel, abs, doc, seal, item: { kind: d.kind, id: path.basename(rel, ".json"), url: `${SITE_ORIGIN}/${rel}`, sha256: d.digest } })
  }
  return out
}

function readRegister(site: string): { file: string; reg: Register } {
  const file = path.join(site, "public", REGISTER_FILE)
  if (!existsSync(file)) {
    return { file, reg: { type: "dst-anchor-register", schema: "0.1", about: REGISTER_ABOUT, signer: DJZS_IRYS_SIGNER, anchors: [] } }
  }
  const reg = JSON.parse(readFileSync(file, "utf8")) as Register
  if (reg.type !== "dst-anchor-register" || !Array.isArray(reg.anchors)) die(`${file} is not a DST anchor register`)
  return { file, reg }
}

/** Register first: it is the record. Then seal.anchor in each document, which changes no digest. */
function writeBack(
  loaded: Loaded[],
  anchored: { irys_id: string; gateway_url: string },
  local: { sha256: string; merkle_root: string },
  regFile: string,
  reg: Register,
): void {
  const items = loaded.map((l) => l.item).sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))
  reg.anchors.push({
    irys_id: anchored.irys_id,
    gateway_url: anchored.gateway_url,
    payload_sha256: local.sha256,
    merkle_root: local.merkle_root,
    schema: DST_ANCHOR_SCHEMA,
    items,
    recorded_at: new Date().toISOString(),
  })
  writeFileSync(regFile, JSON.stringify(reg, null, 2) + "\n")
  console.log(`\n  wrote          ${regFile}`)
  for (const l of loaded) {
    l.seal.anchor = { irys_id: anchored.irys_id, merkle_root: local.merkle_root, register: REGISTER_URL }
    writeFileSync(l.abs, JSON.stringify(l.doc, null, 2) + "\n")
    console.log(`  wrote          ${l.abs}  (seal.anchor only; the digest is unchanged)`)
  }
}

async function doProbe(base: string): Promise<void> {
  const url = `${base}${DST_ANCHOR_PATH}`
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  const meaning =
    res.status === 404 ? "NOT DEPLOYED: this Worker has no /dst/anchor route yet" :
    res.status === 503 ? "DEPLOYED, NO KEY: run npx tsx harness/dst-anchor-key.ts" :
    res.status === 401 ? "DEPLOYED AND KEYED: it refused a request without the key, as it should" :
    `UNEXPECTED: HTTP ${res.status}`
  console.log(`PROBE · POST ${url}  (no key, empty body)\n  HTTP ${res.status}  ${meaning}`)
  if (res.status !== 401 && res.status !== 503) process.exitCode = 1
}

async function doInspect(irysId: string, site: string | undefined): Promise<void> {
  if (!IRYS_ID.test(irysId)) die("--inspect takes an Irys id (43 or 44 characters)")
  const rep = await inspectIrysItem(irysId, DJZS_IRYS_SIGNER)
  console.log(`DST INSPECT · ${irysId}   (read-only, no key, nothing written)`)
  if (rep.served_sha256 === null) console.log(`  gateway        UNREACHABLE (${rep.gateway_error})`)
  else console.log(`  gateway        ${rep.served_bytes} bytes, sha256 ${rep.served_sha256}`)
  console.log(`  irys time      ${rep.indexed_at ?? "not indexed yet"}`)
  console.log(`  signer         ${rep.signer ?? "unknown"}`)
  console.log(`  VERDICT        ${rep.ours ? "OURS: signed by the DJZS key" : "NOT OURS: " + rep.detail}`)
  for (const [k, v] of Object.entries(rep.tags)) console.log(`    ${k.padEnd(16)} ${v}`)
  if (!site) return

  const { file, reg } = readRegister(site)
  const entry = reg.anchors.find((a) => a.irys_id === irysId)
  if (!entry) { console.log(`\n  not in the register at ${file}`); return }
  console.log(`\n  register       ${file}`)
  console.log(`  payload        ${rep.served_sha256 === entry.payload_sha256 ? "MATCH: the gateway serves the registered payload" : "DIFFERS from the registered payload_sha256"}`)
  for (const it of entry.items) {
    if (!it.url.startsWith(`${SITE_ORIGIN}/`)) { console.log(`  ${it.id.padEnd(14)} not on djzs.io; check it at ${it.url}`); continue }
    const abs = path.join(site, "public", it.url.slice(SITE_ORIGIN.length + 1))
    if (!existsSync(abs)) { console.log(`  ${it.id.padEnd(14)} MISSING from the checkout`); continue }
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(abs, "utf8")) } catch { console.log(`  ${it.id.padEnd(14)} not valid JSON`); continue }
    const d = await dstDocumentDigest(parsed)
    const same = d.ok && d.digest === it.sha256
    console.log(`  ${it.id.padEnd(14)} ${same ? "MATCH: the document is the one anchored" : "CHANGED since it was anchored"}`)
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const base = (flagValue(args, "--url") ?? DEFAULT_URL).replace(/\/$/, "")
  const site = flagValue(args, "--site")

  if (args.includes("--probe")) { await doProbe(base); return }
  const inspectId = flagValue(args, "--inspect")
  if (inspectId) { await doInspect(inspectId, site); return }

  const dryRun = args.includes("--dry-run")
  const viaWorker = args.includes("--via-worker")
  const adoptId = flagValue(args, "--adopt")
  const expectSha = flagValue(args, "--expect-sha")
  const files = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && VALUE_FLAGS.has(args[i - 1])))

  if ([dryRun, viaWorker, adoptId !== undefined].filter(Boolean).length !== 1) {
    die("pick one mode: --dry-run, --via-worker, --adopt <irys_id>, --inspect <irys_id> or --probe")
  }
  if (!site) die("--site <path to your djzs.io checkout> is required")
  if (files.length === 0) die("name at least one document, relative to <site>/public, e.g. receipts/T08.json")

  const loaded = await loadDocuments(site, files)
  // The same validation the route runs, so a request the route would refuse is refused here first.
  const v = validateDstAnchorRequest({ items: loaded.map((l) => l.item) })
  if (!v.ok) die(`the route would refuse this request: ${v.error}`)
  const local = await buildDstAnchorPayload(v.req)

  const { file: regFile, reg } = readRegister(site)
  const prior = reg.anchors.find((a) => a.payload_sha256 === local.sha256)
  if (prior) die(`these exact documents are already anchored as ${prior.irys_id}. Nothing to do.`)

  // GATE 0, the ticket: before the key, before any network call (CLAUDE.md section 14).
  if (expectSha && expectSha.toLowerCase() !== local.sha256) {
    die(`TICKET MISMATCH: these documents do not produce the sha you pinned.\n` +
        `  --expect-sha ${expectSha}\n  computed     ${local.sha256}\n` +
        `A document changed since the dry run. Nothing was sent.`)
  }

  const mode = dryRun ? "DRY RUN, nothing will be sent" : viaWorker ? "VIA WORKER" : `ADOPT ${adoptId}`
  console.log(`DST ANCHOR · ${loaded.length} document${loaded.length === 1 ? "" : "s"}  (${mode})`)
  for (const l of loaded) console.log(`  ${l.item.kind.padEnd(8)} ${l.item.id.padEnd(14)} ${l.item.sha256}  ${l.item.url}`)
  console.log(`  merkle root    ${local.merkle_root}`)
  console.log(`  payload bytes  ${Buffer.byteLength(local.body)}`)
  console.log(`  payload sha256 ${local.sha256}${expectSha ? "  (matches --expect-sha)" : ""}`)
  console.log(`  tags`)
  for (const t of local.tags) console.log(`    ${t.name.padEnd(16)} ${t.value}`)

  if (dryRun) {
    console.log(`\n--- payload as it would be anchored ---\n${local.body}`)
    console.log(`\nDRY RUN COMPLETE. Nothing sent, no file changed.`)
    console.log(`To anchor: the same command with --via-worker --expect-sha ${local.sha256}`)
    return
  }

  if (adoptId !== undefined) {
    if (!IRYS_ID.test(adoptId)) die("--adopt takes an Irys id (43 or 44 characters)")
    const rep = await inspectIrysItem(adoptId, DJZS_IRYS_SIGNER)
    if (rep.served_sha256 !== local.sha256) {
      die(`the gateway does not serve these documents' payload for ${adoptId}.\n` +
          `  local   ${local.sha256}\n  served  ${rep.served_sha256 ?? `nothing (${rep.gateway_error})`}\nNothing written.`)
    }
    if (!rep.ours) die(`${adoptId} serves the right bytes but is NOT signed by the DJZS key: ${rep.detail}. Nothing written.`)
    console.log(`  adopt          gateway serves the local payload; signed by the DJZS key`)
    writeBack(loaded, { irys_id: adoptId, gateway_url: `https://gateway.irys.xyz/${adoptId}` }, local, regFile, reg)
    console.log(`\nADOPTED. Commit the register and the documents in your djzs.io checkout, then deploy it.`)
    return
  }

  const key = anchorKey()
  if (!key) die("DJZS_DST_ANCHOR_KEY not found in the environment or .dev.vars. Create it: npx tsx harness/dst-anchor-key.ts")
  const url = `${base}${DST_ANCHOR_PATH}`
  console.log(`\n  POST           ${url}`)
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-DJZS-Anchor-Key": key },
    body: JSON.stringify(v.req),
  })
  const text = await res.text()
  let out: Record<string, unknown>
  try { out = JSON.parse(text) as Record<string, unknown> } catch { die(`the Worker returned non-JSON (HTTP ${res.status})`) }
  if (!res.ok) {
    const unverified = typeof out.irys_id_unverified === "string" ? out.irys_id_unverified : null
    die(`the Worker refused or failed (HTTP ${res.status}): ${String(out.detail ?? out.error ?? "no detail")}. Nothing written.` +
        (unverified
          ? `\nThe upload may have landed as ${unverified}. Do NOT re-run --via-worker. In a few minutes:\n` +
            `  npx tsx harness/anchor-dst.ts --site ${site} ${files.join(" ")} --adopt ${unverified}`
          : ""))
  }

  const irysId = out.irys_id
  console.log(`  worker status  ${String(out.status)}`)
  console.log(`  irys_id        ${String(irysId)}`)
  console.log(`  worker sha256  ${String(out.sha256)}`)
  if (typeof out.verify_attempts === "number") console.log(`  gateway reads  ${out.verify_attempts}`)

  // GATE 1, the point of the exercise: the Worker anchored the bytes these documents produce.
  if (out.sha256 !== local.sha256 || out.merkle_root !== local.merkle_root) {
    die(`SHA MISMATCH: the Worker anchored bytes these documents do not produce.\n` +
        `  local  ${local.sha256}  root ${local.merkle_root}\n  worker ${String(out.sha256)}  root ${String(out.merkle_root)}\n` +
        `NOTHING WRITTEN. Do not record ${String(irysId)}. Check that the deployed Worker carries this commit's dst-anchor.ts.`)
  }
  if (typeof irysId !== "string" || !IRYS_ID.test(irysId)) die(`the Worker returned no usable irys_id. Nothing written.`)
  console.log(`  sha match      OK: the Worker anchored these documents' bytes`)

  writeBack(loaded, { irys_id: irysId, gateway_url: String(out.gateway_url) }, local, regFile, reg)
  console.log(`\nANCHORED. In your djzs.io checkout: check the seals, commit, push, deploy.`)
  console.log(`Read-only check any time: npx tsx harness/anchor-dst.ts --inspect ${irysId} --site ${site}`)
}

main().catch((e) => {
  console.error(`\nHALT: ${e instanceof Error ? e.message : String(e)}\n`)
  process.exit(1)
})
