import { afterEach, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { APPROVED_PROVIDER_MEASUREMENTS, type ApprovedProviderMeasurement } from './approved-provider-measurements.js'
import type { ClaimResult } from './antseed-node-types.js'
import type { VerifyRound } from './capability.js'
import { measuredImageCapability } from './caps/measured-image.js'
import type { ParsedTdxQuote } from './caps/tee-tdx.js'
import { readMeasuredImagePolicy } from './verifier.js'

const POLICY = 'ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY'
const REGISTERS = ['mrtd', 'rtmr0', 'rtmr1', 'rtmr2', 'rtmr3'] as const
type Registers = Pick<ApprovedProviderMeasurement, (typeof REGISTERS)[number]>

/** The audited registers written out again, so an edit or a slip in the built-in list alone fails here. */
const QUOTES: Record<string, Registers & { origin: string }> = {
  Phala: {
    origin: 'https://inference.phala.com',
    mrtd: '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70',
    rtmr0: 'd6118f0eeb30e9d9178d2b9106dddd002d979b6fa79bdec415051afae2021384c29a32d2f6454fa369617598378ffb5e',
    rtmr1: '21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a',
    rtmr2: 'd234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6',
    rtmr3: '36c918114050aec9747e403e489cb1e87a44391ef02a63d0e2b386b1668031f36abc443782ef30e6c450fcd7d0328591',
  },
  '0G': {
    origin: 'https://router-api.0g.ai',
    mrtd: '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70',
    rtmr0: 'd6118f0eeb30e9d9178d2b9106dddd002d979b6fa79bdec415051afae2021384c29a32d2f6454fa369617598378ffb5e',
    rtmr1: '2f72a4db2f7de90adeabe55607b0c1cf209fc243bc773f5862d1b00d3bb198e835e99d502e90a24005f0d1368dd24f29',
    rtmr2: '3d9910a33a26a769c5146dea31bea0d2924a7746ad09e121dabe709eddd5c647716f4d89279e0e24d8dbb93f9cdb605b',
    rtmr3: 'bbbe52ff8c8d6175807f3dd8615f75e8a74d0ca86511c7458518770e2fca526bf6a35c149e2c40de39020945eee179a5',
  },
}

afterEach(() => { delete process.env[POLICY] })

/**
 * Checks a genuine quote with these registers, fetched from `origin`, under the policy a buyer has now.
 * `verifiedOrigin`: the origin a verified seller node vouches for, or undefined when there is no such node.
 */
function check(registers: Registers, origin: string | undefined, verifiedOrigin = origin): { ok: boolean; measured: boolean | undefined } {
  return checkRound(registers, origin, { teeVerified: true, freshnessBound: true, ...(verifiedOrigin === undefined ? {} : { origin: verifiedOrigin }) })
}
function checkRound(registers: Registers, origin: string | undefined, providerFacts: VerifyRound['providerFacts']): { ok: boolean; measured: boolean | undefined } {
  const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'hex'))
  const parsedQuote: ParsedTdxQuote = {
    quoteEvidence: new Uint8Array(), status: 'UpToDate', ...(origin === undefined ? {} : { origin }),
    td: {
      mrTd: bytes(registers.mrtd), rtMr0: bytes(registers.rtmr0), rtMr1: bytes(registers.rtmr1), rtMr2: bytes(registers.rtmr2), rtMr3: bytes(registers.rtmr3),
      reportData: new Uint8Array(64), debug: false,
    },
  }
  const round: VerifyRound = providerFacts ? { providerFacts } : {}
  const claim = measuredImageCapability.verify({ nonce: randomBytes(32), peerId: 'f'.repeat(40), parsedQuote, policy: readMeasuredImagePolicy(), round }) as ClaimResult
  return { ok: claim.ok, measured: round.providerFacts?.measured }
}
const PASSED = { ok: true, measured: true }
const REFUSED = { ok: false, measured: undefined }

describe('APPROVED_PROVIDER_MEASUREMENTS', () => {
  it('lists the two audited gateways, each with every register, its source and its own origin', () => {
    expect(APPROVED_PROVIDER_MEASUREMENTS.map(({ provider, origins }) => [provider, origins])).toEqual([
      ['Phala', ['https://inference.phala.com']],
      ['0G', ['https://router-api.0g.ai']],
    ])
    for (const entry of APPROVED_PROVIDER_MEASUREMENTS) {
      for (const register of REGISTERS) expect(entry[register], register).toMatch(/^(?!0{96}$)[0-9a-f]{96}$/)
      for (const origin of entry.origins) expect(new URL(origin).origin).toBe(origin)
      expect(entry.source).toMatch(/^https:\/\/github\.com\//)
      const { origin, ...registers } = QUOTES[entry.provider]!
      expect(entry).toMatchObject({ ...registers, origins: [origin] })
    }
  })

  describe.each(Object.entries(QUOTES))('%s', (_provider, { origin, ...entry }) => {
    it('is approved by default, from its own origin', () => {
      expect(check(entry, origin)).toEqual(PASSED)
    })

    it.each(REGISTERS)('is refused when %s differs or is zero', (register) => {
      const other = `${entry[register].slice(0, -1)}${entry[register].endsWith('0') ? '1' : '0'}`
      expect(check({ ...entry, [register]: other }, origin)).toEqual(REFUSED)
      expect(check({ ...entry, [register]: '0'.repeat(96) }, origin)).toEqual(REFUSED)
    })

    it('is refused when another host passes its genuine quote on', () => {
      const others = Object.values(QUOTES).map((quote) => quote.origin).filter((other) => other !== origin)
      for (const from of [...others, 'https://relay.example.com', `${origin}.example.com`, `${origin}/`, '', undefined]) {
        expect(check(entry, from), String(from)).toEqual(REFUSED)
      }
    })

    it('is refused when no verified seller node vouches for where the quote came from', () => {
      const verified = { teeVerified: true, freshnessBound: true }
      expect(checkRound(entry, origin, verified)).toEqual(REFUSED)
      expect(checkRound(entry, origin, undefined)).toEqual(REFUSED)
      // Nor does a verified origin stand in for a quote that names another one, or none.
      expect(check(entry, 'https://relay.example.com', origin)).toEqual(REFUSED)
      expect(checkRound(entry, undefined, { ...verified, origin })).toEqual(REFUSED)
    })

    it('is replaced by the buyer\'s own policy, not added to it', () => {
      const own = 'ab'.repeat(48)
      process.env[POLICY] = JSON.stringify({ approvedMeasurements: [{ mrtd: own }] })
      expect(check(entry, origin)).toEqual(REFUSED)
      expect(check({ ...entry, mrtd: own }, 'https://relay.example.com')).toEqual(PASSED)
      // A policy that can't be read doesn't fall back to the built-in list either.
      process.env[POLICY] = '{'
      expect(check(entry, origin)).toEqual(REFUSED)
    })
  })

  describe('a buyer\'s own policy with origins', () => {
    const own: Registers = { mrtd: 'ab'.repeat(48), rtmr0: '00'.repeat(48), rtmr1: '00'.repeat(48), rtmr2: '00'.repeat(48), rtmr3: '00'.repeat(48) }
    const pinned = (origins: unknown, extra: object = {}) => {
      process.env[POLICY] = JSON.stringify({ approvedMeasurements: [{ mrtd: own.mrtd, origins, ...extra }] })
    }

    it('counts for those origins only, and replaces the built-in list', () => {
      pinned(['https://tee.example.com', 'https://tee.example.com:8443'])
      expect(readMeasuredImagePolicy()).toEqual({ approvedMeasurements: [{ mrtd: own.mrtd, origins: ['https://tee.example.com', 'https://tee.example.com:8443'] }] })
      for (const origin of ['https://tee.example.com', 'https://tee.example.com:8443']) expect(check(own, origin)).toEqual(PASSED)
      for (const origin of ['https://relay.example.com', 'https://tee.example.com:9443', undefined]) expect(check(own, origin), String(origin)).toEqual(REFUSED)
      expect(checkRound(own, 'https://tee.example.com', { teeVerified: true, freshnessBound: true })).toEqual(REFUSED)
      const { origin, ...phala } = QUOTES['Phala']!
      expect(check(phala, origin)).toEqual(REFUSED)
    })

    it('is malformed, and approves nothing, when an origin is not exactly one or a field is unknown', () => {
      for (const origins of [
        [], 'https://tee.example.com', {}, null, [''], [7], ['tee.example.com'], ['http://tee.example.com'], ['https://tee.example.com/'], ['https://tee.example.com/v1'],
        ['https://tee.example.com?a=1'], ['https://tee.example.com#a'], ['https://user:pass@tee.example.com'], ['https://tee.example.com:443'], ['https://TEE.example.com'],
        ['https://tee.example.com', 'https://'],
      ]) {
        pinned(origins)
        expect(readMeasuredImagePolicy(), JSON.stringify(origins)).toEqual({ malformedPolicy: expect.stringMatching(/origins/) })
        expect(check(own, 'https://tee.example.com')).toEqual(REFUSED)
      }
      pinned(['https://tee.example.com'], { origin: 'https://tee.example.com' })
      expect(readMeasuredImagePolicy()).toHaveProperty('malformedPolicy')
    })
  })
})
