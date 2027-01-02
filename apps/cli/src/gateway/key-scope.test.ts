/** Whether the gateway tells a buyer which API key a request came with, by what that buyer says it supports. */
import assert from 'node:assert/strict'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { extractConversationIdentity } from '../proxy/conversation-identity.js'
import { SYSTEM_PROXY_SOURCE_HEADER } from '../proxy/request-utils.js'
import { FREE_ONLY_ROUTING_CAPABILITY, GATEWAY_KEY_SCOPE_CAPABILITY } from '../proxy/spend-attribution.js'
import { GATEWAY_KEY_SCOPE_HEADER, readKeyScope } from '../routing-policy/key-scope.js'
import { FREE_ONLY_PRICE_CAPS, GATEWAY_CONTROL_HEADER, type RoutingPolicy } from '../routing-policy/policy.js'
import { GatewayAccounting } from './accounting.js'
import { GatewayServer } from './server.js'
import { SpendFeedPoller } from './spend-feed.js'
import { tempDataDir } from './console-api/test-support.js'

const SECRET = 'e'.repeat(64)

/** A buyer that announces `capabilities` to a gateway with its secret; null for one that has no such endpoint. Notes the key scope of each request, and the chat a buyer from before key scopes takes it for. */
function buyerServer(capabilities: string[] | null, scopes: Array<string | null>, chats: Array<string | null>): http.Server {
  return http.createServer((req, res) => {
    if (req.url?.startsWith('/_antseed/attributed-spend')) {
      if (!capabilities) return void res.writeHead(404).end()
      if (req.headers[GATEWAY_CONTROL_HEADER] !== SECRET) return void res.writeHead(401).end()
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, bootId: 'buyer', oldestSeq: 1, cursor: 0, events: [], capabilities }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      // To such a buyer any source names a client, whose chat is then told by its opening messages.
      const headers = { ...req.headers as Record<string, string>, ...(req.headers[SYSTEM_PROXY_SOURCE_HEADER] ? { [SYSTEM_PROXY_SOURCE_HEADER]: 'any-client' } : {}) }
      chats.push(extractConversationIdentity(headers, JSON.parse(Buffer.concat(chunks).toString('utf8')))?.sessionKey ?? null)
      const sent = req.headers[GATEWAY_KEY_SCOPE_HEADER]
      scopes.push(sent === undefined ? null : readKeyScope(SECRET, String(sent)))
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"choices":[]}')
    })
  })
}

async function setup(t: TestContext, routingPolicy: RoutingPolicy | null = null, controlSecret: string | null = SECRET) {
  const { store, cleanup } = tempDataDir()
  const scopes: Array<string | null> = []
  const chats: Array<string | null> = []
  let buyer: http.Server | null = null
  let port = 0
  const stopBuyer = async (): Promise<void> => {
    const running = buyer
    buyer = null
    running?.closeAllConnections()
    if (running) await new Promise<void>((resolve) => running.close(() => resolve()))
  }
  /** Replaces the buyer on its port. */
  const startBuyer = async (capabilities: string[] | null): Promise<void> => {
    await stopBuyer()
    buyer = buyerServer(capabilities, scopes, chats)
    await new Promise<void>((resolve) => buyer!.listen(port, '127.0.0.1', resolve))
    port = (buyer.address() as AddressInfo).port
  }
  await startBuyer(null)
  const accounting = new GatewayAccounting(store, { holdUsdc: 100_000, settleGraceMs: 20 })
  const feed = new SpendFeedPoller({ buyerPort: port, controlSecret, onPage: (page) => { accounting.ingest(page.bootId, page.events) }, intervalMs: 60_000 })
  const gateway = new GatewayServer({
    store, accounting, buyerPort: port, controlSecret, console: null, identityAddress: async () => null,
    spendFeedState: () => feed.state, refreshSpendFeed: () => feed.pollOnce(), buyerHasCapability: (name) => feed.hasCapability(name),
  })
  const gatewayPort = await gateway.start()
  t.after(async () => {
    await gateway.stop()
    await stopBuyer()
    accounting.dispose()
    cleanup()
  })
  const createKey = (label: string) => store.createKey({ label, limits: { daily: null, weekly: null, monthly: null, total: null }, expiresAt: null, routingPolicy }).secret
  const secret = createKey('one')
  const send = async (headers: Record<string, string>, body: Record<string, unknown> = {}, path = '/v1/chat/completions', as = secret) => {
    const sent = scopes.length
    const res = await fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'Hi' }], ...body }),
    })
    const json = await res.json() as { error?: { code?: string } }
    return { status: res.status, code: json.error?.code ?? null, scopes: scopes.slice(sent) }
  }
  return { send, startBuyer, stopBuyer, createKey, chats }
}

const chat = { session_id: 'chat-1' }
const refused = { status: 503, code: 'chat_isolation_unavailable', scopes: [] }

test('a buyer is told which key a request came with only once it says it keeps keys apart, also after a restart', async (t) => {
  const { send, startBuyer } = await setup(t)
  for (const older of [null, [], [FREE_ONLY_ROUTING_CAPABILITY]]) {
    await startBuyer(older)
    assert.deepEqual(await send(chat), refused, JSON.stringify(older))
    assert.deepEqual(await send({}, { prompt_cache_key: 'chat-1' }), refused)
    await startBuyer([GATEWAY_KEY_SCOPE_CAPABILITY])
    const { status, scopes: [scope] } = await send(chat)
    assert.deepEqual([status, typeof scope], [200, 'string'])
    assert.deepEqual((await send({}, { input: 'Hi' }, '/v1/responses')).scopes, [scope])
  }
})

test('calls of two keys that open alike and name no chat never reach a buyer that would take them for one chat', async (t) => {
  const { send, startBuyer, createKey, chats } = await setup(t)
  const other = createKey('two')
  const opening = [{ role: 'user', content: 'Summarize the attached report.' }]
  const calls: Array<[path: string, body: Record<string, unknown>]> = [
    ['/v1/chat/completions', { messages: opening }], ['/v1/messages', { messages: opening }], ['/v1/responses', { messages: undefined, input: opening }],
  ]
  for (const older of [null, [], [FREE_ONLY_ROUTING_CAPABILITY]]) {
    await startBuyer(older)
    for (const [path, body] of calls) {
      const answers = [await send({}, body, path), await send({}, body, path, other)]
      assert.deepEqual(chats, [], `${path}: the chats of the two keys`)
      assert.deepEqual(answers, [refused, refused], path)
    }
  }
  await startBuyer([GATEWAY_KEY_SCOPE_CAPABILITY])
  for (const [path, body] of calls) {
    const scopes = [...(await send({}, body, path)).scopes, ...(await send({}, body, path, other)).scopes]
    assert.deepEqual([new Set(scopes).size, scopes.includes(null)], [2, false], path)
  }
})

test('a stored response is continued only through a buyer that keeps keys apart, whether or not the request names a chat', async (t) => {
  const continuations = [{ previous_response_id: 'resp_1' }, { conversation: 'conv_1' }, { conversation: { id: 'conv_1' } }, { input: [{ type: 'item_reference', id: 'msg_1' }] }]
  const { send, startBuyer } = await setup(t)
  for (const older of [null, [], [FREE_ONLY_ROUTING_CAPABILITY]]) {
    await startBuyer(older)
    for (const headers of [{}, chat, { 'x-antseed-pin-peer': 'a'.repeat(40) }] as Array<Record<string, string>>) {
      for (const fields of continuations) {
        assert.deepEqual(await send(headers, { input: 'Go on.', ...fields }, '/v1/responses'), refused, JSON.stringify([older, headers, fields]))
      }
    }
  }
  await startBuyer([GATEWAY_KEY_SCOPE_CAPABILITY])
  for (const fields of continuations) {
    const { status, scopes: [scope] } = await send({}, { input: 'Go on.', ...fields }, '/v1/responses')
    assert.deepEqual([status, typeof scope], [200, 'string'])
  }

  // Without a control secret the gateway can't tell the buyer of any key.
  const { send: unsigned, startBuyer: start } = await setup(t, null, null)
  await start([GATEWAY_KEY_SCOPE_CAPABILITY])
  for (const fields of continuations) assert.deepEqual(await unsigned({}, { input: 'Go on.', ...fields }, '/v1/responses'), refused)
  assert.equal((await unsigned({}, { input: 'Hi' }, '/v1/responses')).status, 200)
})

test('a chat waits for a buyer that is restarting', async (t) => {
  const { send, startBuyer, stopBuyer } = await setup(t)
  await stopBuyer()
  const waiting = send(chat)
  await new Promise((resolve) => setTimeout(resolve, 200))
  await startBuyer([GATEWAY_KEY_SCOPE_CAPABILITY])
  const { status, scopes: [scope] } = await waiting
  assert.deepEqual([status, typeof scope], [200, 'string'])
})

test('a free-only key\'s chat needs a buyer that does both', async (t) => {
  const { send, startBuyer } = await setup(t, { ...FREE_ONLY_PRICE_CAPS })
  await startBuyer([GATEWAY_KEY_SCOPE_CAPABILITY])
  assert.equal((await send(chat)).code, 'buyer_upgrade_required')
  await startBuyer([FREE_ONLY_ROUTING_CAPABILITY])
  assert.deepEqual(await send(chat), refused)
  await startBuyer([FREE_ONLY_ROUTING_CAPABILITY, GATEWAY_KEY_SCOPE_CAPABILITY])
  const { status, scopes: [scope] } = await send(chat)
  assert.deepEqual([status, typeof scope], [200, 'string'])
})
