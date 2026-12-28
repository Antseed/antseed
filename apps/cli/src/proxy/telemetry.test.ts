import assert from 'node:assert/strict'
import test from 'node:test'
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node'
import { ROUTER_PEER_ID_HEADER, withoutRouterHeaders, attachAntseedTelemetryHeaders, attachStreamingAntseedHeaders, computeResponseTelemetry, coveredByFreeAllowance } from './telemetry.js'
import { ROUTE_SELECTION_HEADER } from './route-selection.js'

test('a seller\'s upstream headers never reach the buyer\'s client', () => {
  const fromSeller = {
    'Content-Type': 'text/event-stream',
    'retry-after': '5',
    'x-antseed-input-usd-per-million': '0.44',
    'x-codex-primary-used-percent': '37',
    'x-codex-turn-state': 'secret-session-state',
    'x-oai-request-id': 'req_upstream',
    'set-cookie': '__cflb=abc',
    'server': 'cloudflare',
    'cf-ray': 'abc-ORD',
  }
  assert.deepEqual(withoutRouterHeaders(fromSeller), {
    'Content-Type': 'text/event-stream',
    'retry-after': '5',
    'x-antseed-input-usd-per-million': '0.44',
  })
})

test('a seller cannot set the buyer\'s routing headers', () => {
  assert.deepEqual(withoutRouterHeaders({ [ROUTER_PEER_ID_HEADER]: '0xabc', [ROUTE_SELECTION_HEADER]: 'forged', 'x-antseed-service': 'm' }), { 'x-antseed-service': 'm' })
})

const peer = {
  peerId: 'a'.repeat(40),
  lastSeen: 0,
  providers: ['openai'],
  providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
} as unknown as PeerInfo
const request: SerializedHttpRequest = {
  requestId: 'r1',
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ model: 'k3', messages: [] })),
}
const body = Buffer.from(JSON.stringify({ usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } }))

test('a response the seller covered from its free allowance is estimated at $0', () => {
  const headers = { 'content-type': 'application/json' }
  assert.equal(computeResponseTelemetry(request, { statusCode: 200, headers, body }, peer).estimatedCostUsd, 3)
  assert.equal(computeResponseTelemetry(request, { statusCode: 200, headers: { ...headers, 'X-Antseed-Free-Tier': 'covered' }, body }, peer).estimatedCostUsd, 0)
})

test('coveredByFreeAllowance reads the marker in any case, and only its covered value', () => {
  assert.equal(coveredByFreeAllowance({ 'x-antseed-free-tier': ' Covered ' }), true)
  assert.equal(coveredByFreeAllowance({ 'x-antseed-free-tier': ['other', 'covered'] }), true)
  assert.equal(coveredByFreeAllowance({ 'x-antseed-free-tier': 'no' }), false)
  assert.equal(coveredByFreeAllowance({}), false)
})

test('responses say whether the served service also charges per unit', () => {
  const speechPeer = (priceUsd: number) => ({
    ...peer,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    providerServiceUnitBillingModels: { openai: { services: { 'tts-model': { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd }] } } } } },
  }) as unknown as PeerInfo
  const speech: SerializedHttpRequest = { ...request, path: '/v1/audio/speech', body: Buffer.from(JSON.stringify({ model: 'tts-model', input: 'Hi' })) }
  const unitPriced = (selected: PeerInfo) => attachAntseedTelemetryHeaders(
    {}, selected, computeResponseTelemetry(speech, { statusCode: 200, headers: {}, body: Buffer.from('audio') }, selected), 'r1', 10,
  )['x-antseed-unit-priced']
  assert.equal(unitPriced(speechPeer(0.000015)), '1')
  assert.equal(unitPriced(speechPeer(0)), '0')
  assert.equal(attachStreamingAntseedHeaders({}, speechPeer(0.000015), speech)['x-antseed-unit-priced'], '1')
  // A token-priced chat model publishes no unit price.
  assert.equal(attachAntseedTelemetryHeaders({}, peer, computeResponseTelemetry(request, { statusCode: 200, headers: {}, body }, peer), 'r1', 10)['x-antseed-unit-priced'], '0')
})

const zeroUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
const sealed = 'Zm9yIGV4YW1wbGUgb25seQ'.repeat(200)
const answer = (message: Record<string, unknown>) => Buffer.from(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }], usage: zeroUsage }))

test('the cost shown for an answer with no usage figure follows what the buyer signs, not the size of the body', () => {
  const headers = { 'content-type': 'application/json' }
  const plain = computeResponseTelemetry(request, { statusCode: 200, headers, body: answer({ role: 'assistant', content: 'The sky is blue.' }) }, peer)
  // The signed charge ignores reasoning metadata beside the text (estimated-usage.ts), so both answers are signed the same.
  const withMetadata = computeResponseTelemetry(request, { statusCode: 200, headers, body: answer({
    role: 'assistant',
    content: 'The sky is blue.',
    reasoning_details: [{ type: 'reasoning.encrypted', format: 'openai-responses-v1', index: 0, data: sealed }],
  }) }, peer)
  assert.equal(
    withMetadata.estimatedCostUsd,
    plain.estimatedCostUsd,
    `shown ${withMetadata.estimatedCostUsd} (${withMetadata.usage.outputTokens} output tokens) for an answer signed like one shown at ${plain.estimatedCostUsd} (${plain.usage.outputTokens})`,
  )
})

test('an error reply, which is never signed, is shown at no cost', () => {
  const headers = { 'content-type': 'application/json' }
  const largeRequest: SerializedHttpRequest = { ...request, body: Buffer.from(JSON.stringify({ model: 'k3', messages: [{ role: 'user', content: 'seed '.repeat(40_000) }] })) }
  const rejected = Buffer.from(JSON.stringify({ error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } }))
  const telemetry = computeResponseTelemetry(largeRequest, { statusCode: 401, headers, body: rejected }, peer)
  assert.equal(
    telemetry.estimatedCostUsd,
    0,
    `a 401 reply shown at ${telemetry.estimatedCostUsd} USD (${telemetry.usage.inputTokens} input tokens, source ${telemetry.usage.source})`,
  )
})

test('the cost shown for an answer with a usage figure is the one the buyer signs', () => {
  const headers = { 'content-type': 'text/event-stream' }
  // An upstream's early estimate, marked as one, then the real usage: the charge reads only the real one.
  const chunk = (usage: Record<string, unknown>) => `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Blue.' } }], usage })}\n\n`
  const stream = Buffer.from(`${chunk({ prompt_tokens: 4_200, completion_tokens: 50, total_tokens: 4_250, estimated: true })}${chunk({ prompt_tokens: 4_000, completion_tokens: 6, total_tokens: 4_006, prompt_tokens_details: { cached_tokens: 3_000 } })}data: [DONE]\n\n`)
  const cachedPeer = { ...peer, providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 2 } } } } as unknown as PeerInfo
  const telemetry = computeResponseTelemetry(request, { statusCode: 200, headers, body: stream }, cachedPeer)
  assert.deepEqual(
    { ...telemetry.usage, cost: telemetry.estimatedCostUsd?.toFixed(6) },
    { inputTokens: 4_000, freshInputTokens: 1_000, cachedInputTokens: 3_000, outputTokens: 6, totalTokens: 4_006, source: 'usage', cost: '0.001312' },
  )
})

test('the cost header is rounded to base units as the buyer signs', () => {
  const cheap = { ...peer, providerPricing: { openai: { defaults: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 0.5 } } } } as unknown as PeerInfo
  const oneToken = Buffer.from(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 0 } }))
  const telemetry = computeResponseTelemetry(request, { statusCode: 200, headers: { 'content-type': 'application/json' }, body: oneToken }, cheap)
  assert.equal(attachAntseedTelemetryHeaders({}, cheap, telemetry, 'r1', 10)['x-antseed-estimated-cost-usd'], '0.000001')
})

test('only the buyer sets the pricing headers: a seller\'s copies are dropped in any case, and no cached rate is invented', () => {
  // The offer has no cached-input rate, so the buyer charges cache hits at the fresh rate.
  const fromSeller = {
    'content-type': 'application/json',
    'x-antseed-cached-input-usd-per-million': '0.01',
    'X-Antseed-Cached-Input-Usd-Per-Million': '0.01',
    'X-Antseed-Input-Usd-Per-Million': '0.02',
    'X-Antseed-Output-Usd-Per-Million': '0.03',
  }
  const pricing = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers)
    .filter(([name]) => /^x-antseed-(cached-input|input|output)-usd-per-million$/i.test(name)))
  const telemetry = computeResponseTelemetry(request, { statusCode: 200, headers: fromSeller, body }, peer)
  const buyerRates = { 'x-antseed-input-usd-per-million': '1', 'x-antseed-output-usd-per-million': '2' }
  assert.deepEqual(pricing(attachAntseedTelemetryHeaders(fromSeller, peer, telemetry, 'r1', 10)), buyerRates)
  assert.deepEqual(pricing(attachStreamingAntseedHeaders(fromSeller, peer, request)), buyerRates)
})

test('mixed-case advertised provider pricing matches buyer-core billing even when the routed header is lowercased and peer defaults are zero', () => {
  const mixedCasePeer = {
    ...peer,
    providers: ['Anthropic'],
    defaultInputUsdPerMillion: 0,
    defaultOutputUsdPerMillion: 0,
    defaultCachedInputUsdPerMillion: 0,
    providerPricing: {
      Anthropic: {
        defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.2 },
        services: { 'claude-sonnet-5': { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 } },
      },
    },
    providerServiceApiProtocols: {
      Anthropic: { services: { 'claude-sonnet-5': ['anthropic-messages'] } },
    },
  } as unknown as PeerInfo
  const routedRequest: SerializedHttpRequest = {
    requestId: 'r-mixed',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json', 'x-antseed-provider': 'anthropic' },
    body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-5', messages: [] })),
  }
  const telemetry = computeResponseTelemetry(routedRequest, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, mixedCasePeer)
  assert.equal(telemetry.pricing.provider, 'Anthropic')
  assert.equal(telemetry.pricing.inputUsdPerMillion, 3)
  assert.equal(telemetry.pricing.outputUsdPerMillion, 15)
  assert.equal(telemetry.pricing.cachedInputUsdPerMillion, 0.3)
  assert.equal(telemetry.estimatedCostUsd, 18)

  const buffered = attachAntseedTelemetryHeaders({}, mixedCasePeer, telemetry, 'r-mixed', 10)
  assert.equal(buffered['x-antseed-provider'], 'Anthropic')
  assert.equal(buffered['x-antseed-input-usd-per-million'], '3')
  assert.equal(buffered['x-antseed-output-usd-per-million'], '15')
  assert.equal(buffered['x-antseed-cached-input-usd-per-million'], '0.3')

  const streamed = attachStreamingAntseedHeaders({}, mixedCasePeer, routedRequest)
  assert.equal(streamed['x-antseed-input-usd-per-million'], '3')
  assert.equal(streamed['x-antseed-output-usd-per-million'], '15')
  assert.equal(streamed['x-antseed-cached-input-usd-per-million'], '0.3')
})

test('case-twin providers whose first match omits the service use the active session tariff on paid fallback and omit rates when unavailable', () => {
  const twinPeer = {
    ...peer,
    providers: ['Mock', 'mock'],
    providerPricing: {
      Mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      mock: { services: { 'claude-sonnet-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.1 } } },
    },
  } as unknown as PeerInfo
  const twinReq: SerializedHttpRequest = {
    requestId: 'r-twin',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json', 'x-antseed-provider': 'mock' },
    body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-5', messages: [] })),
  }
  // Without an active session tariff, do not reconstruct advertised discovery rates.
  const unknown = computeResponseTelemetry(twinReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, twinPeer)
  assert.equal(unknown.pricing.inputUsdPerMillion, null)
  assert.equal(unknown.pricing.outputUsdPerMillion, null)
  assert.equal(unknown.pricing.cachedInputUsdPerMillion, null)
  assert.equal(unknown.estimatedCostUsd, null)
  const bufferedUnknown = attachAntseedTelemetryHeaders({}, twinPeer, unknown, 'r-twin', 10)
  assert.equal('x-antseed-input-usd-per-million' in bufferedUnknown, false)
  assert.equal('x-antseed-output-usd-per-million' in bufferedUnknown, false)
  assert.equal('x-antseed-cached-input-usd-per-million' in bufferedUnknown, false)
  const streamedUnknown = attachStreamingAntseedHeaders({}, twinPeer, twinReq)
  assert.equal('x-antseed-input-usd-per-million' in streamedUnknown, false)

  // With the active session tariff supplied, report the active session rates.
  const sessionTariff = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.1 }
  const telemetry = computeResponseTelemetry(twinReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, twinPeer, sessionTariff)
  assert.equal(telemetry.pricing.inputUsdPerMillion, 1)
  assert.equal(telemetry.pricing.outputUsdPerMillion, 2)
  assert.equal(telemetry.pricing.cachedInputUsdPerMillion, 0.1)
  assert.equal(telemetry.estimatedCostUsd, 3)

  const buffered = attachAntseedTelemetryHeaders({}, twinPeer, telemetry, 'r-twin', 10)
  assert.equal(buffered['x-antseed-input-usd-per-million'], '1')
  assert.equal(buffered['x-antseed-output-usd-per-million'], '2')
  assert.equal(buffered['x-antseed-cached-input-usd-per-million'], '0.1')

  const streamed = attachStreamingAntseedHeaders({}, twinPeer, twinReq, undefined, sessionTariff)
  assert.equal(streamed['x-antseed-input-usd-per-million'], '1')
  assert.equal(streamed['x-antseed-output-usd-per-million'], '2')
  assert.equal(streamed['x-antseed-cached-input-usd-per-million'], '0.1')
})

test('a billing route whose provider has no pricing entry uses the active session tariff when available and omits rates otherwise', () => {
  const sessionFallbackPeer = {
    ...peer,
    providers: ['openai', 'other'],
    providerServiceApiProtocols: {
      openai: { services: { 'claude-sonnet-5': ['openai-chat-completions'] } },
    },
    providerPricing: {
      other: { services: { 'claude-sonnet-5': { inputUsdPerMillion: 3, outputUsdPerMillion: 12 } } },
    },
  } as unknown as PeerInfo
  const req: SerializedHttpRequest = {
    requestId: 'r-session-fallback',
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
    body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-5', messages: [] })),
  }
  const unknown = computeResponseTelemetry(req, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, sessionFallbackPeer)
  assert.equal(unknown.pricing.inputUsdPerMillion, null)
  assert.equal(unknown.pricing.outputUsdPerMillion, null)
  assert.equal(unknown.estimatedCostUsd, null)
  assert.equal('x-antseed-input-usd-per-million' in attachStreamingAntseedHeaders({}, sessionFallbackPeer, req), false)

  const sessionTariff = { inputUsdPerMillion: 3, outputUsdPerMillion: 12 }
  const telemetry = computeResponseTelemetry(req, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, sessionFallbackPeer, sessionTariff)
  assert.equal(telemetry.pricing.inputUsdPerMillion, 3)
  assert.equal(telemetry.pricing.outputUsdPerMillion, 12)
  assert.equal(telemetry.estimatedCostUsd, 15)

  const buffered = attachAntseedTelemetryHeaders({}, sessionFallbackPeer, telemetry, 'r-session-fallback', 10)
  assert.equal(buffered['x-antseed-input-usd-per-million'], '3')
  assert.equal(buffered['x-antseed-output-usd-per-million'], '12')

  const streamed = attachStreamingAntseedHeaders({}, sessionFallbackPeer, req, undefined, sessionTariff)
  assert.equal(streamed['x-antseed-input-usd-per-million'], '3')
  assert.equal(streamed['x-antseed-output-usd-per-million'], '12')
})

test('buffered and streamed telemetry agree on x-antseed-unit-priced per route protocol when a service has a unit-priced sibling protocol', () => {
  const dualProtocolPeer = {
    ...peer,
    providers: ['openai'],
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
    providerServiceApiProtocols: {
      openai: { services: { 'dual-model': ['openai-chat-completions', 'openai-audio-speech'] } },
    },
    providerServiceUnitBillingModels: {
      openai: {
        services: {
          'dual-model': {
            'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.000015 }] },
          },
        },
      },
    },
  } as unknown as PeerInfo
  const chatReq: SerializedHttpRequest = {
    requestId: 'r-dual-chat',
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'dual-model', messages: [] })),
  }
  const speechReq: SerializedHttpRequest = {
    requestId: 'r-dual-speech',
    method: 'POST',
    path: '/v1/audio/speech',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'dual-model', input: 'Hi' })),
  }
  const chatTelemetry = computeResponseTelemetry(chatReq, { statusCode: 200, headers: {}, body }, dualProtocolPeer)
  const chatBuffered = attachAntseedTelemetryHeaders({}, dualProtocolPeer, chatTelemetry, 'r-dual-chat', 10)
  const chatStreamed = attachStreamingAntseedHeaders({}, dualProtocolPeer, chatReq)
  assert.equal(chatBuffered['x-antseed-unit-priced'], '0')
  assert.equal(chatStreamed['x-antseed-unit-priced'], '0')

  const speechTelemetry = computeResponseTelemetry(speechReq, { statusCode: 200, headers: {}, body: Buffer.from('audio') }, dualProtocolPeer)
  const speechBuffered = attachAntseedTelemetryHeaders({}, dualProtocolPeer, speechTelemetry, 'r-dual-speech', 10)
  const speechStreamed = attachStreamingAntseedHeaders({}, dualProtocolPeer, speechReq)
  assert.equal(speechBuffered['x-antseed-unit-priced'], '1')
  assert.equal(speechStreamed['x-antseed-unit-priced'], '1')
})

test('free pinned case-twin provider reports zero rates and unit-priced 0 even when a later provider offers the model for a price', () => {
  const freeTwinPeer = {
    ...peer,
    providers: ['Mock', 'mock', 'paid-provider'],
    providerPricing: {
      Mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      mock: { services: { 'claude-sonnet-5': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      'paid-provider': { services: { 'claude-sonnet-5': { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 0.5 } } },
    },
  } as unknown as PeerInfo
  const req: SerializedHttpRequest = {
    requestId: 'r-free-twin',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json', 'x-antseed-provider': 'mock' },
    body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-5', messages: [] })),
  }
  const telemetry = computeResponseTelemetry(req, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, freeTwinPeer)
  assert.equal(telemetry.pricing.inputUsdPerMillion, 0)
  assert.equal(telemetry.pricing.outputUsdPerMillion, 0)
  assert.equal(telemetry.pricing.cachedInputUsdPerMillion, null)
  assert.equal(telemetry.unitPriced, false)
  assert.equal(telemetry.estimatedCostUsd, 0)

  const buffered = attachAntseedTelemetryHeaders({}, freeTwinPeer, telemetry, 'r-free-twin', 10)
  assert.equal(buffered['x-antseed-input-usd-per-million'], '0')
  assert.equal(buffered['x-antseed-output-usd-per-million'], '0')
  assert.equal('x-antseed-cached-input-usd-per-million' in buffered, false)
  assert.equal(buffered['x-antseed-unit-priced'], '0')
  assert.equal(buffered['x-antseed-estimated-cost-usd'], '0.000000')

  const streamed = attachStreamingAntseedHeaders({}, freeTwinPeer, req)
  assert.equal(streamed['x-antseed-input-usd-per-million'], '0')
  assert.equal(streamed['x-antseed-output-usd-per-million'], '0')
  assert.equal('x-antseed-cached-input-usd-per-million' in streamed, false)
  assert.equal(streamed['x-antseed-unit-priced'], '0')
})

test('paid billing fallback uses active session tariff when discovery pricing changes and omits rate headers when unavailable', () => {
  // Discovery updates to higher rates ($9/$30/$0.9) while an open paid session still meters at $1/$2/$0.1.
  const sessionTariff = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.1 }
  const refreshedDiscoveryTwinPeer = {
    ...peer,
    providers: ['Mock', 'mock'],
    providerPricing: {
      Mock: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      mock: { services: { 'claude-sonnet-5': { inputUsdPerMillion: 9, outputUsdPerMillion: 30, cachedInputUsdPerMillion: 0.9 } } },
    },
  } as unknown as PeerInfo
  const twinReq: SerializedHttpRequest = {
    requestId: 'r-paid-fallback-session',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json', 'x-antseed-provider': 'mock' },
    body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-5', messages: [] })),
  }
  const computeWithSession = computeResponseTelemetry as (
    req: SerializedHttpRequest,
    res: { statusCode: number; headers: Record<string, string>; body: Uint8Array },
    selectedPeer: PeerInfo,
    activeSessionPricing?: { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number } | null,
  ) => ReturnType<typeof computeResponseTelemetry>
  const streamWithSession = attachStreamingAntseedHeaders as (
    upstreamHeaders: Record<string, string>,
    selectedPeer: PeerInfo,
    req: SerializedHttpRequest,
    firstTokenMs?: number,
    activeSessionPricing?: { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number } | null,
  ) => Record<string, string>

  // With active session tariff available: report session rates ($1/$2/$0.1), NOT refreshed discovery rates ($9/$30/$0.9).
  const withSession = computeWithSession(twinReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, refreshedDiscoveryTwinPeer, sessionTariff)
  assert.equal(withSession.pricing.inputUsdPerMillion, 1)
  assert.equal(withSession.pricing.outputUsdPerMillion, 2)
  assert.equal(withSession.pricing.cachedInputUsdPerMillion, 0.1)
  assert.equal(withSession.estimatedCostUsd, 3)
  const bufferedWithSession = attachAntseedTelemetryHeaders({}, refreshedDiscoveryTwinPeer, withSession, 'r-paid-fallback-session', 10)
  assert.equal(bufferedWithSession['x-antseed-input-usd-per-million'], '1')
  assert.equal(bufferedWithSession['x-antseed-output-usd-per-million'], '2')
  assert.equal(bufferedWithSession['x-antseed-cached-input-usd-per-million'], '0.1')
  const streamedWithSession = streamWithSession({}, refreshedDiscoveryTwinPeer, twinReq, 5, sessionTariff)
  assert.equal(streamedWithSession['x-antseed-input-usd-per-million'], '1')
  assert.equal(streamedWithSession['x-antseed-output-usd-per-million'], '2')
  assert.equal(streamedWithSession['x-antseed-cached-input-usd-per-million'], '0.1')

  // Without active session tariff: report fallback tariff as unknown and omit all rate headers (never reconstruct discovery rates).
  const withoutSession = computeWithSession(twinReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, refreshedDiscoveryTwinPeer, null)
  assert.equal(withoutSession.pricing.inputUsdPerMillion, null)
  assert.equal(withoutSession.pricing.outputUsdPerMillion, null)
  assert.equal(withoutSession.pricing.cachedInputUsdPerMillion, null)
  assert.equal(withoutSession.estimatedCostUsd, null)
  const bufferedUnknown = attachAntseedTelemetryHeaders({}, refreshedDiscoveryTwinPeer, withoutSession, 'r-paid-fallback-session', 10)
  assert.equal('x-antseed-input-usd-per-million' in bufferedUnknown, false)
  assert.equal('x-antseed-output-usd-per-million' in bufferedUnknown, false)
  assert.equal('x-antseed-cached-input-usd-per-million' in bufferedUnknown, false)
  assert.equal('x-antseed-estimated-cost-usd' in bufferedUnknown, false)
  const streamedUnknown = streamWithSession({}, refreshedDiscoveryTwinPeer, twinReq, 5, null)
  assert.equal('x-antseed-input-usd-per-million' in streamedUnknown, false)
  assert.equal('x-antseed-output-usd-per-million' in streamedUnknown, false)
  assert.equal('x-antseed-cached-input-usd-per-million' in streamedUnknown, false)

  // Same for a matched billing route whose provider lacks a pricing entry (`billingRoute.tokenPricing` unset).
  const noRoutePricePeer = {
    ...peer,
    providers: ['openai', 'other'],
    providerServiceApiProtocols: { openai: { services: { 'claude-sonnet-5': ['openai-chat-completions'] } } },
    providerPricing: { other: { services: { 'claude-sonnet-5': { inputUsdPerMillion: 9, outputUsdPerMillion: 30 } } } },
  } as unknown as PeerInfo
  const routeReq: SerializedHttpRequest = {
    requestId: 'r-route-no-price',
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
    body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-5', messages: [] })),
  }
  const routeWithSession = computeWithSession(routeReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, noRoutePricePeer, sessionTariff)
  assert.equal(routeWithSession.pricing.inputUsdPerMillion, 1)
  assert.equal(routeWithSession.pricing.outputUsdPerMillion, 2)
  const routeWithoutSession = computeWithSession(routeReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, noRoutePricePeer, null)
  assert.equal(routeWithoutSession.pricing.inputUsdPerMillion, null)
  assert.equal(routeWithoutSession.pricing.outputUsdPerMillion, null)
  const routeStreamedUnknown = streamWithSession({}, noRoutePricePeer, routeReq, 5, null)
  assert.equal('x-antseed-input-usd-per-million' in routeStreamedUnknown, false)
})

test('telemetry resolves service and route tariff from valid JSON body even with a non-JSON content-type, matching buyer-core billing', () => {
  const sessionDefault = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.1 }
  const routedPeer = {
    ...peer,
    providers: ['anthropic'],
    providerServiceApiProtocols: {
      anthropic: { services: { 'claude-sonnet-5': ['anthropic-messages'] } },
    },
    providerPricing: {
      anthropic: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: { 'claude-sonnet-5': { inputUsdPerMillion: 7, outputUsdPerMillion: 21, cachedInputUsdPerMillion: 0.7 } },
      },
    },
  } as unknown as PeerInfo
  const nonJsonReq: SerializedHttpRequest = {
    requestId: 'r-non-json-ct',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'text/plain', 'x-antseed-provider': 'anthropic' },
    body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-5', messages: [] })),
  }
  const telemetry = computeResponseTelemetry(nonJsonReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, routedPeer, sessionDefault)
  assert.equal(telemetry.pricing.service, 'claude-sonnet-5')
  assert.equal(telemetry.pricing.inputUsdPerMillion, 7)
  assert.equal(telemetry.pricing.outputUsdPerMillion, 21)
  assert.equal(telemetry.pricing.cachedInputUsdPerMillion, 0.7)
  const streamed = attachStreamingAntseedHeaders({}, routedPeer, nonJsonReq, 5, sessionDefault)
  assert.equal(streamed['x-antseed-service'], 'claude-sonnet-5')
  assert.equal(streamed['x-antseed-input-usd-per-million'], '7')
  assert.equal(streamed['x-antseed-output-usd-per-million'], '21')
  assert.equal(streamed['x-antseed-cached-input-usd-per-million'], '0.7')
})

test('telemetry uses the normalized trimmed service name for route tariffs and service header on space-padded model names (buffered and streamed)', () => {
  const sessionDefault = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.1 }
  const routedPeer = {
    ...peer,
    providers: ['anthropic'],
    providerServiceApiProtocols: {
      anthropic: { services: { 'claude-sonnet-5': ['anthropic-messages'] } },
    },
    providerPricing: {
      anthropic: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: { 'claude-sonnet-5': { inputUsdPerMillion: 7, outputUsdPerMillion: 21, cachedInputUsdPerMillion: 0.7 } },
      },
    },
  } as unknown as PeerInfo
  const paddedReq: SerializedHttpRequest = {
    requestId: 'r-padded-service',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json', 'x-antseed-provider': 'anthropic' },
    body: Buffer.from(JSON.stringify({ model: ' claude-sonnet-5 ', messages: [] })),
  }
  const telemetry = computeResponseTelemetry(paddedReq, { statusCode: 200, headers: { 'content-type': 'application/json' }, body }, routedPeer, sessionDefault)
  assert.equal(telemetry.pricing.service, 'claude-sonnet-5')
  assert.equal(telemetry.pricing.inputUsdPerMillion, 7)
  assert.equal(telemetry.pricing.outputUsdPerMillion, 21)
  assert.equal(telemetry.pricing.cachedInputUsdPerMillion, 0.7)

  const buffered = attachAntseedTelemetryHeaders({}, routedPeer, telemetry, 'r-padded-service', 10)
  assert.equal(buffered['x-antseed-service'], 'claude-sonnet-5')
  assert.equal(buffered['x-antseed-input-usd-per-million'], '7')
  assert.equal(buffered['x-antseed-output-usd-per-million'], '21')
  assert.equal(buffered['x-antseed-cached-input-usd-per-million'], '0.7')

  const streamed = attachStreamingAntseedHeaders({}, routedPeer, paddedReq, 5, sessionDefault)
  assert.equal(streamed['x-antseed-service'], 'claude-sonnet-5')
  assert.equal(streamed['x-antseed-input-usd-per-million'], '7')
  assert.equal(streamed['x-antseed-output-usd-per-million'], '21')
  assert.equal(streamed['x-antseed-cached-input-usd-per-million'], '0.7')
})
