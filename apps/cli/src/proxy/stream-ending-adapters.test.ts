/** Measurement only: how translated and long streams end, and what a finish reason followed by more text counts as. */
import test from 'node:test'
import { createStreamingAdapter } from '@antseed/api-adapter'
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
