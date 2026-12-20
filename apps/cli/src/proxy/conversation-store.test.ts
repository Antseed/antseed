import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ConversationStore,
  MAX_CONVERSATIONS,
  MAX_CONVERSATION_KEY_LENGTH,
  MAX_IDLE_MS,
  MAX_LISTED_CONVERSATIONS,
  MAX_ROUTE_LENGTH,
  conversationId,
  removeLegacyConversationFiles,
} from './conversation-store.js'
import { seedConversation } from './proxy-test-support.js'

test('conversation router settings are kept per chat, clone inputs and clear back to inheritance', () => {
  const store = new ConversationStore()
  const first = seedConversation(store, { tool: 'vpr', sessionKey: 'first' })
  const second = seedConversation(store, { tool: 'vpr', sessionKey: 'second' })
  const selection = { kind: 'router' as const, service: { peerId: 'a'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' }, options: { cost_quality_tradeoff: 9 } }
  store.setPinnedModel(first.id, 'old-model', 'user')
  store.setRoutingSelection(first.id, selection)
  selection.service.serviceId = 'mutated'
  assert.equal(store.get(first.id)?.routingSelection?.service.serviceId, 'alpha-route')
  assert.equal(store.get(first.id)?.routingSelection?.options?.cost_quality_tradeoff, 9)
  assert.equal(store.get(first.id)?.pinnedModel, null)
  assert.equal(store.get(first.id)?.peerSource, 'auto')
  assert.equal(store.get(second.id)?.routingSelection, null)
  seedConversation(store, { tool: 'vpr', sessionKey: 'first', lastModel: 'actual-model' })
  store.recordTurnRoutedModel(store.beginTurn(first.id), 'a'.repeat(40) + '@actual-model')
  assert.equal(store.get(first.id)?.routingSelection?.service.serviceId, 'alpha-route')
  store.setRoutingSelection(first.id, null)
  assert.equal(store.get(first.id)?.routingSelection, null)
  assert.equal(store.get(first.id)?.pinnedModel, null)
  assert.throws(() => store.setRoutingSelection(first.id, { kind: 'router' } as any), /exact routing-service target/)
})

test('explicit model pins replace router overrides but automatic affinity does not', () => {
  const store = new ConversationStore()
  const chat = seedConversation(store, { tool: 'vpr', sessionKey: 'first' })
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
  const created = seedConversation(store, { tool: 'codex', sessionKey: 's1' })
  assert.equal(created.id, 'codex:s1')
  assert.equal(created.pinnedModel, null)

  const touched = seedConversation(store, { tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
  assert.equal(touched.createdAt, created.createdAt)
  assert.equal(touched.lastModel, 'a'.repeat(40) + '@gpt-5.4')
  assert.ok(touched.lastActiveAt >= created.lastActiveAt)
})

test('first resolved model becomes the pin and later touches never replace it', () => {
  const store = new ConversationStore()
  const firstModel = 'a'.repeat(40) + '@gpt-5.4'
  const laterModel = 'b'.repeat(40) + '@glm-5'

  // Created without a resolved model (e.g. a title request): no pin yet.
  const created = seedConversation(store, { tool: 'codex', sessionKey: 's1' })
  assert.equal(created.pinnedModel, null)

  // The first request that resolves a model pins the chat to it.
  const pinned = seedConversation(store, { tool: 'codex', sessionKey: 's1', lastModel: firstModel })
  assert.equal(pinned.pinnedModel, firstModel)

  // A later request served by a different route (default changed) keeps
  // the original pin — the default only steers chats that haven't started.
  const touched = seedConversation(store, { tool: 'codex', sessionKey: 's1', lastModel: laterModel })
  assert.equal(touched.pinnedModel, firstModel)
  assert.equal(touched.lastModel, laterModel)

  // A brand-new chat pins to its first model immediately.
  const fresh = seedConversation(store, { tool: 'codex', sessionKey: 's2', lastModel: laterModel })
  assert.equal(fresh.pinnedModel, laterModel)
})

test('a label is cleaned up, and a label and a pin can be cleared', () => {
  const store = new ConversationStore()
  seedConversation(store, { tool: 'claude-code', sessionKey: 'k1' })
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
  const pinned = seedConversation(store, { tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
  assert.equal(pinned.peerSource, 'auto')

  // Default: a re-pin without an explicit source stays 'auto'.
  assert.equal(store.setPinnedModel(id, 'b'.repeat(40) + '@gpt-5.4')?.peerSource, 'auto')

  // An explicit per-chat seller choice is marked 'user'.
  assert.equal(store.setPinnedModel(id, 'c'.repeat(40) + '@gpt-5.4', 'user')?.peerSource, 'user')

  // Later activity keeps the user's choice.
  assert.equal(seedConversation(store, { tool: 'codex', sessionKey: 's1', lastModel: 'd'.repeat(40) + '@gpt-5.4' }).peerSource, 'user')

  // Clearing the pin has no peer left to attribute — source resets.
  assert.equal(store.setPinnedModel(id, null, 'user')?.peerSource, 'auto')
})

test('remove deletes the record; a later touch recreates it fresh', () => {
  const store = new ConversationStore()
  seedConversation(store, { tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
  assert.equal(store.remove('codex:s1'), true)
  assert.equal(store.remove('codex:s1'), false)
  assert.equal(store.get('codex:s1'), null)

  const recreated = seedConversation(store, { tool: 'codex', sessionKey: 's1' })
  assert.equal(recreated.pinnedModel, null)
})

test('lists at most 50 chats, retains up to 10,000 until idle expiry, and skips oversized keys', () => {
  let now = 1_000
  const store = new ConversationStore(() => now)
  for (let i = 0; i < 60; i += 1) {
    seedConversation(store, { tool: 'codex', sessionKey: `s${i}` })
  }
  const listed = store.list()
  assert.equal(listed.length, MAX_LISTED_CONVERSATIONS)
  assert.equal(listed.some((c) => c.id === 'codex:s0'), false)
  assert.equal(listed[0]?.id, 'codex:s59')
  // Chats past the 50-item list stay addressable until idle expiry or the 10,000 cap.
  assert.notEqual(store.get('codex:s0'), null)
  assert.notEqual(store.get('codex:s59'), null)
  assert.equal(store.size, 60)

  // Idle chats expire after MAX_IDLE_MS while recently active chats stay alive.
  now += MAX_IDLE_MS - 1_000
  seedConversation(store, { tool: 'codex', sessionKey: 's59' })
  now += 1_000
  assert.equal(store.get('codex:s0'), null)
  assert.notEqual(store.get('codex:s59'), null)
  assert.equal(store.size, 1)

  // The hard cap bounds total retained chats.
  for (let i = 0; i <= MAX_CONVERSATIONS; i += 1) {
    seedConversation(store, { tool: 'codex', sessionKey: `burst-${i}` })
  }
  assert.equal(store.size, MAX_CONVERSATIONS)
  assert.equal(store.get('codex:burst-0'), null)
  assert.notEqual(store.get(`codex:burst-${MAX_CONVERSATIONS}`), null)

  // Oversized keys are not stored, and touchTurn returns null so turns are never tracked.
  const oversized = 'x'.repeat(MAX_CONVERSATION_KEY_LENGTH)
  const oversizedTurn = store.beginTurn(`codex:${oversized}`)
  assert.equal(store.touchTurn(oversizedTurn, { tool: 'codex', sessionKey: oversized }), null)
  assert.equal(store.get(`codex:${oversized}`), null)
})

test('turn tokens reject stale route, router, and answer writes across route changes, clears and deletes', () => {
  const store = new ConversationStore()
  const { id } = seedConversation(store, { tool: 'codex', sessionKey: 'gen' })
  const turn0 = store.beginTurn(id)
  store.recordTurnAnswer(turn0, `${'a'.repeat(40)}@gpt-5`)
  assert.equal(store.lastAnsweredBy(id), `${'a'.repeat(40)}@gpt-5`)

  // Clearing the pin clears lastAnsweredBy and invalidates turn0.
  store.setPinnedModel(id, null)
  assert.equal(store.lastAnsweredBy(id), null)

  // An in-flight turn from before the clear cannot write its answer, pin, or lastRouter back.
  store.recordTurnAnswer(turn0, `${'a'.repeat(40)}@gpt-5`)
  assert.equal(store.lastAnsweredBy(id), null)
  const routed = store.recordTurnRoutedModel(turn0, `${'a'.repeat(40)}@gpt-5`, null)
  assert.equal(routed?.pinnedModel, null)
  store.setTurnLastRouter(turn0, `${'d'.repeat(40)}@route`)
  assert.equal(store.get(id)?.lastRouter, null)

  // Deleting and recreating rejects writes from before the delete completely.
  const turn1 = store.beginTurn(id)
  assert.equal(store.remove(id), true)
  const turn2 = store.beginTurn(id)
  assert.notEqual(store.touchTurn(turn2, { tool: 'codex', sessionKey: 'gen' }), null)
  assert.equal(store.recordTurnRoutedModel(turn1, `${'b'.repeat(40)}@gpt-5`, null), null)
  store.recordTurnAnswer(turn1, `${'b'.repeat(40)}@gpt-5`)
  store.setTurnLastRouter(turn1, `${'d'.repeat(40)}@route`)
  assert.equal(store.lastAnsweredBy(id), null)
  assert.equal(store.get(id)?.lastRouter, null)
  store.recordTurnAnswer(turn2, `${'c'.repeat(40)}@gpt-5`)
  assert.equal(store.lastAnsweredBy(id), `${'c'.repeat(40)}@gpt-5`)
})

test('route edits keep lastActiveAt and unchanged routes do not wipe lastAnsweredBy', () => {
  let now = 1_000
  const store = new ConversationStore(() => now)
  const first = seedConversation(store, { tool: 'codex', sessionKey: 'first' })
  now = 2_000
  seedConversation(store, { tool: 'codex', sessionKey: 'second' })
  const route = `${'a'.repeat(40)}@gpt-5`
  store.setPinnedModel(first.id, route, 'user')
  store.recordTurnAnswer(store.beginTurn(first.id), route)

  // Route edit keeps original lastActiveAt and list order.
  assert.equal(store.get(first.id)?.lastActiveAt, 2_000) // updated by recordTurnAnswer at now=2_000
  now = 5_000
  store.setPinnedModel(first.id, `${'b'.repeat(40)}@gpt-5`, 'user')
  assert.equal(store.get(first.id)?.lastActiveAt, 2_000)

  // Re-applying the same pin keeps lastAnsweredBy while fencing older turns.
  const pinRoute = `${'b'.repeat(40)}@gpt-5`
  const turnBeforeReaffirm = store.beginTurn(first.id)
  store.recordTurnAnswer(turnBeforeReaffirm, pinRoute)
  store.setPinnedModel(first.id, pinRoute, 'user')
  assert.equal(store.lastAnsweredBy(first.id), pinRoute)
})

test('tombstone rollover preserves live and newly arrived turns', () => {
  const store = new ConversationStore()
  const route = `${'a'.repeat(40)}@gpt-5`
  seedConversation(store, { tool: 'codex', sessionKey: 'second' })

  // Deleting > MAX_CONVERSATIONS other chats does not invalidate a live chat's turn token,
  // and the tombstone watermark still blocks a pre-churn turn from recreating a deleted chat.
  const preChurnTurn = store.beginTurn('codex:never-existed-before')
  store.remove('codex:second')
  const recreated = seedConversation(store, { tool: 'codex', sessionKey: 'second' })
  const liveTurn = store.beginTurn(recreated.id)
  for (let i = 0; i <= MAX_CONVERSATIONS; i += 1) {
    const tmp = seedConversation(store, { tool: 'codex', sessionKey: `churn-${i}` })
    store.remove(tmp.id)
  }
  assert.notEqual(store.recordTurnRoutedModel(liveTurn, route, null), null)
  assert.equal(store.touchTurn(preChurnTurn, { tool: 'codex', sessionKey: 'never-existed-before' }), null)

  // Once tombstone history is full, an unrelated old tombstone rolling off after arrival does not invalidate a new chat's turn.
  const freshTurn = store.beginTurn('codex:after-full-tombstones')
  const unrelated = seedConversation(store, { tool: 'codex', sessionKey: 'unrelated-evict' })
  store.remove(unrelated.id)
  const created = store.touchTurn(freshTurn, { tool: 'codex', sessionKey: 'after-full-tombstones', lastModel: route })
  assert.notEqual(created, null)
  store.recordTurnAnswer(freshTurn, route)
  assert.equal(store.lastAnsweredBy('codex:after-full-tombstones'), route)
})

test('expired chats behind a newer timestamp are still pruned after a backward clock step', () => {
  let now = 100_000_000
  const store = new ConversationStore(() => now)
  seedConversation(store, { tool: 'vpr', sessionKey: 'before-rollback' })
  // Wall clock steps backward by 1 hour before the next chat is created.
  now -= 3_600_000
  seedConversation(store, { tool: 'vpr', sessionKey: 'after-rollback' })
  // Advance past MAX_IDLE_MS for `after-rollback`, while `before-rollback` (at the front) is still 1 hour shy of expiry.
  now += MAX_IDLE_MS
  assert.equal(store.get('vpr:after-rollback'), null)
  assert.notEqual(store.get('vpr:before-rollback'), null)
})

test('deleting, recreating, evicting, and recreating a chat rejects answers, routes, router updates, and late spend from the original lifetime', () => {
  const store = new ConversationStore()
  const oldRoute = `${'a'.repeat(40)}@gpt-5`
  const newRoute = `${'b'.repeat(40)}@gpt-5`
  const { id } = seedConversation(store, { tool: 'vpr', sessionKey: 'reincarnated' })
  const origTurn = store.beginTurn(id)

  // Changing the route on the same lifetime still attributes spend to it.
  store.setPinnedModel(id, oldRoute, 'user')
  store.addTurnSpend(origTurn, { amountUsdc: '100', inputTokens: '10', cachedInputTokens: '0', outputTokens: '5' })
  assert.equal(store.get(id)?.spentUsdc, '100')

  // Delete, recreate (consuming the delete tombstone), evict at the hard cap, and recreate again.
  assert.equal(store.remove(id), true)
  seedConversation(store, { tool: 'vpr', sessionKey: 'reincarnated' })
  for (let i = 0; i <= MAX_CONVERSATIONS; i += 1) {
    seedConversation(store, { tool: 'vpr', sessionKey: `evict-${i}` })
  }
  assert.equal(store.get(id), null)
  seedConversation(store, { tool: 'vpr', sessionKey: 'reincarnated' })

  // Even after eviction, the original turn cannot write its route, pin, router, answer, or late spend onto the new lifetime.
  assert.equal(store.touchTurn(origTurn, { tool: 'vpr', sessionKey: 'reincarnated', lastModel: oldRoute }), null)
  assert.equal(store.recordTurnRoutedModel(origTurn, oldRoute, null), null)
  store.recordTurnAnswer(origTurn, oldRoute)
  store.setTurnLastRouter(origTurn, `${'d'.repeat(40)}@route`)
  store.addTurnSpend(origTurn, { amountUsdc: '500', inputTokens: '50', cachedInputTokens: '0', outputTokens: '20' })
  assert.equal(store.lastAnsweredBy(id), null)
  assert.equal(store.get(id)?.pinnedModel, null)
  assert.equal(store.get(id)?.lastRouter, null)
  assert.equal(store.get(id)?.spentUsdc, '0')
  assert.equal(store.get(id)?.requestCount, 0)

  // A turn on the current lifetime records normally.
  store.recordTurnAnswer(store.beginTurn(id), newRoute)
  assert.equal(store.lastAnsweredBy(id), newRoute)
})

test('list returns newest activity first', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  const store = new ConversationStore()
  seedConversation(store, { tool: 'codex', sessionKey: 'older' })
  t.mock.timers.setTime(2_000)
  seedConversation(store, { tool: 'codex', sessionKey: 'newer' })
  const [first] = store.list()
  assert.equal(first?.sessionKey, 'newer')
})

test('addTurnSpend accumulates cost and counts requests only when told to', () => {
  const store = new ConversationStore()
  const created = seedConversation(store, { tool: 'codex', sessionKey: 's1' })
  assert.equal(created.spentUsdc, '0')
  assert.equal(created.requestCount, 0)

  const turn = store.beginTurn(created.id)
  store.addTurnSpend(turn, { amountUsdc: '12000', inputTokens: '900', cachedInputTokens: '600', outputTokens: '120' })
  // A second delta for the same request: cost adds up, the request does not.
  store.addTurnSpend(turn, { amountUsdc: '3000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' }, false)
  store.addTurnSpend(turn, { amountUsdc: '5000', inputTokens: '100', cachedInputTokens: '25', outputTokens: '40' })

  const row = store.get(created.id)
  assert.equal(row?.spentUsdc, '20000')
  assert.equal(row?.inputTokens, '1000')
  assert.equal(row?.cachedInputTokens, '625')
  assert.equal(row?.outputTokens, '160')
  assert.equal(row?.requestCount, 2)
})

test('addTurnSpend ignores unknown ids, empty deltas and malformed amounts', () => {
  const store = new ConversationStore()
  const created = seedConversation(store, { tool: 'codex', sessionKey: 's1' })

  // A chat pruned mid-request must not come back as a spend-only row.
  store.addTurnSpend(store.beginTurn('codex:gone'), { amountUsdc: '5000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
  assert.equal(store.get('codex:gone'), null)

  const turn = store.beginTurn(created.id)
  store.addTurnSpend(turn, { amountUsdc: '0', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
  store.addTurnSpend(turn, { amountUsdc: 'not-a-number', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
  const row = store.get(created.id)
  assert.equal(row?.spentUsdc, '0')
  assert.equal(row?.requestCount, 0)
})

test('cached input is clamped to the input it is a subset of', () => {
  const store = new ConversationStore()
  const created = seedConversation(store, { tool: 'codex', sessionKey: 's1' })
  const turn = store.beginTurn(created.id)

  // A seller reporting more cached than total input is malformed — the
  // subset must never exceed the whole it is measured against.
  store.addTurnSpend(turn, { amountUsdc: '1000', inputTokens: '50', cachedInputTokens: '900', outputTokens: '10' })
  const row = store.get(created.id)
  assert.equal(row?.inputTokens, '50')
  assert.equal(row?.cachedInputTokens, '50')

  // Fresh input stays derivable as inputTokens - cachedInputTokens.
  store.addTurnSpend(turn, { amountUsdc: '1000', inputTokens: '200', cachedInputTokens: '150', outputTokens: '10' })
  const after = store.get(created.id)
  assert.equal(BigInt(after!.inputTokens) - BigInt(after!.cachedInputTokens), 50n)
})

test('a route change made while a request is in flight survives that request completing', () => {
  const store = new ConversationStore()
  const oldRoute = 'a'.repeat(40) + '@gpt-5'
  const id = seedConversation(store, { tool: 'codex', sessionKey: 's1', lastModel: oldRoute }).id
  assert.equal(store.get(id)?.peerSource, 'auto')

  // Request starts: the proxy captures the chat's pin.
  const turn = store.beginTurn(id)
  const pinAtRouting = turn.record?.pinnedModel ?? null
  // User switches the chat's model mid-flight.
  store.setPinnedModel(id, 'claude-sonnet', 'auto')
  // The old request then completes on the old route.
  const recorded = store.recordTurnRoutedModel(turn, oldRoute, pinAtRouting)

  assert.equal(recorded?.pinnedModel, 'claude-sonnet')
  assert.equal(recorded?.peerSource, 'auto')
  assert.equal(recorded?.lastModel, oldRoute)

  // A request routed after the switch records its actual peer normally.
  const nextRoute = 'b'.repeat(40) + '@claude-sonnet'
  const nextTurn = store.beginTurn(id)
  const next = store.recordTurnRoutedModel(nextTurn, nextRoute, nextTurn.record?.pinnedModel ?? null)
  assert.equal(next?.pinnedModel, nextRoute)
  assert.equal(next?.lastModel, nextRoute)
})

test('reaffirming an automatic pin fences stale recordTurnRoutedModel writes', () => {
  const store = new ConversationStore()
  const routeA = 'a'.repeat(40) + '@gpt-5'
  const routeB = 'b'.repeat(40) + '@other-model'
  const id = seedConversation(store, { tool: 'codex', sessionKey: 'reaffirm-auto', lastModel: routeA }).id
  store.recordTurnAnswer(store.beginTurn(id), routeA)

  const turn = store.beginTurn(id)
  assert.equal(turn.record?.pinnedModel, routeA)
  assert.equal(turn.lastAnsweredBy, routeA)

  // Reaffirming the same automatic pin fences older turns while keeping lastAnsweredBy.
  store.setPinnedModel(id, routeA, 'auto')
  assert.equal(store.lastAnsweredBy(id), routeA)

  const recorded = store.recordTurnRoutedModel(turn, routeB, turn.record?.pinnedModel ?? null)
  assert.equal(recorded?.pinnedModel, routeA)
  assert.equal(recorded?.peerSource, 'auto')
})

test('reaffirming a router selection fences stale touchTurn pin fills, and foreign tokens no-op', () => {
  const store = new ConversationStore()
  const selection = { kind: 'router' as const, service: { peerId: 'a'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' } }
  const { id } = seedConversation(store, { tool: 'vpr', sessionKey: 'router-reaffirm' })
  store.setRoutingSelection(id, selection)

  const staleTurn = store.beginTurn(id)
  store.setRoutingSelection(id, selection)

  const touched = store.touchTurn(staleTurn, { tool: 'vpr', sessionKey: 'router-reaffirm', lastModel: `${'b'.repeat(40)}@gpt-5` })
  assert.equal(touched?.pinnedModel, null)

  // A forged or foreign turn token cannot mutate any entry.
  const foreignTurn = { id, record: null, lastAnsweredBy: null }
  assert.equal(store.touchTurn(foreignTurn, { tool: 'vpr', sessionKey: 'router-reaffirm', lastModel: `${'b'.repeat(40)}@gpt-5` }), null)
  assert.equal(store.setTurnPinnedModel(foreignTurn, `${'b'.repeat(40)}@gpt-5`), null)
  assert.equal(store.recordTurnRoutedModel(foreignTurn, `${'b'.repeat(40)}@gpt-5`), null)
  store.recordTurnAnswer(foreignTurn, `${'b'.repeat(40)}@gpt-5`)
  store.setTurnLastRouter(foreignTurn, `${'a'.repeat(40)}@alpha-route`)
  store.addTurnSpend(foreignTurn, { amountUsdc: '500', inputTokens: '10', cachedInputTokens: '0', outputTokens: '5' })
  assert.equal(store.get(id)?.pinnedModel, null)
  assert.equal(store.get(id)?.spentUsdc, '0')
  assert.equal(store.lastAnsweredBy(id), null)
})

test('records which router chose the latest turn, ignores oversized routes, and clears it for a direct turn', () => {
  const store = new ConversationStore()
  const { id } = seedConversation(store, { tool: 'vpr', sessionKey: 'routed' })
  assert.equal(store.get(id)?.lastRouter, null)
  store.setTurnLastRouter(store.beginTurn(id), `${'d'.repeat(40)}@route`)
  assert.equal(store.get(id)?.lastRouter, `${'d'.repeat(40)}@route`)
  store.setTurnLastRouter(store.beginTurn(id), `${'d'.repeat(40)}@${'r'.repeat(MAX_ROUTE_LENGTH)}`)
  assert.equal(store.get(id)?.lastRouter, `${'d'.repeat(40)}@route`)
  store.setTurnLastRouter(store.beginTurn(id), null)
  assert.equal(store.get(id)?.lastRouter, null)
})

test('setRoutingSelection with expectedTurn rejects concurrent control edits while preserving lifetime detection', () => {
  const store = new ConversationStore()
  const selection = { kind: 'router' as const, service: { peerId: 'a'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' } }
  const { id } = seedConversation(store, { tool: 'vpr', sessionKey: 'concurrent-control' })
  const snapshot = store.beginTurn(id)
  const newerPin = `${'b'.repeat(40)}@gpt-5`
  store.setPinnedModel(id, newerPin, 'user')

  assert.equal(store.setRoutingSelection(id, selection, { expectedTurn: snapshot }), null)
  assert.equal(store.hasSameLifetime(snapshot), true)
  assert.equal(store.get(id)?.pinnedModel, newerPin)
  assert.equal(store.get(id)?.routingSelection, null)

  store.remove(id)
  assert.equal(store.hasSameLifetime(snapshot), false)
})

test('only a recorded answer makes a route the one that answered last, and a removed chat forgets it', () => {
  const store = new ConversationStore()
  const { id } = seedConversation(store, { tool: 'codex', sessionKey: 's1' })
  const answered = 'a'.repeat(40) + '@gpt-5'
  const unanswered = 'b'.repeat(40) + '@gpt-5'
  store.recordTurnRoutedModel(store.beginTurn(id), answered)
  assert.equal(store.lastAnsweredBy(id), null, 'a routed model is not an answer')
  store.recordTurnAnswer(store.beginTurn(id), answered)
  store.recordTurnRoutedModel(store.beginTurn(id), unanswered)
  assert.equal(store.get(id)?.lastModel, unanswered)
  assert.equal(store.lastAnsweredBy(id), answered)
  store.recordTurnAnswer(store.beginTurn('codex:unknown'), answered)
  assert.equal(store.lastAnsweredBy('codex:unknown'), null)
  store.remove(id)
  seedConversation(store, { tool: 'codex', sessionKey: 's1' })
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
