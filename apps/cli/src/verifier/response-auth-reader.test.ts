import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeHttpRequest, encodeHttpResponse, hashRequest, hashResponse, type PeerInfo, type StoredResponseAuth } from '@antseed/node'
import { resolvePeerRoutePlan } from '../proxy/routing.js'
import { AUDITED_MODELS, auditedServiceNames } from './audited-models.js'
import { createResponseAuthReader, validateStoredResponseAuth } from './response-auth-reader.js'

function responseAuth(overrides: Partial<StoredResponseAuth> = {}): StoredResponseAuth {
  const request = {
    requestId: 'request-1', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: Buffer.from('{}'),
  }
  const response = {
    requestId: 'request-1', statusCode: 200,
    headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}'),
  }
  return {
    version: 1,
    requestId: 'request-1',
    buyerPeerId: '11'.repeat(20),
    sellerPeerId: '22'.repeat(20),
    advertisedService: 'model-a',
    provider: 'test',
    statusCode: 200,
    requestHash: hashRequest(request),
    responseHash: hashResponse(response),
    responseStartedAt: 1,
    responseCompletedAt: 2,
    signature: `0x${'55'.repeat(65)}`,
    receivedAt: 3,
    verified: true,
    verificationError: null,
    requestPreimage: encodeHttpRequest(request),
    responsePreimage: encodeHttpResponse(response),
    ...overrides,
  }
}

test('ResponseAuth accepts only another spelling or an enrolled alias of the requested service', () => {
  const expected = {
    requestId: 'request-1', sellerPeerId: '22'.repeat(20), advertisedService: 'CLAUDE-OPUS-5.5',
    serviceAliases: ['claude-opus-5.5', 'claude-opus-5-5'],
  }
  const record = responseAuth({ advertisedService: 'claude-opus-5-5' })
  assert.equal(validateStoredResponseAuth(record, expected).status, 'verified')
  // Another spelling of the model needs no list; a name of its own (`opus-fast`) does.
  assert.equal(validateStoredResponseAuth(record, { ...expected, serviceAliases: [] }).status, 'verified')
  assert.equal(validateStoredResponseAuth({ ...record, advertisedService: 'provider/claude-opus-5-5' }, expected).status, 'verified')
  const renamed = { ...record, advertisedService: 'opus-fast' }
  assert.equal(validateStoredResponseAuth(renamed, { ...expected, serviceAliases: ['claude-opus-5.5', 'opus-fast'] }).status, 'verified')
  for (const serviceAliases of [[], ['other-model', 'opus-fast']]) {
    assert.equal(validateStoredResponseAuth(renamed, { ...expected, serviceAliases }).status, 'invalid')
  }
  assert.equal(validateStoredResponseAuth(record, { ...expected, advertisedService: 'other-model' }).status, 'invalid')
  for (const overrides of [
    { advertisedService: 'claude-opus-5-5-code' },
    { advertisedService: 'claude-opus-4-5' },
    { advertisedService: 'claude-sonnet-5-5' },
    { requestId: 'other-request' },
    { sellerPeerId: '33'.repeat(20) },
    { verified: false, verificationError: 'bad signature' },
    { requestPreimage: null },
    { responsePreimage: Buffer.from('tampered') },
  ]) {
    assert.equal(validateStoredResponseAuth({ ...record, ...overrides }, expected).status, 'invalid')
  }
})

test('ResponseAuth accepts the spelling the buyer proxy picks when a seller lists an audited model under two', () => {
  const respelled = Object.keys(AUDITED_MODELS).filter((model) => model.includes('.'))
  assert.ok(respelled.includes('gpt-6.2-sol') && respelled.includes('gpt-6.2-astra'))
  for (const model of respelled) {
    const dashed = model.replaceAll('.', '-')
    const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
    const seller = {
      peerId: '22'.repeat(20), lastSeen: 1, providers: ['test'],
      providerPricing: { test: { defaults: pricing, services: { [model]: pricing, [dashed]: pricing } } },
      providerServiceApiProtocols: { test: { services: { [model]: ['openai-chat-completions'], [dashed]: ['openai-chat-completions'] } } },
    } as unknown as PeerInfo
    const routed = resolvePeerRoutePlan(seller, 'openai-chat-completions', model, null, { serviceFilterMode: 'lenient' })?.serviceId
    assert.equal(routed, dashed, 'at one price the proxy sends the dashed name, and the seller signs what it was sent')
    const result = validateStoredResponseAuth(responseAuth({ advertisedService: routed }), {
      requestId: 'request-1', sellerPeerId: '22'.repeat(20), advertisedService: model, serviceAliases: auditedServiceNames(model),
    })
    assert.equal(result.status, 'verified', result.failureReason ?? model)
  }
})

test('ResponseAuth reader polls until the record is available', async () => {
  let calls = 0
  const reader = createResponseAuthReader({
    getResponseAuth() {
      calls += 1
      return calls < 3 ? null : responseAuth()
    },
  }, 1_000, async () => undefined)
  const result = await reader.waitForVerified({
    requestId: 'request-1', sellerPeerId: '22'.repeat(20), advertisedService: 'model-a',
  })
  assert.equal(calls, 3)
  assert.equal(result.status, 'verified')
  assert.ok(result.signedPreimages?.responseAuthSigningBase64)
})

test('ResponseAuth validation rejects missing or tampered exact preimages', () => {
  const expected = { requestId: 'request-1', sellerPeerId: '22'.repeat(20), advertisedService: 'model-a' }
  const missing = validateStoredResponseAuth(responseAuth({ requestPreimage: null }), expected)
  assert.equal(missing.status, 'invalid')
  assert.match(missing.failureReason ?? '', /missing exact signed/)
  const tampered = validateStoredResponseAuth(responseAuth({ responsePreimage: Buffer.from('tampered') }), expected)
  assert.equal(tampered.status, 'invalid')
  assert.match(tampered.failureReason ?? '', /missing exact signed/)
})

test('ResponseAuth reader reports a missing record at timeout', async () => {
  const reader = createResponseAuthReader({ getResponseAuth: () => null}, 0)
  const result = await reader.waitForVerified({
    requestId: 'request-1', sellerPeerId: '22'.repeat(20), advertisedService: 'model-a',
  })
  assert.equal(result.status, 'missing')
})

test('ResponseAuth reader stops when the seller audit is aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  const reader = createResponseAuthReader({ getResponseAuth: () => null}, 10_000)
  const result = await reader.waitForVerified({
    requestId: 'request-1', sellerPeerId: '22'.repeat(20), advertisedService: 'model-a',
    signal: controller.signal,
  })
  assert.equal(result.status, 'missing')
  assert.match(result.failureReason ?? '', /deadline exceeded/)
})

for (const [name, record] of [
  ['unverified', responseAuth({ verified: false, verificationError: 'bad signature' })],
  ['wrong-request', responseAuth({ requestId: 'request-2' })],
  ['wrong-seller', responseAuth({ sellerPeerId: '33'.repeat(20) })],
  ['wrong-service', responseAuth({ advertisedService: 'model-b' })],
] as const) {
  test(`ResponseAuth validation rejects ${name} records`, () => {
    const result = validateStoredResponseAuth(record, {
      requestId: 'request-1', sellerPeerId: '22'.repeat(20), advertisedService: 'model-a',
    })
    assert.equal(result.status, 'invalid')
    assert.ok(result.failureReason)
  })
}
