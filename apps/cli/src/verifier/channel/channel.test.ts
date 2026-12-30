import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { connect, createServer, Server, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { toPeerId } from '@antseed/node'
import { DEFAULT_DHT_CONFIG, DHTNode, type DHTPeerEndpoint } from '@antseed/node/discovery'
import { buildConnectionAuthEnvelope, generateEphemeralKeyPair, NatTraversal } from '@antseed/node/p2p'
import { Wallet, type SigningKey } from 'ethers'
import { auditorTopic, postState, readPosts, type AuditorChannel } from './channel.js'
import { callOrder, ChannelNetwork, type ChannelNetworkOptions } from './network.js'
import { postId, signPost, type SealedPost } from './post.js'
import { sealBox } from './seal.js'
import { callAuditor, type Session } from './session.js'
import { channelEnabled, channelNetworkOptions } from './settings.js'
import { encodeState } from './messages.js'
import { EPOCH, kbfAudit, state } from './state.test-support.js'
import { DamagedFileError } from '../atomic-files.js'
import { channelStorePath, loadChannelStore, replaceDamagedStore } from './store.js'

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
    // A swap that is still ending can write its store while the folder is removed.
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  return { address: wallet.address, key: wallet.signingKey, dataDir, network }
}

function channel(me: Auditor, current: Auditor[]): AuditorChannel {
  return { ...SCOPE, key: me.key, auditors: current.map(({ address }) => address), dataDir: me.dataDir, network: me.network }
}

/** Two rounds in which everyone learns everyone's key, also of those who only reach each other over a third one. */
async function introduce(all: Auditor[]): Promise<void> {
  for (const createdAt of [NOW - 100, NOW - 90]) for (const one of all) await postState(channel(one, all), state(), createdAt)
}

const storeOf = (me: Auditor, scope = SCOPE) => loadChannelStore(channelStorePath(me.dataDir, scope.chainId, scope.registry), scope.epoch)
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

async function call(t: TestContext, from: Auditor, to: Auditor, port = to.network.port!): Promise<Session> {
  const socket = connect(port, LOCALHOST)
  t.after(() => socket.destroy())
  return callAuditor(socket, new Wallet(from.key), to.address)
}

test('two auditors find each other in the DHT and swap their posts', async (t) => {
  const dht = await localDht(t)
  const both = [await auditor(t, dht), await auditor(t, dht)] as const
  const [a, b] = both
  const first = await postState(channel(a, [...both]), state(), NOW)
  assert.deepEqual(first, { outOfReach: [{ auditor: b.address, reason: 'not found' }], dropped: 0, unreached: [b.address] })
  assert.equal((await storeOf(a)).posts[a.address], undefined, 'nobody holds its post yet')

  const audits = [kbfAudit(b.address, NOW - 60)]
  const second = await postState(channel(b, [...both]), state({ audits }), NOW + 1)
  assert.deepEqual(second.outOfReach, [])
  const { store, outOfReach } = await readPosts(channel(a, [...both]), NOW + 2)
  assert.deepEqual(outOfReach, [])
  assert.deepEqual(store.posts[b.address]?.state.audits, audits)
  // Both posted before they knew the other's key, so each encrypted its post again when they met, with a newer time.
  assert.ok(store.posts[a.address]!.createdAt > NOW && store.posts[b.address]!.createdAt > NOW + 1)
  assert.deepEqual((await storeOf(b)).posts, store.posts, 'each knows that the other holds its post')
  assert.deepEqual(await storeOf(a), store)

  await readPosts(channel(b, [...both]), NOW + 60)
  assert.deepEqual((await storeOf(a)).posts, store.posts, 'only the first contact does that')
})

test('one auditor with a reachable port is enough for the others to get each other\'s posts', async (t) => {
  const dht = await localDht(t)
  const reachable = await auditor(t, dht)
  const b = await auditor(t, dht, false)
  const c = await auditor(t, dht, false)
  const all = [reachable, b, c]
  await introduce(all)
  await postState(channel(reachable, all), state(), NOW)
  const posted = await postState(channel(b, all), state({ progressAt: 2 }), NOW)
  assert.deepEqual(posted.outOfReach, [{ auditor: c.address, reason: 'not found' }])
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
  await introduce(all)
  await postState(channel(author, all), state({ progressAt: 9 }), NOW)
  await author.network.close()
  const { store, outOfReach } = await readPosts(channel(late, all), NOW + 60)
  assert.equal(store.posts[author.address]?.state.progressAt, 9)
  assert.deepEqual(outOfReach, [{ auditor: author.address, reason: 'no answer' }])
})

test('a stranger who finds the port gets no answer and cannot keep auditors out', async (t) => {
  const dht = await localDht(t)
  const [a, b, stranger] = [await auditor(t, dht, true, { swapTimeoutMs: 60_000 }), await auditor(t, dht), await auditor(t, dht)]
  await postState(channel(a, [a, b]), state(), NOW)
  const answerTo = (data: string | Buffer) => {
    const socket = connect(a.network.port!, LOCALHOST)
    if (data.length > 0) socket.write(data)
    return received(socket)
  }

  // What an auditor sends first, recorded by someone in between.
  const recordHello = async (to: Auditor): Promise<Buffer> => {
    let hello = Buffer.alloc(0)
    const recorder = createServer((socket) => socket.once('data', (data) => { hello = data; socket.destroy() }))
    await new Promise<void>((resolve) => { recorder.listen(0, LOCALHOST, resolve) })
    await assert.rejects(call(t, b, to, (recorder.address() as AddressInfo).port))
    recorder.close()
    return hello
  }
  const hello = await recordHello(a)
  const started = Date.now()
  const answer = await answerTo(hello)
  assert.ok(answer.length > 0 && !answer.includes('held'), 'only an auditor can read what follows the handshake')
  assert.ok(Date.now() - started < 30_000, 'and whoever cannot is not given the time of a swap')

  // Under another auditor's address.
  const { publicKeyHex: encPub } = generateEphemeralKeyPair()
  const [asB, toA] = [b, a].map(({ address }) => toPeerId(address.slice(2).toLowerCase())) as [ReturnType<typeof toPeerId>, string]
  const forged = JSON.stringify({
    auth: buildConnectionAuthEnvelope('intro', asB, new Wallet(stranger.key), Date.now(), { capabilities: ['antseed-auditor-channel/v1', toA], encPub }), encPub,
  })
  const attempts = ['', '\n', 'null\n', 'GET / HTTP/1.1\r\n\r\n', randomBytes(68), randomBytes(5_000), hello, await recordHello(stranger), `${forged}\n`]
  for (const data of await Promise.all(attempts.map(answerTo))) assert.equal(data.length, 0)
  await assert.rejects(call(t, stranger, a))

  const crowd = Array.from({ length: 200 }, () => connect(a.network.port!, LOCALHOST).on('error', () => {}))
  t.after(() => crowd.forEach((socket) => socket.destroy()))
  assert.deepEqual((await readPosts(channel(b, [a, b]), NOW)).outOfReach, [])
})

test('a removed auditor gets nothing new, and its posts are dropped', async (t) => {
  const dht = await localDht(t)
  const [a, b, removed] = [await auditor(t, dht), await auditor(t, dht), await auditor(t, dht)]
  const before = [a, b, removed]
  await postState(channel(a, before), state({ progressAt: 1 }), NOW)
  await postState(channel(removed, before), state(), NOW)
  await postState(channel(a, [a, b]), state({ progressAt: 2 }), NOW + 1)
  await readPosts(channel(b, [a, b]), NOW + 1)

  const { store, outOfReach } = await readPosts(channel(removed, before), NOW + 2)
  assert.deepEqual(outOfReach.map(({ reason }) => reason), ['no answer', 'no answer'])
  assert.equal(store.posts[a.address]?.state.progressAt, 1)
  // Not even when a post reaches it.
  assert.equal((await storeOf(b)).posts[a.address]?.state.progressAt, 2)
  const leaked = (await storeOf(a)).sealed[a.address]!
  await tell(b, await call(t, b, removed), [leaked])
  assert.equal((await storeOf(removed)).posts[a.address]?.state.progressAt, 1)
  for (const one of [a, b]) assert.deepEqual(Object.keys((await storeOf(one)).sealed), [a.address])
})

/** Passes `posts` on as an auditor would, and returns what the other side then says it holds. */
async function tell(from: Auditor, session: Session, posts: unknown[]): Promise<string[]> {
  session.send({ publicKey: from.key.compressedPublicKey, held: [] })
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
  assert.deepEqual(await tell(liar, await call(t, liar, reader), [good]), [id])

  const held = await tell(liar, await call(t, liar, reader), [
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
  await tell(liar, await call(t, liar, reader), [signPost(author.key, SCOPE, NOW + 40, randomBytes(100))])
  assert.equal((await storeOf(reader)).posts[author.address]?.state.progressAt, 2)

  // Messages that are none, another's key, too many posts, and silence only end the connection.
  const { compressedPublicKey: publicKey } = liar.key
  for (const messages of [
    [{ publicKey, held: 'all' }], [{ publicKey: author.key.compressedPublicKey, held: [] }], [{ publicKey, held: [] }, { post: 7 }],
    [{ publicKey, held: [] }, ...Array.from({ length: 300 }, () => ({ post: old }))], [],
  ]) {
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
  const fakes = [
    createServer((socket) => { socket.on('error', () => {}).resume() }),
    createServer((socket) => { socket.on('error', () => {}).resume().end('HTTP/1.1 400 Bad Request\r\n\r\n') }),
    createServer((socket) => { socket.on('error', () => {}).resume().write(randomBytes(500)) }),
    createServer((socket) => { socket.destroy() }),
  ]
  const ports = await Promise.all(fakes.map((server) => new Promise<number>((resolve) => {
    server.listen(0, LOCALHOST, () => resolve((server.address() as AddressInfo).port))
  })))
  t.after(() => fakes.forEach((server) => server.close()))
  const attacker = new DHTNode({
    ...DEFAULT_DHT_CONFIG, ...LOCAL_DHT, peerId: toPeerId('2'.repeat(40)), port: 0, bootstrapNodes: [{ host: LOCALHOST, port: dht.getPort() }],
  })
  await attacker.start()
  t.after(() => attacker.stop())
  for (const port of [...ports, 1]) await attacker.announce(auditorTopic(SCOPE, a.address), port)

  await postState(channel(a, [a, b]), state({ progressAt: 5 }), NOW)
  const { outOfReach, store } = await readPosts(channel(b, [a, b]), NOW)
  assert.deepEqual(outOfReach, [])
  assert.equal(store.posts[a.address]?.state.progressAt, 5)
})

/** Someone in between, who passes everything on to `port`, but the answers only once `ready` and at most `answerBytes`. */
async function between(t: TestContext, port: number, ready: () => Promise<unknown>, answerBytes = Infinity): Promise<DHTPeerEndpoint> {
  const server = createServer((from) => {
    const to = connect(port, LOCALHOST)
    let answered = 0
    from.on('error', () => {}).on('close', () => to.destroy()).on('data', (data) => to.write(data))
    to.on('error', () => {}).on('close', () => { void ready().then(() => from.destroySoon()) }).on('data', (data) => {
      const passed = data.subarray(0, Math.max(0, answerBytes - answered))
      answered += data.length
      void ready().then(() => { if (passed.length > 0 && !from.destroyed) from.write(passed) })
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, LOCALHOST, resolve) })
  t.after(() => server.close())
  return { host: LOCALHOST, port: (server.address() as AddressInfo).port }
}

test('hundreds of wrong DHT entries do not keep an auditor from another it never met', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht), await auditor(t, dht, false)]
  await postState(channel(a, [a, b]), state(), NOW)
  const wrong = Array.from({ length: 500 }, (_, index) => ({ host: LOCALHOST, port: index + 1 }))
  t.mock.method(DHTNode.prototype, 'lookupEach', async (topics: Buffer[]) => topics.map(() => [...wrong, { host: LOCALHOST, port: a.network.port! }]))
  for (let start = 0; start < 3; start += 1) {
    const fresh = await auditor(t, dht, false)
    assert.deepEqual((await readPosts(channel({ ...b, dataDir: fresh.dataDir }, [a, b]), NOW)).outOfReach, [])
  }

  const ports = Array.from({ length: 5_000 }, (_, index) => ({ host: '198.51.100.1', port: index + 1 }))
  const real = { host: '198.51.100.2', port: 7_000 }
  assert.ok(callOrder([], [...ports, real]).slice(0, 2).some(({ host }) => host === real.host), 'one host with many ports does not come first')
  assert.deepEqual(callOrder([real], ports)[0], real)
})

test('an auditor behind many silent addresses holds up a post for seconds only, and is still found', async (t) => {
  const dht = await localDht(t)
  const [a, b, hidden] = [await auditor(t, dht, false, { connectTimeoutMs: 4_000 }), await auditor(t, dht), await auditor(t, dht)]
  const all = [a, b, hidden]
  await readPosts(channel(hidden, all), NOW)
  await postState(channel(b, all), state({ progressAt: 5 }), NOW)
  const silent = Array.from({ length: 200 }, () => createServer((socket) => { socket.on('error', () => {}).resume() }))
  t.after(() => silent.forEach((server) => server.close()))
  const wrong = await Promise.all(silent.map((server) => new Promise<DHTPeerEndpoint>((resolve) => {
    server.listen(0, LOCALHOST, () => resolve({ host: LOCALHOST, port: (server.address() as AddressInfo).port }))
  })))
  const real = { host: LOCALHOST, port: hidden.network.port! }
  t.mock.method(DHTNode.prototype, 'lookupEach', async () => [[{ host: LOCALHOST, port: b.network.port! }], [...wrong, real]])
  // The addresses are called in the order given: the real one last, after 12 s.
  let random = 0
  t.mock.method(Math, 'random', () => (random += 1e-6))

  const started = Date.now()
  assert.deepEqual((await postState(channel(a, all), state(), NOW)).outOfReach, [{ auditor: hidden.address, reason: 'no answer' }])
  assert.ok(Date.now() - started < 11_500, `took ${Date.now() - started} ms`)
  assert.equal((await storeOf(a)).posts[b.address]?.state.progressAt, 5)

  while (!(await storeOf(a)).addresses[hidden.address] && Date.now() - started < 20_000) await delay(50)
  assert.deepEqual((await storeOf(a)).addresses[hidden.address], real)
  const again = Date.now()
  assert.deepEqual((await postState(channel(a, all), state(), NOW)).outOfReach, [])
  assert.ok(Date.now() - again < 2_000, 'the address that worked comes first')
})

test('slow DHT nodes hold up a post for seconds only, and nobody who was reached before', async (t) => {
  const dht = await localDht(t)
  const [a, b, late] = [await auditor(t, dht), await auditor(t, dht), await auditor(t, dht)]
  const all = [a, b, late]
  await readPosts(channel(b, [a, b]), NOW)
  await readPosts(channel(late, all), NOW)
  await postState(channel(a, [a, b]), state(), NOW)
  assert.ok((await storeOf(a)).addresses[b.address])

  const real = { host: LOCALHOST, port: late.network.port! }
  t.mock.method(DHTNode.prototype, 'lookupEach', async () => { await delay(12_000); return [[], [real]] })
  t.mock.method(DHTNode.prototype, 'announce', () => delay(12_000))
  const started = Date.now()
  const posting = postState(channel(a, all), state({ progressAt: 5 }), NOW + 1)
  while ((await storeOf(b)).posts[a.address]?.state.progressAt !== 5 && Date.now() - started < 5_000) await delay(20)
  assert.ok(Date.now() - started < 5_000, 'the saved address is called at once')
  assert.deepEqual((await posting).outOfReach, [{ auditor: late.address, reason: 'not found' }])
  assert.ok(Date.now() - started < 11_500, `took ${Date.now() - started} ms`)
  while (!(await storeOf(a)).addresses[late.address] && Date.now() - started < 20_000) await delay(50)
  assert.deepEqual((await storeOf(a)).addresses[late.address], real, 'what the DHT finds later is still called')
})

test('without a port the first contact waits for slow DHT nodes, and later posts do not', async (t) => {
  const dht = await localDht(t)
  const [a, b, absent] = [await auditor(t, dht, false), await auditor(t, dht), await auditor(t, dht, false)]
  const all = [a, b, absent]
  await readPosts(channel(b, all), NOW)
  t.mock.method(DHTNode.prototype, 'lookupEach', async () => { await delay(12_000); return [[{ host: LOCALHOST, port: b.network.port! }], []] })
  const notFound = [{ auditor: absent.address, reason: 'not found' }]
  assert.deepEqual((await postState(channel(a, all), state(), NOW)).outOfReach, notFound)
  assert.ok((await storeOf(a)).addresses[b.address], 'its process may end now')
  const started = Date.now()
  assert.deepEqual((await postState(channel(a, all), state(), NOW + 1)).outOfReach, notFound)
  assert.ok(Date.now() - started < 11_500, `took ${Date.now() - started} ms`)
})

test('someone in between who passes the handshake on and then nothing more does not keep auditors apart', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht), await auditor(t, dht, false)]
  await postState(channel(a, [a, b]), state({ progressAt: 5 }), NOW)
  const stalling = await between(t, a.network.port!, async () => {}, 400)
  const real = await between(t, a.network.port!, () => delay(100))
  let found = [stalling, real]
  t.mock.method(DHTNode.prototype, 'lookupEach', async (topics: Buffer[]) => topics.map(() => found))
  const { outOfReach, store } = await readPosts(channel(b, [a, b]), NOW)
  assert.deepEqual(outOfReach, [])
  assert.equal(store.posts[a.address]?.state.progressAt, 5)
  assert.deepEqual(store.addresses, { [a.address]: real }, 'only an address where posts were swapped is remembered')

  // After a restart, when the DHT only has the wrong one.
  found = [stalling]
  const network = await open(dht, false)
  t.after(() => network.close())
  assert.deepEqual((await readPosts(channel({ ...b, network }, [a, b]), NOW)).outOfReach, [])
})

/** What `hostOf` returns is the IP address each caller of `port` seems to have, in the order they connect. */
function pretendHosts(t: TestContext, port: number, hostOf: (index: number) => string): void {
  const emit = Server.prototype.emit as (this: Server, event: string, ...values: unknown[]) => boolean
  let count = 0
  t.mock.method(Server.prototype, 'emit', function (this: Server, event: string, ...values: unknown[]) {
    if (event === 'connection' && (this.address() as AddressInfo).port === port) {
      Object.defineProperty(values[0], 'remoteAddress', { value: hostOf(count++) })
    }
    return emit.call(this, event, ...values)
  })
}

async function flood(t: TestContext, port: number): Promise<void> {
  const sockets = Array.from({ length: 200 }, () => connect(port, LOCALHOST).on('error', () => {}))
  t.after(() => sockets.forEach((socket) => socket.destroy()))
  await Promise.all(sockets.map((socket) => new Promise((resolve) => { socket.on('connect', resolve).on('close', resolve) })))
  await delay(100)
}

test('many connections from one address do not push out a caller from another', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht, true, { connectTimeoutMs: 5_000 }), await auditor(t, dht, false)]
  await postState(channel(a, [a, b]), state(), NOW)
  pretendHosts(t, a.network.port!, (index) => (index === 0 ? '198.51.100.1' : '198.51.100.2'))
  const socket = connect(a.network.port!, LOCALHOST)
  t.after(() => socket.destroy())
  await new Promise((resolve) => { socket.on('connect', resolve) })
  await delay(50)
  await flood(t, a.network.port!)
  await callAuditor(socket, new Wallet(b.key), a.address).then((session) => tell(b, session, []))
})

test('one address cannot hold many connections, even with the hellos of auditors', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht, true, { swapTimeoutMs: 60_000 }), await auditor(t, dht, false)]
  await readPosts(channel(a, [a, b]), NOW)
  let open = 0
  for (let count = 0; count < 40; count += 1) {
    const session = await call(t, b, a)
    open += 1
    void (async () => { for (;;) await session.receive() })().catch(() => { open -= 1 })
  }
  await delay(100)
  assert.equal(open, 16)
})

test('connections from many addresses do not push out an auditor whose hello arrived', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht, true, { connectTimeoutMs: 5_000 }), await auditor(t, dht, false)]
  await postState(channel(a, [a, b]), state(), NOW)
  pretendHosts(t, a.network.port!, (index) => `198.51.100.${index}`)
  let flooded: Promise<void> | undefined
  const slow = await between(t, a.network.port!, () => (flooded ??= flood(t, a.network.port!)))
  const socket = connect(slow.port, LOCALHOST)
  t.after(() => socket.destroy())
  await callAuditor(socket, new Wallet(b.key), a.address).then((session) => tell(b, session, []))
})

test('private addresses from the DHT are not called', async (t) => {
  const dht = await localDht(t)
  const a = await auditor(t, dht)
  const b = await auditor(t, dht, false, { dht: { ...LOCAL_DHT, allowPrivateIPs: false, bootstrapNodes: [{ host: LOCALHOST, port: dht.getPort() }] } })
  await postState(channel(a, [a, b]), state(), NOW)
  assert.deepEqual((await readPosts(channel(b, [a, b]), NOW)).outOfReach, [{ auditor: a.address, reason: 'not found' }])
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
  assert.deepEqual(posted.outOfReach, [{ auditor: b.address, reason: 'not found' }])
  const { store } = await readPosts(channel(a, [a, b]), NOW)
  assert.deepEqual(store.posts, {})
  assert.deepEqual((await readPosts(channel(a, [a]), NOW)).outOfReach, [])
  assert.ok(Date.now() - started < 15_000)

  // Once the port is free, the next meeting listens on it.
  const { port } = taken.address() as AddressInfo
  await new Promise((resolve) => { taken.close(resolve) })
  await readPosts(channel(a, [a, b]), NOW)
  assert.equal(a.network.port, port)
  assert.deepEqual(a.network.warnings, [])
})

test('the router is asked again after it failed, and in time before it closes the port', async (t) => {
  const dht = await localDht(t)
  const answers = [false, false, true, true]
  const mapPorts = t.mock.method(NatTraversal.prototype, 'mapPorts', async () => ({ success: answers.shift()!, externalIp: null, mappings: [] }))
  const a = await auditor(t, dht, true, { natTraversal: true })
  const meet = () => readPosts(channel(a, [a]), NOW)
  assert.match(a.network.warnings.join(), /the router did not open TCP port/)
  await meet()
  assert.equal(a.network.warnings.length, 1)
  await meet()
  assert.deepEqual(a.network.warnings, [])
  await meet()
  assert.equal(mapPorts.mock.callCount(), 3)
  assert.deepEqual(mapPorts.mock.calls[2]!.arguments, [[{ port: a.network.port, protocol: 'TCP' }]])
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60_000 })
  await meet()
  await meet()
  assert.equal(mapPorts.mock.callCount(), 4)
})

test('anyone can compute an auditor\'s topic, which differs by chain and registry', () => {
  const [address, other] = [`0x${'aB'.repeat(20)}`, `0x${'cd'.repeat(20)}`]
  assert.deepEqual(auditorTopic(SCOPE, address), auditorTopic({ ...SCOPE, registry: SCOPE.registry.toUpperCase().replace('0X', '0x') }, address.toLowerCase()))
  const topics = [auditorTopic(SCOPE, address), auditorTopic(SCOPE, other), auditorTopic({ ...SCOPE, chainId: 1 }, address), auditorTopic({ ...SCOPE, registry: other }, address)]
  assert.equal(new Set(topics.map((topic) => topic.toString('hex'))).size, topics.length)
})

test('an auditor nobody has met yet is named, and reads the others\' posts once they know its key', async (t) => {
  const dht = await localDht(t)
  const [a, b, newcomer] = [await auditor(t, dht), await auditor(t, dht, false), await auditor(t, dht, false)]
  const all = [a, b, newcomer]
  await postState(channel(a, all), state({ progressAt: 1 }), NOW)
  const posted = await postState(channel(b, all), state({ progressAt: 2 }), NOW)
  assert.deepEqual(posted.unreached, [newcomer.address])
  // The connection itself shows the key, so a post from before it opens right away.
  await postState(channel(newcomer, all), state(), NOW)
  assert.equal((await storeOf(newcomer)).posts[a.address]?.state.progressAt, 1)
  assert.equal((await storeOf(newcomer)).posts[b.address], undefined, 'b does not know it yet')
  // The newcomer's post, passed on by a, shows it to b, which seals its own again.
  await readPosts(channel(b, all), NOW + 1)
  await readPosts(channel(b, all), NOW + 2)
  assert.equal((await readPosts(channel(newcomer, all), NOW + 3)).store.posts[b.address]?.state.progressAt, 2)
})

test('two posts in one second and swaps at the same time lose nothing', async (t) => {
  const dht = await localDht(t)
  const all = [await auditor(t, dht), await auditor(t, dht), await auditor(t, dht), await auditor(t, dht)]
  await introduce(all)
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
  assert.equal((await readPosts(channel(all[0]!, all), NOW)).outOfReach.length, 2)
})

test('only this user can read the stored posts', { skip: process.platform === 'win32' }, async (t) => {
  const a = await auditor(t, await localDht(t), false)
  await readPosts(channel(a, [a]), NOW)
  assert.equal((await stat(channelStorePath(a.dataDir, SCOPE.chainId, SCOPE.registry))).mode & 0o777, 0o600)
})

test('the store starts empty in a new epoch and keeps the keys; a damaged file is never taken as empty', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht, false), await auditor(t, dht)]
  await readPosts(channel(b, [a, b]), NOW)
  await postState(channel(a, [a, b]), state(), NOW)
  assert.deepEqual(Object.keys((await storeOf(a)).sealed), [a.address])
  const next = await storeOf(a, { ...SCOPE, epoch: EPOCH + 1 })
  assert.deepEqual([next.posts, next.sealed, Object.keys(next.publicKeys)], [{}, {}, [b.address]])
  const path = channelStorePath(a.dataDir, SCOPE.chainId, SCOPE.registry)
  await writeFile(path, '{"version":')
  await assert.rejects(storeOf(a), (error: unknown) => error instanceof DamagedFileError && error.path === path)
  const aside = await replaceDamagedStore(path, EPOCH, { ['0x' + 'ab'.repeat(32)]: NOW })
  assert.equal(await readFile(aside, 'utf8'), '{"version":')
  assert.deepEqual(await storeOf(a), { version: 1, epoch: EPOCH, posts: {}, publicKeys: {}, addresses: {}, sealed: {}, sharedAt: { ['0x' + 'ab'.repeat(32)]: NOW } })
})

test('a swap of the old epoch does not erase what was posted in the new one', async (t) => {
  const dht = await localDht(t)
  const [a, b] = [await auditor(t, dht), await auditor(t, dht, false)]
  const next = { epoch: EPOCH + 1 }
  await readPosts(channel(a, [a, b]), NOW)
  // `a` still answers for the old epoch while another process of it posts in the new one.
  const session = await call(t, b, a)
  const network = await open(dht, false)
  t.after(() => network.close())
  await postState({ ...channel(a, [a, b]), ...next, network }, state(), NOW + 1)
  const posted = await storeOf(a, { ...SCOPE, ...next })
  assert.deepEqual(Object.keys(posted.sealed), [a.address])
  await tell(b, session, [sealed(b, [a], NOW, 1)])
  assert.deepEqual(await storeOf(a, { ...SCOPE, ...next }), posted)
})

test('the channel is on with the default port unless configured otherwise', () => {
  assert.equal(channelEnabled(undefined), true)
  assert.equal(channelEnabled({ channel: { enabled: false } }), false)
  const defaults = channelNetworkOptions({ config: undefined, network: undefined, dataDir: '/data' })
  assert.equal(defaults.port, 6883)
  assert.equal(defaults.dht.allowPrivateIPs, false)
  assert.ok(defaults.dht.bootstrapNodes.length > 0)
  const isolated = channelNetworkOptions({
    config: { channel: { port: 7_777 } }, dataDir: '/data',
    network: { bootstrapNodes: ['127.0.0.1:6881'], noOfficialBootstrap: true, allowPrivateIPs: true, natTraversal: false },
  })
  assert.deepEqual(isolated, {
    port: 7_777, natTraversal: false, dht: { bootstrapNodes: [{ host: '127.0.0.1', port: 6881 }], allowPrivateIPs: true },
  })
})
