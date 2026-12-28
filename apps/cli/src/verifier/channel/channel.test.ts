import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { toPeerId } from '@antseed/node'
import { DEFAULT_DHT_CONFIG, DHTNode } from '@antseed/node/discovery'
import { SigningKey, Wallet } from 'ethers'
import { postState, readPosts, type AuditorChannel } from './channel.js'
import { ChannelNetwork, type ChannelNetworkOptions } from './network.js'
import { postId, signPost, type SealedPost } from './post.js'
import { sealBox } from './seal.js'
import { callAuditor, pairWith, type Pair, type Session } from './session.js'
import { channelEnabled, channelNetworkOptions, defaultChannelPort } from './settings.js'
import { encodeState } from './messages.js'
import { EPOCH, kbfAudit, state } from './state.test-support.js'
import { channelStorePath, loadChannelStore } from './store.js'

const NOW = 1_764_000_000
const SCOPE = { chainId: 31_337, registry: `0x${'ab'.repeat(20)}`, epoch: EPOCH }
const LOCALHOST = '127.0.0.1'
const LOCAL_DHT = { allowPrivateIPs: true, bindHost: LOCALHOST, operationTimeoutMs: 3_000 }

interface Auditor { address: string; key: SigningKey; dataDir: string; network: ChannelNetwork }

/** A DHT of its own on this machine. No test may reach any other. */
async function localDht(t: TestContext): Promise<DHTNode> {
  const dht = new DHTNode({ ...DEFAULT_DHT_CONFIG, ...LOCAL_DHT, peerId: toPeerId('1'.repeat(40)), port: 0, bootstrapNodes: [] })
  await dht.start()
  t.after(() => dht.stop())
  return dht
}

function open(dht: DHTNode, listens: boolean, overrides: Partial<ChannelNetworkOptions> = {}): Promise<ChannelNetwork> {
  return ChannelNetwork.open({
    port: listens ? 0 : null, natTraversal: false, bindHost: LOCALHOST, connectTimeoutMs: 1_000, swapTimeoutMs: 2_000,
    dht: { ...LOCAL_DHT, bootstrapNodes: [{ host: LOCALHOST, port: dht.getPort() }] }, ...overrides,
  })
}

async function auditor(t: TestContext, dht: DHTNode, listens = true, overrides?: Partial<ChannelNetworkOptions>): Promise<Auditor> {
  const wallet = Wallet.createRandom()
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-channel-'))
  const network = await open(dht, listens, overrides)
  t.after(async () => {
    await network.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { address: wallet.address, key: wallet.signingKey, dataDir, network }
}

/** `known`: whose public key the chain shows. */
function channel(me: Auditor, current: Auditor[], overrides: Partial<AuditorChannel> = {}, known = current): AuditorChannel {
  return {
    ...SCOPE, key: me.key, auditors: current.map(({ address }) => address), dataDir: me.dataDir, network: me.network,
    publicKeyOf: async (address) => known.find((one) => one.address === address)?.key.compressedPublicKey ?? null, ...overrides,
  }
}

const storeOf = (me: Auditor, scope = SCOPE) => loadChannelStore(channelStorePath(me.dataDir, scope.chainId, scope.registry), scope.epoch)
const pair = (from: Auditor, to: Auditor, scope = SCOPE): Pair => (
  pairWith(from.key, from.address, { auditor: to.address, publicKey: to.key.compressedPublicKey }, scope))

/** A post of `from` that `readers` can open. */
function sealed(from: Auditor, readers: Auditor[], createdAt: number, progressAt: number, scope = SCOPE): SealedPost {
  const recipients = [from, ...readers].map(({ key }) => key.compressedPublicKey)
  return signPost(from.key, scope, createdAt, sealBox(encodeState(state({ progressAt })).bytes, from.key, recipients, { ...scope, sender: from.address, createdAt }))
}

/** Everything the peer sent until it closed the connection. */
async function received(socket: Socket): Promise<Buffer> {
  const chunks: Buffer[] = []
  socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  socket.on('error', () => {})
  await new Promise((resolve) => { socket.on('close', resolve) })
  return Buffer.concat(chunks)
}

async function call(t: TestContext, from: Auditor, to: Auditor, scope = SCOPE): Promise<Session> {
  const socket = connect(to.network.port!, LOCALHOST)
  t.after(() => socket.destroy())
  return callAuditor(socket, pair(from, to, scope))
}

test('two auditors find each other in the DHT and swap their posts', async (t) => {
  const dht = await localDht(t)
  const both = [await auditor(t, dht), await auditor(t, dht)] as const
  const [a, b] = both
  const first = await postState(channel(a, [...both]), state(), NOW)
  assert.deepEqual(first, { peers: [{ auditor: b.address, error: 'not found in the DHT' }], dropped: 0, unreached: [] })
  assert.equal((await storeOf(a)).posts[a.address], undefined, 'nobody holds its post yet')

  const audits = [kbfAudit(b.address, NOW - 60)]
  const second = await postState(channel(b, [...both]), state({ audits }), NOW + 1)
  assert.deepEqual(second.peers, [{ auditor: a.address, error: null }])
  const { store, peers } = await readPosts(channel(a, [...both]), NOW + 2)
  assert.deepEqual(peers, [{ auditor: b.address, error: null }])
  assert.deepEqual(store.posts[b.address]?.state.audits, audits)
  assert.equal(store.posts[b.address]?.createdAt, NOW + 1)
  assert.equal((await storeOf(b)).posts[a.address]?.createdAt, NOW)
  assert.equal(store.posts[a.address]?.createdAt, NOW, 'b holds its post')
  assert.deepEqual(await storeOf(a), store)
})

test('one auditor with a reachable port is enough for the others to get each other\'s posts', async (t) => {
  const dht = await localDht(t)
  const reachable = await auditor(t, dht)
  const b = await auditor(t, dht, false)
  const c = await auditor(t, dht, false)
  const all = [reachable, b, c]
  await postState(channel(reachable, all), state(), NOW)
  const posted = await postState(channel(b, all), state({ progressAt: 2 }), NOW)
  assert.deepEqual(posted.peers.map(({ error }) => error), [null, 'not found in the DHT'])
  await postState(channel(c, all), state({ progressAt: 3 }), NOW)
  assert.equal((await storeOf(c)).posts[b.address]?.state.progressAt, 2)
  assert.equal((await readPosts(channel(b, all), NOW + 1)).store.posts[c.address]?.state.progressAt, 3)
})

test('an auditor that was offline catches up from a third one after the author is gone', async (t) => {
  const dht = await localDht(t)
  const author = await auditor(t, dht)
  const third = await auditor(t, dht)
  const late = await auditor(t, dht)
  const all = [author, third, late]
  await readPosts(channel(third, all), NOW)
  await postState(channel(author, all), state({ progressAt: 9 }), NOW)
  await author.network.close()
  const { store, peers } = await readPosts(channel(late, all), NOW + 60)
  assert.equal(store.posts[author.address]?.state.progressAt, 9)
  assert.deepEqual(peers.map(({ error }) => error), ['did not answer', null])
})

test('a stranger who finds the port gets no answer and cannot keep auditors out', async (t) => {
  const dht = await localDht(t)
  const a = await auditor(t, dht)
  const b = await auditor(t, dht)
  const stranger = await auditor(t, dht)
  await postState(channel(a, [a, b]), state(), NOW)
  const otherEpoch = { ...SCOPE, epoch: EPOCH + 1 }

  // What an auditor sends first, recorded by someone in between.
  let hello = Buffer.alloc(0)
  const recorder = createServer((socket) => socket.once('data', (data) => { hello = data; socket.destroy() }))
  await new Promise<void>((resolve) => { recorder.listen(0, LOCALHOST, resolve) })
  await assert.rejects(callAuditor(connect((recorder.address() as AddressInfo).port, LOCALHOST), pair(b, a)))
  recorder.close()
  const real = connect(a.network.port!, LOCALHOST)
  real.write(hello)
  assert.equal((await received(real)).length, 60, 'a recorded hello is answered once, with random bytes only')

  const attempts = ['', 'GET / HTTP/1.1\r\n\r\n', randomBytes(68), randomBytes(5_000), hello]
  const silent = attempts.map((data) => {
    const socket = connect(a.network.port!, LOCALHOST)
    if (data.length > 0) socket.write(data)
    return received(socket)
  })
  for (const data of await Promise.all(silent)) assert.equal(data.length, 0)
  await assert.rejects(call(t, stranger, a))
  await assert.rejects(call(t, b, a, otherEpoch))
  // Under another auditor's address.
  await assert.rejects(call(t, { ...stranger, address: b.address }, a))

  const crowd = Array.from({ length: 200 }, () => connect(a.network.port!, LOCALHOST).on('error', () => {}))
  t.after(() => crowd.forEach((socket) => socket.destroy()))
  assert.deepEqual((await readPosts(channel(b, [a, b]), NOW)).peers, [{ auditor: a.address, error: null }])
})

test('a removed auditor gets nothing new, and its posts are dropped', async (t) => {
  const dht = await localDht(t)
  const [a, b, removed] = [await auditor(t, dht), await auditor(t, dht), await auditor(t, dht)]
  const before = [a, b, removed]
  await postState(channel(a, before), state({ progressAt: 1 }), NOW)
  await postState(channel(removed, before), state(), NOW)
  await postState(channel(a, [a, b]), state({ progressAt: 2 }), NOW + 1)
  await readPosts(channel(b, [a, b]), NOW + 1)

  const { store, peers } = await readPosts(channel(removed, before), NOW + 2)
  assert.deepEqual(peers.map(({ error }) => error), ['did not answer', 'did not answer'])
  assert.equal(store.posts[a.address]?.state.progressAt, 1)
  // Not even when a post reaches it.
  assert.equal((await storeOf(b)).posts[a.address]?.state.progressAt, 2)
  const leaked = (await storeOf(a)).sealed[a.address]!
  await tell(await call(t, b, removed), [leaked])
  assert.equal((await storeOf(removed)).posts[a.address]?.state.progressAt, 1)
  for (const one of [a, b]) assert.deepEqual(Object.keys((await storeOf(one)).sealed), [a.address])
})

/** Passes `posts` on as an auditor would, and returns what the other side then says it holds. */
async function tell(session: Session, posts: unknown[]): Promise<string[]> {
  session.send({ held: [] })
  await session.receive()
  for (const post of posts) session.send({ post })
  session.send({ end: true })
  while (!('end' in (await session.receive() as object)));
  const { held } = await session.receive() as { held: string[] }
  session.send({ held: [] })
  return held
}

test('a lying auditor that passes on altered, old or foreign posts does no harm', async (t) => {
  const dht = await localDht(t)
  const [author, liar, reader, outsider] = [
    await auditor(t, dht), await auditor(t, dht), await auditor(t, dht), await auditor(t, dht),
  ]
  const current = [author, liar, reader]
  await readPosts(channel(reader, current), NOW)
  const old = sealed(author, [reader], NOW, 1)
  const good = sealed(author, [reader], NOW + 10, 2)
  const id = postId(SCOPE, good)
  const box = Buffer.from(good.box, 'base64')
  box[box.length - 20]! ^= 1
  assert.deepEqual(await tell(await call(t, liar, reader), [good]), [id])

  const held = await tell(await call(t, liar, reader), [
    old,
    { ...good, createdAt: NOW + 20 },
    { ...good, box: box.toString('base64') },
    { ...good, box: '' },
    { ...good, signature: `0x${'00'.repeat(65)}` },
    sealed(author, [reader], NOW + 3_600, 3),
    sealed(outsider, [reader], NOW + 30, 4),
    sealed(author, [reader], NOW + 30, 5, { ...SCOPE, epoch: EPOCH - 1 }),
    sealed(author, [reader], NOW + 30, 6, { ...SCOPE, chainId: 1 }),
    sealed(author, [reader], NOW + 30, 7, { ...SCOPE, registry: `0x${'cd'.repeat(20)}` }),
    // Another auditor's content under its own name.
    signPost(liar.key, SCOPE, NOW + 30, Buffer.from(good.box, 'base64')),
  ])
  assert.ok(held.includes(id))
  const store = await storeOf(reader)
  assert.equal(store.posts[author.address]?.state.progressAt, 2)
  assert.deepEqual(Object.keys(store.posts), [author.address])
  assert.equal(store.publicKeys[outsider.address], undefined)

  // A newest post that opens for nobody leaves the one before it readable.
  await tell(await call(t, liar, reader), [signPost(author.key, SCOPE, NOW + 40, randomBytes(100))])
  assert.equal((await storeOf(reader)).posts[author.address]?.state.progressAt, 2)

  // Messages that are none, too many posts, and silence only end the connection.
  for (const messages of [[{ held: 'all' }], [{ held: [] }, { post: 7 }], [{ held: [] }, ...Array.from({ length: 300 }, () => ({ post: old }))], []]) {
    const session = await call(t, liar, reader)
    for (const message of messages) session.send(message)
    await assert.rejects(async () => { for (;;) await session.receive() })
  }
  assert.equal((await storeOf(reader)).posts[author.address]?.state.progressAt, 2)
  await postState(channel(author, current), state({ progressAt: 8 }), NOW + 50)
  assert.equal((await storeOf(reader)).posts[author.address]?.state.progressAt, 8)
})

test('wrong and dead DHT entries do not keep auditors apart', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht), await auditor(t, dht)]
  const heard: Buffer[] = []
  const fakes = [
    createServer((socket) => { socket.on('data', (data) => heard.push(data)).on('error', () => {}) }),
    createServer((socket) => { socket.on('error', () => {}).resume().end('HTTP/1.1 400 Bad Request\r\n\r\n') }),
    createServer((socket) => { socket.on('error', () => {}).resume().write(randomBytes(500)) }),
    createServer((socket) => { socket.destroy() }),
  ]
  const ports = await Promise.all(fakes.map((server) => new Promise<number>((resolve) => {
    server.listen(0, LOCALHOST, () => resolve((server.address() as AddressInfo).port))
  })))
  t.after(() => fakes.forEach((server) => server.close()))
  const { topic } = pair(a, b)
  const attacker = new DHTNode({
    ...DEFAULT_DHT_CONFIG, ...LOCAL_DHT, peerId: toPeerId('2'.repeat(40)), port: 0, bootstrapNodes: [{ host: LOCALHOST, port: dht.getPort() }],
  })
  await attacker.start()
  t.after(() => attacker.stop())
  for (const port of [...ports, 1]) await attacker.announce(topic, port)

  await postState(channel(a, [a, b]), state(), NOW)
  const { peers, store } = await readPosts(channel(b, [a, b]), NOW)
  assert.deepEqual(peers, [{ auditor: a.address, error: null }])
  assert.equal(store.posts[a.address]?.createdAt, NOW)
  assert.ok(heard.length > 0)
  for (const { address, key } of [a, b]) {
    for (const secret of [address.slice(2), key.compressedPublicKey.slice(2)]) assert.ok(!Buffer.concat(heard).includes(Buffer.from(secret, 'hex')))
  }
})

test('private addresses from the DHT are not called', async (t) => {
  const dht = await localDht(t)
  const a = await auditor(t, dht)
  const b = await auditor(t, dht, false, { dht: { ...LOCAL_DHT, allowPrivateIPs: false, bootstrapNodes: [{ host: LOCALHOST, port: dht.getPort() }] } })
  await postState(channel(a, [a, b]), state(), NOW)
  assert.deepEqual((await readPosts(channel(b, [a, b]), NOW)).peers, [{ auditor: a.address, error: 'not found in the DHT' }])
})

test('without a port and a DHT everything ends quickly and empty', async (t) => {
  const dht = await localDht(t)
  const taken = createServer()
  await new Promise<void>((resolve) => { taken.listen(0, LOCALHOST, resolve) })
  t.after(() => taken.close())
  const started = Date.now()
  const a = await auditor(t, dht, true, {
    port: (taken.address() as AddressInfo).port, dht: { ...LOCAL_DHT, bootstrapNodes: [{ host: LOCALHOST, port: 1 }] },
  })
  const b = await auditor(t, dht)
  assert.equal(a.network.port, null)
  assert.match(a.network.warnings.join(), /cannot call this one: .*EADDRINUSE/)
  const posted = await postState(channel(a, [a, b]), state(), NOW)
  assert.deepEqual(posted.peers, [{ auditor: b.address, error: 'not found in the DHT' }])
  const { store } = await readPosts(channel(a, [a, b]), NOW)
  assert.deepEqual(store.posts, {})
  assert.deepEqual((await readPosts(channel(a, [a]), NOW)).peers, [])
  assert.ok(Date.now() - started < 15_000)
})

test('every pair of auditors has its own topic in every epoch, chain and registry, which takes one of their keys', async (t) => {
  const dht = await localDht(t)
  const [a, b, c] = [await auditor(t, dht, false), await auditor(t, dht, false), await auditor(t, dht, false)]
  assert.deepEqual(pair(a, b).topic, pair(b, a).topic)
  assert.deepEqual(pair(a, b).handshakeKey, pair(b, a).handshakeKey)
  const topics = [
    pair(a, b), pair(a, c), pair(b, c), pair(a, b, { ...SCOPE, epoch: EPOCH + 1 }), pair(a, b, { ...SCOPE, chainId: 1 }),
    pair(a, b, { ...SCOPE, registry: `0x${'cd'.repeat(20)}` }),
    // What someone else can compute about a and b.
    { topic: pairWith(c.key, a.address, { auditor: b.address, publicKey: b.key.compressedPublicKey }, SCOPE).topic },
  ].map(({ topic }) => topic.toString('hex'))
  assert.ok(topics.every((topic) => topic.length === 40))
  assert.equal(new Set(topics).size, topics.length - 1, 'c only gets the topic it shares with b')
  assert.equal(topics.at(-1), pair(b, c).topic.toString('hex'))
})

test('an auditor whose key the chain does not show is named, and is learned from a post someone passes on', async (t) => {
  const dht = await localDht(t)
  const [a, b, newcomer] = [await auditor(t, dht), await auditor(t, dht), await auditor(t, dht)]
  const all = [a, b, newcomer]
  await readPosts(channel(b, all), NOW)
  await postState(channel(newcomer, all), state(), NOW)
  const posted = await postState(channel(a, all, {}, [a, b]), state(), NOW)
  assert.deepEqual(posted.unreached, [newcomer.address])
  assert.deepEqual((await postState(channel(a, all, {}, [a, b]), state(), NOW + 1)).unreached, [])
  // A chain that does not answer changes nothing for the keys known already.
  const { peers } = await readPosts(channel(a, all, { publicKeyOf: async () => { throw new Error('RPC down') } }), NOW + 1)
  assert.deepEqual(peers.map(({ error }) => error), [null, null])
})

test('two posts in one second and swaps at the same time lose nothing', async (t) => {
  const dht = await localDht(t)
  const all = [await auditor(t, dht), await auditor(t, dht), await auditor(t, dht), await auditor(t, dht)]
  for (const one of all) await readPosts(channel(one, all), NOW)
  await Promise.all(all.map((one, index) => postState(channel(one, all), state({ progressAt: index }), NOW)))
  await Promise.all(all.map((one, index) => postState(channel(one, all), state({ progressAt: 10 + index }), NOW)))
  for (const one of all) {
    const { store } = await readPosts(channel(one, all), NOW)
    assert.deepEqual(all.map(({ address }) => store.posts[address]?.state.progressAt), [10, 11, 12, 13])
  }
})

test('what another process of the same auditor posts is passed on by the one that listens', async (t) => {
  const dht = await localDht(t)
  const [watch, other] = [await auditor(t, dht), await auditor(t, dht, false)]
  const all = [watch, other]
  await readPosts(channel(watch, all), NOW)
  const network = await open(dht, false)
  t.after(() => network.close())
  // The two change the store at the same time.
  await Promise.all([
    postState(channel({ ...watch, network }, all), state({ progressAt: 4 }), NOW),
    ...[1, 2, 3].map((progressAt) => postState(channel(other, all), state({ progressAt }), NOW)),
  ])
  const { store } = await readPosts(channel(other, all), NOW)
  assert.equal(store.posts[watch.address]?.state.progressAt, 4)
  assert.equal(Object.keys((await storeOf(watch)).posts).length, 2)
})

test('closing ends every connection and socket', async (t) => {
  const open = () => process.getActiveResourcesInfo().filter((name) => /TCP|UDP/.test(name))
  // Those of the tests before this one.
  for (let waited = 0; open().length > 0 && waited < 3_000; waited += 20) await delay(20)
  assert.deepEqual(open(), [])
  const seed = new DHTNode({ ...DEFAULT_DHT_CONFIG, ...LOCAL_DHT, peerId: toPeerId('1'.repeat(40)), port: 0, bootstrapNodes: [] })
  await seed.start()
  const all = [await auditor(t, seed), await auditor(t, seed), await auditor(t, seed, false)]
  for (const one of all) await postState(channel(one, all), state(), NOW)
  const idle = connect(all[0]!.network.port!, LOCALHOST).on('error', () => {})
  await new Promise((resolve) => { idle.on('connect', resolve) })
  assert.ok(open().length > 0)
  const swap = readPosts(channel(all[2]!, all), NOW)
  await Promise.all([...all.map(({ network }) => network.close()), seed.stop()])
  await swap
  for (let waited = 0; open().length > 0 && waited < 2_000; waited += 20) await delay(20)
  assert.deepEqual(open(), [])
  assert.deepEqual((await readPosts(channel(all[0]!, all), NOW)).peers.map(({ error }) => error), ['the channel is closed', 'the channel is closed'])
})

test('only this user can read the stored posts', { skip: process.platform === 'win32' }, async (t) => {
  const a = await auditor(t, await localDht(t), false)
  await readPosts(channel(a, [a]), NOW)
  assert.equal((await stat(channelStorePath(a.dataDir, SCOPE.chainId, SCOPE.registry))).mode & 0o777, 0o600)
})

test('the store starts empty in a new epoch or when its file is damaged, and keeps the keys', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht, false), await auditor(t, dht, false)]
  await postState(channel(a, [a, b]), state(), NOW)
  assert.deepEqual(Object.keys((await storeOf(a)).sealed), [a.address])
  const next = await storeOf(a, { ...SCOPE, epoch: EPOCH + 1 })
  assert.deepEqual([next.posts, next.sealed, Object.keys(next.publicKeys)], [{}, {}, [b.address]])
  await writeFile(channelStorePath(a.dataDir, SCOPE.chainId, SCOPE.registry), '{"version":')
  assert.deepEqual(await storeOf(a), { version: 1, epoch: EPOCH, posts: {}, publicKeys: {}, sealed: {} })
})

test('the channel is on with a port of its own per auditor unless configured otherwise', () => {
  assert.equal(channelEnabled(undefined), true)
  assert.equal(channelEnabled({ channel: { enabled: false } }), false)
  const [key, other] = [new SigningKey(`0x${'11'.repeat(32)}`), new SigningKey(`0x${'22'.repeat(32)}`)]
  assert.equal(defaultChannelPort(key), defaultChannelPort(key))
  assert.notEqual(defaultChannelPort(key), defaultChannelPort(other))
  const defaults = channelNetworkOptions({ config: undefined, network: undefined, key, dataDir: '/data' })
  assert.equal(defaults.port, defaultChannelPort(key))
  assert.equal(defaults.dht.allowPrivateIPs, false)
  assert.ok(defaults.dht.bootstrapNodes.length > 0)
  const isolated = channelNetworkOptions({
    config: { channel: { port: 7_777 } }, key, dataDir: '/data',
    network: { bootstrapNodes: ['127.0.0.1:6881'], noOfficialBootstrap: true, allowPrivateIPs: true, natTraversal: false },
  })
  assert.deepEqual(isolated, {
    port: 7_777, natTraversal: false, dht: { bootstrapNodes: [{ host: '127.0.0.1', port: 6881 }], allowPrivateIPs: true },
  })
})
