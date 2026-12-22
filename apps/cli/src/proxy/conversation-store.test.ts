import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConversationStore, conversationId, removeLegacyConversationFiles } from './conversation-store.js'

test('conversation router settings are kept per chat, clone inputs and clear back to inheritance', () => {
  const store = new ConversationStore()
  const first = store.touch({ tool: 'vpr', sessionKey: 'first' })
  const second = store.touch({ tool: 'vpr', sessionKey: 'second' })
  const selection = { kind: 'router' as const, service: { peerId: 'a'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' }, options: { cost_quality_tradeoff: 9 } }
  store.setPinnedModel(first.id, 'old-model', 'user')
  store.setRoutingSelection(first.id, selection)
  selection.service.serviceId = 'mutated'
  assert.equal(store.get(first.id)?.routingSelection?.service.serviceId, 'alpha-route')
  assert.equal(store.get(first.id)?.routingSelection?.options?.cost_quality_tradeoff, 9)
  assert.equal(store.get(first.id)?.pinnedModel, null)
  assert.equal(store.get(first.id)?.peerSource, 'auto')
  assert.equal(store.get(second.id)?.routingSelection, null)
  store.touch({ tool: 'vpr', sessionKey: 'first', lastModel: 'actual-model' })
  store.recordRoutedModel(first.id, 'a'.repeat(40) + '@actual-model')
  assert.equal(store.get(first.id)?.routingSelection?.service.serviceId, 'alpha-route')
  store.setRoutingSelection(first.id, null)
  assert.equal(store.get(first.id)?.routingSelection, null)
  assert.equal(store.get(first.id)?.pinnedModel, null)
  assert.throws(() => store.setRoutingSelection(first.id, { kind: 'router' } as any), /exact routing-service target/)
})

test('explicit model pins replace router overrides but automatic affinity does not', () => {
  const store = new ConversationStore()
  const chat = store.touch({ tool: 'vpr', sessionKey: 'first' })
  const selection = { kind: 'router' as const, service: { peerId: 'a'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' } }
  store.setRoutingSelection(chat.id, selection)
  store.setPinnedModel(chat.id, 'automatic-model', 'auto')
  assert.deepEqual(store.get(chat.id)?.routingSelection, selection)
  store.setPinnedModel(chat.id, 'chosen-model', 'user')
  assert.equal(store.get(chat.id)?.routingSelection, null)
  assert.equal(store.get(chat.id)?.pinnedModel, 'chosen-model')
})

test('touch creates a conversation and updates it on later turns', () => {
  const store = new ConversationStore()
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })
  assert.equal(created.id, 'codex:s1')
  assert.equal(created.pinnedModel, null)

  const touched = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
  assert.equal(touched.createdAt, created.createdAt)
  assert.equal(touched.lastModel, 'a'.repeat(40) + '@gpt-5.4')
  assert.ok(touched.lastActiveAt >= created.lastActiveAt)
})

test('first resolved model becomes the pin and later touches never replace it', () => {
  const store = new ConversationStore()
  const firstModel = 'a'.repeat(40) + '@gpt-5.4'
  const laterModel = 'b'.repeat(40) + '@glm-5'

  // Created without a resolved model (e.g. a title request): no pin yet.
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })
  assert.equal(created.pinnedModel, null)

  // The first request that resolves a model pins the chat to it.
  const pinned = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: firstModel })
  assert.equal(pinned.pinnedModel, firstModel)

  // A later request served by a different route (default changed) keeps
  // the original pin — the default only steers chats that haven't started.
  const touched = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: laterModel })
  assert.equal(touched.pinnedModel, firstModel)
  assert.equal(touched.lastModel, laterModel)

  // A brand-new chat pins to its first model immediately.
  const fresh = store.touch({ tool: 'codex', sessionKey: 's2', lastModel: laterModel })
  assert.equal(fresh.pinnedModel, laterModel)
})

test('a label is cleaned up, and a label and a pin can be cleared', () => {
  const store = new ConversationStore()
  store.touch({ tool: 'claude-code', sessionKey: 'k1' })
  const id = conversationId('claude-code', 'k1')
  assert.equal(store.setLabel(id, '  My   renamed chat  ')?.label, 'My renamed chat')
  store.setPinnedModel(id, 'c'.repeat(40) + '@claude-opus-4-8')
  assert.equal(store.getPinnedModel('claude-code', 'k1'), 'c'.repeat(40) + '@claude-opus-4-8')
  assert.equal(store.setLabel(id, null)?.label, null)
  assert.equal(store.setPinnedModel(id, null)?.pinnedModel, null)
  assert.equal(store.setLabel('unknown:id', 'x'), null)
})

test('peerSource marks user-chosen pins and resets on clear', () => {
  const store = new ConversationStore()
  const id = conversationId('codex', 's1')

  // Auto-pinned on first request: source is 'auto'.
  const pinned = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
  assert.equal(pinned.peerSource, 'auto')

  // Default: a re-pin without an explicit source stays 'auto'.
  assert.equal(store.setPinnedModel(id, 'b'.repeat(40) + '@gpt-5.4')?.peerSource, 'auto')

  // An explicit per-chat seller choice is marked 'user'.
  assert.equal(store.setPinnedModel(id, 'c'.repeat(40) + '@gpt-5.4', 'user')?.peerSource, 'user')

  // Later activity keeps the user's choice.
  assert.equal(store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'd'.repeat(40) + '@gpt-5.4' }).peerSource, 'user')

  // Clearing the pin has no peer left to attribute — source resets.
  assert.equal(store.setPinnedModel(id, null, 'user')?.peerSource, 'auto')
})

test('remove deletes the record; a later touch recreates it fresh', () => {
  const store = new ConversationStore()
  store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
  assert.equal(store.remove('codex:s1'), true)
  assert.equal(store.remove('codex:s1'), false)
  assert.equal(store.get('codex:s1'), null)

  const recreated = store.touch({ tool: 'codex', sessionKey: 's1' })
  assert.equal(recreated.pinnedModel, null)
})

test('keeps up to 10,000 chats with their routes and lists only the 50 most recent', () => {
  const store = new ConversationStore()
  const route = 'a'.repeat(40) + '@gpt-5.4'
  store.touch({ tool: 'codex', sessionKey: 's0', lastModel: route })
  for (let i = 1; i < 10_000; i += 1) store.touch({ tool: 'codex', sessionKey: `s${i}` })
  assert.equal(store.getPinnedModel('codex', 's0'), route)
  const listed = store.list()
  assert.equal(listed.length, 50)
  assert.equal(listed[0]?.sessionKey, 's9999')
  assert.equal(listed[49]?.sessionKey, 's9950')

  // One chat over the cap evicts the least recently active one.
  store.touch({ tool: 'codex', sessionKey: 's10000' })
  assert.equal(store.get('codex:s0'), null)
  assert.notEqual(store.get('codex:s1'), null)
})

test('list returns newest activity first', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  const store = new ConversationStore()
  store.touch({ tool: 'codex', sessionKey: 'older' })
  t.mock.timers.setTime(2_000)
  store.touch({ tool: 'codex', sessionKey: 'newer' })
  const [first] = store.list()
  assert.equal(first?.sessionKey, 'newer')
})

test('addSpend accumulates cost and counts requests only when told to', () => {
  const store = new ConversationStore()
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })
  assert.equal(created.spentUsdc, '0')
  assert.equal(created.requestCount, 0)

  store.addSpend(created.id, { amountUsdc: '12000', inputTokens: '900', cachedInputTokens: '600', outputTokens: '120' })
  // A second delta for the same request: cost adds up, the request does not.
  store.addSpend(created.id, { amountUsdc: '3000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' }, false)
  store.addSpend(created.id, { amountUsdc: '5000', inputTokens: '100', cachedInputTokens: '25', outputTokens: '40' })

  const row = store.get(created.id)
  assert.equal(row?.spentUsdc, '20000')
  assert.equal(row?.inputTokens, '1000')
  assert.equal(row?.cachedInputTokens, '625')
  assert.equal(row?.outputTokens, '160')
  assert.equal(row?.requestCount, 2)
})

test('addSpend ignores unknown ids, empty deltas and malformed amounts', () => {
  const store = new ConversationStore()
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })

  // A chat pruned mid-request must not come back as a spend-only row.
  store.addSpend('codex:gone', { amountUsdc: '5000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
  assert.equal(store.get('codex:gone'), null)

  store.addSpend(created.id, { amountUsdc: '0', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
  store.addSpend(created.id, { amountUsdc: 'not-a-number', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
  const row = store.get(created.id)
  assert.equal(row?.spentUsdc, '0')
  assert.equal(row?.requestCount, 0)
})

test('cached input is clamped to the input it is a subset of', () => {
  const store = new ConversationStore()
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })

  // A seller reporting more cached than total input is malformed — the
  // subset must never exceed the whole it is measured against.
  store.addSpend(created.id, { amountUsdc: '1000', inputTokens: '50', cachedInputTokens: '900', outputTokens: '10' })
  const row = store.get(created.id)
  assert.equal(row?.inputTokens, '50')
  assert.equal(row?.cachedInputTokens, '50')

  // Fresh input stays derivable as inputTokens - cachedInputTokens.
  store.addSpend(created.id, { amountUsdc: '1000', inputTokens: '200', cachedInputTokens: '150', outputTokens: '10' })
  const after = store.get(created.id)
  assert.equal(BigInt(after!.inputTokens) - BigInt(after!.cachedInputTokens), 50n)
})

test('a route change made while a request is in flight survives that request completing', () => {
  const store = new ConversationStore()
  const oldRoute = 'a'.repeat(40) + '@gpt-5'
  const id = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: oldRoute }).id
  assert.equal(store.get(id)?.peerSource, 'auto')

  // Request starts: the proxy captures the chat's pin.
  const pinAtRouting = store.get(id)?.pinnedModel ?? null
  // User switches the chat's model mid-flight.
  store.setPinnedModel(id, 'claude-sonnet', 'auto')
  // The old request then completes on the old route.
  const recorded = store.recordRoutedModel(id, oldRoute, pinAtRouting)

  assert.equal(recorded?.pinnedModel, 'claude-sonnet')
  assert.equal(recorded?.peerSource, 'auto')
  assert.equal(recorded?.lastModel, oldRoute)

  // A request routed after the switch records its actual peer normally.
  const nextRoute = 'b'.repeat(40) + '@claude-sonnet'
  const next = store.recordRoutedModel(id, nextRoute, store.get(id)?.pinnedModel ?? null)
  assert.equal(next?.pinnedModel, nextRoute)
  assert.equal(next?.lastModel, nextRoute)
})

test('records which router chose the latest turn, and clears it for a direct turn', () => {
  const store = new ConversationStore()
  const { id } = store.touch({ tool: 'vpr', sessionKey: 'routed' })
  assert.equal(store.get(id)?.lastRouter, null)
  store.setLastRouter(id, `${'d'.repeat(40)}@route`)
  assert.equal(store.get(id)?.lastRouter, `${'d'.repeat(40)}@route`)
  store.setLastRouter(id, null)
  assert.equal(store.get(id)?.lastRouter, null)
})

test('only a recorded answer makes a route the one that answered last, and a removed chat forgets it', () => {
  const store = new ConversationStore()
  const { id } = store.touch({ tool: 'codex', sessionKey: 's1' })
  const answered = 'a'.repeat(40) + '@gpt-5'
  const unanswered = 'b'.repeat(40) + '@gpt-5'
  store.recordRoutedModel(id, answered)
  assert.equal(store.lastAnsweredBy(id), null, 'a routed model is not an answer')
  store.recordAnswer(id, answered)
  store.recordRoutedModel(id, unanswered)
  assert.equal(store.get(id)?.lastModel, unanswered)
  assert.equal(store.lastAnsweredBy(id), answered)
  store.recordAnswer('codex:unknown', answered)
  assert.equal(store.lastAnsweredBy('codex:unknown'), null)
  store.remove(id)
  store.touch({ tool: 'codex', sessionKey: 's1' })
  assert.equal(store.lastAnsweredBy(id), null)
})

test('the conversation store of older versions is removed from the data dir, and nothing else is', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-conv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const legacy = '{"conversations":[{"tool":"codex","sessionKey":"s1","snippet":"draft the reply to the landlord"}]}'
  await writeFile(join(dir, 'conversations.json'), legacy, 'utf8')
  // The temp file of an interrupted write held the same snapshot.
  await writeFile(join(dir, 'conversations.json.tmp'), legacy, 'utf8')
  await writeFile(join(dir, 'buyer.state.json'), '{}', 'utf8')

  await removeLegacyConversationFiles(dir)
  assert.deepEqual(await readdir(dir), ['buyer.state.json'])
  // Nothing to remove is no error.
  await removeLegacyConversationFiles(dir)
})

test('a conversation file that cannot be removed is reported by name and error code only', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-conv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message) })
  // A directory where the file would be cannot be removed as a file.
  await mkdir(join(dir, 'conversations.json'))
  await writeFile(join(dir, 'conversations.json', 'draft the reply to the landlord'), '', 'utf8')

  await removeLegacyConversationFiles(dir)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /^\[buyer-proxy\] Could not remove conversations\.json: \w+$/)
})
