/** Measurement only: how translated and long streams end, and what a finish reason followed by more text counts as. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStreamingAdapter } from '@antseed/api-adapter'
import type { PeerInfo } from '@antseed/node'
import { BuyerProxy } from './buyer-proxy.js'
import { invokeProxy, makeProxyRequest, streamingSellerStub } from './proxy-test-support.js'
import { SseStreamTracker, classifySellerStream } from './response-quality.js'

const frame = (type: string, value: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`
const chat = (content: string, finish: string | null = null): string => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`
const adapt = (from: any, to: any, parts: string[]): string => {
  const adapter = createStreamingAdapter({ from, to } as any)!
  const out = [...parts, ''].flatMap((part, i) => adapter.adaptChunk({ requestId: 'r', data: Buffer.from(part), done: i === parts.length }))
  return `${adapter.outcome()} :: ${out.map((c) => Buffer.from(c.data).toString()).join('').match(/event: [\w.]+|"finish_reason":"\w+"|"stop_reason":"\w+"|\[DONE\]|EXTRA|"error":\{/g)?.join(', ')}`
}
const track = (body: string): string => {
  const tracker = new SseStreamTracker('text/event-stream')
  tracker.feed(Buffer.from(body))
  const summary = tracker.finish()
  return `${summary.streamState} error=${summary.hasError} -> ${classifySellerStream(summary, false)}`
}

test('translated and long streams', () => {
  const created = frame('response.created', { response: { id: 'r', status: 'in_progress', output: [] } })
  const delta = frame('response.output_text.delta', { output_index: 0, delta: 'Hello' })
  const incomplete = frame('response.incomplete', { response: { id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { input_tokens: 9, output_tokens: 7 } } })
  console.log('incomplete -> Messages |', adapt('openai-responses', 'anthropic-messages', [created, delta, incomplete]))
  console.log('incomplete -> Chat     |', adapt('openai-responses', 'openai-chat-completions', [created, delta, incomplete]))
  const start = frame('message_start', { message: { id: 'm', model: 'x', usage: { input_tokens: 9, output_tokens: 1 } } })
  const text = (t: string) => frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: t } })
  console.log('cut chat -> Messages   |', adapt('openai-chat-completions', 'anthropic-messages', [chat('Hello')]))
  console.log('cut chat -> Responses  |', adapt('openai-chat-completions', 'openai-responses', [chat('Hello')]))
  console.log('Messages + relay error -> Chat |', adapt('anthropic-messages', 'openai-chat-completions', [start, text('Hello'), 'event: error\ndata: terminated\n\n']))
  const stop = frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }) + frame('message_stop', {})
  console.log('content after message_stop -> Chat |', adapt('anthropic-messages', 'openai-chat-completions', [start, text('Hello'), stop, text(' EXTRA')]))
  const long = chat('x'.repeat(1000)).repeat(5200)
  console.log(`${(long.length / 1048576).toFixed(1)} MiB chat, no end |`, track(long))
})

test('a finish reason that more text follows', () => {
  const error = 'event: error\ndata: terminated\n\n'
  console.log('reason "stop" on every chunk, then closes |', track(chat('a', 'stop') + chat('b', 'stop')))
  console.log('reason "stop" first, then more text, closes |', track(chat('a', 'stop') + chat('b')))
  console.log('reason "stop" first, then more text, error |', track(chat('a', 'stop') + chat('b') + error))
  console.log('reason "" then text, error |', track(chat('a', '') + chat('b') + error))
  console.log('whole with [DONE], then error |', track(chat('a') + chat('', 'stop') + 'data: [DONE]\n\n' + error))
})

const toolCall = (fn: Record<string, unknown>): string => `data: ${JSON.stringify({ id: 'c1', model: 'x', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: fn }] }, finish_reason: null }] })}\n\n`

test('a tool call that stops inside its arguments is not passed on as finished', () => {
  for (const to of ['openai-responses', 'anthropic-messages'] as const) {
    for (const [label, tail] of [['closes', []], ['relay error', ['event: error\ndata: terminated\n\n']]] as const) {
      const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to } as any)!
      const parts = [toolCall({ name: 'run', arguments: '' }), toolCall({ arguments: '{"path":' }), ...tail, '']
      const out = parts.flatMap((part, i) => adapter.adaptChunk({ requestId: 'r', data: Buffer.from(part), done: i === parts.length - 1 })).map((c) => Buffer.from(c.data).toString()).join('')
      const events = [...out.matchAll(/^event: (.+)$/gm)].map((m) => m[1])
      console.log(`tool call cut -> ${to}, ${label} | ${adapter.outcome()} | ${events.join(', ')} | item statuses: ${[...new Set([...out.matchAll(/"type":"function_call"[^}]*?"status":"(\w+)"|"status":"(\w+)"/g)].map((m) => m[1] ?? m[2]))].join(', ') || '-'}`)
      assert.ok(!events.includes('response.completed') && !events.includes('message_stop') && !events.includes('content_block_stop'))
      assert.ok(!out.includes('"status":"completed"'))
    }
  }
})

test('an automatically chosen seller becomes the route of a chat only with a whole answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stream-ending-route-'))
  try {
    const [a, b] = ['a', 'b'].map((seed) => seed.repeat(40))
    const peer: PeerInfo = { peerId: b as PeerInfo['peerId'], lastSeen: Date.now(), providers: ['openai'] }
    peer.providerServiceApiProtocols = { openai: { services: { 'example-model': ['openai-chat-completions'] } } }
    const proxy = new BuyerProxy({ adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 }, port: 0, dataDir: dir, node: { router: { allowsPeerForPolicy: () => true, onResult: () => {} } } as any })
    ;(proxy as any)._getPeers = async () => [peer]
    ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
    ;(proxy as any)._mergeStateFile = async () => {}
    const store = (proxy as any)._conversations
    store.touch({ tool: 'vpr', sessionKey: 'chat' })
    const turn = async (frames: string[]): Promise<string> => {
      store.setPinnedModel('vpr:chat', `${a}@example-model`, 'auto')
      ;(proxy as any)._node.sendRequestStream = streamingSellerStub([...frames, ''])
      const res = await invokeProxy(proxy, makeProxyRequest({ headers: { accept: 'text/event-stream', 'x-vpr-session-id': 'chat' }, body: { model: 'example-model', messages: [{ role: 'user', content: 'hi' }], stream: true } }))
      assert.equal(res.statusCode, 200)
      return store.get('vpr:chat').pinnedModel.startsWith(b) ? 'route moved to the seller that just answered' : 'route kept'
    }
    const results = { half: await turn([chat('half')]), 'half, finish_reason ""': await turn([chat('half', '')]), whole: await turn([chat('all'), chat('', 'stop'), 'data: [DONE]\n\n']) }
    for (const [name, value] of Object.entries(results)) console.log(`auto-chosen seller, ${name} | ${value}`)
    assert.equal(results.half, 'route kept')
    assert.match(results.whole, /moved/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
