import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Wallet, type SigningKey } from 'ethers'
import { postState, readPosts, type AuditorChannel } from './channel.js'
import { startFakeRelay, type FakeRelay } from './fake-relay.test-support.js'
import { signPost, type NostrEvent } from './nostr.js'
import { channelRelays, DEFAULT_CHANNEL_RELAYS } from './settings.js'
import { EPOCH, kbfAudit, state } from './state.test-support.js'
import { channelStorePath, loadChannelStore } from './store.js'

const HOUR = 3_600
const NOW = 490_000 * HOUR + 300
const REGISTRY = `0x${'ab'.repeat(20)}`

interface Auditor { address: string; key: SigningKey; dataDir: string }

async function auditors(t: TestContext, count: number): Promise<Auditor[]> {
  return Promise.all(Array.from({ length: count }, async () => {
    const wallet = Wallet.createRandom()
    const dataDir = await mkdtemp(join(tmpdir(), 'antseed-channel-'))
    t.after(() => rm(dataDir, { recursive: true, force: true }))
    return { address: wallet.address, key: wallet.signingKey, dataDir }
  }))
}

async function relay(t: TestContext, mode?: Parameters<typeof startFakeRelay>[0]): Promise<FakeRelay> {
  const started = await startFakeRelay(mode)
  t.after(() => started.close())
  return started
}

function channel(me: Auditor, current: Auditor[], relays: FakeRelay[], overrides: Partial<AuditorChannel> = {}): AuditorChannel {
  return {
    key: me.key, chainId: 31_337, registry: REGISTRY, epoch: EPOCH, auditors: current.map(({ address }) => address),
    relays: relays.map(({ url }) => url), publicKeyOf: async () => null, dataDir: me.dataDir, relayTimeoutMs: 2_000, ...overrides,
  }
}

/** Lets every auditor learn the others' keys, then empties the relay. */
async function introduce(all: Auditor[], relays: FakeRelay[]): Promise<void> {
  for (const auditor of all) await postState(channel(auditor, all, relays), state(), NOW - HOUR)
  for (const auditor of all) await readPosts(channel(auditor, all, relays), NOW - HOUR)
  for (const { events } of relays) events.length = 0
}

const lastEvent = (from: FakeRelay) => from.events.at(-1) as NostrEvent

test('auditors who never met find each other on the relays and then read each other', async (t) => {
  const [a, b] = await auditors(t, 2) as [Auditor, Auditor]
  const relays = [await relay(t), await relay(t)]
  const first = await postState(channel(a, [a, b], relays), state(), NOW)
  assert.deepEqual(first.unreached, [b.address])
  assert.deepEqual(first.relays, relays.map(({ url }) => ({ relay: url, error: null })))

  const met = await readPosts(channel(b, [a, b], relays), NOW)
  assert.deepEqual(met.store.posts, {})
  assert.equal(met.store.publicKeys[a.address], a.key.compressedPublicKey)
  const audits = [kbfAudit(b.address, NOW - 60)]
  assert.deepEqual((await postState(channel(b, [a, b], relays), state({ audits }), NOW + 1)).unreached, [])

  const { store } = await readPosts(channel(a, [a, b], relays), NOW + 2)
  assert.deepEqual(store.posts[b.address]?.state.audits, audits)
  assert.equal(store.posts[b.address]?.createdAt, NOW + 1)
  assert.ok(store.posts[a.address], 'its own post reads back')
  // Later steps read the same from disk.
  assert.deepEqual(await loadChannelStore(channelStorePath(a.dataDir, 31_337, REGISTRY), EPOCH), store)
})

test('strangers who fill the relays do not keep auditors apart', async (t) => {
  const all = await auditors(t, 3)
  const [a, b, newcomer] = all as [Auditor, Auditor, Auditor]
  const shared = await relay(t, 'filtering')
  const onChain = { publicKeyOf: async (address: string) => [a, b].find((auditor) => auditor.address === address)?.key.compressedPublicKey ?? null }
  for (const auditor of all) await postState(channel(auditor, all, [shared]), state(), NOW)
  const tag = lastEvent(shared).tags[0]![1]!
  for (let index = 0; index < 200; index += 1) shared.events.push(signPost(Wallet.createRandom().signingKey, tag, NOW + 60, ''))

  for (const auditor of all) await readPosts(channel(auditor, all, [shared], onChain), NOW)
  assert.deepEqual((await postState(channel(newcomer, all, [shared], onChain), state(), NOW + 1)).unreached, [])
  // Only one that has sent no transaction yet stays unknown to the others.
  assert.deepEqual((await postState(channel(a, all, [shared], onChain), state({ progressAt: 5 }), NOW + 1)).unreached, [newcomer.address])
  const { store } = await readPosts(channel(b, all, [shared], onChain), NOW + 1)
  assert.equal(store.posts[a.address]?.state.progressAt, 5)
  // Without the chain an auditor still reads itself back.
  const alone = await readPosts(channel(newcomer, all, [shared], { publicKeyOf: async () => { throw new Error('RPC down') } }), NOW + 1)
  assert.equal(alone.store.posts[newcomer.address]?.createdAt, NOW + 1)
})

test('once every auditor is known, only their posts are asked for', async (t) => {
  const all = await auditors(t, 2)
  const shared = await relay(t)
  await introduce(all, [shared])
  shared.reads.length = 0
  await readPosts(channel(all[0]!, all, [shared]), NOW)
  assert.equal(shared.reads[0]?.length, 1)
  assert.deepEqual(new Set(shared.reads[0]?.[0]?.['authors'] as string[]), new Set(all.map(({ key }) => key.compressedPublicKey.slice(4))))
})

test('an outsider and a removed auditor cannot read, and their posts are ignored', async (t) => {
  const [a, b, removed, outsider] = await auditors(t, 4) as [Auditor, Auditor, Auditor, Auditor]
  const shared = await relay(t)
  await introduce([a, b, removed], [shared])
  const current = [a, b]
  await postState(channel(a, current, [shared]), state({ progressAt: 5 }), NOW)
  assert.equal((await readPosts(channel(b, current, [shared]), NOW)).store.posts[a.address]?.state.progressAt, 5)
  for (const stranger of [removed, outsider]) {
    const { store } = await readPosts(channel(stranger, [...current, stranger], [shared]), NOW)
    assert.notEqual(store.posts[a.address]?.createdAt, NOW)
    await postState(channel(stranger, [...current, stranger], [shared]), state(), NOW + 1)
  }
  const { store } = await readPosts(channel(b, current, [shared]), NOW + 1)
  assert.deepEqual(new Set(Object.keys(store.posts)), new Set([a.address, b.address]))
})

test('a post from another hour, epoch, chain or registry is refused', async (t) => {
  const [a, b] = await auditors(t, 2) as [Auditor, Auditor]
  const shared = await relay(t)
  await introduce([a, b], [shared])
  await postState(channel(a, [a, b], [shared]), state(), NOW)
  const event = lastEvent(shared)
  const tag = event.tags[0]![1]!
  const read = async (overrides: Partial<AuditorChannel> = {}, events: unknown[] = [event], now = NOW + 2 * HOUR) => {
    shared.events = events
    const { store } = await readPosts(channel(b, [a, b], [shared], overrides), now)
    await rm(channelStorePath(b.dataDir, overrides.chainId ?? 31_337, overrides.registry ?? REGISTRY))
    return store.posts[a.address]
  }
  assert.ok(await read())
  // The same content under a new time needs the auditor's own key, and is still bound to its hour.
  assert.equal(await read({}, [signPost(a.key, tag, NOW + HOUR, event.content)]), undefined)
  // Another auditor cannot pass it off as its own.
  assert.equal(await read({}, [signPost(b.key, tag, NOW, event.content)]), undefined)
  assert.equal(await read({ epoch: EPOCH + 1 }), undefined)
  const otherChain = { chainId: 1 }
  const otherRegistry = { registry: `0x${'cd'.repeat(20)}` }
  assert.equal(await read(otherChain), undefined)
  assert.equal(await read(otherRegistry), undefined)
  // Also when the tag is made to fit.
  assert.equal(await read(otherChain, [signPost(a.key, tag.replace('31337', '1'), NOW, event.content)]), undefined)
  assert.equal(await read(otherRegistry, [signPost(a.key, tag.replace(/ab/g, 'cd'), NOW, event.content)]), undefined)
  // Nor may a post come from the future, where it would outlast every real one.
  assert.equal(await read({}, [event], NOW - HOUR), undefined)
})

test('an old post never replaces a newer one, in one read or a later one', async (t) => {
  const [a, b] = await auditors(t, 2) as [Auditor, Auditor]
  const shared = await relay(t)
  await introduce([a, b], [shared])
  for (const hour of [0, 1, 2]) await postState(channel(a, [a, b], [shared]), state({ progressAt: hour }), NOW + hour * HOUR)
  const [oldest, middle, newest] = shared.events as [NostrEvent, NostrEvent, NostrEvent]
  const progressAfter = async (events: unknown[]) => {
    shared.events = events
    return (await readPosts(channel(b, [a, b], [shared]), NOW + 2 * HOUR)).store.posts[a.address]?.state.progressAt
  }
  assert.equal(await progressAfter([middle, oldest]), 1)
  assert.equal(await progressAfter([oldest]), 1)
  assert.equal(await progressAfter([oldest, newest, middle]), 2)
  assert.equal(await progressAfter([]), 2)
})

test('lying, broken, refusing and dead relays do no harm', async (t) => {
  const [a, b] = await auditors(t, 2) as [Auditor, Auditor]
  const honest = await relay(t)
  await introduce([a, b], [honest])
  const lying = await relay(t)
  const garbage = await relay(t, 'garbage')
  const dead = await startFakeRelay()
  await dead.close()
  const relays = [await relay(t, 'silent'), await relay(t, 'refusing'), garbage, lying, dead, honest]

  await postState(channel(a, [a, b], [lying]), state({ progressAt: 1 }), NOW)
  const old = lastEvent(lying)
  const posted = await postState(channel(a, [a, b], relays, { relayTimeoutMs: 2_000 }), state({ progressAt: 2 }), NOW + 1)
  assert.deepEqual(posted.relays.map(({ error }) => error), [
    'no answer within 2000 ms', 'refused the post: blocked: no', null, null, 'could not connect', null,
  ])
  const real = lastEvent(honest)
  garbage.events = []
  lying.events = [
    old, null, 7, {}, { ...real, sig: '00'.repeat(64) }, { ...real, created_at: NOW + 2 },
    { ...real, content: `${real.content.slice(0, -8)}AAAAAAA=` }, { ...real, content: '' }, { ...real, pubkey: 'ff'.repeat(32) },
  ]
  const read = await readPosts(channel(b, [a, b], relays, { relayTimeoutMs: 2_000 }), NOW + 2)
  assert.equal(read.store.posts[a.address]?.id, real.id)
  assert.equal(read.store.posts[a.address]?.state.progressAt, 2)
  assert.deepEqual(read.relays.map(({ error }) => error), [
    'no answer within 2000 ms', 'refused the read: auth-required: no', null, null, 'could not connect', null,
  ])

  lying.events = Array.from({ length: 5_000 }, () => ({ ...real, sig: '00'.repeat(64) }))
  const flooded = await readPosts(channel(b, [a, b], [lying]), NOW + 2)
  assert.match(flooded.relays[0]?.error ?? '', /more than \d+ events/)
  assert.equal(flooded.store.posts[a.address]?.id, real.id)
})

test('a relay that never answers the close is cut off', async (t) => {
  const [a] = await auditors(t, 1) as [Auditor]
  const silent = await relay(t, 'silent')
  const { relays } = await readPosts(channel(a, [a], [silent], { relayTimeoutMs: 2_000 }), NOW)
  assert.equal(relays[0]?.error, 'no answer within 2000 ms')
  for (let waited = 0; silent.connections() > 0 && waited < 2_000; waited += 20) await delay(20)
  assert.equal(silent.connections(), 0)
})

test('only this user can read the stored posts', { skip: process.platform === 'win32' }, async (t) => {
  const [a] = await auditors(t, 1) as [Auditor]
  await readPosts(channel(a, [a], []), NOW)
  assert.equal((await stat(channelStorePath(a.dataDir, 31_337, REGISTRY))).mode & 0o777, 0o600)
})

test('a newest post that does not open leaves the one before it standing', async (t) => {
  const [a, b] = await auditors(t, 2) as [Auditor, Auditor]
  const shared = await relay(t)
  await introduce([a, b], [shared])
  await postState(channel(a, [a, b], [shared]), state({ progressAt: 1 }), NOW)
  const good = lastEvent(shared)
  shared.events.push(signPost(a.key, good.tags[0]![1]!, NOW + 1, 'AAAA'))
  assert.equal((await readPosts(channel(b, [a, b], [shared]), NOW + 1)).store.posts[a.address]?.id, good.id)
})

test('every post has the same size', async (t) => {
  const [a, b, c] = await auditors(t, 3) as [Auditor, Auditor, Auditor]
  const shared = await relay(t)
  await introduce([a, b, c], [shared])
  const audits = Array.from({ length: 40 }, (_, index) => kbfAudit(a.address, index, 100))
  await postState(channel(a, [a], [shared]), state(), NOW)
  await postState(channel(a, [a, b, c], [shared]), state({ audits: audits.slice(0, 1) }), NOW + 1)
  assert.ok((await postState(channel(a, [a, b, c], [shared]), state({ audits }), NOW + 2)).dropped > 0)
  assert.equal(new Set(shared.events.map((event) => JSON.stringify(event).length)).size, 1)
  assert.ok(JSON.stringify(shared.events[0]).length < 64 * 1024, 'below the usual size limit of a relay')
})

test('the store starts empty in a new epoch or when its file is damaged, and keeps the keys', async (t) => {
  const all = await auditors(t, 2)
  const shared = await relay(t)
  await introduce(all, [shared])
  const path = channelStorePath(all[0]!.dataDir, 31_337, REGISTRY)
  const next = await loadChannelStore(path, EPOCH + 1)
  assert.deepEqual(next.posts, {})
  assert.equal(Object.keys(next.publicKeys).length, 2)
  await writeFile(path, '{"version":')
  assert.deepEqual(await loadChannelStore(path, EPOCH), { version: 1, epoch: EPOCH, posts: {}, publicKeys: {}, sharedAt: {} })
})

test('the channel is on with the default relays unless configured otherwise', () => {
  assert.deepEqual(channelRelays(undefined), DEFAULT_CHANNEL_RELAYS)
  assert.deepEqual(channelRelays({ channel: { relays: ['wss://relay.example.com'] } }), ['wss://relay.example.com'])
  assert.equal(channelRelays({ channel: { enabled: false } }), null)
})
