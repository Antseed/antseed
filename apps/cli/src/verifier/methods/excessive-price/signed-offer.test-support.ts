import { bytesToHex, identityFromPrivateKeyHex, signData, type TokenPricingUsdPerMillion } from '@antseed/node'
import { METADATA_VERSION, encodeMetadata, encodeMetadataForSigning, type PeerMetadata } from '@antseed/node/discovery'
import type { SignedOfferV1 } from './excessive-price.js'

/**
 * A captured offer whose signed metadata is genuinely the seller's: metadata announcing `service` at `pricing`, signed
 * with `privateKeyHex` (a test key), as a buyer receives it. `tamper` changes the bytes or the offer after signing.
 */
export function signedOfferFixture(input: {
  privateKeyHex: string
  service: string
  pricing: TokenPricingUsdPerMillion
  receivedAt?: number
  tamper?: 'offer-price' | 'signature'
}): SignedOfferV1 {
  const identity = identityFromPrivateKeyHex(input.privateKeyHex.replace(/^0x/, ''))
  const unsigned: PeerMetadata = {
    peerId: identity.peerId,
    version: METADATA_VERSION,
    providers: [{ provider: 'example', services: [input.service], defaultPricing: { ...input.pricing }, maxConcurrency: 4, currentLoad: 0 }],
    region: 'test',
    timestamp: 1_700_000_000_000,
    signature: '',
  }
  let signature = bytesToHex(signData(identity.wallet, encodeMetadataForSigning(unsigned)))
  // Another r: the signature no longer recovers to the peer.
  if (input.tamper === 'signature') signature = `${signature[0] === '0' ? '1' : '0'}${signature.slice(1)}`
  const metadata: PeerMetadata = { ...unsigned, signature }
  const pricing = input.tamper === 'offer-price'
    ? { ...input.pricing, outputUsdPerMillion: input.pricing.outputUsdPerMillion + 1 }
    : { ...input.pricing }
  return {
    peerId: identity.peerId,
    service: input.service,
    pricing,
    signedMetadata: `0x${bytesToHex(encodeMetadata(metadata))}`,
    metadataVersion: METADATA_VERSION,
    receivedAt: input.receivedAt ?? 1,
  }
}
