import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { SellerModelHealth } from '../gateway/console-api/types.js'
import { writeSellerFixture } from './fixture.js'
import { announcedServices, parseAnnouncedServices, sellerRecommendations, type AnnouncedService } from './recommendations.js'
import { SellerMonitor } from './service.js'

const health = (service: string, status: SellerModelHealth['status'], extra: Partial<SellerModelHealth> = {}): SellerModelHealth => ({
  provider: 'openai', providerId: 'openai', service, status, reason: null, consecutiveFailures: 0, failingSince: null, checkedAt: 1, source: 'probe',
  lastTrafficAt: null, lastProbeAt: 1, lastStatusCode: null, lastDetail: null, ...extra,
})
const chat = (service: string, capabilities: AnnouncedService['capabilities'] = {}): AnnouncedService => ({ provider: 'openai', service, protocols: ['openai-chat-completions'], capabilities })
const image = (service: string, capabilities: AnnouncedService['capabilities']): AnnouncedService => ({ provider: 'fal', service, protocols: ['openai-images'], capabilities: { outputs: ['image'], ...capabilities } })
const complete = { contextWindow: 128_000, maxOutputTokens: 8_192, toolUse: true, structuredOutput: false, reasoning: false, quantization: 'fp8' }
const run = (announced: AnnouncedService[] | null, models: SellerModelHealth[] = []) => sellerRecommendations({ models, announced })
const find = (items: ReturnType<typeof run>, id: string) => items.find((item) => item.id === id)

test('a complete, healthy seller has nothing to do', () => {
  const reasoner = chat('model-b', { ...complete, reasoning: true, reasoningEfforts: ['low'] })
  const images = [image('image-a', { inputs: ['text'] }), image('image-b', { inputs: ['image'], supportedParameters: ['image'] })]
  assert.deepEqual(run([chat('model-a', complete), reasoner, ...images], [health('model-a', 'healthy')]), [])
})

test('failing models come first; the log command only when a buyer request failed', () => {
  const probe = run(null, [health('model-a', 'failing', { lastStatusCode: 402, lastDetail: 'HTTP 402: no credit' }), health('model-b', 'healthy')])
  assert.equal(probe.length, 1)
  assert.deepEqual([probe[0]!.group, probe[0]!.title, probe[0]!.summary, probe[0]!.snippet], ['fix', 'model-a is failing its health check', 'HTTP 402: no credit', null])
  assert.match(probe[0]!.detail, /Top up your upstream account/)
  const traffic = run([chat('model-b')], [health('model-a', 'failing', { source: 'traffic' }), health('model-b', 'failing')])
  assert.equal(traffic[0]!.title, '2 models are failing their health checks')
  assert.equal(traffic[0]!.snippet, 'antseed seller logs --errors --model model-a')
  const odd = run(null, [health("it's $(whoami); x", 'failing', { source: 'traffic' })])
  assert.equal(odd[0]!.snippet, `antseed seller logs --errors --model 'it'\\''s $(whoami); x'`, 'a model name never runs as shell code')
})

test('image edits: only image models that take images and do not list the parameter, keeping what they list', () => {
  const items = run([
    image('edits', { inputs: ['text', 'image'], supportedParameters: ['size', 'n'] }),
    image('fine', { inputs: ['text', 'image'], supportedParameters: ['Image'] }),
    image('generate-only', { inputs: ['text'] }),
    chat('vision', { ...complete, inputs: ['text', 'image'] }),
  ])
  assert.deepEqual(find(items, 'image-edits')!.models, ['edits'])
  assert.equal(find(items, 'image-edits')!.group, 'fix')
  assert.equal(find(items, 'image-edits')!.snippet, '"supportedParameters": ["image", "size", "n"]')
  const different = run([image('a', { inputs: ['image'], supportedParameters: ['size'] }), image('b', { inputs: ['image'], supportedParameters: ['seed'] })])
  assert.equal(find(different, 'image-edits')!.snippet, null, 'one model\'s list is not suggested for another')
})

test('image edits: a model that lists no parameters gets no line to copy, since a list in config.json replaces the ones its plugin finds', () => {
  const unlisted = image('a', { inputs: ['image'] })
  const empty = image('b', { inputs: ['image'], supportedParameters: [] })
  const edits = (...services: AnnouncedService[]) => find(run(services), 'image-edits')!
  assert.equal(edits(unlisted).snippet, null)
  assert.equal(edits(empty).snippet, '"supportedParameters": ["image"]')
  assert.equal(edits(empty, unlisted).snippet, null)
  assert.match(edits(unlisted).detail, /with every other parameter the model takes/)
  assert.match(edits(empty).detail, /keep the parameters you already list/)
})

test('a failed account check without a status still gets the right advice, from its reason', () => {
  const detail = (reason: string) => run(null, [health('model-a', 'failing', { reason, lastStatusCode: null })])[0]!.detail
  assert.match(detail('out_of_credit'), /Top up your upstream account/)
  assert.match(detail('auth'), /API key/)
  assert.match(detail('model_unavailable'), /model id/)
  assert.match(detail('unreachable'), /Check that the upstream is up/)
})

test('a model under two providers names the one concerned, and only then', () => {
  const down = health('model-a', 'failing', { providerId: 'upstream-a' })
  const names = (other: SellerModelHealth['status']) => run(null, [down, health('model-a', other, { providerId: 'upstream-b' })])[0]!
  assert.equal(names('healthy').title, 'model-a (upstream-a) is failing its health check')
  assert.equal(names('failing').title, 'model-a is failing its health check')
  const edits = (provider: string, supportedParameters: string[]) => ({ ...image('edits', { inputs: ['image'], supportedParameters }), provider })
  assert.deepEqual(find(run([edits('upstream-a', ['size']), edits('upstream-b', ['image'])]), 'image-edits')!.models, ['edits (upstream-a)'])
})

test('image edits: a full parameter list gets no line to copy, since one more would be rejected', () => {
  const parameters = (count: number) => Array.from({ length: count }, (_, index) => `p${index}`)
  const edits = (count: number) => find(run([image('edits', { inputs: ['image'], supportedParameters: parameters(count) })]), 'image-edits')!
  assert.equal(edits(31).snippet!.split(',').length, 32)
  assert.equal(edits(32).snippet, null)
  assert.match(edits(32).detail, /drop one where the list already has 32/)
})

test('reasoning levels: asked of reasoning models only, and an empty list is an answer', () => {
  const items = run([chat('unlisted', { reasoning: true }), chat('none', { reasoning: true, reasoningEfforts: [] }), chat('unknown')])
  assert.deepEqual(find(items, 'reasoning-levels')!.models, ['unlisted'])
  assert.equal(find(run([chat('unknown')]), 'reasoning-levels'), undefined)
})

test('reasoning levels: a known reasoning model counts when the seller says nothing, not when it says no', () => {
  const listed = chat('model-a', { reasoning: true, reasoningEfforts: ['low'] })
  const item = find(run([listed, chat('claude-opus-4.6')]), 'reasoning-levels')!
  assert.deepEqual([item.group, item.models], ['new', ['claude-opus-4.6']])
  assert.match(item.detail, /reasoning to true/)
  assert.equal(find(run([listed, chat('claude-opus-4.6', { reasoning: false })]), 'reasoning-levels'), undefined)
  assert.doesNotMatch(find(run([chat('model-b', { reasoning: true })]), 'reasoning-levels')!.detail, /reasoning to true/)
})

test('JSON output, precision and limits: per model, once per name, text models only', () => {
  const items = run([
    chat('gpt-oss-120b', { contextWindow: 1, toolUse: false }), { ...chat('gpt-oss-120b'), provider: 'second' }, chat('claude-opus-4.6', complete),
    { provider: 'v', service: 'video', protocols: ['fal-video'], capabilities: {} }, { provider: 'r', service: 'router', protocols: ['irp-suggest'], capabilities: {} },
  ])
  assert.deepEqual(find(items, 'json-output')!.models, ['gpt-oss-120b'])
  assert.deepEqual(find(items, 'precision')!.models, ['gpt-oss-120b'])
  assert.deepEqual(find(items, 'listing')!.models, ['gpt-oss-120b'])
  assert.equal(find(items, 'listing')!.summary, 'Not stated: context window, maximum output and tool use')
  assert.equal(find(run([chat('claude-opus-4.6')]), 'precision'), undefined, 'a closed model has no precision to state')
})

test('values only the upstream knows are never offered to copy, and the fields are named', () => {
  const items = run([chat('gpt-oss-120b', { reasoning: true })])
  const fields = { 'reasoning-levels': ['reasoningEfforts'], 'json-output': ['structuredOutput'], precision: ['quantization'], listing: ['contextWindow', 'maxOutputTokens', 'toolUse'] }
  assert.deepEqual(items.map((item) => item.id), Object.keys(fields))
  for (const item of items) {
    assert.equal(item.snippet, null, item.id)
    for (const field of fields[item.id as keyof typeof fields]) assert.ok(item.detail.includes(field), `${item.id} names ${field}`)
  }
})

test('the seller records what the checks read, and an older state file is unknown, not empty', () => {
  const services = announcedServices([{
    name: 'openai', services: ['model-a', 'model-b'], serviceApiProtocols: { 'model-a': ['openai-chat-completions'] },
    serviceCapabilities: { 'model-a': { toolUse: true, speech: { voices: ['v'] } } },
  }], ['my-upstream'])
  assert.deepEqual(services, [
    { provider: 'my-upstream', service: 'model-a', protocols: ['openai-chat-completions'], capabilities: { toolUse: true } },
    { provider: 'my-upstream', service: 'model-b', protocols: [], capabilities: {} },
  ])
  assert.deepEqual(parseAnnouncedServices(JSON.parse(JSON.stringify(services))), services)
  assert.equal(parseAnnouncedServices(undefined), null)
})

test('malformed capabilities in the state file count as not stated and never break the checks', () => {
  const parsed = parseAnnouncedServices([
    { provider: 'fal', service: 'image-a', protocols: ['openai-images'], capabilities: { inputs: ['image', null], outputs: 7, supportedParameters: [5, 'size', null] } },
    { provider: 'fal', service: 'image-b', protocols: ['openai-images'], capabilities: { inputs: ['image'], supportedParameters: 'image' } },
    { provider: 'openai', service: 'model-a', protocols: 'x', capabilities: { outputs: { text: true }, contextWindow: '128000', maxOutputTokens: null, quantization: 8, reasoning: 'yes', reasoningEfforts: 'low', toolUse: 1, structuredOutput: 'true' } },
    { provider: 'openai', service: 'model-b', capabilities: 'none' },
  ])!
  assert.deepEqual(parsed.map((entry) => entry.capabilities), [{ inputs: ['image'], supportedParameters: ['size'] }, { inputs: ['image'] }, {}, {}])
  const items = run(parsed)
  assert.deepEqual(find(items, 'image-edits')!.models, ['image-a', 'image-b'])
  assert.deepEqual(find(items, 'listing')!.models, ['model-a', 'model-b'])
})

test('the log command reads the seller it was given for', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller recommendations-'))
  writeSellerFixture(dir, { state: { updatedAt: Date.now(), modelHealth: [{ ...health('model-a', 'failing', { source: 'traffic' }), healthy: false }] } })
  const monitor = new SellerMonitor({ dataDir: () => dir, configPath: () => join(dir, 'config.json'), version: '1.0.0', env: {} })
  assert.equal((await monitor.statusWithRpc()).recommendations![0]!.snippet, `antseed --data-dir '${dir}' seller logs --errors --model model-a`)
})
