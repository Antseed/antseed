import { createHash } from 'node:crypto'

/**
 * Compositional report_data schemes. A TDX quote has one 64-byte report_data; how a
 * provider commits this round's freshness (and any TEE-bound key or payload) into it varies by
 * hardware stack. The SDK verifies against a closed, version-pinned registry:
 *
 *   - antseed-rd-v1           the canonical, compositional scheme. The nonce is always bound;
 *                             optional fields (peerId, e2ePubkey, channelBinding) are included only when their
 *                             ingredient is present, in canonical tag order, each tagged and
 *                             length-prefixed. One rule covers every combination — the node
 *                             cap is the {peerId} case. A new field takes a new tag and version bump.
 *   - nonce-pubkey-sha256-v1  a foreign construction (e.g. Chutes) the SDK does not control:
 *                             report_data[0:32] = SHA-256(nonce_hex ‖ e2ePubkey_b64). The SDK
 *                             replicates its exact bytes only to verify a quote it minted.
 *   - antseed-rd-v2           the TEE + Wasm runtime's scheme (docs/protocol/spec/08-tee-wasm-attestation.md,
 *                             section 3.4). It also commits the quote's purpose and the enclave's keys and
 *                             configuration. The purpose decides which fields must be present or absent.
 *
 * The same build() runs on the prover (to mint report_data) and the buyer (to recompute and
 * compare). Determinism is the safety property, and because the nonce is always bound, a
 * mis-declared or downgraded field set can only fail, never falsely pass. This registry is
 * frozen per SDK version; the trust registry pins the SDK, so prover and verifier agree.
 */

export interface BindingIngredients {
  /** 40-hex EVM address — identity binding (the node cap's ingredient). */
  peerId?: string
  /** base64 TEE-generated public key — E2E or signing providers. */
  e2ePubkey?: string
  /** ACI workload keyset digest, "sha256:<64 hex>" — the ACI ingredient. */
  keysetDigest?: string
  /** 64-hex session hash of the buyer↔seller connection the attestation ran over (node cap). */
  channelBinding?: string
  /** antseed-rd-v2: 0x01 interactive session, 0x02 public discovery, 0x03 provisioning (before a signing key exists). */
  quotePurpose?: 0x01 | 0x02 | 0x03
  /** antseed-rd-v2: the enclave's X25519 public key, 64 lowercase hex. */
  enclaveEncPubKey?: string
  /** antseed-rd-v2: the algorithm of `enclaveSignPubKey`. */
  enclaveSignAlg?: 'secp256k1' | 'ed25519'
  /** antseed-rd-v2: the enclave's receipt signing key, lowercase hex (secp256k1: 33 bytes compressed, ed25519: 32 bytes). */
  enclaveSignPubKey?: string
  /** antseed-rd-v2: SHA-256 of the enclave's configuration document, 64 lowercase hex. */
  runtimeConfigHash?: string
  /** antseed-rd-v2: hash of a recent chain block, 64 lowercase hex. */
  chainAnchorHash?: string
  /** antseed-rd-v2: hash of the measured upstream TLS trust bundle, 64 lowercase hex. */
  tlsTrustBundleHash?: string
}

export interface ReportDataScheme {
  id: string
  /** Leading report_data bytes this scheme commits (the rest may be provider-defined). */
  compareLen: 32 | 64
  /** Build the report_data commitment (prover mints it; buyer recomputes it). */
  build(nonce: Uint8Array, ing: BindingIngredients): Uint8Array
  /** The nonce a downstream GPU (NRAS) verifier must bind to under this scheme. */
  gpuNonce(nonce: Uint8Array, ing: BindingIngredients): Uint8Array
}

const RD_DOMAIN = 'antseed-rd-v1'

/** Prefix a value with its 4-byte big-endian length, so concatenated values stay unambiguous. */
function lenPrefixed(b: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length, 0)
  return Buffer.concat([len, b])
}

/**
 * Frozen field table for antseed-rd-v1. `tag` is the canonical ordering key and a per-field
 * domain separator. To add a field, use a new tag and an SDK version bump; never reorder or
 * reuse a tag.
 */
const FIELDS: { tag: number; get: (i: BindingIngredients) => Buffer | null }[] = [
  { tag: 0x01, get: (i) => (i.peerId ? Buffer.from(i.peerId.toLowerCase(), 'hex') : null) },
  { tag: 0x02, get: (i) => (i.e2ePubkey ? Buffer.from(i.e2ePubkey, 'base64') : null) },
  { tag: 0x03, get: (i) => (i.channelBinding ? Buffer.from(i.channelBinding.toLowerCase(), 'hex') : null) },
]

export const antseedRdV1: ReportDataScheme = {
  id: RD_DOMAIN,
  compareLen: 64,
  build(nonce, ing) {
    // Unambiguous TLV: fixed domain tag, then every value length-prefixed (including the nonce)
    // in fixed ascending field order, so no two distinct inputs share a preimage.
    const h = createHash('sha512')
    h.update(Buffer.from(RD_DOMAIN, 'utf8'))
    h.update(lenPrefixed(Buffer.from(nonce)))
    for (const f of FIELDS) {
      const b = f.get(ing)
      if (!b) continue
      h.update(Buffer.from([f.tag]))
      h.update(lenPrefixed(b))
    }
    return new Uint8Array(h.digest())
  },
  gpuNonce(nonce) {
    return nonce // the GPU evidence binds the raw round nonce
  },
}

export const noncePubkeySha256V1: ReportDataScheme = {
  id: 'nonce-pubkey-sha256-v1',
  compareLen: 32,
  build(nonce, ing) {
    if (!ing.e2ePubkey) throw new Error(`${this.id} requires e2ePubkey`)
    const commit = createHash('sha256')
      .update(Buffer.from(nonce).toString('hex'), 'utf8') // nonce as its hex string (their choice)
      .update(ing.e2ePubkey, 'utf8') // pubkey as its base64 string (their choice)
      .digest()
    const rd = Buffer.alloc(64) // [0:32] = commitment, [32:64] provider-defined
    commit.copy(rd, 0)
    return new Uint8Array(rd)
  },
  gpuNonce(nonce, ing) {
    // The GPU evidence's NRAS eat_nonce is this derived value, SHA-256(nonce_hex ‖ pubkey_b64) —
    // the same commitment report_data[0:32] carries. (NRAS returns overall-att-result true only
    // for this value, not the raw nonce.)
    return this.build(nonce, ing).subarray(0, 32)
  },
}

export const aciKeysetV1: ReportDataScheme = {
  id: 'aci-keyset-v1',
  compareLen: 32,
  build(nonce, ing) {
    // ACI report_data (private-ai-gateway digest.ts): SHA-256 of a fixed statement over the
    // workload keyset digest and the nonce, which the TEE places zero-padded to 64 in the quote.
    const digest = ing.keysetDigest
    if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`${this.id} requires keysetDigest "sha256:<64 hex>"`)
    }
    if (nonce.length !== 32) throw new Error(`${this.id} requires a 32-byte nonce`)
    const statement = `{"keyset_digest":"${digest}","nonce":"${Buffer.from(nonce).toString('hex')}","purpose":"aci.report_data.v1"}`
    const rd = Buffer.alloc(64)
    createHash('sha256').update(statement, 'utf8').digest().copy(rd, 0)
    return new Uint8Array(rd)
  },
  gpuNonce(nonce) {
    return nonce // ACI treats GPU CC as supplemental; bind the raw round nonce
  },
}

const RD_V2_DOMAIN = 'antseed-rd-v2'

type RdV2Field = 'enclaveSignAlg' | 'enclaveSignPubKey' | 'runtimeConfigHash' | 'chainAnchorHash' | 'tlsTrustBundleHash'
type RdV2Presence = 'required' | 'optional' | 'forbidden'

/** Which fields each quote purpose carries. peerId and enclaveEncPubKey are always required. */
const RD_V2_RULES: ReadonlyMap<unknown, Readonly<Record<RdV2Field, RdV2Presence>>> = new Map([
  [0x01, { enclaveSignAlg: 'required', enclaveSignPubKey: 'required', runtimeConfigHash: 'required', chainAnchorHash: 'optional', tlsTrustBundleHash: 'forbidden' }],
  [0x02, { enclaveSignAlg: 'required', enclaveSignPubKey: 'required', runtimeConfigHash: 'required', chainAnchorHash: 'required', tlsTrustBundleHash: 'forbidden' }],
  [0x03, { enclaveSignAlg: 'forbidden', enclaveSignPubKey: 'forbidden', runtimeConfigHash: 'forbidden', chainAnchorHash: 'forbidden', tlsTrustBundleHash: 'required' }],
])

/** Signature algorithm id and public key length, as committed in tag 0x03. */
const RD_V2_SIGN_ALGS: ReadonlyMap<unknown, { id: number; keyBytes: number }> = new Map([
  ['secp256k1', { id: 0x01, keyBytes: 33 }],
  ['ed25519', { id: 0x02, keyBytes: 32 }],
])

/**
 * The bytes of a lowercase hex field of exactly `length` bytes. Ingredients can come from a seller's
 * evidence, and Buffer.from(hex) silently drops what it can't read, so anything else is refused.
 */
function rdV2Hex(field: keyof BindingIngredients, value: unknown, length: number): Buffer {
  if (typeof value !== 'string' || value.length !== length * 2 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error(`${RD_V2_DOMAIN} requires ${field} as ${length} bytes of lowercase hex`)
  }
  return Buffer.from(value, 'hex')
}

function rdV2Tlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), lenPrefixed(value)])
}

export const antseedRdV2: ReportDataScheme = {
  id: RD_V2_DOMAIN,
  compareLen: 64,
  build(nonce, ing) {
    const rules = RD_V2_RULES.get(ing.quotePurpose)
    if (!rules) throw new Error(`${RD_V2_DOMAIN} requires quotePurpose 1, 2 or 3`)
    if (nonce.length !== 32) throw new Error(`${RD_V2_DOMAIN} requires a 32-byte nonce`)
    for (const [field, presence] of Object.entries(rules) as [RdV2Field, RdV2Presence][]) {
      const present = ing[field] !== undefined
      if (present && presence === 'forbidden') throw new Error(`${RD_V2_DOMAIN} forbids ${field} for quotePurpose ${ing.quotePurpose}`)
      if (!present && presence === 'required') throw new Error(`${RD_V2_DOMAIN} requires ${field} for quotePurpose ${ing.quotePurpose}`)
    }

    // domain || u8(purpose) || u32be(32) || nonce || TLVs in ascending tag order
    const parts = [
      Buffer.from(RD_V2_DOMAIN, 'utf8'),
      Buffer.from([ing.quotePurpose!]),
      lenPrefixed(Buffer.from(nonce)),
      rdV2Tlv(0x01, rdV2Hex('peerId', ing.peerId, 20)),
      rdV2Tlv(0x02, rdV2Hex('enclaveEncPubKey', ing.enclaveEncPubKey, 32)),
    ]
    if (ing.enclaveSignAlg !== undefined) {
      const alg = RD_V2_SIGN_ALGS.get(ing.enclaveSignAlg)
      if (!alg) throw new Error(`${RD_V2_DOMAIN} requires enclaveSignAlg "secp256k1" or "ed25519"`)
      parts.push(rdV2Tlv(0x03, Buffer.concat([Buffer.from([alg.id]), rdV2Hex('enclaveSignPubKey', ing.enclaveSignPubKey, alg.keyBytes)])))
    }
    if (ing.runtimeConfigHash !== undefined) parts.push(rdV2Tlv(0x04, rdV2Hex('runtimeConfigHash', ing.runtimeConfigHash, 32)))
    if (ing.chainAnchorHash !== undefined) parts.push(rdV2Tlv(0x05, rdV2Hex('chainAnchorHash', ing.chainAnchorHash, 32)))
    if (ing.tlsTrustBundleHash !== undefined) parts.push(rdV2Tlv(0x06, rdV2Hex('tlsTrustBundleHash', ing.tlsTrustBundleHash, 32)))
    return new Uint8Array(createHash('sha512').update(Buffer.concat(parts)).digest())
  },
  gpuNonce(nonce) {
    return nonce // the GPU evidence binds the raw round nonce
  },
}

export const REPORT_DATA_SCHEMES: Record<string, ReportDataScheme> = {
  [antseedRdV1.id]: antseedRdV1,
  [noncePubkeySha256V1.id]: noncePubkeySha256V1,
  [aciKeysetV1.id]: aciKeysetV1,
  [antseedRdV2.id]: antseedRdV2,
}

export function getReportDataScheme(id: string): ReportDataScheme | undefined {
  return REPORT_DATA_SCHEMES[id]
}

/**
 * Verify a quote's report_data against a frozen scheme. It returns null on a match, else a reason.
 * It compares only the scheme's `compareLen` leading bytes (a provider may use the rest).
 */
export function verifyReportData(
  schemeId: string,
  reportData: Uint8Array,
  nonce: Uint8Array,
  ing: BindingIngredients,
): string | null {
  const scheme = getReportDataScheme(schemeId)
  if (!scheme) return `unknown report_data scheme "${schemeId}" (not in this SDK's frozen registry)`
  let want: Uint8Array
  try {
    want = scheme.build(nonce, ing)
  } catch (err) {
    return `report_data scheme "${schemeId}": ${err instanceof Error ? err.message : String(err)}`
  }
  const n = scheme.compareLen
  if (reportData.length < n || !Buffer.from(reportData.subarray(0, n)).equals(Buffer.from(want.subarray(0, n)))) {
    return `report_data does not match scheme "${schemeId}" for this nonce`
  }
  return null
}
