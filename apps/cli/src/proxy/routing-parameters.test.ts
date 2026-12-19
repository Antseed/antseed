import assert from 'node:assert/strict'
import test from 'node:test'
import type { PeerInfo, ServiceCapabilityModality } from '@antseed/node'
import {
  findMissingRequiredParameters,
  findUnannouncedRequestParameters,
  lostAttachmentCount,
  parseRequiredParametersHeader,
  resolvePeerRoutePlan,
  type RoutePlanOptions,
} from './routing.js'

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

test('required parameters are checked against the exact service spelling before a case-insensitive match', () => {
  const peer = makePeer({
    providerServiceCapabilities: {
      openai: { services: { 'example-model': { supportedParameters: ['temperature'] }, 'Example-Model': { supportedParameters: ['top_p'] } } },
    },
  })
  assert.deepEqual(findMissingRequiredParameters(peer, 'openai', 'Example-Model', ['temperature']), ['temperature'])
  assert.deepEqual(findMissingRequiredParameters(peer, 'openai', 'Example-Model', ['top_p']), [])
  assert.deepEqual(findMissingRequiredParameters(peer, 'openai', 'example-model', ['temperature']), [])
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

type ServiceInputs = ServiceCapabilityModality[] | 'none'

/** Two offers whose provider and service names differ only in case, with their own prices and inputs. */
function caseCollidingPeer(imageUsd: number, textUsd: number, imageInputs: ServiceInputs = ['text', 'image'], textInputs: ServiceInputs = ['text']): PeerInfo {
  const price = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd })
  const capabilities = (inputs: ServiceInputs) => (inputs === 'none' ? {} : { inputs })
  return makePeer({
    providers: ['OpenAI', 'openai'],
    providerPricing: {
      OpenAI: { defaults: price(imageUsd), services: { 'example-model': price(imageUsd) } },
      openai: { defaults: price(textUsd), services: { 'Example-Model': price(textUsd) } },
    },
    providerServiceApiProtocols: {
      OpenAI: { services: { 'example-model': ['openai-chat-completions'] } },
      openai: { services: { 'Example-Model': ['openai-chat-completions'] } },
    },
    providerServiceCapabilities: {
      OpenAI: { services: { 'example-model': capabilities(imageInputs) } },
      openai: { services: { 'Example-Model': capabilities(textInputs) } },
    },
  })
}

test('a route plan carries the input modalities of the exact offer it selected', () => {
  const imagePlan = resolvePeerRoutePlan(caseCollidingPeer(1, 2), 'anthropic-messages', 'example-model', null)
  assert.equal(imagePlan?.serviceId, 'example-model')
  assert.equal(imagePlan?.selection?.targetProtocol, 'openai-chat-completions')
  assert.deepEqual(imagePlan?.inputModalities, ['text', 'image'])

  const textPlan = resolvePeerRoutePlan(caseCollidingPeer(2, 1), 'anthropic-messages', 'example-model', null)
  assert.equal(textPlan?.serviceId, 'Example-Model')
  assert.equal(textPlan?.selection?.targetProtocol, 'openai-chat-completions')
  assert.deepEqual(textPlan?.inputModalities, ['text'])
})

test('a route plan keeps unknown inputs unknown and announced empty inputs empty', () => {
  const missing = resolvePeerRoutePlan(caseCollidingPeer(1, 2, 'none'), 'anthropic-messages', 'example-model', null)
  assert.equal(missing?.serviceId, 'example-model')
  assert.equal(missing?.inputModalities, undefined)

  const empty = resolvePeerRoutePlan(caseCollidingPeer(1, 2, []), 'anthropic-messages', 'example-model', null)
  assert.deepEqual(empty?.inputModalities, [])
})

test('a provider-only fallback plan has no input modalities', () => {
  const plan = resolvePeerRoutePlan(caseCollidingPeer(1, 2), 'openai-chat-completions', 'other-model', null, { serviceFilterMode: 'lenient' })
  assert.equal(plan?.serviceId, null)
  assert.equal(plan?.inputModalities, undefined)
})

test('a route plan without a request protocol carries the chosen offer inputs', () => {
  const imagePlan = resolvePeerRoutePlan(caseCollidingPeer(1, 2), null, 'example-model', null)
  assert.equal(imagePlan?.serviceId, 'example-model')
  assert.deepEqual(imagePlan?.inputModalities, ['text', 'image'])
  const textPlan = resolvePeerRoutePlan(caseCollidingPeer(2, 1), null, 'example-model', null)
  assert.equal(textPlan?.serviceId, 'Example-Model')
  assert.deepEqual(textPlan?.inputModalities, ['text'])
})

test('a request with attachments prefers the offer that takes them over a cheaper one, after free routes', () => {
  const withImages = { attachmentModalities: ['image'] }
  assert.equal(resolvePeerRoutePlan(caseCollidingPeer(2, 1), 'anthropic-messages', 'example-model', null)?.serviceId, 'Example-Model')
  assert.equal(resolvePeerRoutePlan(caseCollidingPeer(2, 1), 'anthropic-messages', 'example-model', null, withImages)?.serviceId, 'example-model')
  // A free route still wins under preferFreeRoutes, even if it drops the attachments.
  const price = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd }, services: { 'example-model': { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } })
  const chat = { services: { 'example-model': ['openai-chat-completions' as const] } }
  const twoProviders = makePeer({
    providers: ['vision', 'openai'],
    providerPricing: { vision: price(2), openai: price(0) },
    providerServiceApiProtocols: { vision: chat, openai: chat },
    providerServiceCapabilities: {
      vision: { services: { 'example-model': { inputs: ['text', 'image'] } } },
      openai: { services: { 'example-model': { inputs: ['text'] } } },
    },
  })
  const planFor = (options: RoutePlanOptions) => resolvePeerRoutePlan(twoProviders, 'anthropic-messages', 'example-model', null, options)?.provider
  assert.equal(planFor(withImages), 'vision')
  assert.equal(planFor({ ...withImages, preferFreeRoutes: true }), 'openai')
})

test('lostAttachmentCount counts only what a translated route with known inputs drops', () => {
  const translated = resolvePeerRoutePlan(caseCollidingPeer(1, 2), 'anthropic-messages', 'example-model', null)
  assert.ok(translated?.selection?.requiresTransform)
  const withInputs = (inputModalities: string[] | undefined) => ({ ...translated, inputModalities })
  assert.equal(lostAttachmentCount({ ...translated, selection: { ...translated.selection, requiresTransform: false } }, ['image', 'pdf']), 0)
  assert.equal(lostAttachmentCount(withInputs(undefined), ['image', 'pdf']), 0)
  assert.equal(lostAttachmentCount(withInputs([]), ['image', 'pdf']), 2)
  assert.equal(lostAttachmentCount(withInputs([' Text ', 'IMAGE']), ['image', 'pdf']), 1)
  assert.equal(lostAttachmentCount(withInputs(['text']), ['image', 'pdf']), 2)
  assert.equal(lostAttachmentCount(withInputs(['text'])), 0)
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

