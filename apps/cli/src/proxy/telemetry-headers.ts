/**
 * Headers only the buyer sets on a response it passes on (`BUYER_TELEMETRY_HEADERS` in `telemetry.ts`), by what each says.
 * No imports: the proxy that writes them and the verifier that reads them share these names.
 */
export const TELEMETRY_HEADERS = Object.freeze({
  inputPrice: 'x-antseed-input-usd-per-million',
  outputPrice: 'x-antseed-output-usd-per-million',
  cachedInputPrice: 'x-antseed-cached-input-usd-per-million',
  estimatedCost: 'x-antseed-estimated-cost-usd',
  unitPriced: 'x-antseed-unit-priced',
  requestId: 'x-antseed-request-id',
  latency: 'x-antseed-latency-ms',
  firstToken: 'x-antseed-first-token-ms',
  peerId: 'x-antseed-peer-id',
  peerAddress: 'x-antseed-peer-address',
  peerProviders: 'x-antseed-peer-providers',
  peerReputation: 'x-antseed-peer-reputation',
  peerCurrentLoad: 'x-antseed-peer-current-load',
  peerMaxConcurrency: 'x-antseed-peer-max-concurrency',
  provider: 'x-antseed-provider',
  service: 'x-antseed-service',
  tokenSource: 'x-antseed-token-source',
  inputTokens: 'x-antseed-input-tokens',
  cachedInputTokens: 'x-antseed-cached-input-tokens',
  outputTokens: 'x-antseed-output-tokens',
  totalTokens: 'x-antseed-total-tokens',
} as const)
