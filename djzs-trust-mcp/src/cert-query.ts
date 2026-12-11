/**
 * The Irys query behind query_pol_certificates: certificates are read BY SIGNER.
 *
 * WHY. The tool used to scan the index by time, by default over the last 14 days. The newest
 * certificate is from 2026-08-18, so that default had returned nothing since 2026-09-01: a caller
 * asking for DJZS's certificates was told there were none (probed live on 2026-12-11: 0 returned).
 * A query on the tags alone was also unpredictable. On 2026-12-11 the Irys mainnet index took 3 to
 * 8 s for 14-day windows, timed out on one of them and on a 30-day window, and later the same day
 * answered windows from 45 days to 8 months in about 0.1 s. Filtered on the signing addresses, every
 * query that day answered in 0.1 to 0.4 s, with or without a window.
 *
 * The signer filter is also the provenance check that the tags cannot give. Tags are strings anyone
 * can write (docs/disclosures.md, Correction Record 001): an item wearing the DJZS tag names proves
 * nothing about who wrote it. The signature does. The filter is applied twice, by the index (owners)
 * and again here on each returned item (isDjzsSigner), so a certificate is listed only if a DJZS key
 * signed it, whatever the index does.
 */
import { DJZS_IRYS_SIGNER } from "./corrections"

/**
 * DJZS's owner wallet: agent.json ownerAddress, the trust contract's owner (CLAUDE.md §14). It signed
 * the April 2026 certificates (91 items, 2026-04-03 to 2026-04-18), before the Worker held its own key.
 */
export const DJZS_OWNER_ADDRESS = "0xc2ecfe214071c2b77f90111f222e4a4d25ac3a98"

/**
 * Every address whose uploads count as DJZS certificates, lowercase. On 2026-12-11 the index held 110
 * items carrying the DJZS certificate tags: 16 signed by DJZS_IRYS_SIGNER (2026-07-14 to 2026-08-18),
 * 91 by DJZS_OWNER_ADDRESS, and 3 (2026-05-13) by 0x3e79e0374383ea64bc16c9b0568c6b13ef084afb, an
 * address no DJZS record names. That one is left out until the operator records it as a DJZS key.
 *
 * Before rotating IRYS_UPLOAD_KEY, add the new key's address here and keep the old one, or the
 * certificates the new key anchors will not be listed.
 */
export const DJZS_CERT_SIGNERS: readonly string[] = Object.freeze([DJZS_IRYS_SIGNER, DJZS_OWNER_ADDRESS])

const SIGNER_SET = new Set(DJZS_CERT_SIGNERS)

/** True only for one of DJZS_CERT_SIGNERS, in any letter case. */
export function isDjzsSigner(address: unknown): boolean {
  return typeof address === "string" && SIGNER_SET.has(address.toLowerCase())
}

export interface TagFilter { name: string; values: string[] }

/**
 * The GraphQL request for one page of certificates, newest first. The time bound is sent only when
 * the caller gives one: without it the index plans the query on the signer and answers fast. Every
 * value spliced into the query text is a repo constant or an integer, never caller text; the caller's
 * tag values travel as variables.
 */
export function certificatesQuery(
  tags: TagFilter[],
  first: number,
  bounds?: { fromMs: number; toMs: number },
): { query: string; variables: { tags: TagFilter[]; first: number } } {
  const owners = JSON.stringify(DJZS_CERT_SIGNERS)
  const window = bounds ? `, timestamp: {from: ${Math.trunc(bounds.fromMs)}, to: ${Math.trunc(bounds.toMs)}}` : ""
  return {
    query: `query DJZSCerts($tags: [TagFilter!]!, $first: Int!) {
        transactions(owners: ${owners}, tags: $tags${window}, first: $first, order: DESC) {
          edges { node { id address tags { name value } timestamp } }
        }
      }`,
    variables: { tags, first: Math.trunc(first) },
  }
}
