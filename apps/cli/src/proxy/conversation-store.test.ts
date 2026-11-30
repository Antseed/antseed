import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { acquirePidFileLock } from '../pid-file-lock.js'
import { ConversationStore, CONVERSATIONS_FILE, conversationId } from './conversation-store.js'
import { LEGACY_TMP_FILE, leaveBehind, writeLegacyFiles } from './conversation-test-support.js'

const LOCK_FILE = `${CONVERSATIONS_FILE}.lock`
const WRITE_ID = '6f1c7d0e-0b1f-4f7e-9a59-2f0d3a1c4b5e'
const PROMPT = 'draft the reply to the landlord'
const PIN = 'a'.repeat(40) + '@model-a'

/** Another buyer holding the store's lock, as it does while it saves. */
function lockAsAnotherBuyer(dir: string): ReturnType<typeof acquirePidFileLock> {
  return acquirePidFileLock(join(dir, LOCK_FILE))
}

/** For the startup cleanup: no other buyer runs on the data dir. */
const noOtherBuyer = async (): Promise<number | null> => null

/** The id of a process that has exited. */
function gonePid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid
}

async function makeDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'antseed-conv-'))
}

test('conversation router settings persist independently, clone inputs and clear back to inheritance', async (context) => {
  const dir = await makeDir()
  const store = new ConversationStore(dir)
  context.after(async () => { await store.flush(); await rm(dir, { recursive: true, force: true }) })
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
  await store.flush()
  const reloaded = new ConversationStore(dir)
  assert.deepEqual(reloaded.get(first.id)?.routingSelection, store.get(first.id)?.routingSelection)
  assert.equal(reloaded.get(second.id)?.routingSelection, null)
  reloaded.setRoutingSelection(first.id, null)
  assert.equal(reloaded.get(first.id)?.routingSelection, null)
  assert.equal(reloaded.get(first.id)?.pinnedModel, null)
  await reloaded.flush()
  assert.equal(new ConversationStore(dir).get(first.id)?.routingSelection, null)
})

test('a burst of requests is written once, when the batch timer fires, not once per change', async (context) => {
  const dir = await makeDir()
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new ConversationStore(dir)
  context.after(async () => { await store.flush(); await rm(dir, { recursive: true, force: true }) })
  for (let i = 0; i < 100; i += 1) {
    const record = store.touch({ tool: 'vpr', sessionKey: `chat-${i % 5}`, lastModel: 'a'.repeat(40) + '@model' })
    store.recordRoutedModel(record.id, 'a'.repeat(40) + '@model')
    store.setLastRouter(record.id, i % 2 === 0 ? null : 'b'.repeat(40) + '@router')
  }
  context.mock.timers.tick(1_999)
  await assert.rejects(readFile(join(dir, CONVERSATIONS_FILE), 'utf8'), { code: 'ENOENT' })

  context.mock.timers.tick(1)
  await store.flush()
  const raw = JSON.parse(await readFile(join(dir, CONVERSATIONS_FILE), 'utf8')) as { conversations: unknown[] }
  assert.equal(raw.conversations.length, 5)
})

test('explicit model pins replace router overrides but automatic affinity does not', async (context) => {
  const dir = await makeDir()
  const store = new ConversationStore(dir)
  context.after(async () => { await store.flush(); await rm(dir, { recursive: true, force: true }) })
  const chat = store.touch({ tool: 'vpr', sessionKey: 'first' })
  const selection = { kind: 'router' as const, service: { peerId: 'a'.repeat(40), provider: 'alpha', serviceId: 'alpha-route' } }
  store.setRoutingSelection(chat.id, selection)
  store.setPinnedModel(chat.id, 'automatic-model', 'auto')
  assert.deepEqual(store.get(chat.id)?.routingSelection, selection)
  store.setPinnedModel(chat.id, 'chosen-model', 'user')
  assert.equal(store.get(chat.id)?.routingSelection, null)
  assert.equal(store.get(chat.id)?.pinnedModel, 'chosen-model')
})

test('legacy and malformed persisted conversation overrides load without breaking records', async (context) => {
  const dir = await makeDir()
  context.after(() => rm(dir, { recursive: true, force: true }))
  const invalid = [undefined, null, { kind: 'router' }, { kind: 'model', model: 'model-a' },
    { kind: 'router', service: { peerId: 'invalid', provider: 'alpha', serviceId: 'alpha-route' } }]
  await writeFile(join(dir, CONVERSATIONS_FILE), JSON.stringify({ conversations: invalid.map((routingSelection, index) => ({
    tool: 'vpr', sessionKey: `chat-${index}`, routingSelection, lastActiveAt: Date.now(),
  })) }))
  const store = new ConversationStore(dir)
  assert.equal(store.list().length, invalid.length)
  assert.ok(store.list().every(chat => chat.routingSelection === null))
  assert.throws(() => store.setRoutingSelection('vpr:chat-0', { kind: 'router' } as any), /exact routing-service target/)
})

test('touch creates a conversation and updates it on later turns', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    const created = store.touch({ tool: 'codex', sessionKey: 's1' })
    assert.equal(created.id, 'codex:s1')
    assert.equal(created.pinnedModel, null)

    const touched = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
    assert.equal(touched.createdAt, created.createdAt)
    assert.equal(touched.lastModel, 'a'.repeat(40) + '@gpt-5.4')
    assert.ok(touched.lastActiveAt >= created.lastActiveAt)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('first resolved model becomes the pin and later touches never replace it', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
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
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('persists to conversations.json and reloads across instances', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    store.touch({ tool: 'opencode', sessionKey: 'ses_a' })
    store.setLabel(conversationId('opencode', 'ses_a'), '  My   renamed chat  ')
    store.setPinnedModel(conversationId('opencode', 'ses_a'), 'b'.repeat(40) + '@glm-5')
    await store.flush()

    const raw = JSON.parse(await readFile(join(dir, CONVERSATIONS_FILE), 'utf8')) as { conversations: unknown[] }
    assert.equal(raw.conversations.length, 1)

    const reloaded = new ConversationStore(dir)
    const record = reloaded.get('opencode:ses_a')
    assert.ok(record)
    assert.equal(record.label, 'My renamed chat')
    assert.equal(reloaded.getPinnedModel('opencode', 'ses_a'), 'b'.repeat(40) + '@glm-5')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reload removes legacy Droid title-helper duplicates without merging real chats', async () => {
  const dir = await makeDir()
  try {
    const { writeFile } = await import('node:fs/promises')
    const now = Date.now()
    const record = (sessionKey: string, inputTokens: string, createdAt: number, overrides: Record<string, unknown> = {}) => ({
      tool: 'droid',
      sessionKey,
      snippet: 'same first prompt',
      inputTokens,
      createdAt,
      lastActiveAt: createdAt,
      ...overrides,
    })
    await writeFile(join(dir, CONVERSATIONS_FILE), JSON.stringify({
      conversations: [
        record('title', '301', now),
        record('chat', '14802', now + 218),
        record('reused-title', '2400', now - 86_400_000, { requestCount: 8, peerSource: 'user' }),
        record('reused-chat', '29602', now + 10_000, { requestCount: 2 }),
        record('unmatched-small-chat', '301', now + 15_000, { snippet: 'different prompt' }),
        record('same-size-chat', '14802', now + 20_000),
        record('same-size-chat-2', '14900', now + 20_100),
        record('named-title', '301', now + 30_000, { label: 'Keep me' }),
        record('named-chat', '14802', now + 30_100),
        { ...record('codex-title', '301', now), tool: 'codex' },
        { ...record('codex-chat', '14802', now + 100), tool: 'codex' },
      ],
    }), 'utf8')

    const store = new ConversationStore(dir)
    assert.equal(store.get('droid:title'), null)
    assert.ok(store.get('droid:chat'))
    assert.equal(store.get('droid:reused-title'), null)
    assert.ok(store.get('droid:reused-chat'))
    assert.ok(store.get('droid:unmatched-small-chat'))
    assert.ok(store.get('droid:same-size-chat'))
    assert.ok(store.get('droid:same-size-chat-2'))
    assert.equal(store.get('droid:named-title')?.label, 'Keep me')
    assert.ok(store.get('codex:codex-title'))
    assert.ok(store.get('codex:codex-chat'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('label can be cleared and pin can be cleared', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    store.touch({ tool: 'claude-code', sessionKey: 'k1' })
    const id = conversationId('claude-code', 'k1')
    store.setLabel(id, 'named')
    store.setPinnedModel(id, 'c'.repeat(40) + '@claude-opus-4-8')
    assert.equal(store.setLabel(id, null)?.label, null)
    assert.equal(store.setPinnedModel(id, null)?.pinnedModel, null)
    assert.equal(store.setLabel('unknown:id', 'x'), null)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('peerSource marks user-chosen pins, resets on clear, survives reload', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    const id = conversationId('codex', 's1')

    // Auto-pinned on first request: source is 'auto'.
    const pinned = store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
    assert.equal(pinned.peerSource, 'auto')

    // Default: a re-pin without an explicit source stays 'auto'.
    assert.equal(store.setPinnedModel(id, 'b'.repeat(40) + '@gpt-5.4')?.peerSource, 'auto')

    // An explicit per-chat seller choice is marked 'user' and persists.
    assert.equal(store.setPinnedModel(id, 'c'.repeat(40) + '@gpt-5.4', 'user')?.peerSource, 'user')
    await store.flush()
    assert.equal(new ConversationStore(dir).get(id)?.peerSource, 'user')

    // Later activity keeps the user's choice.
    assert.equal(store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'd'.repeat(40) + '@gpt-5.4' }).peerSource, 'user')

    // Clearing the pin has no peer left to attribute — source resets.
    assert.equal(store.setPinnedModel(id, null, 'user')?.peerSource, 'auto')
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('remove deletes the record; a later touch recreates it fresh', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'a'.repeat(40) + '@gpt-5.4' })
    assert.equal(store.remove('codex:s1'), true)
    assert.equal(store.remove('codex:s1'), false)
    assert.equal(store.get('codex:s1'), null)

    const recreated = store.touch({ tool: 'codex', sessionKey: 's1' })
    assert.equal(recreated.pinnedModel, null)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prunes beyond the LRU cap, keeping the most recently active', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    for (let i = 0; i < 60; i += 1) {
      store.touch({ tool: 'codex', sessionKey: `s${i}` })
    }
    const listed = store.list()
    assert.equal(listed.length, 50)
    // The earliest-touched sessions are the ones evicted.
    assert.equal(store.get('codex:s59') !== null, true)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('list returns newest activity first', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    store.touch({ tool: 'codex', sessionKey: 'older' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    store.touch({ tool: 'codex', sessionKey: 'newer' })
    const [first] = store.list()
    assert.equal(first?.sessionKey, 'newer')
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('survives a corrupted file by starting clean', async () => {
  const dir = await makeDir()
  try {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, CONVERSATIONS_FILE), 'not json at all', 'utf8')
    const store = new ConversationStore(dir)
    assert.deepEqual(store.list(), [])
    store.touch({ tool: 'codex', sessionKey: 's1' })
    await store.flush()
    const reloaded = new ConversationStore(dir)
    assert.equal(reloaded.list().length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reload re-attributes legacy Cursor rows and drops every stored snippet', async () => {
  const dir = await makeDir()
  try {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, CONVERSATIONS_FILE), JSON.stringify({
      conversations: [
        {
          tool: 'claude-code', sessionKey: 'old1',
          snippet: '<session> try to understand who reviews are from </session> and more text',
          createdAt: Date.now(), lastActiveAt: Date.now(),
        },
        {
          tool: 'opencode', sessionKey: 'old2',
          snippet: 'Generate a title for this conversation:',
          createdAt: Date.now(), lastActiveAt: Date.now(),
        },
        {
          tool: 'public-tunnel', sessionKey: 'old3',
          snippet: 'OS Version: darwin 25.2.0 Shell: zsh Workspace Path: unknown Is directory a git…',
          createdAt: Date.now(), lastActiveAt: Date.now(),
        },
        {
          tool: 'codex-desktop', sessionKey: 'old4',
          snippet: 'Here is a list of plugins that are available but not installed. - Airtable…',
          createdAt: Date.now(), lastActiveAt: Date.now(),
        },
      ],
    }), 'utf8')
    const store = new ConversationStore(dir)
    // Rows from before Cursor had its own slug are recognized by the
    // environment preamble their snippet held.
    assert.equal(store.get('public-tunnel:old3'), null)
    assert.ok(store.get('cursor:old3'))
    for (const id of ['claude-code:old1', 'opencode:old2', 'cursor:old3', 'codex-desktop:old4']) {
      assert.equal('snippet' in (store.get(id) ?? {}), false, `${id} kept its snippet`)
    }
    await store.cleanUpAfterOlderVersions(noOtherBuyer)
    await store.flush()
    const written = await readFile(join(dir, CONVERSATIONS_FILE), 'utf8')
    assert.equal(written.includes('snippet'), false)
    assert.equal(written.includes('"tool": "cursor"'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('addSpend accumulates cost and counts requests only when told to', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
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
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('addSpend ignores unknown ids, empty deltas and malformed amounts', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    const created = store.touch({ tool: 'codex', sessionKey: 's1' })

    // A chat pruned mid-request must not come back as a spend-only row.
    store.addSpend('codex:gone', { amountUsdc: '5000', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
    assert.equal(store.get('codex:gone'), null)

    store.addSpend(created.id, { amountUsdc: '0', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
    store.addSpend(created.id, { amountUsdc: 'not-a-number', inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' })
    const row = store.get(created.id)
    assert.equal(row?.spentUsdc, '0')
    assert.equal(row?.requestCount, 0)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('spend counters survive a reload and heal from corrupt values', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    const created = store.touch({ tool: 'codex', sessionKey: 's1' })
    store.addSpend(created.id, { amountUsdc: '7500', inputTokens: '10', cachedInputTokens: '4', outputTokens: '5' })
    // addSpend defers persistence to the next touch, mirroring live traffic.
    store.touch({ tool: 'codex', sessionKey: 's1' })
    await store.flush()

    const reloaded = new ConversationStore(dir)
    assert.equal(reloaded.get(created.id)?.spentUsdc, '7500')
    assert.equal(reloaded.get(created.id)?.cachedInputTokens, '4')
    assert.equal(reloaded.get(created.id)?.requestCount, 1)

    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, CONVERSATIONS_FILE), JSON.stringify({
      conversations: [{
        tool: 'codex', sessionKey: 's2', spentUsdc: 'garbage', cachedInputTokens: null, requestCount: -3,
        createdAt: Date.now(), lastActiveAt: Date.now(),
      }],
    }), 'utf8')
    const healed = new ConversationStore(dir)
    assert.equal(healed.get(conversationId('codex', 's2'))?.spentUsdc, '0')
    assert.equal(healed.get(conversationId('codex', 's2'))?.cachedInputTokens, '0')
    assert.equal(healed.get(conversationId('codex', 's2'))?.requestCount, 0)
    await healed.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cached input is clamped to the input it is a subset of', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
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
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a route change made while a request is in flight survives that request completing', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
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
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('records which router chose the latest turn, and clears it for a direct turn', async (context) => {
  const dir = await makeDir()
  context.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const store = new ConversationStore(dir)
  const { id } = store.touch({ tool: 'vpr', sessionKey: 'routed' })
  assert.equal(store.get(id)?.lastRouter, null)
  store.setLastRouter(id, `${'d'.repeat(40)}@route`)
  assert.equal(store.get(id)?.lastRouter, `${'d'.repeat(40)}@route`)
  await store.flush()
  const reloaded = new ConversationStore(dir)
  assert.equal(reloaded.get(id)?.lastRouter, `${'d'.repeat(40)}@route`)
  store.setLastRouter(id, null)
  assert.equal(store.get(id)?.lastRouter, null)
  await store.flush()
})

test('the startup cleanup removes first-prompt snippets older versions wrote to conversations.json', async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    const now = Date.now()
    await writeFile(file, JSON.stringify({
      conversations: [
        { tool: 'claude-code', sessionKey: 'old1', snippet: 'summarize the acme merger memo', label: 'Kept name', pinnedModel: 'a'.repeat(40) + '@model-a', spentUsdc: '1200', createdAt: now, lastActiveAt: now },
        { tool: 'codex', sessionKey: 'old2', snippet: PROMPT, createdAt: now, lastActiveAt: now },
        // A row too malformed to load is dropped, and its snippet must go with it.
        { tool: 'codex', snippet: 'orphaned prompt text', createdAt: now, lastActiveAt: now },
      ],
    }), 'utf8')

    // No request is needed: an idle buyer must not keep old snippets.
    const store = new ConversationStore(dir)
    await store.cleanUpAfterOlderVersions(noOtherBuyer)
    await store.flush()

    const written = await readFile(file, 'utf8')
    for (const text of ['snippet', 'acme merger', 'landlord', 'orphaned prompt']) {
      assert.equal(written.includes(text), false, `conversations.json still holds "${text}"`)
    }
    const kept = store.get('claude-code:old1')
    assert.equal(kept?.label, 'Kept name')
    assert.equal(kept?.pinnedModel, 'a'.repeat(40) + '@model-a')
    assert.equal(kept?.spentUsdc, '1200')
    assert.equal('snippet' in (kept ?? {}), false)
    assert.ok(store.get('codex:old2'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a conversations.json that cannot be parsed is left as it is, with a warning that shows none of it', async (t) => {
  const dir = await makeDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message) })
  const file = join(dir, CONVERSATIONS_FILE)
  // Only the end is missing: the labels and routes in it can still be recovered by hand.
  const damaged = '{"conversations":[{"tool":"codex","sessionKey":"s1","label":"Kept name","snippet":"half written prompt'
  await writeFile(file, damaged, 'utf8')

  const store = new ConversationStore(dir)
  await store.cleanUpAfterOlderVersions(noOtherBuyer)
  await store.flush()

  assert.equal(await readFile(file, 'utf8'), damaged)
  assert.deepEqual(warnings, ['[buyer-proxy] conversations.json cannot be read; the next saved conversation replaces it'])
})

test('loading a conversations.json from an older version writes nothing', async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    const now = Date.now()
    const legacy = JSON.stringify({
      conversations: [{ tool: 'codex', sessionKey: 's1', snippet: PROMPT, createdAt: now, lastActiveAt: now }],
    })
    await writeFile(file, legacy, 'utf8')
    await writeFile(`${file}.tmp`, legacy, 'utf8')

    // A buyer whose proxy is not listening may be sharing the data dir with one that is running.
    const store = new ConversationStore(dir)
    await store.flush()

    assert.ok(store.get('codex:s1'))
    assert.equal(await readFile(file, 'utf8'), legacy)
    assert.deepEqual((await readdir(dir)).sort(), [CONVERSATIONS_FILE, `${CONVERSATIONS_FILE}.tmp`])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the startup cleanup keeps what another buyer saved after this one loaded', async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    const now = Date.now()
    const row = { tool: 'codex', sessionKey: 's1', snippet: PROMPT, createdAt: now, lastActiveAt: now }
    await writeFile(file, JSON.stringify({ conversations: [row] }), 'utf8')
    const store = new ConversationStore(dir)

    // The buyer that was still running names the chat, then stops.
    await writeFile(file, JSON.stringify({ conversations: [{ ...row, label: 'Named meanwhile' }] }), 'utf8')
    await store.cleanUpAfterOlderVersions(noOtherBuyer)
    await store.flush()

    assert.equal(store.get('codex:s1')?.label, 'Named meanwhile')
    const written = await readFile(file, 'utf8')
    assert.equal(written.includes('Named meanwhile'), true)
    assert.equal(written.includes('snippet'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the startup cleanup keeps both what another buyer saved after this one loaded and this one\'s changes since', async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    const now = Date.now()
    const row = { tool: 'codex', sessionKey: 's1', snippet: PROMPT, createdAt: now, lastActiveAt: now }
    await writeFile(file, JSON.stringify({ conversations: [row] }), 'utf8')
    const store = new ConversationStore(dir)

    // The buyer this one replaces pins the chat in its last save, after this one loaded.
    await writeFile(file, JSON.stringify({ conversations: [{ ...row, pinnedModel: PIN, peerSource: 'user' }] }), 'utf8')
    // Requests reach this buyer before the cleanup runs: one on the same chat, one on a new one.
    store.touch({ tool: 'codex', sessionKey: 's1', lastModel: 'b'.repeat(40) + '@model-b' })
    store.setLabel('codex:s1', 'Named here')
    store.touch({ tool: 'claude-code', sessionKey: 'new' })
    await store.cleanUpAfterOlderVersions(noOtherBuyer)

    const written = await readFile(file, 'utf8')
    assert.equal(written.includes('snippet'), false)
    const saved = new ConversationStore(dir)
    assert.equal(saved.get('codex:s1')?.pinnedModel, PIN)
    assert.equal(saved.get('codex:s1')?.peerSource, 'user')
    assert.equal(saved.get('codex:s1')?.lastModel, 'b'.repeat(40) + '@model-b')
    assert.equal(saved.get('codex:s1')?.label, 'Named here')
    assert.ok(saved.get('claude-code:new'))
    assert.equal(store.get('codex:s1')?.pinnedModel, PIN)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the startup cleanup removes the temp files of writers that are gone, with no conversations.json', async () => {
  const dir = await makeDir()
  try {
    // Older versions wrote the whole snapshot, snippets included, here before renaming it.
    await writeFile(join(dir, LEGACY_TMP_FILE), '{"conversations":[{"tool":"codex","sessionKey":"s1","snippet":"half written prompt"}]}', 'utf8')
    await leaveBehind(join(dir, LEGACY_TMP_FILE))
    await writeFile(join(dir, `${CONVERSATIONS_FILE}.${gonePid()}.${WRITE_ID}.tmp`), '{"conversations":[]}', 'utf8')
    // A buyer that is still running, in the middle of a write.
    const inProgress = `${CONVERSATIONS_FILE}.${process.pid}.${WRITE_ID}.tmp`
    await writeFile(join(dir, inProgress), '{"conversations":[]}', 'utf8')
    await writeFile(join(dir, 'buyer.state.json'), '{}', 'utf8')
    const store = new ConversationStore(dir)
    await store.cleanUpAfterOlderVersions(noOtherBuyer)
    await store.flush()
    assert.deepEqual((await readdir(dir)).sort(), ['buyer.state.json', inProgress].sort())

    // Its own writes leave no temp file either.
    store.touch({ tool: 'codex', sessionKey: 's1' })
    store.setLabel('codex:s1', 'Named')
    await store.flush()
    assert.deepEqual((await readdir(dir)).sort(), ['buyer.state.json', CONVERSATIONS_FILE, inProgress].sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a malformed request count in one row does not cost the other rows', async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    const now = Date.now()
    const pin = 'a'.repeat(40) + '@model-a'
    await writeFile(file, JSON.stringify({
      conversations: [
        { tool: 'droid', sessionKey: 'odd', snippet: 'same first prompt', inputTokens: '301', requestCount: 1.5, createdAt: now, lastActiveAt: now },
        { tool: 'droid', sessionKey: 'chat', snippet: 'same first prompt', inputTokens: '14802', requestCount: 1, createdAt: now, lastActiveAt: now },
        { tool: 'codex', sessionKey: 'healthy', snippet: 'another prompt', label: 'Kept name', pinnedModel: pin, peerSource: 'user', spentUsdc: '1200', createdAt: now, lastActiveAt: now },
      ],
    }), 'utf8')

    const store = new ConversationStore(dir)
    await store.cleanUpAfterOlderVersions(noOtherBuyer)
    await store.flush()

    // The odd row is kept, out of the Droid cleanup, with its count healed.
    assert.equal(store.get('droid:odd')?.requestCount, 0)
    assert.ok(store.get('droid:chat'))
    const reloaded = new ConversationStore(dir).get('codex:healthy')
    assert.equal(reloaded?.label, 'Kept name')
    assert.equal(reloaded?.pinnedModel, pin)
    assert.equal(reloaded?.peerSource, 'user')
    assert.equal(reloaded?.spentUsdc, '1200')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy Droid rows are compared the way older versions compared their snippets', async () => {
  const dir = await makeDir()
  try {
    const now = Date.now()
    const row = (sessionKey: string, inputTokens: string, snippet: string) => ({
      tool: 'droid', sessionKey, snippet, inputTokens, createdAt: now, lastActiveAt: now,
    })
    await writeFile(join(dir, CONVERSATIONS_FILE), JSON.stringify({
      conversations: [
        // Both stored the same title instruction, which older versions read as no snippet at all: not a pair.
        row('instruction-small', '301', 'Generate a title for this conversation:'),
        row('instruction-large', '14802', 'Generate a title for this conversation:'),
        // The same prompt, stored once with its wrapper and once without: a pair.
        row('wrapped-title', '301', '<session>  fix the flaky\nupload test </session>'),
        row('plain-chat', '14802', 'fix the flaky upload test'),
      ],
    }), 'utf8')

    const store = new ConversationStore(dir)
    assert.ok(store.get('droid:instruction-small'))
    assert.ok(store.get('droid:instruction-large'))
    assert.equal(store.get('droid:wrapped-title'), null)
    assert.ok(store.get('droid:plain-chat'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('conversations.json is rewritten even when a leftover temp file cannot be removed', async (t) => {
  const dir = await makeDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message) })
  const file = join(dir, CONVERSATIONS_FILE)
  const now = Date.now()
  await writeFile(file, JSON.stringify({
    conversations: [{ tool: 'codex', sessionKey: 's1', snippet: PROMPT, label: 'Kept name', createdAt: now, lastActiveAt: now }],
  }), 'utf8')
  await mkdir(join(dir, LEGACY_TMP_FILE))
  await leaveBehind(join(dir, LEGACY_TMP_FILE))

  const store = new ConversationStore(dir)
  await store.cleanUpAfterOlderVersions(noOtherBuyer)
  await store.flush()

  const written = await readFile(file, 'utf8')
  assert.equal(written.includes('snippet'), false)
  assert.equal(written.includes('landlord'), false)
  assert.equal(written.includes('Kept name'), true)
  // The failure is reported, by file name and error code only.
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /Could not remove the leftover temp file conversations\.json\.tmp: \w+$/)
})

test('the startup cleanup waits for another buyer on the data dir to exit, and keeps its last save', async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    const legacy = await writeLegacyFiles(dir, PROMPT)
    const store = new ConversationStore(dir)
    let otherRunning = true
    const cleanedUp = store.cleanUpAfterOlderVersions(async () => (otherRunning ? 4242 : null))
    await pause(200)
    assert.equal(await readFile(file, 'utf8'), legacy)
    assert.equal(await readFile(join(dir, LEGACY_TMP_FILE), 'utf8'), legacy)

    // An older version saves last as it stops, snippets included, then exits.
    await writeLegacyFiles(dir, PROMPT, { pinnedModel: PIN })
    otherRunning = false
    await cleanedUp

    const written = await readFile(file, 'utf8')
    assert.equal(written.includes('snippet'), false)
    assert.equal(new ConversationStore(dir).get('codex:s1')?.pinnedModel, PIN)
    assert.deepEqual(await readdir(dir), [CONVERSATIONS_FILE])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a startup cleanup that waits for another buyer stops on close, and changes nothing', async () => {
  const dir = await makeDir()
  try {
    const legacy = await writeLegacyFiles(dir, PROMPT)
    const store = new ConversationStore(dir)
    const cleanedUp = store.cleanUpAfterOlderVersions(async () => 4242)
    await pause(100)
    await store.close()
    await cleanedUp
    assert.equal(await readFile(join(dir, CONVERSATIONS_FILE), 'utf8'), legacy)
    assert.deepEqual((await readdir(dir)).sort(), [CONVERSATIONS_FILE, LEGACY_TMP_FILE].sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('two buyers on one data dir keep each other\'s changes, on other chats and on the same one', async () => {
  const dir = await makeDir()
  try {
    const first = new ConversationStore(dir)
    first.touch({ tool: 'codex', sessionKey: 's1' })
    await first.flush()
    const second = new ConversationStore(dir)

    first.setLabel('codex:s1', 'Named by the first')
    first.touch({ tool: 'codex', sessionKey: 'first-only' })
    second.addSpend('codex:s1', { amountUsdc: '1200', inputTokens: '10', cachedInputTokens: '0', outputTokens: '5' })
    second.touch({ tool: 'opencode', sessionKey: 'second-only' })
    await first.flush()
    await second.flush()

    const saved = new ConversationStore(dir)
    assert.equal(saved.get('codex:s1')?.label, 'Named by the first')
    assert.equal(saved.get('codex:s1')?.spentUsdc, '1200')
    assert.equal(saved.get('codex:s1')?.requestCount, 1)
    assert.ok(saved.get('codex:first-only'))
    assert.ok(saved.get('opencode:second-only'))
    // Each sees the other's changes once it has saved.
    assert.ok(second.get('codex:first-only'))
    assert.equal(second.get('codex:s1')?.label, 'Named by the first')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a chat another buyer removed stays removed unless this buyer is still using it', async () => {
  const dir = await makeDir()
  try {
    const first = new ConversationStore(dir)
    first.touch({ tool: 'codex', sessionKey: 'idle' })
    first.touch({ tool: 'codex', sessionKey: 'busy' })
    await first.flush()
    const second = new ConversationStore(dir)
    second.remove('codex:idle')
    second.remove('codex:busy')
    await second.flush()

    first.touch({ tool: 'codex', sessionKey: 'busy' })
    await first.flush()
    assert.equal(first.get('codex:idle'), null)
    assert.ok(first.get('codex:busy'))
    assert.deepEqual(new ConversationStore(dir).list().map((c) => c.id), ['codex:busy'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the temp file of an older version is kept while a write may still be using it, and removed once it is not', async () => {
  const dir = await makeDir()
  try {
    // Written a moment ago: a buyer of an older version may be about to rename it.
    const tmp = join(dir, LEGACY_TMP_FILE)
    await writeFile(tmp, '{"conversations":[{"tool":"codex","sessionKey":"s1","snippet":"half written prompt"}]}', 'utf8')
    const then = new Date(Date.now() - 9_700)
    await utimes(tmp, then, then)

    const store = new ConversationStore(dir)
    const cleanedUp = store.cleanUpAfterOlderVersions(noOtherBuyer)
    await pause(100)
    assert.deepEqual(await readdir(dir), [LEGACY_TMP_FILE])
    // No restart needed: the cleanup looks again once the file is old enough.
    await cleanedUp
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a save another buyer makes while the startup cleanup runs is not overwritten', async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    const now = Date.now()
    const row = { tool: 'codex', sessionKey: 's1', snippet: PROMPT, createdAt: now, lastActiveAt: now }
    await writeFile(file, JSON.stringify({ conversations: [row] }), 'utf8')
    const store = new ConversationStore(dir)

    // The other buyer is in the middle of a save when this one's cleanup starts.
    const saving = await lockAsAnotherBuyer(dir)
    const cleanedUp = store.cleanUpAfterOlderVersions(noOtherBuyer)
    await pause(100)
    await writeFile(file, JSON.stringify({ conversations: [{ ...row, pinnedModel: PIN, peerSource: 'user' }] }), 'utf8')
    await saving.release()
    await cleanedUp

    // The cleanup read the file only once the save was done.
    const written = await readFile(file, 'utf8')
    assert.equal(written.includes('snippet'), false)
    assert.equal(new ConversationStore(dir).get('codex:s1')?.pinnedModel, PIN)
    assert.equal(store.get('codex:s1')?.pinnedModel, PIN)
    assert.deepEqual(await readdir(dir), [CONVERSATIONS_FILE])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a change made while the startup cleanup waits for the lock is kept', async () => {
  const dir = await makeDir()
  try {
    await writeLegacyFiles(dir, PROMPT)
    const store = new ConversationStore(dir)

    const saving = await lockAsAnotherBuyer(dir)
    const cleanedUp = store.cleanUpAfterOlderVersions(noOtherBuyer)
    await pause(100)
    const { id } = store.touch({ tool: 'claude-code', sessionKey: 'arrived-meanwhile' })
    await saving.release()
    await cleanedUp

    assert.ok(store.get(id))
    const written = await readFile(join(dir, CONVERSATIONS_FILE), 'utf8')
    assert.equal(written.includes('arrived-meanwhile'), true)
    assert.equal(written.includes('snippet'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a save waits for the save of another buyer to finish', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    const { id } = store.touch({ tool: 'codex', sessionKey: 's1' })

    const saving = await lockAsAnotherBuyer(dir)
    const saved = store.flush()
    await pause(100)
    assert.equal((await readdir(dir)).includes(CONVERSATIONS_FILE), false, 'saved while the other buyer was saving')
    await saving.release()
    await saved

    assert.ok(new ConversationStore(dir).get(id))
    assert.deepEqual(await readdir(dir), [CONVERSATIONS_FILE])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('no save replaces the file while another buyer holds the lock; it waits for the next save', async (t) => {
  const dir = await makeDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message) })
  const file = join(dir, CONVERSATIONS_FILE)
  const legacy = await writeLegacyFiles(dir, PROMPT)
  const store = new ConversationStore(dir)
  const held = await lockAsAnotherBuyer(dir)

  store.setLabel('codex:s1', 'Named meanwhile')
  await store.flush()
  assert.equal(await readFile(file, 'utf8'), legacy)
  const cleanedUp = store.cleanUpAfterOlderVersions(noOtherBuyer)
  await pause(1_200)
  assert.equal(await readFile(file, 'utf8'), legacy)
  assert.deepEqual(warnings, ['[buyer-proxy] conversations.json is locked by another process; changes to it wait for the next save'])

  await held.release()
  await cleanedUp
  await store.flush()
  const saved = new ConversationStore(dir)
  assert.equal(saved.get('codex:s1')?.label, 'Named meanwhile')
  assert.equal((await readFile(file, 'utf8')).includes('snippet'), false)
  assert.equal(warnings.length, 1)
})

test('a buyer that stops while the lock is held says it could not save its changes', async (t) => {
  const dir = await makeDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message) })
  const store = new ConversationStore(dir)
  const held = await lockAsAnotherBuyer(dir)
  t.after(() => held.release())

  const { id } = store.touch({ tool: 'codex', sessionKey: 's1' })
  store.setLabel(id, 'Named')
  await store.close()

  assert.deepEqual(await readdir(dir), [LOCK_FILE])
  assert.equal(warnings.at(-1), '[buyer-proxy] Conversation changes could not be saved before stopping')
})

test('a lock older than any save is taken over, even while its pid runs', async () => {
  const dir = await makeDir()
  try {
    // Left by a buyer killed during a save, its pid since reused by a running process.
    const lock = join(dir, LOCK_FILE)
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: 'left-behind' }), 'utf8')
    await leaveBehind(lock)
    const store = new ConversationStore(dir)
    store.touch({ tool: 'codex', sessionKey: 's1' })
    await store.flush()
    assert.ok(new ConversationStore(dir).get('codex:s1'))
    assert.deepEqual(await readdir(dir), [CONVERSATIONS_FILE])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a buyer with more unsaved changes than it keeps saves what it holds', async () => {
  const dir = await makeDir()
  try {
    const store = new ConversationStore(dir)
    const { id } = store.touch({ tool: 'codex', sessionKey: 's1' })
    for (let i = 0; i < 10_000; i += 1) store.setLastRouter(id, i % 2 === 0 ? 'b'.repeat(40) + '@router' : null)
    store.setLabel(id, 'Last change')
    await store.flush()
    assert.equal(new ConversationStore(dir).get(id)?.label, 'Last change')

    // Saves replay changes again after that.
    store.touch({ tool: 'codex', sessionKey: 's2' })
    const other = new ConversationStore(dir)
    other.touch({ tool: 'codex', sessionKey: 'other' })
    await other.flush()
    await store.flush()
    assert.deepEqual(new ConversationStore(dir).list().map((c) => c.id).sort(), ['codex:other', 'codex:s1', 'codex:s2'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the lock of a buyer that is gone is taken over', async () => {
  const dir = await makeDir()
  try {
    await writeLegacyFiles(dir, PROMPT)
    await writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: gonePid(), token: 'left-behind' }), 'utf8')

    const store = new ConversationStore(dir)
    await store.cleanUpAfterOlderVersions(noOtherBuyer)

    assert.equal((await readFile(join(dir, CONVERSATIONS_FILE), 'utf8')).includes('snippet'), false)
    assert.deepEqual(await readdir(dir), [CONVERSATIONS_FILE])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a conversations.json only its owner can read stays that way', { skip: process.platform === 'win32' }, async () => {
  const dir = await makeDir()
  try {
    const file = join(dir, CONVERSATIONS_FILE)
    await writeLegacyFiles(dir, PROMPT)
    await chmod(file, 0o600)

    const store = new ConversationStore(dir)
    await store.cleanUpAfterOlderVersions(noOtherBuyer)
    assert.equal((await readFile(file, 'utf8')).includes('snippet'), false)
    assert.equal((await stat(file)).mode & 0o777, 0o600)

    store.setLabel('codex:s1', 'Renamed')
    await store.flush()
    assert.equal((await readFile(file, 'utf8')).includes('Renamed'), true)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
