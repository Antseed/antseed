import { randomBytes } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { APPROVED_PROVIDERS } from './approved-providers.js'
import { measuredProviderCapability } from './caps/measured-image.js'
import { decodeTeeTdxEvidence, defaultVerifyQuote, providerTeeCapability, verifyTdxEvidence } from './caps/tee-tdx.js'
import { verifyRecord } from './provider-code.js'
import { PHALA_RAPID_SIGNED, PHALA_SIGNED } from './provider-code.fixture.js'
import records from './provider-code.fixture.json' with { type: 'json' }
import prover from './prover.js'
import { decodeAttestResponse, encodeAttestRequest } from './shared.js'
import { readMeasuredImagePolicy } from './verifier.js'

// The shipped list as it is, with nothing replaced. Only here: the other tests use made-up deployment files.

it('accepts the real signed record of Phala, for the file it really names', async () => {
  const [phala] = APPROVED_PROVIDERS
  expect(await verifyRecord(phala!.code, records.phala, PHALA_SIGNED)).toMatchObject({ runs: expect.stringMatching(/^gateway-stable-2026-12-24 of /) })
})

it('refuses the real signed record of a rapid release, which is for other addresses', async () => {
  const [phala] = APPROVED_PROVIDERS
  await expect(verifyRecord(phala!.code, records.phalaRapid, PHALA_RAPID_SIGNED)).rejects.toThrow()
  // Only its signer is in the way.
  const rapid = { ...phala!.code, signer: phala!.code.signer.replace('stable', 'rapid') }
  expect(await verifyRecord(rapid, records.phalaRapid, PHALA_RAPID_SIGNED)).toMatchObject({ runs: expect.stringMatching(/^gateway-rapid-2026-12-24 of /) })
})

/**
 * Checks the list against the providers themselves, their real deployment files included. Needs the
 * network, so it only runs when asked: run it after a change to the list.
 *
 *   ANTSEED_LIVE_PROVIDERS=1 pnpm exec vitest run approved-providers.shipped
 */
const SETTINGS: Record<string, Record<string, string>> = {
  Phala: {
    ANTSEED_VERIFIER_PROVIDER_ADAPTER: 'aci',
    ANTSEED_VERIFIER_PROVIDER_ACI_URL: 'https://inference.phala.com/v1/aci/attestation',
  },
}
const CAP = 'seller-provider-tee-genuine'
const PEER = 'f'.repeat(40)

afterEach(() => vi.unstubAllEnvs())

it.runIf(process.env['ANTSEED_LIVE_PROVIDERS'] === '1').each(APPROVED_PROVIDERS.map((p) => [p.provider, p] as const))('approves %s as it runs now', async (name, entry) => {
  vi.stubEnv('ANTSEED_TEE_PEER_ID', PEER)
  for (const [key, value] of Object.entries(SETTINGS[name]!)) vi.stubEnv(key, value)
  // The first round only starts the lookup of the signed record.
  const { nonce, evidence } = await vi.waitFor(async () => {
    const nonce = new Uint8Array(randomBytes(32))
    const res = await prover.prove({ method: 'POST', path: '/', headers: {}, body: encodeAttestRequest(nonce, [CAP], false) })
    const evidence = decodeAttestResponse(res.body)[CAP]!
    expect(decodeTeeTdxEvidence(evidence).code).toHaveProperty('record')
    return { nonce, evidence }
  }, { timeout: 30_000, interval: 1_000 })
  const parsedQuote = await verifyTdxEvidence(evidence, defaultVerifyQuote, Math.floor(Date.now() / 1000))
  const input = { nonce, peerId: PEER, evidence, parsedQuote, round: { sellerNode: { upstreams: [entry.origins[0]!] } } }
  expect(await providerTeeCapability.verify(input)).toMatchObject({ ok: true })
  expect(await measuredProviderCapability.verify({ ...input, policy: readMeasuredImagePolicy() })).toMatchObject([{ ok: true }, { ok: true }])
}, 60_000)
