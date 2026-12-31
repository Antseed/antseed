import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { ServiceApiProtocol } from '@antseed/api-adapter'
import { AntseedRequestError, type PeerInfo, type RequestStreamCallbacks, type SerializedHttpRequest } from '@antseed/node'
import { GatewayAccounting } from '../gateway/accounting.js'
import { GatewayServer } from '../gateway/server.js'
import { GatewayStore } from '../gateway/store.js'
import { CAManager } from '../system-proxy/ca-manager.js'
import { CertCache } from '../system-proxy/cert-cache.js'
import { SystemProxyServer } from '../system-proxy/proxy-server.js'
import { BuyerProxy } from './buyer-proxy.js'

const PEER_ID = 'c'.repeat(40)
const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`
const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'open-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

/** One answer in each protocol, and the event at which an app stops reading it. */
const PROTOCOLS = {
  'openai-chat-completions': {
    path: '/v1/chat/completions',
    last: /^data: \[DONE\]/m,
    text: chunk({ role: 'assistant', content: 'an answer' }),
    end: `${chunk({}, 'stop')}data: [DONE]\n\n`,
  },
  'anthropic-messages': {
    path: '/v1/messages',
    last: /^event: message_stop$/m,
    text: event('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'open-model', content: [], usage: { input_tokens: 5, output_tokens: 1 } } })
      + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'an answer' } }),
    end: event('content_block_stop', { index: 0 }) + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }) + event('message_stop', {}),
  },
  'openai-responses': {
    path: '/v1/responses',
    last: /^event: response\.completed$/m,
    text: event('response.created', { response: { id: 'r1', status: 'in_progress', output: [] } }) + event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'an answer' }),
    end: event('response.completed', { response: { id: 'r1', status: 'completed', output: [] } }),
  },
} as const
type Protocol = keyof typeof PROTOCOLS

/** How a seller goes on after its answer's last event. */
const SELLERS = {
  'closes': null,
  'stalls until the timeout': '',
  'sends more text, and stalls until the timeout': chunk({ content: 'more' }),
} as const

/** An app that stops reading at its protocol's last event, or at an error, and never looks at trailers. */
function readToTheEnd(send: (onResponse: (res: http.IncomingMessage) => void) => http.ClientRequest, last: RegExp, body: string): Promise<{ finished: boolean; text: string }> {
  return new Promise((resolve, reject) => {
    const received: string[] = []
    // What a line of an end or an error may have before what is new.
    let tail = ''
    const request = send((res) => {
      const stop = (finished: boolean) => {
        resolve({ finished, text: received.join('') })
        request.destroy()
      }
      res.setEncoding('utf8')
      res.on('data', (data: string) => {
        received.push(data)
        tail = tail.slice(-4_096) + data
        if (/^data: \{(?:"type":"error"|"type":"response\.failed"|"error")/m.test(tail)) stop(false)
        else if (last.test(tail)) stop(true)
      })
      res.once('error', () => stop(false))
      res.once('end', () => stop(false))
    })
    request.once('error', () => resolve({ finished: false, text: received.join('') }))
    request.setTimeout(5_000, () => reject(new Error('no end in time')))
    request.end(body)
  })
}

const WAYS = ['the buyer proxy', 'the gateway', 'the system proxy'] as const
const PARTS = ['answers', 'large events', 'several choices'] as const

/** An app that stops reading at the last event sees a stream that failed after it as failed: one `part` of the cases, over one `way` to the buyer. */
async function checkEnds(t: TestContext, way: typeof WAYS[number], part: typeof PARTS[number]): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-stream-end-'))
  let seller: Protocol = 'openai-chat-completions'
  let after: string | null = null
  let contentType = 'text/event-stream'
  // Sent in place of the answer, one chunk each, before the seller closes or, with `eventsStall`, times out.
  let events: string[] | null = null
  let eventsStall = false
  const proxy = new BuyerProxy({
    port: 0,
    dataDir: join(dir, 'buyer'),
    node: {
      router: { allowsPeerForPolicy: () => true, onResult: () => {} },
      sendRequestStream: async (_peer: PeerInfo, sent: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        const head = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': contentType }, body: new Uint8Array() }
        const { text, end } = PROTOCOLS[seller]
        callbacks.onResponseStart?.(head, { streaming: true })
        if (events) {
          for (const data of events) callbacks.onResponseChunk?.({ requestId: sent.requestId, data: Buffer.from(data), done: false })
          if (eventsStall) {
            await new Promise((resolve) => setTimeout(resolve, 30))
            throw new AntseedRequestError('Request timed out', 'request-timeout', 'unknown')
          }
          callbacks.onResponseChunk?.({ requestId: sent.requestId, data: new Uint8Array(), done: true })
          return { ...head, body: Buffer.from(events.join('')) }
        }
        callbacks.onResponseChunk?.({ requestId: sent.requestId, data: Buffer.from(text), done: false })
        callbacks.onResponseChunk?.({ requestId: sent.requestId, data: Buffer.from(end), done: false })
        if (after !== null) {
          await new Promise((resolve) => setTimeout(resolve, 30))
          if (after) callbacks.onResponseChunk?.({ requestId: sent.requestId, data: Buffer.from(after), done: false })
          throw new AntseedRequestError('Request timed out', 'request-timeout', 'unknown')
        }
        callbacks.onResponseChunk?.({ requestId: sent.requestId, data: new Uint8Array(), done: true })
        return { ...head, body: Buffer.from(text + end) }
      },
    } as never,
  })
  ;(proxy as any)._getPeers = async () => [{
    peerId: PEER_ID, lastSeen: Date.now(), providers: ['openai'],
    providerServiceApiProtocols: { openai: { services: { 'open-model': [seller] } } },
  } as unknown as PeerInfo]
  const buyer = http.createServer((req, res) => { void (proxy as any)._handleRequest(req, res) })
  await new Promise<void>((resolve) => buyer.listen(0, '127.0.0.1', resolve))
  const buyerPort = (buyer.address() as AddressInfo).port

  const store = new GatewayStore(dir)
  const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 })
  const gateway = new GatewayServer({
    store, accounting, buyerPort,
    identityAddress: async () => null, spendFeedState: () => 'reporting' as const, refreshSpendFeed: async () => {},
  })
  const gatewayPort = await gateway.start()
  const { secret } = store.createKey({ label: 'k', expiresAt: null, limits: { total: null, daily: null, weekly: null, monthly: null } })

  const caKeys = await new CAManager(dir).generate()
  const paths = Object.values(PROTOCOLS).map(({ path }) => path)
  const systemProxy = new SystemProxyServer({
    port: 0,
    buyerProxyPort: buyerPort,
    certCache: new CertCache(caKeys),
    proxiedDomains: new Set(['api.example.test']),
    proxiedPathPrefixes: new Map([['api.example.test', new Set(paths)]]),
    proxiedSources: new Map([['api.example.test', new Map(paths.map((path) => [path, 'api-profile']))]]),
    systemProxyForwardRules: new Map(),
    defaultPeerId: PEER_ID,
    defaultModel: 'open-model',
    servedModels: new Set(['open-model']),
  })
  await systemProxy.start()

  type Send = (path: string, length: number, onResponse: (res: http.IncomingMessage) => void) => http.ClientRequest
  let hold = false
  const headers = (length: number) => ({ 'content-type': 'application/json', accept: 'text/event-stream', 'content-length': length, ...(hold ? { 'x-antseed-hold-stream-end': '1' } : {}) })
  const ways: Record<typeof WAYS[number], Send> = {
    'the buyer proxy': (path, length, onResponse) => http.request({ host: '127.0.0.1', port: buyerPort, path, method: 'POST', headers: headers(length) }, onResponse),
    'the gateway': (path, length, onResponse) => http.request({ host: '127.0.0.1', port: gatewayPort, path, method: 'POST', headers: { ...headers(length), authorization: `Bearer ${secret}` } }, onResponse),
    'the system proxy': (path, length, onResponse) => https.request({ host: '127.0.0.1', port: systemProxy.innerTlsPort, servername: 'api.example.test', ca: caKeys.certPem, path, method: 'POST', headers: { ...headers(length), host: 'api.example.test' } }, onResponse),
  }
  try {
    const send = ways[way]
    if (part === 'answers') {
      for (const from of Object.keys(PROTOCOLS) as Protocol[]) {
        for (const to of Object.keys(PROTOCOLS) as Protocol[]) {
          for (const [how, then] of Object.entries(SELLERS)) {
            if (then && from !== 'openai-chat-completions') continue
            await t.test(`${way}: ${to satisfies ServiceApiProtocol} from a seller of ${from} that ${how}`, async () => {
              seller = from
              after = then
              const { path, last } = PROTOCOLS[to]
              const body = JSON.stringify(to === 'openai-responses'
                ? { model: 'open-model', stream: true, input: 'hi' }
                : { model: 'open-model', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
              const { finished, text } = await readToTheEnd((onResponse) => send(path, Buffer.byteLength(body), onResponse), last, body)
              assert.match(text, /an answer/)
              assert.equal(finished, then === null)
            })
          }
        }
        for (contentType of ['text/plain', 'application/json']) {
          for (const then of [null, '']) {
            await t.test(`${way}: ${from} sent as ${contentType} by a seller that ${then === null ? 'closes' : 'stalls until the timeout'}`, async () => {
              seller = from
              after = then
              const { path, last } = PROTOCOLS[from]
              const body = JSON.stringify(from === 'openai-responses'
                ? { model: 'open-model', stream: true, input: 'hi' }
                : { model: 'open-model', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
              const { finished, text } = await readToTheEnd((onResponse) => send(path, Buffer.byteLength(body), onResponse), last, body)
              assert.match(text, /an answer/)
              assert.equal(finished, then === null)
            })
          }
        }
        contentType = 'text/event-stream'
      }
    } else if (part === 'large events') {
      const large = chunk({ role: 'assistant', content: `an answer${'x'.repeat(4 * 1024 * 1024 + 65_536)}` })
      const { text: answer, end } = PROTOCOLS['openai-chat-completions']
      const LARGE: Array<[label: string, type: string, frames: string, stalls: boolean, finishes: boolean]> = [
        ['a first event of over 4 MiB, and the end', 'text/plain', large + end, false, true],
        ['a first event of over 4 MiB, the end, and a stall until the timeout', 'text/plain', large + end, true, false],
        ['a first event of over 4 MiB, the end, and an error', 'text/plain', `${large}${end}data: {"error":{"message":"refused"}}\n\n`, false, false],
        ['a [DONE] of over 4 MiB before the answer', 'text/event-stream', `data: [DONE]\ndata: ${'x'.repeat(4 * 1024 * 1024)}\n\n${answer}${end}`, false, false],
        ...(['text/event-stream', 'text/plain'] as const).flatMap((type): typeof LARGE => [false, true].flatMap((stalls): typeof LARGE => {
          const spaces = ' '.repeat(4 * 1024 * 1024 + 65_536)
          const then = stalls ? ', the answer, and a stall until the timeout' : ' before the answer'
          return [
            [`a [DONE] and over 4 MiB of spaces${then}`, type, `data: [DONE]${spaces}\n\n${answer}${end}`, stalls, false],
            [`over 4 MiB of spaces and a [DONE]${then}`, type, `data: ${spaces}[DONE]\n\n${answer}${end}`, stalls, false],
          ]
        })),
      ]
      const MIB = 1024 * 1024
      for (const [label, spaces, tail] of [['16 MiB of spaces with the prefix, and a [DONE] byte by byte', 16 * MIB - 6, 1], ['over 16 MiB of spaces, and a [DONE]', 16 * MIB + 65_536, 8]] as const) {
        for (const stalls of [false, true]) {
          await t.test(`${way}: ${label}, before an answer sent as text/plain by a seller that ${stalls ? 'stalls until the timeout' : 'closes'}`, async () => {
            seller = 'openai-chat-completions'
            contentType = 'text/plain'
            eventsStall = stalls
            const blanks = `data: ${' '.repeat(spaces)}`
            const done = '[DONE]\n\n'
            events = [...Array.from({ length: Math.ceil(blanks.length / 65_536) }, (_, index) => blanks.slice(index * 65_536, (index + 1) * 65_536)),
              ...Array.from({ length: done.length / tail }, (_, index) => done.slice(index * tail, (index + 1) * tail)), answer, end]
            const { path } = PROTOCOLS[seller]
            const body = JSON.stringify({ model: 'open-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })
            const { finished, text } = await readToTheEnd((onResponse) => send(path, Buffer.byteLength(body), onResponse), /\[DONE\]\n\n/, body)
            events = null
            eventsStall = false
            contentType = 'text/event-stream'
            assert.equal(finished, false)
            assert.equal(text.includes('[DONE]'), false)
          })
        }
      }
      for (const [label, type, frames, stalls, finishes] of LARGE) {
        await t.test(`${way}: ${label}, sent as ${type} in chunks of 64 KiB`, async () => {
          seller = 'openai-chat-completions'
          contentType = type
          eventsStall = stalls
          events = Array.from({ length: Math.ceil(frames.length / 65_536) }, (_, index) => frames.slice(index * 65_536, (index + 1) * 65_536))
          const { path, last } = PROTOCOLS[seller]
          const body = JSON.stringify({ model: 'open-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })
          const { finished, text } = await readToTheEnd((onResponse) => send(path, Buffer.byteLength(body), onResponse), last, body)
          events = null
          eventsStall = false
          contentType = 'text/event-stream'
          assert.equal(finished, finishes)
          assert.equal(text.includes('[DONE]'), finishes)
        })
      }
    } else {
      for (hold of [false, true]) {
        await t.test(`${way}: two choices, one of which ends while the other goes on${hold ? ', held' : ''}`, async () => {
          const choices = (...parts: Array<[index: number, content: string, finish: string | null]>) =>
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'open-model', choices: parts.map(([index, content, finish]) => ({ index, delta: { content }, finish_reason: finish })) })}\n\n`
          seller = 'openai-chat-completions'
          events = [choices([0, 'a', null], [1, 'A', null]), choices([0, '', 'stop'], [1, 'B', null]), choices([1, 'C', null]), choices([1, '', 'stop']), 'data: [DONE]\n\n']
          const { path, last } = PROTOCOLS[seller]
          const body = JSON.stringify({ model: 'open-model', stream: true, n: 2, messages: [{ role: 'user', content: 'hi' }] })
          const { finished, text } = await readToTheEnd((onResponse) => send(path, Buffer.byteLength(body), onResponse), last, body)
          events = null
          assert.equal(finished, true)
          const parts = [...text.matchAll(/"index":(\d),"delta":\{"content":"(\w*)"/g)]
          assert.deepEqual([0, 1].map((index) => parts.filter((part) => part[1] === String(index)).map((part) => part[2]).join('')), ['a', 'ABC'])
        })
      }
      hold = false
    }
  } finally {
    await systemProxy.stop()
    await gateway.stop()
    accounting.dispose()
    store.close()
    buyer.closeAllConnections()
    await new Promise<void>((resolve) => buyer.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
}

for (const way of WAYS) {
  for (const part of PARTS) {
    test(`an app that stops reading at the last event sees a stream that failed after it as failed: ${way}, ${part}`, { timeout: 60_000 }, (t) => checkEnds(t, way, part))
  }
}
