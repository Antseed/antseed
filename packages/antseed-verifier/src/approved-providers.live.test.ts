import { randomBytes } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { APPROVED_PROVIDERS } from './approved-providers.js'
import { measuredImageCapability } from './caps/measured-image.js'
import { defaultVerifyQuote, providerTeeCapability, verifyTdxEvidence } from './caps/tee-tdx.js'
import prover from './prover.js'
import { decodeAttestResponse, encodeAttestRequest } from './shared.js'
import { readMeasuredImagePolicy } from './verifier.js'

/**
 * Checks the shipped list as it is against the providers themselves, their real deployment files
 * included. Needs the network, so it only runs when asked: run it after a change to the list.
 *
 *   ANTSEED_LIVE_PROVIDERS=1 pnpm exec vitest run approved-providers.live
 */
const SETTINGS: Record<string, Record<string, string>> = {
  Phala: {
    ANTSEED_VERIFIER_PROVIDER_ADAPTER: 'aci',
    ANTSEED_VERIFIER_PROVIDER_ACI_URL: 'https://inference.phala.com/v1/aci/attestation',
  },
  '0G': {
    ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL: 'https://router-api.0g.ai/evidence?nonce={nonce}',
    ANTSEED_VERIFIER_PROVIDER_BINDING_SCHEME: 'nonce-pubkey-sha256-v1',
    ANTSEED_VERIFIER_PROVIDER_BINDING_PUBKEY_FIELD: 'e2e_pubkey',
  },
}
const CAP = 'seller-provider-tee-genuine'
const PEER = 'f'.repeat(40)

afterEach(() => vi.unstubAllEnvs())

it.runIf(process.env['ANTSEED_LIVE_PROVIDERS'] === '1').each(APPROVED_PROVIDERS.map((p) => [p.provider, p] as const))('approves %s as it runs now', async (name, entry) => {
  vi.stubEnv('ANTSEED_TEE_PEER_ID', PEER)
  for (const [key, value] of Object.entries(SETTINGS[name]!)) vi.stubEnv(key, value)
  const nonce = new Uint8Array(randomBytes(32))
  const res = await prover.prove({ method: 'POST', path: '/', headers: {}, body: encodeAttestRequest(nonce, [CAP], false) })
  const evidence = decodeAttestResponse(res.body)[CAP]!
  const parsedQuote = await verifyTdxEvidence(evidence, defaultVerifyQuote, Math.floor(Date.now() / 1000))
  const input = { nonce, peerId: PEER, evidence, parsedQuote, round: { sellerNode: { upstreams: [entry.origins[0]!] } } }
  expect(await providerTeeCapability.verify(input)).toMatchObject({ ok: true })
  expect(await measuredImageCapability.verify({ ...input, policy: readMeasuredImagePolicy() })).toMatchObject({ ok: true })
}, 60_000)
