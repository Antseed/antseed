import { afterEach, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { APPROVED_DSTACK_OS } from './approved-node-measurements.js'
import { APPROVED_PROVIDER_MEASUREMENTS } from './approved-provider-measurements.js'
import { CHUTES_1_5_0 } from './chutes-evidence.fixture.js'
import type { VerifyRound } from './capability.js'
import { measuredImageCapability } from './caps/measured-image.js'
import type { ParsedTdxQuote } from './caps/tee-tdx.js'
import type { ClaimResult } from './antseed-node-types.js'
import { readMeasuredImagePolicy } from './verifier.js'

const POLICY = 'ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY'
afterEach(() => { delete process.env[POLICY] })

type Registers = Record<'mrtd' | 'rtmr0' | 'rtmr1' | 'rtmr2' | 'rtmr3', string>
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))

// The registers of each gateway's own quote, written out so a changed entry is noticed here.
const PHALA: Registers = {
  mrtd: '2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70',
  rtmr0: 'd6118f0eeb30e9d9178d2b9106dddd002d979b6fa79bdec415051afae2021384c29a32d2f6454fa369617598378ffb5e',
  rtmr1: '21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a',
  rtmr2: 'd234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6',
  rtmr3: '36c918114050aec9747e403e489cb1e87a44391ef02a63d0e2b386b1668031f36abc443782ef30e6c450fcd7d0328591',
}
const ZERO_G: Registers = {
  mrtd: PHALA.mrtd,
  rtmr0: PHALA.rtmr0,
  rtmr1: '2f72a4db2f7de90adeabe55607b0c1cf209fc243bc773f5862d1b00d3bb198e835e99d502e90a24005f0d1368dd24f29',
  rtmr2: '3d9910a33a26a769c5146dea31bea0d2924a7746ad09e121dabe709eddd5c647716f4d89279e0e24d8dbb93f9cdb605b',
  rtmr3: 'bbbe52ff8c8d6175807f3dd8615f75e8a74d0ca86511c7458518770e2fca526bf6a35c149e2c40de39020945eee179a5',
}
const CHUTES_1_6_2: Registers = {
  mrtd: '261ce538b435e2d0e85fc97e254bc99154c507b7a8e13d59b69f8532384f1d0bfaadfddf3fccc6e0a411203840bbee8d',
  rtmr0: 'ab'.repeat(48), // differs for every VM shape
  rtmr1: 'd715721abacf639b21cdbebc48eec7872b0969938c40d542c005a964aa8ed4a1efa7ed88326413c2158a45758ec30c54',
  rtmr2: '118969d210afebb40eb2cc46147e204a3f6dd441abc95a22225bf57c06807b84aa5ab95f3afafc7ebc982a4e7d33b0b7',
  rtmr3: 'b4882bb2531ff7f6a7834b7b8b2868c6d6871e638bb7be0564f7cd3b52b6ed3feb6e5dc0c62f36d10739879d98ba0e9f',
}
const PHALA_ORIGIN = 'https://inference.phala.com'
const ZERO_G_ORIGIN = 'https://router-api.0g.ai'
const CHUTES_ORIGIN = 'https://api.chutes.ai'

/** What a round proved besides the measurements; the defaults are what each provider's entry asks for. */
interface Round {
  scheme?: string | null
  plugins?: string[] | null
  gpu?: 'passed' | 'failed'
  teeVerified?: boolean
  freshnessBound?: boolean
}
const CHUTES_ROUND: Round = { scheme: 'chutes-workload-v1', plugins: ['chutes-e2ee'], gpu: 'passed' }

/** Measure a genuine, round-bound provider quote under the policy the environment gives. */
function measure(registers: Registers, origin: string | undefined, { scheme = 'aci-keyset-v1', plugins = ['openai'], gpu, teeVerified = true, freshnessBound = true }: Round = {}) {
  const parsedQuote: ParsedTdxQuote = {
    quoteEvidence: randomBytes(10),
    status: 'UpToDate',
    td: {
      mrTd: bytes(registers.mrtd), rtMr0: bytes(registers.rtmr0), rtMr1: bytes(registers.rtmr1),
      rtMr2: bytes(registers.rtmr2), rtMr3: bytes(registers.rtmr3), reportData: new Uint8Array(64), debug: false,
    },
    ...(scheme ? { binding: { scheme, ingredients: {} } } : {}),
    ...(origin ? { origin } : {}),
  }
  const round: VerifyRound = {
    providerFacts: { teeVerified, freshnessBound, ...(gpu ? { gpuCcStatus: gpu } : {}) },
    ...(plugins ? { sellerNode: { upstreams: [], plugins } } : {}),
  }
  const claim = measuredImageCapability.verify({ nonce: randomBytes(32), peerId: 'f'.repeat(40), parsedQuote, policy: readMeasuredImagePolicy(), round }) as ClaimResult
  return { ...claim, measured: round.providerFacts?.measured === true }
}

describe('APPROVED_PROVIDER_MEASUREMENTS', () => {
  it('lists well-formed entries, one per name, each with its app measurement, source and origins', () => {
    for (const entry of APPROVED_PROVIDER_MEASUREMENTS) {
      for (const value of [entry.mrtd, entry.rtmr1, entry.rtmr2, entry.rtmr3]) expect(value, entry.name).toMatch(/^[0-9a-f]{96}$/)
      if (entry.provider === 'Chutes') expect(entry.rtmr0).toBeUndefined()
      else expect(entry.rtmr0, entry.name).toMatch(/^[0-9a-f]{96}$/)
      expect(entry.source).toMatch(/^https:\/\//)
      expect(entry.origins.length).toBeGreaterThan(0)
      for (const origin of entry.origins) expect(new URL(origin).origin).toBe(origin)
    }
    expect(new Set(APPROVED_PROVIDER_MEASUREMENTS.map((entry) => entry.name)).size).toBe(APPROVED_PROVIDER_MEASUREMENTS.length)
    expect(APPROVED_PROVIDER_MEASUREMENTS.map((entry) => entry.provider)).toEqual(['Phala', '0G', ...Array<string>(3).fill('Chutes')])
    expect(APPROVED_PROVIDER_MEASUREMENTS.flatMap((entry) => entry.vmVersion ?? [])).toEqual(['1.6.0', '1.6.1', '1.6.2'])
  })
})

describe('the built-in list, without a buyer policy', () => {
  it.each([
    ['Phala Private AI Gateway (private-ai-gateway@6f5a0d9)', PHALA, PHALA_ORIGIN, {}],
    ['0G Private Computer Gateway (release-2026.12.18.1)', ZERO_G, ZERO_G_ORIGIN, {}],
    ['Chutes TDX VM 1.6.2', CHUTES_1_6_2, CHUTES_ORIGIN, CHUTES_ROUND],
  ])('passes the exact build of %s', (name, registers, origin, round) => {
    const result = measure(registers, origin, round)
    expect(result).toMatchObject({ ok: true, measured: true })
    expect(result.detail).toContain(`measurements match approved image "${name}" (MRTD ${registers.mrtd.slice(0, 16)}…)`)
  })

  it('fails another app on the same dstack OS and VM shape', () => {
    // Anyone can boot this OS; only RTMR3 says which app runs in it.
    for (const rtmr3 of [randomBytes(48).toString('hex'), '00'.repeat(48), ZERO_G.rtmr3]) {
      expect(measure({ ...PHALA, rtmr3 }, PHALA_ORIGIN)).toMatchObject({ ok: false, measured: false, detail: expect.stringMatching(/matches no approved measurement/) })
    }
  })

  it.each(['mrtd', 'rtmr0', 'rtmr1', 'rtmr2', 'rtmr3'] as const)('fails a gateway quote that differs in %s alone', (register) => {
    for (const [registers, origin] of [[PHALA, PHALA_ORIGIN], [ZERO_G, ZERO_G_ORIGIN]] as const) {
      expect(measure({ ...registers, [register]: 'cd'.repeat(48) }, origin).ok).toBe(false)
    }
  })

  it('fails a TDX VM that measures no app at all', () => {
    // An unlisted firmware with an RTMR3 nothing was ever measured into.
    const registers = { ...PHALA, mrtd: '8fd75eca'.padEnd(96, '0'), rtmr3: '00'.repeat(48) }
    expect(measure(registers, 'https://relay.example.com')).toMatchObject({ ok: false, measured: false, detail: expect.stringMatching(/MRTD 8fd75eca00000000… matches no approved measurement/) })
  })

  it('approves no dstack OS by itself', () => {
    for (const os of APPROVED_DSTACK_OS) expect(measure({ ...os, rtmr3: '00'.repeat(48) }, PHALA_ORIGIN).ok, os.name).toBe(false)
  })

  it('fails a genuine provider quote that a relay passes on as its own', () => {
    for (const registers of [PHALA, ZERO_G, CHUTES_1_6_2]) {
      for (const origin of ['https://relay.example.com', 'https://inference.phala.com.relay.example', undefined]) {
        expect(measure(registers, origin)).toMatchObject({ ok: false, measured: false, detail: expect.stringMatching(/not from that provider/) })
      }
    }
    expect(measure(PHALA, ZERO_G_ORIGIN).ok).toBe(false)
  })

  it('counts a Chutes quote only from Chutes\' API, bound by its workload, with prompts encrypted to it and its GPUs attested', () => {
    const chutes = (over: Round, origin = CHUTES_ORIGIN) => measure(CHUTES_1_6_2, origin, { ...CHUTES_ROUND, ...over })
    const named = 'measurements match approved image "Chutes TDX VM 1.6.2"'
    expect(chutes({})).toMatchObject({ ok: true, measured: true })
    for (const [result, why] of [
      // The older scheme leaves out the workload and the GPU evidence that 1.6.2 commits to.
      [chutes({ scheme: 'nonce-pubkey-sha256-v1' }), /not bound by report_data scheme "nonce-pubkey-sha256-v1"/],
      [chutes({ scheme: null }), /declares no report_data scheme/],
      // An ordinary client sends the prompt to Chutes' API in plain text.
      [chutes({ plugins: ['openai'] }), /sends prompts with plugin openai, which does not encrypt/],
      [chutes({ plugins: ['chutes-e2ee', 'openai'] }), /sends prompts with plugin chutes-e2ee, openai/],
      [chutes({ plugins: [] }), /no verified seller node/],
      [chutes({ plugins: null }), /no verified seller node/],
      [chutes({ gpu: 'failed' }), /GPU attestation did not pass/],
      [chutes({ gpu: undefined }), /returned no GPU attestation/],
      [chutes({}, 'https://llm.chutes.ai'), /not from that provider/],
    ] as const) {
      expect(result).toMatchObject({ ok: false, measured: false, detail: expect.stringMatching(why) })
      expect(result.detail).toContain(named)
    }
  })

  it('approves no Chutes image from before the workload was bound', () => {
    const registers = { mrtd: CHUTES_1_5_0.mrtd, rtmr0: 'ab'.repeat(48), rtmr1: CHUTES_1_5_0.rtmr1!, rtmr2: CHUTES_1_5_0.rtmr2!, rtmr3: CHUTES_1_5_0.rtmr3! }
    for (const scheme of ['nonce-pubkey-sha256-v1', 'chutes-workload-v1']) {
      expect(measure(registers, CHUTES_ORIGIN, { ...CHUTES_ROUND, scheme })).toMatchObject({ ok: false, measured: false, detail: expect.stringMatching(/matches no approved measurement/) })
    }
  })

  it('counts a bound image only when the provider TEE check passed on it', () => {
    // The scheme is read from the evidence, so on its own it says only what the seller declared.
    for (const over of [{ teeVerified: false }, { freshnessBound: false }]) {
      expect(measure(CHUTES_1_6_2, CHUTES_ORIGIN, { ...CHUTES_ROUND, ...over })).toMatchObject({ ok: false, measured: false, detail: expect.stringMatching(/provider TEE check.* did not pass/) })
    }
    process.env[POLICY] = JSON.stringify({ approvedMeasurements: [{ name: 'No scheme asked', mrtd: CHUTES_1_6_2.mrtd }] })
    expect(measure(CHUTES_1_6_2, CHUTES_ORIGIN, { ...CHUTES_ROUND, teeVerified: false }).ok).toBe(true)
  })

  it('holds each Chutes image to the workload scheme', () => {
    for (const entry of APPROVED_PROVIDER_MEASUREMENTS.filter((item) => item.provider === 'Chutes')) {
      const scheme = 'chutes-workload-v1'
      expect(entry).toMatchObject({
        name: `Chutes TDX VM ${entry.vmVersion}`, origins: [CHUTES_ORIGIN], requiredPlugins: ['chutes-e2ee'], requireGpuCc: true, requiredBindingSchemes: [scheme],
      })
      const registers = { mrtd: entry.mrtd, rtmr0: 'ab'.repeat(48), rtmr1: entry.rtmr1!, rtmr2: entry.rtmr2!, rtmr3: entry.rtmr3! }
      for (const used of ['chutes-workload-v1', 'nonce-pubkey-sha256-v1']) {
        expect(measure(registers, CHUTES_ORIGIN, { ...CHUTES_ROUND, scheme: used }).ok, `${entry.name} ${used}`).toBe(used === scheme)
      }
    }
  })

  it('is replaced, not extended, by the buyer\'s own policy', () => {
    process.env[POLICY] = JSON.stringify({ approvedMeasurements: [{ name: 'Only this', mrtd: CHUTES_1_6_2.mrtd }] })
    expect(measure(PHALA, PHALA_ORIGIN).ok).toBe(false)
    expect(measure(CHUTES_1_6_2, 'https://relay.example.com')).toMatchObject({ ok: true, detail: expect.stringMatching(/approved image "Only this"/) })
  })
})
