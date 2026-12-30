import { describe, it, expect } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import {
  antseedRdV1,
  noncePubkeySha256V1,
  aciKeysetV1,
  chutesWorkloadV1,
  getReportDataScheme,
  verifyReportData,
  type BindingIngredients,
} from './report-data.js'
import { OTHER_RESPONDER_CERT, chutesInstance, signBody } from './chutes-evidence.fixture.js'

const NONCE = randomBytes(32)
const PEER = 'ab'.repeat(20)
const PUBKEY = Buffer.from(randomBytes(32)).toString('base64')
const KEYSET_DIGEST = `sha256:${createHash('sha256').update('keyset').digest('hex')}`
const aciStatement = (digest: string, nonce: Uint8Array) =>
  `{"keyset_digest":"${digest}","nonce":"${Buffer.from(nonce).toString('hex')}","purpose":"aci.report_data.v1"}`

describe('antseed-rd-v1 (compositional)', () => {
  it('is 64 bytes, deterministic, and always binds the nonce', () => {
    const a = antseedRdV1.build(NONCE, { peerId: PEER })
    expect(a.length).toBe(64)
    expect(Buffer.from(antseedRdV1.build(NONCE, { peerId: PEER })).equals(a)).toBe(true)
    expect(Buffer.from(antseedRdV1.build(randomBytes(32), { peerId: PEER })).equals(a)).toBe(false)
  })

  it('toggles fields by ingredient presence — more fields changes the commitment', () => {
    const base = antseedRdV1.build(NONCE, { peerId: PEER })
    const withKey = antseedRdV1.build(NONCE, { peerId: PEER, e2ePubkey: PUBKEY })
    expect(Buffer.from(withKey).equals(base)).toBe(false)
  })

  it('is canonical regardless of ingredient object key order', () => {
    const x = antseedRdV1.build(NONCE, { peerId: PEER, e2ePubkey: PUBKEY })
    const y = antseedRdV1.build(NONCE, { e2ePubkey: PUBKEY, peerId: PEER })
    expect(Buffer.from(x).equals(y)).toBe(true)
  })

  it('the node cap is the {peerId} instance', () => {
    const rd = antseedRdV1.build(NONCE, { peerId: PEER })
    // domain ‖ len(nonce)‖nonce ‖ tag(0x01) ‖ len(20)‖20-byte-address
    const lp = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length, 0); return Buffer.concat([l, b]) }
    const expected = createHash('sha512')
      .update(Buffer.from('antseed-rd-v1', 'utf8'))
      .update(lp(Buffer.from(NONCE)))
      .update(Buffer.from([0x01]))
      .update(lp(Buffer.from(PEER, 'hex')))
      .digest()
    expect(Buffer.from(rd).equals(expected)).toBe(true)
  })

  it('the GPU nonce is the raw round nonce', () => {
    expect(Buffer.from(antseedRdV1.gpuNonce(NONCE, { peerId: PEER })).equals(NONCE)).toBe(true)
  })
})

describe('nonce-pubkey-sha256-v1 (foreign / Chutes)', () => {
  it('is SHA-256(nonce_hex ‖ pubkey_b64) in report_data[0:32]', () => {
    const rd = noncePubkeySha256V1.build(NONCE, { e2ePubkey: PUBKEY })
    expect(rd.length).toBe(64)
    const commit = createHash('sha256')
      .update(Buffer.from(NONCE).toString('hex'), 'utf8')
      .update(PUBKEY, 'utf8')
      .digest()
    expect(Buffer.from(rd.subarray(0, 32)).equals(commit)).toBe(true)
    expect(Buffer.from(rd.subarray(32)).equals(Buffer.alloc(32))).toBe(true) // [32:64] unused
  })

  it('requires e2ePubkey', () => {
    expect(() => noncePubkeySha256V1.build(NONCE, { peerId: PEER })).toThrow(/requires e2ePubkey/)
  })

  it('derives the GPU nonce from the [0:32] commitment', () => {
    const g = noncePubkeySha256V1.gpuNonce(NONCE, { e2ePubkey: PUBKEY })
    expect(Buffer.from(g).equals(noncePubkeySha256V1.build(NONCE, { e2ePubkey: PUBKEY }).subarray(0, 32))).toBe(true)
  })
})

describe('aci-keyset-v1 (foreign / RedPill ACI)', () => {
  it('is SHA-256(statement) in report_data[0:32], zero-padded to 64', () => {
    const rd = aciKeysetV1.build(NONCE, { keysetDigest: KEYSET_DIGEST })
    expect(rd.length).toBe(64)
    const commit = createHash('sha256').update(aciStatement(KEYSET_DIGEST, NONCE), 'utf8').digest()
    expect(Buffer.from(rd.subarray(0, 32)).equals(commit)).toBe(true)
    expect(Buffer.from(rd.subarray(32)).equals(Buffer.alloc(32))).toBe(true)
  })

  it('requires a "sha256:<64 hex>" keysetDigest', () => {
    expect(() => aciKeysetV1.build(NONCE, { peerId: PEER })).toThrow(/requires keysetDigest/)
    expect(() => aciKeysetV1.build(NONCE, { keysetDigest: 'ab' })).toThrow(/sha256:/)
  })

  it('the GPU nonce is the raw round nonce', () => {
    expect(Buffer.from(aciKeysetV1.gpuNonce(NONCE, { keysetDigest: KEYSET_DIGEST })).equals(NONCE)).toBe(true)
  })
})

describe('chutes-workload-v1 (Chutes from VM image 1.6.0)', () => {
  const instance = chutesInstance('1.6.2', NONCE)
  const { raw, workload, reportData, quote, e2ePubkey, n } = instance
  const ing: BindingIngredients = {
    e2ePubkey, chuteId: workload.chute_id, configId: workload.config_id, imageDigest: workload.image_digest,
    gpuEvidenceRaw: raw.gpu_evidence_raw as string, nvswitchEvidenceRaw: raw.nvswitch_evidence_raw as string,
    responderCertDerB64: raw.certificate as string, responderSigB64: raw.signature as string, responderAttestedBodyB64: raw.attested_body as string,
  }
  const verify = (over: object = {}, nonce: Uint8Array = NONCE, quoteBytes: Uint8Array | undefined = quote, rd = reportData) =>
    verifyReportData('chutes-workload-v1', rd, nonce, { ...ing, ...over }, quoteBytes)

  it('matches a genuine quote whose evidence its attestation service signed', () => {
    expect(verify()).toBeNull()
    expect(Buffer.from(chutesWorkloadV1.build(NONCE, ing)).equals(reportData)).toBe(true)
  })

  it('compares all 64 bytes', () => {
    for (const i of [0, 31, 32, 63]) {
      const rd = Uint8Array.from(reportData)
      rd[i]! ^= 1
      expect(verify({}, NONCE, quote, rd)).toMatch(/does not match scheme/)
    }
    expect(verify({}, NONCE, quote, reportData.subarray(0, 32))).toMatch(/does not match scheme/)
  })

  it('needs every ingredient, as text', () => {
    const inSignedBody = ['gpuEvidenceRaw', 'nvswitchEvidenceRaw']
    for (const name of Object.keys(ing)) {
      for (const value of [...(inSignedBody.includes(name) ? [] : [undefined]), '', 7]) expect(verify({ [name]: value }), name).toMatch(new RegExp(`chutes-workload-v1 requires ${name}`))
    }
    expect(verifyReportData('chutes-workload-v1', reportData, NONCE, undefined as unknown as BindingIngredients, quote)).toMatch(/chutes-workload-v1/)
  })

  it('takes the GPU and NVSwitch evidence from the signed body when they are not sent beside it', () => {
    const { gpuEvidenceRaw: _gpu, nvswitchEvidenceRaw: _nvswitch, ...slim } = ing
    expect(Buffer.from(chutesWorkloadV1.build(NONCE, slim)).equals(reportData)).toBe(true)
    for (const over of [{ gpuEvidenceRaw: undefined }, { nvswitchEvidenceRaw: undefined }, { gpuEvidenceRaw: undefined, nvswitchEvidenceRaw: undefined }]) expect(verify(over)).toBeNull()
    // One that is sent is still compared, not replaced.
    expect(verify({ gpuEvidenceRaw: undefined, nvswitchEvidenceRaw: '[]' })).toMatch(/does not match scheme/)

    // The quote decides, not the body: one with other evidence fails even with a valid signature.
    const other = signBody({ ...instance.body, evidence: { ...instance.body.evidence, gpu_evidence: '[{"arch":"HOPPER","evidence":"b3RoZXI=","certificate":"b3RoZXI="}]' } })
    const without = { gpuEvidenceRaw: undefined, nvswitchEvidenceRaw: undefined }
    expect(verify({ ...without, responderSigB64: other.signature, responderAttestedBodyB64: other.attested_body })).toMatch(/does not match scheme/)
    const { nvswitch_evidence: _missing, ...evidence } = instance.body.evidence
    const partial = signBody({ ...instance.body, evidence })
    expect(verify({ ...without, responderSigB64: partial.signature, responderAttestedBodyB64: partial.attested_body })).toMatch(/requires nvswitchEvidenceRaw/)
    expect(verify({ ...without, responderAttestedBodyB64: 'not base64' })).toMatch(/not standard base64/)
  })

  it('fails on another round, key, workload, evidence or certificate', () => {
    expect(verify({}, randomBytes(32))).toMatch(/does not match scheme/)
    expect(verify({ e2ePubkey: randomBytes(1184).toString('base64') })).toMatch(/does not match scheme/)
    expect(verify({ e2ePubkey: PUBKEY })).toMatch(/ML-KEM-768/)
    for (const over of [
      { chuteId: 'x' }, { configId: 'x' }, { imageDigest: `sha256:${'cd'.repeat(32)}` }, { gpuEvidenceRaw: '[]' }, { nvswitchEvidenceRaw: '[]' },
      { responderCertDerB64: OTHER_RESPONDER_CERT },
    ]) expect(verify(over)).toMatch(/does not match scheme/)
  })

  it('checks the signed body once report_data matches', () => {
    expect(verify({ responderSigB64: 'AAAA' })).toMatch(/signature does not verify/)
    const stale = signBody({ ...instance.body, nonce: '00'.repeat(32) })
    expect(verify({ responderSigB64: stale.signature, responderAttestedBodyB64: stale.attested_body })).toMatch(/does not name this nonce/)
    expect(verify({}, NONCE, randomBytes(80))).toMatch(/another quote/)
    expect(verifyReportData('chutes-workload-v1', reportData, NONCE, ing)).toMatch(/requires the quote/)
  })

  it('cannot be read as the older scheme, nor an older quote as this one', () => {
    expect(verifyReportData('nonce-pubkey-sha256-v1', reportData, NONCE, { e2ePubkey }, quote)).toMatch(/does not match scheme/)
    const legacy = chutesInstance('1.5.0', NONCE)
    expect(verifyReportData('nonce-pubkey-sha256-v1', legacy.reportData, NONCE, { e2ePubkey: legacy.e2ePubkey }, legacy.quote)).toBeNull()
    expect(verify({ e2ePubkey: legacy.e2ePubkey }, NONCE, legacy.quote, legacy.reportData)).toMatch(/does not match scheme/)
  })

  it('gives the GPUs the key binding as their nonce, not report_data[0:32]', () => {
    expect(Buffer.from(chutesWorkloadV1.gpuNonce(NONCE, ing)).equals(n)).toBe(true)
    expect(Buffer.from(reportData.subarray(0, 32)).equals(n)).toBe(false)
  })
})

describe('verifyReportData', () => {
  const rd = (scheme: { build: (n: Uint8Array, i: BindingIngredients) => Uint8Array }, i: BindingIngredients) =>
    scheme.build(NONCE, i)

  it('matches when the quote committed the same scheme + ingredients + nonce', () => {
    expect(verifyReportData('antseed-rd-v1', rd(antseedRdV1, { peerId: PEER }), NONCE, { peerId: PEER })).toBeNull()
    expect(verifyReportData('nonce-pubkey-sha256-v1', rd(noncePubkeySha256V1, { e2ePubkey: PUBKEY }), NONCE, { e2ePubkey: PUBKEY })).toBeNull()
    expect(verifyReportData('aci-keyset-v1', rd(aciKeysetV1, { keysetDigest: KEYSET_DIGEST }), NONCE, { keysetDigest: KEYSET_DIGEST })).toBeNull()
  })

  it('aci-keyset-v1 fails on a stale nonce and on a swapped keyset digest', () => {
    const quote = rd(aciKeysetV1, { keysetDigest: KEYSET_DIGEST })
    expect(verifyReportData('aci-keyset-v1', quote, randomBytes(32), { keysetDigest: KEYSET_DIGEST })).toMatch(/does not match/)
    const other = `sha256:${createHash('sha256').update('other').digest('hex')}`
    expect(verifyReportData('aci-keyset-v1', quote, NONCE, { keysetDigest: other })).toMatch(/does not match/)
  })

  it('compares only compareLen bytes (Chutes leaves [32:64] to the provider)', () => {
    const quote = noncePubkeySha256V1.build(NONCE, { e2ePubkey: PUBKEY })
    quote.set(randomBytes(32), 32) // the provider put bytes in [32:64]
    expect(verifyReportData('nonce-pubkey-sha256-v1', quote, NONCE, { e2ePubkey: PUBKEY })).toBeNull()
  })

  it('fails on a stale nonce (freshness gate)', () => {
    const quote = rd(antseedRdV1, { peerId: PEER })
    expect(verifyReportData('antseed-rd-v1', quote, randomBytes(32), { peerId: PEER })).toMatch(/does not match/)
  })

  it('fails on a downgraded field set (quote bound more than the buyer recomputes)', () => {
    const quote = antseedRdV1.build(NONCE, { peerId: PEER, e2ePubkey: PUBKEY })
    expect(verifyReportData('antseed-rd-v1', quote, NONCE, { peerId: PEER })).toMatch(/does not match/)
  })

  it('fails closed on an unknown scheme', () => {
    expect(verifyReportData('made-up-v9', rd(antseedRdV1, { peerId: PEER }), NONCE, { peerId: PEER })).toMatch(/unknown report_data scheme/)
  })

  it('getReportDataScheme returns registry entries and undefined for unknown', () => {
    expect(getReportDataScheme('antseed-rd-v1')?.id).toBe('antseed-rd-v1')
    expect(getReportDataScheme('nope')).toBeUndefined()
  })

  it('finds no scheme under a name every object inherits', () => {
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      expect(getReportDataScheme(id), id).toBeUndefined()
      expect(verifyReportData(id, new Uint8Array(64), NONCE, {}), id).toMatch(/unknown/)
    }
  })
})
