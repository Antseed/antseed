import assert from 'node:assert/strict'
import test from 'node:test'
import type { SerializedHttpRequest, ServiceCapabilities } from '@antseed/node'
import { canonicalModelKey } from '@antseed/node/model-identity'
import type { BuyerReasoningEffortConfig } from '../config/types.js'
import { addsReasoningEffort } from '../reasoning-effort.js'
import type { ServiceApiProtocol } from './service-api-adapter.js'
import {
  applyDefaultReasoningEffort,
  reasoningEffortLevels,
  type DefaultReasoningEffortInput,
} from './default-reasoning-effort.js'

const CONFIG: BuyerReasoningEffortConfig = {
  default: 'medium',
  models: { 'model-b': 'high', 'model-c': 'off', 'model-d': 'max' },
}
const LISTS_ALL: ServiceCapabilities = { reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'max'] }

const PATHS: Record<string, string> = {
  'openai-chat-completions': '/v1/chat/completions',
  'openai-responses': '/v1/responses',
}

function request(body: unknown, raw?: string, path = '/v1/chat/completions', method = 'POST'): SerializedHttpRequest {
  const bytes = Buffer.from(raw ?? JSON.stringify(body))
  return {
    requestId: 'request-1',
    method,
    path,
    headers: { 'content-type': 'application/json', 'content-length': String(bytes.length) },
    body: new Uint8Array(bytes),
  }
}

function input(
  overrides: Partial<Omit<DefaultReasoningEffortInput, 'config' | 'capabilities'>> & {
    config?: BuyerReasoningEffortConfig | null
    capabilities?: ServiceCapabilities
    body?: unknown
    path?: string
  },
): DefaultReasoningEffortInput {
  const { body, path, config = CONFIG, ...rest } = overrides
  const capabilities = 'capabilities' in overrides ? overrides.capabilities : LISTS_ALL
  const requestProtocol = rest.requestProtocol === undefined ? 'openai-chat-completions' : rest.requestProtocol
  return {
    config: config && reasoningEffortLevels(config),
    header: undefined,
    model: 'model-a',
    requestProtocol,
    targetProtocol: requestProtocol,
    request: request(body ?? { model: 'model-a', messages: [] }, undefined, path ?? PATHS[requestProtocol ?? ''] ?? '/v1/chat/completions'),
    ...rest,
    capabilities: () => capabilities,
  }
}

function sentBody(result: { request: SerializedHttpRequest }): Record<string, unknown> {
  return JSON.parse(Buffer.from(result.request.body).toString('utf8')) as Record<string, unknown>
}

function assertUntouched(value: DefaultReasoningEffortInput, label?: string): void {
  const result = applyDefaultReasoningEffort(value)
  assert.equal(result.request, value.request, label)
  assert.equal(result.added, null, label)
}

test('returns the same request object when the setting is off', () => {
  assertUntouched(input({ config: { default: 'off', models: {} }, capabilities: { reasoningEfforts: ['off'] } }))
})

test('the setting is copied by canonical model key, with "off" as no level', () => {
  const levels = reasoningEffortLevels({ default: 'Off', models: { 'vendor/Model-B': 'low', 'model-c': 'OFF' } })
  assert.equal(levels.default, null)
  assert.deepEqual([...levels.models], [[canonicalModelKey('model-b'), 'low'], [canonicalModelKey('model-c'), null]])
})

test('a setting adds an effort when the default or any model has a level', () => {
  assert.equal(addsReasoningEffort({ default: 'off', models: {} }), false)
  assert.equal(addsReasoningEffort({ default: 'OFF', models: { 'model-a': 'Off' } }), false)
  assert.equal(addsReasoningEffort({ default: 'medium', models: { 'model-a': 'off' } }), true)
  assert.equal(addsReasoningEffort({ default: 'off', models: { 'model-a': 'low' } }), true)
})

test('adds the default effort to a chat request that names none', () => {
  const original = { model: 'model-a', messages: [{ role: 'user', content: 'hi' }], temperature: 0.2 }
  const result = applyDefaultReasoningEffort(input({ body: original }))
  assert.equal(result.added, 'medium')
  const body = sentBody(result)
  assert.equal(body['reasoning_effort'], 'medium')
  const { reasoning_effort: _effort, ...rest } = body
  assert.deepEqual(rest, original)
  assert.equal(result.request.headers['content-length'], String(result.request.body.length))
})

test('adds the effort inside an existing responses reasoning object', () => {
  const result = applyDefaultReasoningEffort(input({
    requestProtocol: 'openai-responses',
    body: { model: 'model-a', input: 'hi', reasoning: { summary: 'auto' } },
  }))
  assert.equal(result.added, 'medium')
  assert.deepEqual(sentBody(result)['reasoning'], { summary: 'auto', effort: 'medium' })
})

test('creates the responses reasoning object when there is none', () => {
  const result = applyDefaultReasoningEffort(input({
    requestProtocol: 'openai-responses',
    body: { model: 'model-a', input: 'hi' },
  }))
  assert.equal(result.added, 'medium')
  assert.deepEqual(sentBody(result)['reasoning'], { effort: 'medium' })
})

test("never replaces a client's own effort", () => {
  const cases: Array<[string, ServiceApiProtocol, unknown]> = [
    ['chat effort', 'openai-chat-completions', { model: 'model-a', reasoning_effort: 'low' }],
    ['chat null effort', 'openai-chat-completions', { model: 'model-a', reasoning_effort: null }],
    ['responses effort', 'openai-responses', { model: 'model-a', reasoning: { effort: 'high' } }],
    ['responses null effort', 'openai-responses', { model: 'model-a', reasoning: { effort: null } }],
    ['responses null reasoning', 'openai-responses', { model: 'model-a', reasoning: null }],
  ]
  for (const [label, protocol, body] of cases) {
    for (const targetProtocol of ['openai-chat-completions', 'openai-responses'] as const) {
      assertUntouched(input({ requestProtocol: protocol, targetProtocol, body }), `${label} \u2192 ${targetProtocol}`)
    }
  }
})

test('leaves a request that carries another reasoning control untouched', () => {
  const controls: Array<Record<string, unknown>> = [
    { thinking: { type: 'enabled' } },
    { enable_thinking: false },
    { thinking_budget: 1024 },
    { thinking_config: { budget: 0 } },
    { include_reasoning: false },
    { think: false },
    { chat_template_kwargs: { enable_thinking: false } },
    { chat_template_kwargs: { thinking: false } },
    { venice_parameters: { disable_thinking: true } },
  ]
  for (const extra of controls) {
    for (const protocol of ['openai-chat-completions', 'openai-responses'] as const) {
      assertUntouched(input({ requestProtocol: protocol, body: { model: 'model-a', ...extra } }), `${protocol} ${JSON.stringify(extra)}`)
    }
  }
  assertUntouched(input({ body: { model: 'model-a', reasoning: { enabled: true } } }), 'chat reasoning object')
  // Other template arguments are not a reasoning choice.
  assert.equal(applyDefaultReasoningEffort(input({ body: { model: 'model-a', chat_template_kwargs: { foo: 1 } } })).added, 'medium')
})

test('adds nothing to a seller that announces no list', () => {
  assertUntouched(input({ capabilities: undefined }))
  assertUntouched(input({ capabilities: { reasoning: true } }))
  assertUntouched(input({ capabilities: { reasoning: false } }))
})

test("sends a level only when the seller's list has exactly that level", () => {
  const added = (model: string, capabilities: ServiceCapabilities) =>
    applyDefaultReasoningEffort(input({ model, capabilities })).added
  assert.equal(added('model-a', { reasoningEfforts: ['low', 'medium', 'high'] }), 'medium')
  assert.equal(added('model-a', { reasoningEfforts: ['low', 'high', 'max'] }), null, 'no substitute level')
  assert.equal(added('model-a', { reasoningEfforts: [] }), null, 'an empty list allows none')
  assert.equal(added('model-d', { reasoningEfforts: ['high', 'max'] }), 'max')
  assert.equal(added('model-a', { reasoningEfforts: ['Medium'] }), null, 'labels match exactly')
})

test('a model listed in models ignores the default', () => {
  const result = applyDefaultReasoningEffort(input({ model: 'model-b' }))
  assert.equal(result.added, 'high')
  assert.equal(sentBody(result)['reasoning_effort'], 'high')
  assertUntouched(input({ model: 'model-c' }))
  const vendorKey = applyDefaultReasoningEffort(input({
    config: { default: 'off', models: { 'vendor/model-b': 'low' } },
    model: 'model-b',
  }))
  assert.equal(vendorKey.added, 'low')
})

test('the request header only turns the setting off for one request', () => {
  assertUntouched(input({ header: 'off' }))
  assertUntouched(input({ header: ' off ' }))
  // Any other value is ignored: it neither picks a level nor turns the setting off.
  for (const header of ['high', 'not a level', '']) {
    assert.equal(applyDefaultReasoningEffort(input({ header })).added, 'medium', JSON.stringify(header))
    assertUntouched(input({ header, model: 'model-c' }), JSON.stringify(header))
    assertUntouched(input({ header, config: null }), JSON.stringify(header))
  }
})

test('what a seller announces is not read when there is no level to add', () => {
  const capabilities = () => assert.fail('read')
  for (const [label, value] of [
    ['no setting', input({ config: null })],
    ['setting off', input({ config: { default: 'off', models: {} } })],
    ['header off', input({ header: 'off' })],
    ['another path', input({ path: '/v1/embeddings' })],
    ['a messages seller', input({ targetProtocol: 'anthropic-messages' })],
  ] as const) assertUntouched({ ...value, capabilities }, label)
})

test('off means off in any letter case, in the setting and in the header', () => {
  for (const off of ['OFF', 'Off', 'oFf']) {
    const capabilities = { reasoningEfforts: [off, 'medium'] }
    assertUntouched(input({ config: { default: off, models: {} }, capabilities }), `default ${off}`)
    assertUntouched(input({ config: { default: 'medium', models: { 'model-a': off } }, capabilities }), `model ${off}`)
    assertUntouched(input({ header: off, capabilities }), `header ${off}`)
  }
})

test('a level that is not visible ASCII is never added', () => {
  for (const level of ['\u81ea\u52d5', 'caf\u00e9', 'very high']) {
    const capabilities = { reasoningEfforts: [level] }
    assertUntouched(input({ config: { default: level, models: {} }, capabilities }), `default ${level}`)
  }
})

test('a request that fits the size limit is not pushed over it', () => {
  const raw = '{"model":"model-a","messages":[]}'
  const grown = raw.length + '"reasoning_effort":"medium",'.length
  assertUntouched(input({ request: request(null, raw), maxBodyBytes: raw.length }), 'no room')
  assertUntouched(input({ request: request(null, raw), maxBodyBytes: grown - 1 }), 'one byte short')
  assert.equal(applyDefaultReasoningEffort(input({ request: request(null, raw), maxBodyBytes: grown })).added, 'medium')
  assert.equal(applyDefaultReasoningEffort(input({ request: request(null, raw) })).added, 'medium', 'no limit')
})

test('adds nothing when either side speaks anthropic messages', () => {
  assertUntouched(input({ requestProtocol: 'anthropic-messages', targetProtocol: 'openai-chat-completions', path: '/v1/messages' }))
  assertUntouched(input({ requestProtocol: 'anthropic-messages', targetProtocol: 'anthropic-messages', path: '/v1/messages' }))
  assertUntouched(input({ requestProtocol: 'openai-chat-completions', targetProtocol: 'anthropic-messages' }))
  assertUntouched(input({ requestProtocol: 'openai-responses', targetProtocol: 'anthropic-messages' }))
})

test('adds nothing to requests that are not chat or responses', () => {
  for (const protocol of ['openai-images', 'openai-audio-speech', null] as const) {
    assertUntouched(input({ requestProtocol: protocol, targetProtocol: protocol }), String(protocol))
  }
})

test('adds only to a POST on the create paths, with or without a query or trailing slash', () => {
  const responses = (path: string, method = 'POST') => applyDefaultReasoningEffort(input({
    requestProtocol: 'openai-responses',
    request: request({ model: 'model-a', input: 'hi' }, undefined, path, method),
  })).added
  assert.equal(responses('/v1/responses'), 'medium')
  assert.equal(responses('/v1/responses/'), 'medium')
  assert.equal(responses('/v1/responses?stream=true'), 'medium')
  assert.equal(responses('/v1/responses/compact'), null)
  assert.equal(responses('/v1/responses/input_tokens'), null)
  assert.equal(responses('/v1/responses/resp_1'), null)
  assert.equal(responses('/v1/responses', 'GET'), null)
  assert.equal(applyDefaultReasoningEffort(input({ path: '/v1/chat/completions/' })).added, 'medium')
  assert.equal(applyDefaultReasoningEffort(input({ path: '/v1/chat/completions/chatcmpl-1' })).added, null)
})

test('a body that is not a JSON object is returned as is', () => {
  assertUntouched(input({ request: request(['model-a']) }))
  assertUntouched(input({ request: request(null, 'not json at all') }))
})

test("the level is inserted into the client's own bytes, which stay as sent", () => {
  const members = ' "seed" : 9223372036854775807,  "model":"model-a","temperature":0.50, "model":"model-a", "note":"\u00e9" }'
  for (const [protocol, member] of [
    ['openai-chat-completions', '"reasoning_effort":"medium"'],
    ['openai-responses', '"reasoning":{"effort":"medium"}'],
  ] as const) {
    const sent = applyDefaultReasoningEffort(input({ requestProtocol: protocol, request: request(null, `\n {${members}`, PATHS[protocol]) })).request
    assert.equal(Buffer.from(sent.body).toString('utf8'), `\n {${member},${members}`)
    assert.equal(sent.headers['content-length'], String(sent.body.length))
    const empty = applyDefaultReasoningEffort(input({ requestProtocol: protocol, request: request(null, '{ }', PATHS[protocol]) })).request
    assert.equal(Buffer.from(empty.body).toString('utf8'), `{${member} }`)
  }
})

test("the level goes into the client's own responses reasoning object, whatever else looks like it", () => {
  const responses = (raw: string) => input({ requestProtocol: 'openai-responses', request: request(null, raw, '/v1/responses') })
  const nested = '"tools":[{"parameters":{"reasoning":{"type":"object"},"max":9223372036854775807}}]'
  const text = '"input":"say \\"reasoning\\": { \u00e9 }"'
  // Each `^` is where the level goes.
  for (const marked of [
    `{${nested},${text}, "reasoning" : {^ "summary":"auto" }}`,
    `{"reasoning":{^"summary":"auto","x":{"reasoning":{"a":1}}},${text},${nested}}`,
    `{"a\\"reasoning":{"b":1},"model":"reasoning","reasoning":{"summary":"auto"},"reasoning":{^"summary":null}}`,
    `{"reasoning":{^},${nested}}`,
    `{"re\\u0061soning":{^"summary":"auto"},${nested}}`,
    `{"model":"model-a\\\\","input":[{"reasoning":{"a":1}},"}]"],"reasoning":{^"summary":"auto"}}`,
  ]) {
    const raw = marked.replace('^', '')
    const result = applyDefaultReasoningEffort(responses(raw))
    assert.equal(Buffer.from(result.request.body).toString('utf8'), marked.replace('^', raw.includes('"reasoning":{}') ? '"effort":"medium"' : '"effort":"medium",'))
    assert.equal(result.added, 'medium')
    assert.equal(result.request.headers['content-length'], String(result.request.body.length))
  }
})

test('many tools with a reasoning property do not make the body parsed again for each', (t) => {
  const tools = Array.from({ length: 200 }, (_, i) => ({ type: 'function', name: `tool-${i}`, parameters: { properties: { reasoning: { type: 'string' } } } }))
  const raw = JSON.stringify({ model: 'model-a', input: 'hi', tools, reasoning: { summary: 'auto' } })
  const value = input({ requestProtocol: 'openai-responses', request: request(null, raw, '/v1/responses') })
  const parse = t.mock.method(JSON, 'parse')
  const result = applyDefaultReasoningEffort(value)
  const parsed = parse.mock.calls.filter((call) => String(call.arguments[0]).length > 1000).length
  parse.mock.restore()
  assert.equal(Buffer.from(result.request.body).toString('utf8'), raw.replace('"reasoning":{"summary"', '"reasoning":{"effort":"medium","summary"'))
  assert.equal(parsed, 1)
})
