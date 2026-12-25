import assert from 'node:assert/strict'
import test from 'node:test'
import type { PeerInfo } from '@antseed/node'
import {
  detectToolResultImageKind,
  findMissingRequiredParameters,
  findUnannouncedRequestParameters,
  parseRequiredParametersHeader,
  peerHasEligibleCachedInputOffer,
  resolvePeerRoutePlan,
  routeSupportsToolResultImages,
} from './routing.js'
import { extractRequestBodyFields } from './service-api-adapter.js'

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value))

function makePeer(overrides: Partial<PeerInfo> = {}): PeerInfo {
  return {
    peerId: 'a'.repeat(40),
    lastSeen: 0,
    providers: ['openai'],
    ...overrides,
  } as PeerInfo
}

function makeRequest(body: unknown): { requestId: string; method: string; path: string; headers: Record<string, string>; body: Uint8Array } {
  return {
    requestId: 'req-1',
    method: 'POST',
    path: '/v1/images/generations',
    headers: { 'content-type': 'application/json' },
    body: encode(body),
  }
}

const imagePeer = makePeer({
  providerServiceCapabilities: {
    openai: {
      services: {
        'gpt-image-1': {
          outputs: ['image'],
          supportedParameters: ['background', 'output_format', 'quality', 'size'],
        },
      },
    },
  },
})

test('parses normalized required-parameter constraints and rejects malformed values', () => {
  assert.deepEqual(parseRequiredParametersHeader(undefined), [])
  assert.deepEqual(parseRequiredParametersHeader(' Moderation,moderation,output_format '), ['moderation', 'output_format'])
  assert.equal(parseRequiredParametersHeader('moderation,not valid'), null)
  assert.equal(parseRequiredParametersHeader(Array.from({ length: 17 }, (_, index) => `p${index}`).join(',')), null)
})

test('strict required parameters reject absent metadata and accept announced support', () => {
  assert.deepEqual(
    findMissingRequiredParameters(imagePeer, 'openai', 'gpt-image-1', ['quality', 'moderation']),
    ['moderation'],
  )
  assert.deepEqual(
    findMissingRequiredParameters(imagePeer, 'OpenAI', 'GPT Image 1', ['OUTPUT_FORMAT']),
    [],
  )
  assert.deepEqual(
    findMissingRequiredParameters(makePeer(), 'openai', 'gpt-image-1', ['moderation']),
    ['moderation'],
  )
})

test('flags parameters outside the announced list plus protocol baseline', () => {
  const unannounced = findUnannouncedRequestParameters(
    imagePeer,
    'openai',
    'gpt-image-1',
    'openai-images',
    makeRequest({ model: 'gpt-image-1', prompt: 'an ant', n: 2, size: '1024x1024', seed: 42, style: 'vivid' }),
  )
  assert.deepEqual(unannounced.sort(), ['seed', 'style'])
})

test('accepts requests that stay within the announced list', () => {
  const unannounced = findUnannouncedRequestParameters(
    imagePeer,
    'openai',
    'gpt-image-1',
    'openai-images',
    makeRequest({ model: 'gpt-image-1', prompt: 'an ant', background: 'transparent', output_format: 'webp' }),
  )
  assert.deepEqual(unannounced, [])
})

test('flags fal-video fields outside the endpoint input names, except the model', () => {
  const falPeer = makePeer({
    providers: ['fal-video'],
    providerServiceCapabilities: {
      'fal-video': { services: { 'fal-ai/kling-video/v3/pro/image-to-video': { outputs: ['video'], supportedParameters: ['end_image_url', 'prompt', 'start_image_url'] } } },
    },
  })
  const unannounced = findUnannouncedRequestParameters(
    falPeer,
    'fal-video',
    'fal-ai/kling-video/v3/pro/image-to-video',
    'fal-video',
    makeRequest({ model: 'fal-ai/kling-video/v3/pro/image-to-video', prompt: 'an ant', image_url: 'data:' }),
  )
  assert.deepEqual(unannounced, ['image_url'])
})

test('never flags when the peer announces no supportedParameters', () => {
  const silentPeer = makePeer({
    providerServiceCapabilities: {
      openai: { services: { 'gpt-image-1': { outputs: ['image'] } } },
    },
  })
  const request = makeRequest({ model: 'gpt-image-1', prompt: 'an ant', seed: 42 })
  assert.deepEqual(findUnannouncedRequestParameters(silentPeer, 'openai', 'gpt-image-1', 'openai-images', request), [])
  assert.deepEqual(findUnannouncedRequestParameters(makePeer(), 'openai', 'gpt-image-1', 'openai-images', request), [])
})

test('matches provider and service names case-insensitively', () => {
  const unannounced = findUnannouncedRequestParameters(
    imagePeer,
    'OpenAI',
    'GPT-Image-1',
    'openai-images',
    makeRequest({ model: 'gpt-image-1', prompt: 'an ant', seed: 42 }),
  )
  assert.deepEqual(unannounced, ['seed'])
})

test('checks multipart text fields and ignores file parts', () => {
  const boundary = 'test-boundary'
  const multipart = [
    `--${boundary}`,
    'content-disposition: form-data; name="model"',
    '',
    'gpt-image-1',
    `--${boundary}`,
    'content-disposition: form-data; name="seed"',
    '',
    '42',
    `--${boundary}`,
    'content-disposition: form-data; name="image"; filename="in.png"',
    'content-type: image/png',
    '',
    'binary-bytes',
    `--${boundary}--`,
    '',
  ].join('\r\n')
  const unannounced = findUnannouncedRequestParameters(
    imagePeer,
    'openai',
    'gpt-image-1',
    'openai-images',
    {
      requestId: 'req-2',
      method: 'POST',
      path: '/v1/images/edits',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: new TextEncoder().encode(multipart),
    },
  )
  assert.deepEqual(unannounced, ['seed'])
})

test('skips unparseable bodies and requests without a resolved service or protocol', () => {
  const rawRequest = {
    requestId: 'req-3',
    method: 'POST',
    path: '/v1/images/generations',
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode('not-json'),
  }
  assert.deepEqual(findUnannouncedRequestParameters(imagePeer, 'openai', 'gpt-image-1', 'openai-images', rawRequest), [])
  const request = makeRequest({ model: 'gpt-image-1', prompt: 'an ant', seed: 42 })
  assert.deepEqual(findUnannouncedRequestParameters(imagePeer, 'openai', null, 'openai-images', request), [])
  assert.deepEqual(findUnannouncedRequestParameters(imagePeer, 'openai', 'gpt-image-1', null, request), [])
})

test('detects images in tool results for Anthropic Messages and OpenAI Responses only', () => {
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [
      { type: 'text', text: 'ok' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    ] }] }],
  }), 'portable')
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'text only' }] }],
  }), 'none')
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    input: [{ type: 'function_call_output', call_id: 'c1', output: [
      { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' },
    ] }],
  }), 'portable')
  // Chat Completions tool messages are normalized to text-only by the adapter and must not trigger image preference.
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    messages: [{ role: 'tool', tool_call_id: 'c1', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }],
  }), 'none')
  assert.equal(detectToolResultImageKind(null), 'none')
  assert.equal(detectToolResultImageKind(extractRequestBodyFields(
    { 'content-type': 'application/json' },
    new TextEncoder().encode('{not-json'),
  )), 'none')

  // File-backed tool images are distinguished from portable inline/URL images so they do not trigger image-driven switching.
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [
      { type: 'image', source: { type: 'file', file_id: 'file_msg_1' } },
    ] }] }],
  }), 'file')
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    input: [{ type: 'function_call_output', call_id: 'c1', output: [
      { type: 'input_image', file_id: 'file_resp_1' },
    ] }],
  }), 'file')
  // Mixed portable + file-backed images (within one tool result or across tool results) give `'file'` precedence.
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    input: [{ type: 'function_call_output', call_id: 'c1', output: [
      { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' },
      { type: 'input_image', file_id: 'file_resp_mix' },
    ] }],
  }), 'file')
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }] },
      { type: 'tool_result', tool_use_id: 'c2', content: [{ type: 'image', source: { type: 'file', file_id: 'file_msg_mix' } }] },
    ] }],
  }), 'file')
  // Account-scoped file references outside tool results (replayed history) still return `'file'` even alongside a portable tool image.
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    input: [
      { role: 'user', content: [{ type: 'input_image', file_id: 'file_user_hist' }] },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' }] },
    ],
  }), 'file')
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    messages: [
      { role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file_doc_1' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }] }] },
    ],
  }), 'file')
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    input: [{ type: 'container_upload', file_id: 'file_upload_1' }],
  }), 'file')
  // Ordinary user-message portable images (no tool result, no file_id) do not trigger tool-result image switching.
  assert.equal(detectToolResultImageKind({
    model: 'example-model',
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' }] }],
  }), 'none')
})

test('resolvePeerRoutePlan prefers Responses/Messages image-capable offers and protocols without dropping fallbacks', () => {
  assert.equal(routeSupportsToolResultImages(['text', 'Image'], 'openai-responses'), true)
  assert.equal(routeSupportsToolResultImages(['text', 'image'], 'anthropic-messages'), true)
  assert.equal(routeSupportsToolResultImages(['text', 'image'], 'openai-chat-completions'), false)
  assert.equal(routeSupportsToolResultImages(['text'], 'openai-responses'), false)
  assert.equal(routeSupportsToolResultImages(undefined, 'openai-responses'), false)
  assert.equal(routeSupportsToolResultImages({ image: true }, 'openai-responses'), false)

  // Single multi-protocol offer advertising both Chat Completions and Responses:
  // with preferToolResultImages, picks Responses over Chat Completions' default fallback order.
  const multiProtoPeer = makePeer({
    providers: ['openai'],
    providerServiceApiProtocols: {
      openai: { services: { 'example-model': ['openai-chat-completions', 'openai-responses'] } },
    },
    providerServiceCapabilities: {
      openai: { services: { 'example-model': { inputs: ['text', 'image'] } } },
    },
  })
  assert.equal(
    resolvePeerRoutePlan(multiProtoPeer, 'anthropic-messages', 'example-model', null, { preferToolResultImages: true })?.selection?.targetProtocol,
    'openai-responses',
  )
  assert.equal(
    resolvePeerRoutePlan(multiProtoPeer, 'anthropic-messages', 'example-model', null)?.selection?.targetProtocol,
    'openai-chat-completions',
  )

  const multiOfferPeer = makePeer({
    providers: ['cheap-text', 'cheap-chat-vision', 'vision'],
    providerPricing: {
      'cheap-text': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { 'example-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      'cheap-chat-vision': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'example-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      vision: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 }, services: { 'example-model': { inputUsdPerMillion: 5, outputUsdPerMillion: 10 } } },
    },
    providerServiceApiProtocols: {
      'cheap-text': { services: { 'example-model': ['openai-responses'] } },
      'cheap-chat-vision': { services: { 'example-model': ['openai-chat-completions'] } },
      vision: { services: { 'example-model': ['openai-responses'] } },
    },
    providerServiceCapabilities: {
      'cheap-text': { services: { 'example-model': { inputs: ['text'] } } },
      'cheap-chat-vision': { services: { 'example-model': { inputs: ['text', 'image'] } } },
      vision: { services: { 'example-model': { inputs: ['text', 'image'] } } },
    },
  })

  // Normal routing: prefers the dearer Responses image-capable offer over both cheaper text-only and Chat Completions vision offers.
  const picked = resolvePeerRoutePlan(multiOfferPeer, 'anthropic-messages', 'example-model', null, {
    preferToolResultImages: true,
  })
  assert.equal(picked?.provider, 'vision')

  // Without preferToolResultImages: picks the cheapest offer.
  const cheapest = resolvePeerRoutePlan(multiOfferPeer, 'anthropic-messages', 'example-model', null)
  assert.equal(cheapest?.provider, 'cheap-text')

  // Under free-only routing: a paid image-capable offer must not hide the free text-only offer.
  const freeOnly = resolvePeerRoutePlan(multiOfferPeer, 'anthropic-messages', 'example-model', null, {
    preferFreeRoutes: true,
    preferToolResultImages: true,
  })
  assert.equal(freeOnly?.provider, 'cheap-text')

  // Text-only seller: soft preference still keeps the text-only offer routable.
  const textOnlyPeer = makePeer({
    providers: ['cheap-text'],
    providerServiceApiProtocols: { 'cheap-text': { services: { 'example-model': ['openai-responses'] } } },
    providerServiceCapabilities: { 'cheap-text': { services: { 'example-model': { inputs: ['text'] } } } },
  })
  const fallback = resolvePeerRoutePlan(textOnlyPeer, 'anthropic-messages', 'example-model', null, {
    preferToolResultImages: true,
  })
  assert.equal(fallback?.provider, 'cheap-text')

  // Multiple image offers with an eligibility predicate: skips an over-cap cheapest image offer
  // and picks the next eligible image offer rather than falling back to text-only.
  const tieredVisionPeer = makePeer({
    providers: ['overcap-vision', 'eligible-vision', 'cheap-text'],
    providerPricing: {
      'overcap-vision': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 6 }, services: { 'example-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 6 } } },
      'eligible-vision': { defaults: { inputUsdPerMillion: 4, outputUsdPerMillion: 4 }, services: { 'example-model': { inputUsdPerMillion: 4, outputUsdPerMillion: 4 } } },
      'cheap-text': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'example-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } },
    },
    providerServiceApiProtocols: {
      'overcap-vision': { services: { 'example-model': ['openai-responses'] } },
      'eligible-vision': { services: { 'example-model': ['openai-responses'] } },
      'cheap-text': { services: { 'example-model': ['openai-responses'] } },
    },
    providerServiceCapabilities: {
      'overcap-vision': { services: { 'example-model': { inputs: ['text', 'image'] } } },
      'eligible-vision': { services: { 'example-model': { inputs: ['text', 'image'] } } },
      'cheap-text': { services: { 'example-model': { inputs: ['text'] } } },
    },
  })
  const eligibleVision = resolvePeerRoutePlan(tieredVisionPeer, 'anthropic-messages', 'example-model', null, {
    preferToolResultImages: true,
    isOfferEligible: (_plan, offer) => (offer.outputUsdPerMillion ?? Infinity) <= 5,
  })
  assert.equal(eligibleVision?.provider, 'eligible-vision')

  // Provider readiness predicate: a rate-limited image offer yields to a ready sibling offer,
  // and preferredRoute preserves a stored continuation's owning provider over a cheaper sibling.
  const readyFallback = resolvePeerRoutePlan(multiOfferPeer, 'anthropic-messages', 'example-model', null, {
    preferToolResultImages: true,
    isOfferReady: (plan) => plan.provider !== 'vision',
  })
  assert.equal(readyFallback?.provider, 'cheap-text')

  const preservedOwner = resolvePeerRoutePlan(multiOfferPeer, 'openai-responses', 'example-model', null, {
    preferredRoute: { provider: 'vision', targetProtocol: 'openai-responses' },
  })
  assert.equal(preservedOwner?.provider, 'vision')

  // Strict preferredRoute returns null instead of falling back to a sibling provider when the owner is ineligible.
  assert.equal(
    resolvePeerRoutePlan(multiOfferPeer, 'openai-responses', 'example-model', null, {
      preferredRoute: { provider: 'vision', targetProtocol: 'openai-responses' },
      strictPreferredRoute: true,
      isOfferEligible: (plan) => plan.provider !== 'vision',
    }),
    null,
  )

  // Lenient strict preferredRoute preserves protocol-only native routes for unlisted models without widening to siblings.
  const protocolOnlyPeer = makePeer({
    providers: ['other-resp', 'owner-resp'],
    providerServiceApiProtocols: {
      'other-resp': { services: { 'listed-model': ['openai-responses'] } },
      'owner-resp': { services: { 'listed-model': ['openai-responses'] } },
    },
  })
  const strictProtocolOnly = resolvePeerRoutePlan(protocolOnlyPeer, 'openai-responses', 'unlisted-model', null, {
    serviceFilterMode: 'lenient',
    preferredRoute: { provider: 'owner-resp', targetProtocol: 'openai-responses' },
    strictPreferredRoute: true,
  })
  assert.equal(strictProtocolOnly?.provider, 'owner-resp')
  assert.equal(strictProtocolOnly?.serviceId, null)
  assert.equal(strictProtocolOnly?.selection?.targetProtocol, 'openai-responses')
  assert.equal(
    resolvePeerRoutePlan(protocolOnlyPeer, 'openai-responses', 'unlisted-model', null, {
      serviceFilterMode: 'lenient',
      preferredRoute: { provider: 'missing-resp', targetProtocol: 'openai-responses' },
      strictPreferredRoute: true,
    }),
    null,
  )

  // Cached-input detection inspects compatible hard-eligible offers before soft image narrowing.
  const cachedSiblingPeer = makePeer({
    providers: ['cached-text', 'uncached-vision'],
    providerPricing: {
      'cached-text': {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
        services: { 'example-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 } },
      },
      'uncached-vision': {
        defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 },
        services: { 'example-model': { inputUsdPerMillion: 5, outputUsdPerMillion: 10 } },
      },
    },
    providerServiceApiProtocols: {
      'cached-text': { services: { 'example-model': ['openai-responses'] } },
      'uncached-vision': { services: { 'example-model': ['openai-responses'] } },
    },
    providerServiceCapabilities: {
      'cached-text': { services: { 'example-model': { inputs: ['text'] } } },
      'uncached-vision': { services: { 'example-model': { inputs: ['text', 'image'] } } },
    },
  })
  assert.equal(peerHasEligibleCachedInputOffer(cachedSiblingPeer, 'anthropic-messages', 'example-model', null), true)
  assert.equal(
    peerHasEligibleCachedInputOffer(cachedSiblingPeer, 'anthropic-messages', 'example-model', null, {
      isOfferEligible: (plan) => plan.provider !== 'cached-text',
    }),
    false,
  )
})

