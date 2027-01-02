import { describe, it, expect } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import {
  antseedRdV1,
  antseedRdV2,
  noncePubkeySha256V1,
  aciKeysetV1,
  getReportDataScheme,
  verifyReportData,
  type BindingIngredients,
} from './report-data.js'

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

describe('antseed-rd-v2 (TEE + Wasm runtime)', () => {
  const FIXED_NONCE = Uint8Array.from({ length: 32 }, (_, i) => i)
  const h32 = (byte: string) => byte.repeat(32)
  const base: BindingIngredients = { peerId: PEER, enclaveEncPubKey: h32('c1') }
  const signing: BindingIngredients = { enclaveSignAlg: 'secp256k1', enclaveSignPubKey: `02${h32('d2')}`, runtimeConfigHash: h32('e3') }
  const INTERACTIVE: BindingIngredients = { quotePurpose: 0x01, ...base, ...signing }
  const DISCOVERY: BindingIngredients = { quotePurpose: 0x02, ...base, ...signing, chainAnchorHash: h32('f4') }
  const PROVISION: BindingIngredients = { quotePurpose: 0x03, ...base, tlsTrustBundleHash: h32('a5') }
  const ED25519: BindingIngredients = { ...INTERACTIVE, enclaveSignAlg: 'ed25519', enclaveSignPubKey: h32('d2'), chainAnchorHash: h32('f4') }

  /** The preimage written out by hand: tag, 4-byte length, value. */
  const digest = (purpose: string, fields: string) => createHash('sha512')
    .update('antseed-rd-v2', 'utf8')
    .update(Buffer.from(`${purpose}00000020${Buffer.from(FIXED_NONCE).toString('hex')}${fields}`, 'hex'))
    .digest('hex')
  const BASE_TLV = `0100000014${PEER}0200000020${h32('c1')}`
  const SIGN_TLV = `03000000220102${h32('d2')}0400000020${h32('e3')}`

  // The hex values are pinned in packages/tee-wasm/test/report-data-vectors.test.ts too: the enclave mints what this package checks.
  it.each([
    ['interactive, secp256k1', INTERACTIVE, digest('01', BASE_TLV + SIGN_TLV),
      '14ae2ac4edbe3ee13312a58e2827876341d99fe70fa9027ab501a3918dbe8431e40dc356b0a427f60d876da45e71e2a845324ebd1c20b7b0ff895f05c779f4f5'],
    ['interactive, ed25519 with a chain anchor', ED25519, digest('01', `${BASE_TLV}030000002102${h32('d2')}0400000020${h32('e3')}0500000020${h32('f4')}`),
      '888945434620ebaf70e3c3c873ababf16524ca237078b4d5489a97d459d8d4081ea614c5a72a1d6ed85d8849f9d56ede7eaf2669f597abb415da1f489e9bc32d'],
    ['discovery', DISCOVERY, digest('02', `${BASE_TLV}${SIGN_TLV}0500000020${h32('f4')}`),
      'b33033f830a763c31ff4cd3a9576ac6cbe17fe46edd7f4807992906057a013f51b371a3de3795458b90f21286e1faaee1f6d21533975164bd70ef83eaf7dae72'],
    ['provision', PROVISION, digest('03', `${BASE_TLV}0600000020${h32('a5')}`),
      'dd5fac147f83e048d39a9fb01641465e60761e0481f79de9e99e1a7f91497c56e00b3da2295d17c43f3b1264b665c8eb49f314ee865e18dc10ee5e399c2b05a1'],
  ])('commits the exact bytes: %s', (_name, ing, layout, vector) => {
    const rd = antseedRdV2.build(FIXED_NONCE, ing)
    expect(rd.length).toBe(64)
    expect(Buffer.from(rd).toString('hex')).toBe(layout)
    expect(layout).toBe(vector)
  })

  it.each([
    ['interactive', INTERACTIVE, ['peerId', 'enclaveEncPubKey', 'enclaveSignAlg', 'enclaveSignPubKey', 'runtimeConfigHash'], { tlsTrustBundleHash: h32('a5') }],
    ['discovery', DISCOVERY, ['peerId', 'enclaveEncPubKey', 'enclaveSignAlg', 'enclaveSignPubKey', 'runtimeConfigHash', 'chainAnchorHash'], { tlsTrustBundleHash: h32('a5') }],
    ['provision', PROVISION, ['peerId', 'enclaveEncPubKey', 'tlsTrustBundleHash'], { ...signing, chainAnchorHash: h32('f4') }],
  ] as [string, BindingIngredients, (keyof BindingIngredients)[], BindingIngredients][])('refuses missing and forbidden fields: %s', (_name, ing, required, forbidden) => {
    for (const field of required) {
      expect(() => antseedRdV2.build(FIXED_NONCE, { ...ing, [field]: undefined }), field).toThrow(/requires/)
    }
    for (const [field, value] of Object.entries(forbidden)) {
      expect(() => antseedRdV2.build(FIXED_NONCE, { ...ing, [field]: value }), field).toThrow(/forbids/)
    }
  })

  it('refuses an unknown purpose, nonce length or algorithm, and any value that is not exact lowercase hex', () => {
    const build = (over: object, nonce = FIXED_NONCE) => () => antseedRdV2.build(nonce, { ...INTERACTIVE, ...over } as BindingIngredients)
    for (const quotePurpose of [undefined, 0, 4, '1']) expect(build({ quotePurpose })).toThrow(/quotePurpose/)
    expect(build({}, FIXED_NONCE.subarray(1))).toThrow(/32-byte nonce/)
    for (const enclaveSignAlg of ['rsa', '__proto__']) expect(build({ enclaveSignAlg })).toThrow(/enclaveSignAlg/)
    expect(build({ enclaveSignAlg: 'ed25519' })).toThrow(/enclaveSignPubKey as 32 bytes/)
    for (const peerId of [PEER.toUpperCase(), `0x${PEER}`, PEER.slice(2), `${PEER}ab`, `${PEER.slice(1)}g`, `${PEER.slice(1)}\n`, 5, null]) {
      expect(build({ peerId }), String(peerId)).toThrow(/peerId as 20 bytes of lowercase hex/)
    }
  })

  it('is registered, and a quote of one purpose never passes as another', () => {
    expect(getReportDataScheme('antseed-rd-v2')).toBe(antseedRdV2)
    const quote = antseedRdV2.build(FIXED_NONCE, DISCOVERY)
    expect(verifyReportData('antseed-rd-v2', quote, FIXED_NONCE, DISCOVERY)).toBeNull()
    expect(verifyReportData('antseed-rd-v2', quote, FIXED_NONCE, { ...DISCOVERY, quotePurpose: 0x01 })).toMatch(/does not match/)
    expect(verifyReportData('antseed-rd-v2', quote, NONCE, DISCOVERY)).toMatch(/does not match/)
    expect(verifyReportData('antseed-rd-v2', quote, FIXED_NONCE, { ...DISCOVERY, runtimeConfigHash: h32('00') })).toMatch(/does not match/)
    // A build that refuses its input is a reason, not an exception.
    expect(verifyReportData('antseed-rd-v2', quote, FIXED_NONCE, { peerId: PEER })).toMatch(/requires quotePurpose/)
  })

  it('the GPU nonce is the raw round nonce', () => {
    expect(antseedRdV2.gpuNonce(FIXED_NONCE, INTERACTIVE)).toBe(FIXED_NONCE)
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
})
