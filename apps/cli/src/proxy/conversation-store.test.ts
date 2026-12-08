import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ConversationStore,
  MAX_CONVERSATIONS,
  MAX_CONVERSATION_KEY_LENGTH,
  MAX_LISTED_CONVERSATIONS,
  WARM_RETENTION_MS,
  conversationId,
  removeLegacyConversationFiles,
} from './conversation-store.js'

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

test('lists at most 50 chats, keeps warm overflow for 5 minutes up to 10,000, and skips oversized keys', () => {
  let now = 1_000
  const store = new ConversationStore(() => now)
  for (let i = 0; i < 60; i += 1) {
    store.touch({ tool: 'codex', sessionKey: `s${i}` })
  }
  const listed = store.list()
  assert.equal(listed.length, MAX_LISTED_CONVERSATIONS)
  assert.equal(listed.some((c) => c.id === 'codex:s0'), false)
  assert.equal(listed[0]?.id, 'codex:s59')
  // Overflow chats stay addressable while active within the prompt-cache window.
  assert.notEqual(store.get('codex:s0'), null)
  assert.notEqual(store.get('codex:s59'), null)

  // Once five minutes pass, overflow chats are pruned while the latest 50 stay alive.
  now += WARM_RETENTION_MS
  assert.equal(store.get('codex:s0'), null)
  assert.equal(store.get('codex:s9'), null)
  assert.notEqual(store.get('codex:s10'), null)
  assert.notEqual(store.get('codex:s59'), null)
  assert.equal(store.size, MAX_LISTED_CONVERSATIONS)

  // The hard cap bounds total retained chats even within the warm window.
  for (let i = 0; i <= MAX_CONVERSATIONS; i += 1) {
    store.touch({ tool: 'codex', sessionKey: `burst-${i}` })
  }
  assert.equal(store.size, MAX_CONVERSATIONS)
  assert.equal(store.get('codex:burst-0'), null)
  assert.notEqual(store.get(`codex:burst-${MAX_CONVERSATIONS}`), null)

  // Oversized keys are returned to the caller but not stored.
  const oversized = 'x'.repeat(MAX_CONVERSATION_KEY_LENGTH)
  store.touch({ tool: 'codex', sessionKey: oversized })
  assert.equal(store.get(`codex:${oversized}`), null)
})

test('turn tokens reject stale route, router, and answer writes across route changes, clears and deletes', () => {
  const store = new ConversationStore()
  const { id } = store.touch({ tool: 'codex', sessionKey: 'gen' })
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

test('buyer identities keep independent state, answers and generations for the same chat id', () => {
  const store = new ConversationStore()
  const routeA = `${'a'.repeat(40)}@gpt-5`
  const routeB = `${'b'.repeat(40)}@gpt-5`
  const a = store.touch({ tool: 'vpr', sessionKey: 'shared', buyerIdentity: 'team-a' })
  const b = store.touch({ tool: 'vpr', sessionKey: 'shared', buyerIdentity: 'team-b' })
  store.touch({ tool: 'vpr', sessionKey: 'shared' })

  store.recordTurnAnswer(store.beginTurn(a.id, 'team-a'), routeA)
  store.setPinnedModel(b.id, routeB, 'user', { buyerIdentity: 'team-b' })
  store.recordTurnAnswer(store.beginTurn(b.id, 'team-b'), routeB)

  assert.equal(store.lastAnsweredBy(a.id, 'team-a'), routeA)
  assert.equal(store.lastAnsweredBy(b.id, 'team-b'), routeB)
  assert.equal(store.lastAnsweredBy(a.id), null)
  assert.equal(store.get(a.id, 'team-a')?.peerSource, 'auto')
  assert.equal(store.get(b.id, 'team-b')?.peerSource, 'user')
  // Default list() contains only the default identity, with unique ids.
  assert.deepEqual(store.list().map((c) => c.id), ['vpr:shared'])
  assert.deepEqual(store.list('team-a').map((c) => c.id), ['vpr:shared'])
})

test('crowding one buyer identity does not expire another identity\'s listed chat after the warm cutoff', () => {
  let now = 1_000
  const store = new ConversationStore(() => now)
  const route = `${'a'.repeat(40)}@gpt-5`
  const kept = store.touch({ tool: 'vpr', sessionKey: 'only-chat', buyerIdentity: 'team-a' })
  store.setPinnedModel(kept.id, route, 'user', { buyerIdentity: 'team-a' })

  for (let i = 0; i < MAX_LISTED_CONVERSATIONS + 5; i += 1) {
    store.touch({ tool: 'vpr', sessionKey: `other-${i}`, buyerIdentity: 'team-b' })
  }
  now += WARM_RETENTION_MS

  // team-b's overflow chats expired, while team-a's single listed chat and its pin survived.
  assert.equal(store.get('vpr:other-0', 'team-b'), null)
  assert.equal(store.list('team-b').length, MAX_LISTED_CONVERSATIONS)
  assert.equal(store.get(kept.id, 'team-a')?.pinnedModel, route)
  assert.deepEqual(store.list('team-a').map((c) => c.id), [kept.id])
})

test('route edits keep lastActiveAt, unchanged routes do not wipe lastAnsweredBy, and live turns survive tombstone churn', () => {
  let now = 1_000
  const store = new ConversationStore(() => now)
  const first = store.touch({ tool: 'codex', sessionKey: 'first' })
  now = 2_000
  store.touch({ tool: 'codex', sessionKey: 'second' })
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

  // Deleting > MAX_CONVERSATIONS other chats does not invalidate a live chat's turn token,
  // and the tombstone watermark still blocks a pre-churn turn from recreating a deleted chat.
  const preChurnTurn = store.beginTurn('codex:never-existed-before')
  store.remove('codex:second')
  const recreated = store.touch({ tool: 'codex', sessionKey: 'second' })
  const liveTurn = store.beginTurn(recreated.id)
  for (let i = 0; i <= MAX_CONVERSATIONS; i += 1) {
    const tmp = store.touch({ tool: 'codex', sessionKey: `churn-${i}` })
    store.remove(tmp.id)
  }
  assert.notEqual(store.recordTurnRoutedModel(liveTurn, route, null), null)
  assert.equal(store.touchTurn(preChurnTurn, { tool: 'codex', sessionKey: 'never-existed-before' }), null)
})

test('deleting, recreating, evicting, and recreating a chat rejects answers, routes, router updates, and late spend from the original lifetime', () => {
  const store = new ConversationStore()
  const oldRoute = `${'a'.repeat(40)}@gpt-5`
  const newRoute = `${'b'.repeat(40)}@gpt-5`
  const { id } = store.touch({ tool: 'vpr', sessionKey: 'reincarnated' })
  const origTurn = store.beginTurn(id)

  // Changing the route on the same lifetime still attributes spend to it.
  store.setPinnedModel(id, oldRoute, 'user')
  store.addTurnSpend(origTurn, { amountUsdc: '100', inputTokens: '10', cachedInputTokens: '0', outputTokens: '5' })
  assert.equal(store.get(id)?.spentUsdc, '100')

  // Delete, recreate (consuming the delete tombstone), evict at the hard cap, and recreate again.
  assert.equal(store.remove(id), true)
  store.touch({ tool: 'vpr', sessionKey: 'reincarnated' })
  for (let i = 0; i <= MAX_CONVERSATIONS; i += 1) {
    store.touch({ tool: 'vpr', sessionKey: `evict-${i}` })
  }
  assert.equal(store.get(id), null)
  store.touch({ tool: 'vpr', sessionKey: 'reincarnated' })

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
  store.touch({ tool: 'codex', sessionKey: 'older' })
  t.mock.timers.setTime(2_000)
  store.touch({ tool: 'codex', sessionKey: 'newer' })
  const [first] = store.list()
  assert.equal(first?.sessionKey, 'newer')
})

test('addTurnSpend accumulates cost and counts requests only when told to', () => {
  const store = new ConversationStore()
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })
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
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })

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
  const created = store.touch({ tool: 'codex', sessionKey: 's1' })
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
  const id = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: oldRoute }).id
  assert.equal(store.get(id)?.peerSource, 'auto')

  // Request starts: the proxy captures the chat's pin.
  const pinAtRouting = store.get(id)?.pinnedModel ?? null
  // User switches the chat's model mid-flight.
  store.setPinnedModel(id, 'claude-sonnet', 'auto')
  // The old request then completes on the old route.
  const recorded = store.recordRoutedModel(id, oldRoute, { pinAtRouting })

  assert.equal(recorded?.pinnedModel, 'claude-sonnet')
  assert.equal(recorded?.peerSource, 'auto')
  assert.equal(recorded?.lastModel, oldRoute)

  // A request routed after the switch records its actual peer normally.
  const nextRoute = 'b'.repeat(40) + '@claude-sonnet'
  const next = store.recordRoutedModel(id, nextRoute, { pinAtRouting: store.get(id)?.pinnedModel ?? null })
  assert.equal(next?.pinnedModel, nextRoute)
  assert.equal(next?.lastModel, nextRoute)
})

test('reaffirming an automatic pin fences stale recordTurnRoutedModel writes', () => {
  const store = new ConversationStore()
  const routeA = 'a'.repeat(40) + '@gpt-5'
  const routeB = 'b'.repeat(40) + '@other-model'
  const id = store.touch({ tool: 'codex', sessionKey: 'reaffirm-auto', lastModel: routeA }).id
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

test('an active turn lease protects an overflow chat past the warm cutoff without displacing listed chats', () => {
  let now = 1_000_000
  const store = new ConversationStore(() => now)
  const slow = store.touch({ tool: 'vpr', sessionKey: 'slow-stream', lastModel: `${'a'.repeat(40)}@gpt-5` })
  const slowTurn = store.beginTurn(slow.id)
  const release = store.acquireTurnLease(slowTurn)

  // Create 50 newer listed chats, then age ALL chats past the 5-minute warm cutoff.
  for (let i = 0; i < MAX_LISTED_CONVERSATIONS; i += 1) {
    now += 1
    store.touch({ tool: 'vpr', sessionKey: `listed-${i}` })
  }
  now += WARM_RETENTION_MS + 10_000
  // The leased overflow chat stays alive, AND none of the 50 listed chats are displaced or evicted.
  assert.equal(store.get(slow.id)?.id, slow.id)
  assert.equal(store.get('vpr:listed-0')?.id, 'vpr:listed-0')
  assert.equal(store.size, MAX_LISTED_CONVERSATIONS + 1)
  assert.equal(store.list().length, MAX_LISTED_CONVERSATIONS)
  assert.equal(store.list().some((c) => c.id === slow.id), false)
  assert.equal(store.list().some((c) => c.id === 'vpr:listed-0'), true)

  // Releasing the lease (idempotently) allows idle pruning of the overflow chat while all 50 listed chats remain.
  release()
  release()
  assert.equal(store.get(slow.id), null)
  assert.equal(store.get('vpr:listed-0')?.id, 'vpr:listed-0')
  assert.equal(store.size, MAX_LISTED_CONVERSATIONS)

  // Explicit removal still deletes a chat immediately even while an active turn lease is held,
  // and releasing the old lease cannot affect a replacement chat's concurrent lease.
  const removed = store.touch({ tool: 'vpr', sessionKey: 'removed-while-streaming' })
  const releaseRemoved = store.acquireTurnLease(store.beginTurn(removed.id))
  assert.equal(store.remove(removed.id), true)
  assert.equal(store.get(removed.id), null)
  const replaced = store.touch({ tool: 'vpr', sessionKey: 'removed-while-streaming' })
  const releaseFirst = store.acquireTurnLease(store.beginTurn(replaced.id))
  const releaseSecond = store.acquireTurnLease(store.beginTurn(replaced.id))
  releaseRemoved()
  releaseFirst()
  now += WARM_RETENTION_MS + 10_000
  for (let i = 0; i < MAX_LISTED_CONVERSATIONS; i += 1) {
    now += 1
    store.touch({ tool: 'vpr', sessionKey: `replaced-listed-${i}` })
  }
  assert.equal(store.get(replaced.id)?.id, replaced.id)
  releaseSecond()
  assert.equal(store.get(replaced.id), null)
})

test('reaffirming a router selection fences stale touchTurn pin fills, and foreign tokens no-op', () => {
  const store = new ConversationStore()
  const selection = { kind: 'router' as const, service: { peerId: 'a'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' } }
  const { id } = store.touch({ tool: 'vpr', sessionKey: 'router-reaffirm' })
  store.setRoutingSelection(id, selection)

  const staleTurn = store.beginTurn(id)
  store.setRoutingSelection(id, selection)

  const touched = store.touchTurn(staleTurn, { tool: 'vpr', sessionKey: 'router-reaffirm', lastModel: `${'b'.repeat(40)}@gpt-5` })
  assert.equal(touched?.pinnedModel, null)

  // A forged or foreign turn token cannot mutate any entry.
  const foreignTurn = { id, buyerIdentity: undefined, record: null, lastAnsweredBy: null }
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

test('records which router chose the latest turn, and clears it for a direct turn', () => {
  const store = new ConversationStore()
  const { id } = store.touch({ tool: 'vpr', sessionKey: 'routed' })
  assert.equal(store.get(id)?.lastRouter, null)
  store.setTurnLastRouter(store.beginTurn(id), `${'d'.repeat(40)}@route`)
  assert.equal(store.get(id)?.lastRouter, `${'d'.repeat(40)}@route`)
  store.setTurnLastRouter(store.beginTurn(id), null)
  assert.equal(store.get(id)?.lastRouter, null)
})

test('only a recorded answer makes a route the one that answered last, and a removed chat forgets it', () => {
  const store = new ConversationStore()
  const { id } = store.touch({ tool: 'codex', sessionKey: 's1' })
  const answered = 'a'.repeat(40) + '@gpt-5'
  const unanswered = 'b'.repeat(40) + '@gpt-5'
  store.recordRoutedModel(id, answered)
  assert.equal(store.lastAnsweredBy(id), null, 'a routed model is not an answer')
  store.recordTurnAnswer(store.beginTurn(id), answered)
  store.recordRoutedModel(id, unanswered)
  assert.equal(store.get(id)?.lastModel, unanswered)
  assert.equal(store.lastAnsweredBy(id), answered)
  store.recordTurnAnswer(store.beginTurn('codex:unknown'), answered)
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
