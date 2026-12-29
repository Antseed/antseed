/** Measurement only: what the app, the gateway and the seller's record say for each way a streamed answer can end. */
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import type { PeerInfo, RequestStreamCallbacks, SerializedHttpRequest, ServiceApiProtocol } from '@antseed/node'
import { GatewayAccounting } from '../gateway/accounting.js'
import { tempDataDir } from '../gateway/console-api/test-support.js'
import { GatewayServer } from '../gateway/server.js'
import { StreamResumeStore } from '../gateway/stream-resume.js'
import { BuyerProxy } from './buyer-proxy.js'
import { collectStreamingHttpOutcome } from './proxy-test-support.js'

const j = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`
const named = (type: string, value: Record<string, unknown>): string => `event: ${type}\n${j({ type, ...value })}`
const chat = (content: string, finish: string | null = null, extra = {}): string => j({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'example-model', choices: [{ index: 0, delta: { content }, finish_reason: finish }], ...extra })
const CHAT_HALF = chat('half an ')
const CHAT_REST = chat('answer') + chat('', 'stop') + 'data: [DONE]\n\n'
const JSON_ERROR = j({ error: { message: 'upstream failed', type: 'server_error' } })
const RELAY_ERROR = 'event: error\ndata: terminated\n\n'
const LOST = Symbol('lost')

const ANTHROPIC_HALF = named('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 9, output_tokens: 1 } } })
  + named('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  + named('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'half an ' } })
const RESPONSES_HALF = named('response.created', { response: { id: 'r1', object: 'response', model: 'example-model', status: 'in_progress', output: [] } })
  + named('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'half an ' })

type Case = { name: string; seller?: ServiceApiProtocol; path?: string; first: string; rest: string | typeof LOST; restBeforeLost?: string }
const CASES: Case[] = [
  { name: 'control: whole answer', first: CHAT_HALF, rest: CHAT_REST },
  { name: '1 half, then closes', first: CHAT_HALF, rest: '' },
  { name: '2 half, then JSON error', first: CHAT_HALF, rest: JSON_ERROR },
  { name: '2b half, then relay text error', first: CHAT_HALF, rest: RELAY_ERROR },
  { name: '3 whole, then error', first: CHAT_HALF, rest: CHAT_REST + JSON_ERROR },
  { name: '4 whole, "error": {} in a chunk', first: CHAT_HALF, rest: chat('answer', null, { error: {} }) + chat('', 'stop') + 'data: [DONE]\n\n' },
  { name: '4b whole, "error": null in a chunk', first: CHAT_HALF, rest: chat('answer', null, { error: null }) + chat('', 'stop') + 'data: [DONE]\n\n' },
  { name: '5 half, finish_reason "", closes', first: chat('half an ', ''), rest: '' },
  { name: '5b whole, finish_reason "" until stop', first: chat('half an ', ''), rest: chat('answer', '') + chat('', 'stop') + 'data: [DONE]\n\n' },
  { name: '6 half, connection lost', first: CHAT_HALF, rest: LOST },
  { name: '7 whole, connection lost', first: CHAT_HALF, restBeforeLost: CHAT_REST, rest: LOST },
  { name: 'Messages native: half, closes', seller: 'anthropic-messages', path: '/v1/messages', first: ANTHROPIC_HALF, rest: '' },
  { name: 'Messages native: half, lost', seller: 'anthropic-messages', path: '/v1/messages', first: ANTHROPIC_HALF, rest: LOST },
  { name: 'Responses native: half, closes', seller: 'openai-responses', path: '/v1/responses', first: RESPONSES_HALF, rest: '' },
  { name: 'Responses native: half, lost', seller: 'openai-responses', path: '/v1/responses', first: RESPONSES_HALF, rest: LOST },
  { name: 'translated chat->Messages: half, closes', path: '/v1/messages', first: CHAT_HALF, rest: '' },
  { name: 'translated chat->Messages: half, relay error', path: '/v1/messages', first: CHAT_HALF, rest: RELAY_ERROR },
  { name: 'translated chat->Messages: half, lost', path: '/v1/messages', first: CHAT_HALF, rest: LOST },
  { name: 'translated chat->Responses: half, closes', path: '/v1/responses', first: CHAT_HALF, rest: '' },
  { name: 'translated Responses->Messages: half, closes', seller: 'openai-responses', path: '/v1/messages', first: RESPONSES_HALF, rest: '' },
  { name: 'translated Responses->Messages: half, response.failed', seller: 'openai-responses', path: '/v1/messages', first: RESPONSES_HALF, rest: named('response.failed', { response: { id: 'r1', status: 'failed', error: { code: 'server_error', message: 'upstream failed' }, output: [] } }) },
  { name: 'translated chat->Messages: whole, then error', path: '/v1/messages', first: CHAT_HALF, rest: CHAT_REST + JSON_ERROR },
  { name: 'translated chat->Messages: whole, "error": {}', path: '/v1/messages', first: CHAT_HALF, rest: chat('answer', null, { error: {} }) + chat('', 'stop') + 'data: [DONE]\n\n' },
  { name: 'translated chat->Messages: half, finish_reason ""', path: '/v1/messages', first: chat('half an ', ''), rest: '' },
]

async function measure(c: Case, appLeaves: boolean) {
  const protocol = c.seller ?? 'openai-chat-completions'
  const path = c.path ?? '/v1/chat/completions'
  const peer: PeerInfo = { peerId: 'b'.repeat(40) as PeerInfo['peerId'], lastSeen: Date.now(), providers: ['openai'] }
  peer.providerServiceApiProtocols = { openai: { services: { 'example-model': [protocol] } } }
  const { store, dir, cleanup } = tempDataDir()
  const routerResults: boolean[] = []
  let calls = 0
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let sellerDone = (): void => {}
  const ended = new Promise<void>((resolve) => { sellerDone = resolve })
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: join(dir, 'buyer'),
    node: { router: { allowsPeerForPolicy: () => true, onResult: (_p: PeerInfo, r: { success: boolean }) => { routerResults.push(r.success) } } } as any,
  })
  ;(proxy as any)._getPeers = async () => [peer]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
    calls += 1
    const head = { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' } }
    const send = (text: string, done = false): void => callbacks.onResponseChunk?.({ requestId: request.requestId, data: Buffer.from(text), done }) as void
    callbacks.onResponseStart?.({ ...head, body: new Uint8Array() }, { streaming: true })
    if (calls > 1) {
      send('data: {"choices":[{"index":0,"delta":{"content":"FRESH"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      send('', true)
      return { ...head, body: new Uint8Array() }
    }
    send(c.first)
    await gate
    try {
      if (c.restBeforeLost) send(c.restBeforeLost)
      if (c.rest === LOST) throw new Error('Connection to seller closed during request')
      send(c.rest as string)
      send('', true)
      return { ...head, body: Buffer.from(c.first + (c.rest as string)) }
    } finally {
      sellerDone()
    }
  }
  const results: string[] = []
  const dispatch = (proxy as any)._dispatchToPeer.bind(proxy)
  ;(proxy as any)._dispatchToPeer = async (...args: unknown[]) => {
    const result = await dispatch(...args)
    results.push(`${result.outcome ?? 'retry'}${result.reason ? `/${result.reason}` : ''}`)
    return result
  }
  let buyerTrailer = ''
  const buyer = http.createServer((req, res) => {
    const add = res.addTrailers.bind(res)
    res.addTrailers = (trailers: any) => { buyerTrailer = Object.values(trailers)[0] as string; add(trailers) }
    void (proxy as any)._handleRequest(req, res)
  })
  await new Promise<void>((resolve) => buyer.listen(0, '127.0.0.1', resolve))
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 })
  streamResume.prepare()
  const logs: string[] = []
  const gateway = new GatewayServer({
    store, accounting, buyerPort: (buyer.address() as AddressInfo).port, identityAddress: async () => null,
    spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {}, streamResume, onLog: (line) => { logs.push(line) },
  })
  const port = await gateway.start()
  const { secret } = store.createKey({ label: 'k', limits: { daily: null, weekly: null, monthly: null, total: null } as any, expiresAt: null })
  const body = JSON.stringify(path === '/v1/responses'
    ? { model: 'example-model', stream: true, input: 'hi' }
    : { model: 'example-model', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
  const post = (onData?: () => void) => collectStreamingHttpOutcome((onResponse) => http.request({
    hostname: '127.0.0.1', port, path, method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'text/event-stream' },
  }, onResponse), { body, onData })
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  try {
    let app = '-'
    let retry = '-'
    if (!appLeaves) {
      const outcome = await post(() => release())
      app = `${outcome.statusCode} ${outcome.endedCleanly && outcome.complete ? 'clean' : 'ABORTED'}${/event: error|"error":\{"|response\.failed/.test(outcome.body) ? '+error event' : ''}`
      assert.equal(outcome.timedOut, false)
    } else {
      await new Promise<void>((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port, path, method: 'POST',
          headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'text/event-stream' },
        }, (res) => { res.once('data', () => { req.destroy(); resolve() }) })
        req.on('error', () => {})
        setTimeout(() => reject(new Error('no first chunk')), 4_000).unref()
        req.end(body)
      })
      for (let i = 0; i < 200 && !logs.some((line) => line.includes('kept for its retry')); i += 1) await pause(5)
      assert.ok(logs.some((line) => line.includes('kept for its retry')))
      release()
      await ended
      await pause(60)
      const again = await post()
      retry = `${calls === 1 ? 'SAME answer replayed' : 'fresh request'} (${again.statusCode} ${again.endedCleanly ? 'clean' : 'aborted'})`
    }
    await pause(30)
    const rows = store.listRequests({})
    const first = rows.at(-1)!
    return { case: c.name, app, trailer: buyerTrailer || '-', gateway: `${first.status}${first.errorCode ? ` ${first.errorCode}` : ''}`, retry, dispatch: results[0], router: String(routerResults[0]) }
  } finally {
    release()
    await gateway.stop()
    buyer.closeAllConnections()
    await new Promise<void>((resolve) => buyer.close(() => resolve()))
    accounting.dispose()
    cleanup()
  }
}

test('how each streamed answer ends for the app, the gateway and the seller', { timeout: 120_000 }, async () => {
  for (const leaves of [false, true]) {
    console.log(`\n== the app ${leaves ? 'hangs up after the first text, then retries' : 'stays'} ==`)
    for (const c of CASES) {
      const row = await measure(c, leaves)
      console.log(Object.values(row).join(' | '))
    }
  }
})
