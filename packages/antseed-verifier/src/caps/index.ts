import { registerCapability } from '../capability.js'
import { nodeTeeCapability, providerTeeCapability } from './tee-tdx.js'
import { sellerBoundCapability } from './seller-bound.js'
import { measuredImageCapability, measuredProviderCapability } from './measured-image.js'
import { gpuNvidiaCapability } from './gpu-nvidia.js'
import { providerClaimsCapability } from './provider-claims.js'

/**
 * Registration order defines both the advertised menu order and the seller's collect order.
 * Invariant: seller-bound signs over the whole bundle, so every evidence-producing cap (the
 * TDX caps, gpu-cc and provider-claims) must be registered before seller-bound. They are then
 * already collected when it builds the digest it signs. measured-image has no
 * own evidence, but it must come after the provider TDX cap: entries with origins read what that
 * cap verified this round.
 */
registerCapability(nodeTeeCapability)
registerCapability(providerTeeCapability)
registerCapability(gpuNvidiaCapability)
registerCapability(providerClaimsCapability)
registerCapability(sellerBoundCapability)
registerCapability(measuredProviderCapability)

export { nodeTeeCapability, providerTeeCapability, sellerBoundCapability, measuredImageCapability, gpuNvidiaCapability, providerClaimsCapability }
