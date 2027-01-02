import type { SellerRequest, SellerResponse, VerifyContext } from './antseed-node-types.js'
import { evmAddressFromPrivateKey, signerFromPrivateKey } from './caps/seller-bound.js'
import { ATTEST_PATH, VERIFIER_ID, bundleDigest, decodeAttestRequest, sellerBoundPreimage } from './shared.js'

// A seller key pair. seller-bound signatures must recover to this peer id.
export const PRIV = '03'.repeat(32)
export const PEER = evmAddressFromPrivateKey(PRIV)
export const sign = signerFromPrivateKey(PRIV)

/** Session hash of the buyer's connection, as the buyer's node reports it on the response. */
export const BINDING = 'c'.repeat(64)

/** seller-bound signature over the evidence bundle, as the prover produces it. */
export async function signBundle(nonce: Uint8Array, bundle: Record<string, Uint8Array>, signer = sign): Promise<Uint8Array> {
  return signer(sellerBoundPreimage(nonce, bundleDigest(bundle), PEER))
}

/** A buyer round against a seller that answers with `responder`, and what the buyer asked. */
export function makeCtx(
  responder: (nonce: Uint8Array, caps: string[]) => SellerResponse | Promise<SellerResponse>,
  peerId = PEER,
): { ctx: VerifyContext; seen: { req?: SellerRequest; nonce?: Uint8Array; caps?: string[]; bindChannel?: boolean } } {
  const seen: { req?: SellerRequest; nonce?: Uint8Array; caps?: string[]; bindChannel?: boolean } = {}
  const ctx: VerifyContext = {
    peerId,
    verifierId: VERIFIER_ID,
    attestPath: ATTEST_PATH,
    fetchFromSeller: async (req) => {
      const { nonce, caps, bindChannel } = decodeAttestRequest(req.body ?? new Uint8Array())
      seen.req = req
      seen.nonce = nonce
      seen.caps = caps
      seen.bindChannel = bindChannel
      return { channelBinding: BINDING, ...(await responder(nonce, caps)) }
    },
  }
  return { ctx, seen }
}
