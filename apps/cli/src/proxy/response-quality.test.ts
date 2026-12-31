import assert from 'node:assert/strict'
import test from 'node:test'
import { classifySellerStream, isEmptyAnswer, SseStreamTracker, summarizeStreamBody, summarizeStreamedReply } from './response-quality.js'
import type { ServiceApiProtocol } from '@antseed/api-adapter'
import { repeatSseFrameBeyondInspectionLimit } from './proxy-test-support.js'

const json = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value))
const sse = (...events: unknown[]): Uint8Array => Buffer.from(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''))
const JSON_TYPE = 'application/json'
const SSE_TYPE = 'text/event-stream'
const streamAnswerState = (contentType: string, body: Uint8Array) => summarizeStreamBody(contentType, body).streamState
const hasStreamError = (contentType: string, body: Uint8Array) => summarizeStreamBody(contentType, body).hasError

test('OpenAI chat: empty content with no tool call is empty; text or a tool call is an answer', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: '  ' }, finish_reason: 'stop' }] })), true)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: null, reasoning_content: 'thinking' }, finish_reason: 'stop' }] })), true)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] })), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: null, tool_calls: [{ id: 't' }] } }] })), false)
})

test('an answer cut off at the output cap is not judged', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: '' }, finish_reason: 'length' }] })), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [], stop_reason: 'max_tokens' })), false)
})

test('OpenAI chat streams: judged across all chunks', () => {
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]')), true)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: { content: '' } }] }, { choices: [{ delta: { content: 'hi' } }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] })), false)
})

test('Anthropic messages and streams', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [{ type: 'text', text: '' }], stop_reason: 'end_turn' })), true)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [{ type: 'tool_use', id: 'x' }], stop_reason: 'tool_use' })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start' }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start' }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } })), false, 'unrecognised: no content events at all')
})

test('OpenAI Responses', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', output: [{ type: 'reasoning' }] })), true)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] })), false)
})

test('unrecognised or unparseable bodies count as answers', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, Buffer.from('not json')), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ data: [{ b64_json: 'x' }] })), false)
  assert.equal(isEmptyAnswer('video/mp4', Buffer.from([0, 1, 2])), false)
})

test('a refusal is an answer', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: null, refusal: 'I can not help with that.' }, finish_reason: 'stop' }] })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: { refusal: 'I can not' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No.' }] }] })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'response.refusal.delta', delta: 'No.' })), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [], stop_reason: 'refusal' })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start', message: {} }, { type: 'message_delta', delta: { stop_reason: 'refusal' } })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: {}, finish_reason: 'refusal' }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: {}, finish_reason: 'content_filter' }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: {}, finish_reason: 'stop_sequence' }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: {}, finish_reason: 'pause_turn' }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start', message: {} }, { type: 'message_delta', delta: { stop_reason: 'stop_sequence' } }, { type: 'message_stop' })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start', message: {} }, { type: 'message_delta', delta: { stop_reason: 'pause_turn' } }, { type: 'message_stop' })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] } })), false)
  assert.equal(summarize(sse({ type: 'message_start', message: {} }, { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' } }, { type: 'message_stop' })).finishReason, 'length')
})

test('legacy completions and legacy function calls are answers', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'text_completion', choices: [{ text: 'Hello', finish_reason: 'stop' }] })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ text: 'Hel' }] }, { choices: [{ text: 'lo', finish_reason: 'stop' }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ text: '', finish_reason: 'stop' }] })), true)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: null, function_call: { name: 'f', arguments: '{}' } }, finish_reason: 'function_call' }] })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: { function_call: { name: 'f' } } }] }, '[DONE]')), false)
  // A choice shape we do not know is not judged.
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ index: 0, output: 'x' }] })), false)
})

test('a stream that reports an error partway through is detected', () => {
  // What a seller sends when its provider throws after the stream started.
  assert.equal(hasStreamError(SSE_TYPE, Buffer.from('data: {"choices":[{"delta":{"content":"par"}}]}\n\nevent: error\ndata: upstream failed\n\n')), true)
  assert.equal(hasStreamError(SSE_TYPE, sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } }, { type: 'error', error: { type: 'overloaded_error' } })), true)
  assert.equal(hasStreamError(SSE_TYPE, sse({ type: 'response.failed', response: { status: 'failed' } })), true)
  assert.equal(hasStreamError(SSE_TYPE, sse({ choices: [{ delta: { content: 'a' } }] }, { error: { message: 'boom' } })), true)
  assert.equal(hasStreamError(SSE_TYPE, sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, '[DONE]')), false)
  assert.equal(hasStreamError(SSE_TYPE, sse({ choices: [{ delta: { content: 'ok' } }], error: null })), false)
  assert.equal(hasStreamError(JSON_TYPE, json({ error: { message: 'not a stream' } })), false)
  for (const error of [null, {}, [], '', 'boom']) assert.equal(hasStreamError(SSE_TYPE, sse({ choices: [{ delta: { content: 'a' } }] }, { error }, '[DONE]')), true, JSON.stringify(error))
  assert.equal(hasStreamError(SSE_TYPE, sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], error: '' }, '[DONE]')), false)
  assert.equal(hasStreamError(SSE_TYPE, sse({ type: 'response.completed', response: { status: 'completed', error: null } })), false)
})

test('an error at the end of a stream larger than 4 MiB is still detected', () => {
  const chunk = 'data: {"choices":[{"delta":{"content":"' + 'x'.repeat(1000) + '"}}]}\n\n'
  const long = repeatSseFrameBeyondInspectionLimit(chunk)
  assert.equal(hasStreamError(SSE_TYPE, Buffer.from(long + 'event: error\ndata: upstream failed\n\n')), true)
  assert.equal(hasStreamError(SSE_TYPE, Buffer.from(long + 'data: {"type":"response.failed"}\n\n')), true)
  assert.equal(hasStreamError(SSE_TYPE, Buffer.from(long + 'data: [DONE]\n\n')), false)
})

test('what a client got from a stream: a whole answer, an empty one, no events, or one with no end signal', () => {
  const chat = (delta: object, finish: string | null = null) => ({ choices: [{ delta, finish_reason: finish }] })
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ content: 'hi' }), chat({}, 'stop'), '[DONE]')), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ content: 'hi' }), '[DONE]')), 'answered', '[DONE] ends a chat stream')
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ content: 'hi' }))), 'unfinished', 'text, then the stream just stops')
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ content: '' }), chat({}, 'stop'))), 'empty')
  assert.equal(streamAnswerState(SSE_TYPE, sse('[DONE]')), 'no_events')
  assert.equal(streamAnswerState(SSE_TYPE, new Uint8Array()), 'no_events')
  // Anthropic ends with message_stop (or a stop reason); Responses with its last event.
  const text = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }
  assert.equal(streamAnswerState(SSE_TYPE, sse(text, { type: 'message_stop' })), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, sse(text)), 'unfinished')
  // One that opens its message and ends it with no content block in between had nothing in it.
  const emptyMessage = sse({ type: 'message_start', message: { type: 'message', content: [] } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' })
  assert.equal(streamAnswerState(SSE_TYPE, emptyMessage), 'empty')
  assert.equal(isEmptyAnswer(SSE_TYPE, emptyMessage), false, 'routing and seller health still do not judge it')
  const output = { type: 'response.output_text.delta', delta: 'hi' }
  assert.equal(streamAnswerState(SSE_TYPE, sse(output, { type: 'response.completed', response: { status: 'completed', output: [] } })), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, sse(output)), 'unfinished')
  // Whole events: data fields join, and an event with no blank line after it never arrived.
  const multiline = Buffer.from(`data: {"choices":[{"delta":{"content":\ndata: "hi"}}]}\n\n` + 'data: [DONE]\n\n')
  assert.equal(streamAnswerState(SSE_TYPE, multiline), 'answered')
  const cutBeforeTheBlankLine = Buffer.from(`data: ${JSON.stringify(chat({ content: 'hi' }))}\n\ndata: ${JSON.stringify(chat({}, 'stop'))}\n`)
  assert.equal(streamAnswerState(SSE_TYPE, cutBeforeTheBlankLine), 'unfinished')
  assert.equal(streamAnswerState(SSE_TYPE, sse({ type: 'message_stop' })), 'empty', 'an Anthropic stream that only ends')
  // What it does not read counts as an answer: another format, a cut at the output cap.
  assert.equal(streamAnswerState(SSE_TYPE, sse({ unknown: 'shape' })), 'answered')
  assert.equal(streamAnswerState(JSON_TYPE, json({ choices: [{ message: { content: '' } }] })), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20)), 'unfinished', 'a body longer than 4 MiB is read too: this one has nothing but spaces')
  // Whitespace is no answer in another format.
  for (const blank of ['\n\n', '  \t\n\n', ': ping\n\n \n', '\r\n', ' ', `${' '.repeat(100)}\n\n`]) {
    for (const size of [undefined, 1]) {
      assert.equal(summarize(blank, size).streamState, 'unfinished', JSON.stringify(blank))
      assert.equal(summarize(blank, size).ending, 'cut_off', JSON.stringify(blank))
      assert.equal(summarize(`${blank}plain text\n\n`, size).streamState, 'no_events', JSON.stringify(blank))
      assert.equal(summarize(`${' '.repeat(100)}x\n${blank}`, size).streamState, 'no_events', JSON.stringify(blank))
    }
  }
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ content: '' }, 'length'))), 'answered')
})

test('a chat stream with several choices ends only when each of them has its finish reason', () => {
  const choice = (index: number | string, delta: object, finish: string | null = null) => ({ choices: [{ index, delta, finish_reason: finish }] })
  const bothWrote = [choice(0, { content: 'one' }), choice(1, { content: 'two' })]
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'stop'))), 'unfinished', 'the second choice was cut off')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'length'))), 'unfinished', 'one choice at the output cap does not end the other')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'stop'), choice(1, {}, 'length'))), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'stop'), '[DONE]')), 'answered', '[DONE] ends every choice')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'stop'), choice('1', { content: 'more' }), choice(1, {}, 'stop'))), 'answered', '1 and "1" are the same choice')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(1, {}, 'stop'), choice('0', {}, 'stop'))), 'answered')
})

test('a stream cut off before any text is unfinished; only one that ended with nothing in it is empty', () => {
  const chat = (delta: object, finish: string | null = null) => ({ choices: [{ delta, finish_reason: finish }] })
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ role: 'assistant', content: '' }))), 'unfinished', 'only its opening frame')
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ reasoning_content: 'thinking' }))), 'unfinished', 'only reasoning')
  assert.equal(streamAnswerState(SSE_TYPE, sse({ type: 'message_start', message: { type: 'message', content: [] } })), 'unfinished', 'an Anthropic stream that only opened')
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ role: 'assistant', content: '' }), chat({}, 'stop'))), 'empty')
})

const LONG_TEXT = 'x'.repeat(1000)
const chatFrame = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const namedFrame = (event: { type: string } & Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
const LONG_CHAT = chatFrame({ role: 'assistant', content: '' }) + repeatSseFrameBeyondInspectionLimit(chatFrame({ content: LONG_TEXT }))
const LONG_ANTHROPIC = namedFrame({ type: 'message_start', message: { type: 'message', content: [] } })
  + namedFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  + repeatSseFrameBeyondInspectionLimit(namedFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: LONG_TEXT } }))
const LONG_RESPONSES = namedFrame({ type: 'response.created', response: { status: 'in_progress', output: [] } })
  + repeatSseFrameBeyondInspectionLimit(namedFrame({ type: 'response.output_text.delta', delta: LONG_TEXT }))

test('a stream longer than 4 MiB cut off before its end signal is unfinished, in every protocol', () => {
  assert.equal(streamAnswerState(SSE_TYPE, Buffer.from(LONG_CHAT)), 'unfinished', 'OpenAI chat')
  assert.equal(streamAnswerState(SSE_TYPE, Buffer.from(LONG_ANTHROPIC)), 'unfinished', 'Anthropic messages')
  assert.equal(streamAnswerState(SSE_TYPE, Buffer.from(LONG_RESPONSES)), 'unfinished', 'OpenAI Responses')
})

/** Every check of one stream, fed in chunks of `size` bytes (the whole body when not given). */
function summarize(body: string | Uint8Array, size?: number, contentType = SSE_TYPE) {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body
  const tracker = new SseStreamTracker(contentType)
  const step = size ?? Math.max(1, bytes.length)
  for (let at = 0; at < bytes.length; at += step) tracker.feed(bytes.subarray(at, at + step))
  return tracker.finish()
}

test('a stream longer than 4 MiB that ends with its end signal is a whole answer, with its finish reason', () => {
  const chat = summarize(LONG_CHAT + chatFrame({}, 'stop') + 'data: [DONE]\n\n')
  assert.equal(chat.streamState, 'answered')
  assert.equal(chat.finishReason, 'stop')
  assert.equal(classifySellerStream(chat, false), 'other')
  const anthropic = summarize(LONG_ANTHROPIC + namedFrame({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }) + namedFrame({ type: 'message_stop' }))
  assert.equal(anthropic.streamState, 'answered')
  assert.equal(anthropic.finishReason, 'length')
})

/** A Responses output item with `count` KiB of text. */
const bigMessage = (count: number) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'y'.repeat(count * 1024) }] })
const FUNCTION_CALL = { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' }

test('a Responses stream whose single terminal event exceeds 4 MiB is handled by its event name or fails open', () => {
  const completed = (output: object[]) => namedFrame({ type: 'response.completed', response: { status: 'completed', output } })
  const text = summarize(LONG_RESPONSES + completed([bigMessage(5 * 1024)]))
  assert.equal(text.streamState, 'answered')
  assert.equal(text.finishReason, 'stop')
  assert.equal(text.hasError, false)

  // A tool call streamed earlier is remembered even when the final event overflows 4 MiB.
  const tool = summarize(
    LONG_RESPONSES
    + namedFrame({ type: 'response.output_item.added', item: FUNCTION_CALL })
    + completed([bigMessage(5 * 1024), FUNCTION_CALL]),
  )
  assert.equal(tool.streamState, 'answered')
  assert.equal(tool.finishReason, 'tool_call')

  // Cut off inside that oversized last event before its blank line: never arrived.
  const cut = Buffer.from(LONG_RESPONSES + completed([bigMessage(5 * 1024)]))
  assert.equal(summarize(cut.subarray(0, cut.length - 3)).streamState, 'unfinished')

  // A data-only >4 MiB complete event fails open instead of falsely blaming the seller,
  // while one cut off before its blank line remains unfinished.
  const dataOnly = `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [bigMessage(5 * 1024)] } })}\n\n`
  assert.equal(summarize(LONG_RESPONSES + dataOnly).streamState, 'answered')
  assert.equal(summarize(LONG_RESPONSES + dataOnly.slice(0, -3)).streamState, 'unfinished')

  // A >4 MiB pretty-printed multiline event with an explicit protocol event name still ends the stream,
  // even if one nested line happens to be valid JSON on its own.
  const prettyBig = 'event: response.completed\n'
    + `data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"${'y'.repeat(5 * 1024 * 1024)}"}]},\n`
    + 'data: {"type":"reasoning","summary":[]}\n'
    + 'data: ]}}\n\n'
  assert.equal(summarize(LONG_RESPONSES + prettyBig).streamState, 'answered')

  // An oversized generic `event: error` does not falsely flip `isEmpty` (matching small `event: error`).
  const bigGenericError = summarize(`event: error\ndata: ${'e'.repeat(5 * 1024 * 1024)}\n\n`)
  assert.equal(bigGenericError.hasError, true)
  assert.equal(bigGenericError.isEmpty, false)
})

test('a Responses stream ending with a response.incomplete or response.failed larger than 4 MiB', () => {
  const incomplete = namedFrame({
    type: 'response.incomplete',
    response: { status: 'incomplete', output: [bigMessage(5 * 1024)], incomplete_details: { reason: 'max_output_tokens' } },
  })
  const summary = summarize(LONG_RESPONSES + incomplete)
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.isEmpty, false)

  const failed = namedFrame({
    type: 'response.failed',
    response: { status: 'failed', output: [bigMessage(5 * 1024)], error: { code: 'server_error', message: 'boom' } },
  })
  const failedSummary = summarize(LONG_RESPONSES + failed)
  assert.equal(failedSummary.hasError, true)
  assert.equal(classifySellerStream(failedSummary, false), 'error')
  assert.equal(classifySellerStream(failedSummary, true), 'error')
})

test('oversized opening events (>4 MiB) do not fake completion or content', () => {
  const hugeTools = 'x'.repeat(5 * 1024 * 1024)
  const opener = namedFrame({ type: 'response.created', response: { status: 'in_progress', output: [], instructions: hugeTools } })
  const completed = namedFrame({ type: 'response.completed', response: { status: 'completed', output: [] } })
  assert.equal(summarize(opener).streamState, 'unfinished')
  assert.equal(summarize(opener + completed).streamState, 'empty')
  assert.equal(summarize(opener + namedFrame({ type: 'response.output_text.delta', delta: 'hi' }) + completed).streamState, 'answered')
})

test('a large single event under 4 MiB (e.g. big logprobs or JSON-looking text) parses natively', () => {
  const fake = '{"type":"response.failed","error":{"message":"x"}} {"finish_reason":"stop"} \\"type\\":\\"error\\" \\\\'
  const sneaky = fake + 'z'.repeat(100 * 1024) + fake
  const chat = summarize(chatFrame({ role: 'assistant', content: '' }) + `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: sneaky }, finish_reason: null }] })}\n\n`)
  assert.equal(chat.hasError, false)
  assert.equal(chat.streamState, 'unfinished', 'no finish reason was sent, only text that looks like one')
  assert.equal(chat.finishReason, 'unknown')

  // Large whitespace-only content is still empty; a single letter after whitespace is an answer.
  const content = (text: string) => chatFrame({ role: 'assistant', content: '' }) + chatFrame({ content: text }) + chatFrame({}, 'stop')
  assert.equal(summarize(content(' '.repeat(100 * 1024))).streamState, 'empty')
  assert.equal(summarize(content(' '.repeat(100 * 1024) + 'a')).streamState, 'answered')
})

test('padded [DONE] ends the stream while padded lookalikes do not', () => {
  const body = chatFrame({ role: 'assistant', content: '' }) + chatFrame({ content: 'hi' })
  const empty = chatFrame({ role: 'assistant', content: '' })
  // Leading whitespace padding (even >4 MiB) is skipped before buffering, so [DONE] still matches
  // without triggering overflow fail-open on empty streams, lookalikes, or errors.
  assert.equal(summarize(body + `data: ${' '.repeat(100 * 1024)}[DONE]\n\n`).streamState, 'answered')
  assert.equal(summarize(body + `data: ${' '.repeat(5 * 1024 * 1024)}[DONE]\n\n`).streamState, 'answered')
  assert.equal(summarize(empty + `data: ${' '.repeat(5 * 1024 * 1024)}[DONE]\n\n`).streamState, 'empty')
  assert.equal(summarize(body + `data: ${' '.repeat(100 * 1024)}[ D O N E ]\n\n`).streamState, 'unfinished')
  assert.equal(summarize(body + `data: ${' '.repeat(5 * 1024 * 1024)}[ D O N E ]\n\n`).streamState, 'unfinished')
  assert.equal(summarize(body + `data: ${' '.repeat(5 * 1024 * 1024)}{"error":{"message":"boom"}}\n\n`).hasError, true)
  // Among other lines of one event it ends nothing, padded or not: a client reads the lines joined, which is no [DONE].
  assert.equal(summarize(body + chatLine({ content: '!' }) + `data: ${' '.repeat(5 * 1024 * 1024)}[DONE]\n\n`).streamState, 'unfinished')
  assert.equal(summarize(body + chatLine({ content: '!' }, 'stop') + 'data: [DONE]\n\n').streamState, 'unfinished')
  // Leading whitespace on an `event:` name does not exhaust its length cap.
  assert.equal(summarize(`event:${' '.repeat(200)}error\ndata: {}\n\n`).hasError, true)
})

test('the 4 MiB event cap is independent of chunk boundaries and ignored comments', () => {
  const nearCapText = 'a'.repeat(4 * 1024 * 1024 - 1024)
  const nearCapUnfinished = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: nearCapText }, finish_reason: null }] })}\n\n`
  assert.deepEqual(summarize(nearCapUnfinished, 1024), summarize(nearCapUnfinished))
  assert.equal(summarize(nearCapUnfinished, 1024).streamState, 'unfinished')

  // Even 1-byte chunks do not shrink the effective cap to ~2 MiB.
  const overHalfCap = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'a'.repeat(2 * 1024 * 1024 + 500) }, finish_reason: null }] })}\n\n`
  assert.equal(summarize(overHalfCap, 1).streamState, 'unfinished')

  // Near-cap error and near-cap empty response.completed stay deterministic across chunk sizes.
  const nearCapError = `data: ${JSON.stringify({ error: { message: nearCapText } })}\n\n`
  assert.equal(summarize(nearCapError, 1024).hasError, true)
  const nearCapEmpty = `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], instructions: nearCapText } })}\n\n`
  assert.equal(summarize(nearCapEmpty, 1024).streamState, 'empty')

  // Near-cap first line in a line-delimited batch preserves its finish reason across chunking.
  const nearCapLine = chatLine({ content: nearCapText }, 'length') + chatLine({ content: 'tail' }) + '\n'
  assert.equal(summarize(nearCapLine, 1024).finishReason, 'length')

  // Keepalive comments inside an open event never overflow or wipe the buffered data payload.
  const commentFlood = chatLine({ role: 'assistant', content: '' }) + ': keepalive\n'.repeat(400_000) + '\n'
  assert.equal(summarize(commentFlood).streamState, 'unfinished')
})

test('oversized data-only pretty-printed JSON never triggers false errors while line-delimited streams still do', () => {
  const big = 'y'.repeat(5 * 1024 * 1024)
  const respDelta = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}\n\n`

  // Data-only >4 MiB pretty-printed object with `{` on line 1 and a nested error-shaped line.
  const prettyOpenBrace = 'data: {\n'
    + `data:   "choices": [{"index":0,"delta":{"content":"${big}"},"finish_reason":"stop"}],\n`
    + 'data:   "items": [\n'
    + 'data:     {"error": {"message": "not top-level"}}\n'
    + 'data:   ]\n'
    + 'data: }\n\n'
  const openBraceSummary = summarize(prettyOpenBrace)
  assert.equal(openBraceSummary.hasError, false)
  assert.equal(openBraceSummary.streamState, 'answered')

  // Data-only >4 MiB pretty-printed object where line 1 itself overflows and closes with `]}`.
  const prettyBigFirstLine = `data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"${big}"}]},\n`
    + 'data: {"type":"reasoning","summary":[]},\n'
    + 'data: {"error":{"message":"not top-level"}}\n'
    + 'data: ]}}\n\n'
  const bigFirstSummary = summarize(respDelta + prettyBigFirstLine)
  assert.equal(bigFirstSummary.hasError, false)
  assert.equal(bigFirstSummary.streamState, 'answered')

  // True line-delimited stream whose first line exceeds 4 MiB still detects a later standalone error,
  // even when EOF cuts a trailing line mid-JSON.
  const hugeFirstLine = `data: {"choices":[{"index":0,"delta":{"content":"${big}"}}]}\n`
  const errLine = 'data: {"error":{"message":"boom"}}\n'
  assert.equal(summarize(hugeFirstLine + errLine + '\n').hasError, true)
  assert.equal(summarize(hugeFirstLine + errLine + 'data: {"choices":[{"delta":{"content":"cut').hasError, true)
})

test('a stream in a format this does not read counts as an answer, whatever its length', () => {
  const summary = summarize(repeatSseFrameBeyondInspectionLimit(`data: ${JSON.stringify({ unknown: LONG_TEXT })}\n\n`))
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.isEmpty, false)
  assert.equal(classifySellerStream(summary, false), 'other')
  assert.equal(summarize('not json at all\n\n' + repeatSseFrameBeyondInspectionLimit('data: plain text\n\n')).streamState, 'no_events')
  // A body that is not SSE is not read.
  const jsonSummary = summarize(JSON.stringify({ choices: [{ message: { content: '' } }] }), undefined, JSON_TYPE)
  assert.deepEqual(
    [jsonSummary.streamState, jsonSummary.isEmpty, jsonSummary.hasError, jsonSummary.finishReason, classifySellerStream(jsonSummary, false)],
    ['answered', false, false, 'unknown', 'other'],
  )
})

test('an event whose data leaves out its type is read by its event name', () => {
  const summary = summarize(LONG_RESPONSES + 'event: response.completed\ndata: {"response":{"status":"completed","output":[]}}\n\n')
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.finishReason, 'stop')
  assert.equal(classifySellerStream(summary, false), 'other')
  const anthropic = summarize(LONG_ANTHROPIC + 'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"}}\n\n')
  assert.equal(anthropic.streamState, 'answered')
  assert.equal(anthropic.finishReason, 'stop')
  // A chat chunk is read by its choices, whatever its event is named.
  const chat = summarize(`event: message\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`)
  assert.equal(chat.streamState, 'unfinished')
})

test('a line-delimited stream, with no blank line between its JSON objects, still has its errors seen', () => {
  const text = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n`
  const error = `data: ${JSON.stringify({ error: { message: 'boom' } })}\n`
  for (const [label, body] of [
    ['an error after text', text + error + '\n'],
    ['an error after text, at the end of the stream', text + error],
    ['an error after text, with no line break at the end', text + error.trimEnd()],
    ['an error before text', error + text + '\n'],
    ['an error between texts', text + error + text + '\n'],
  ] as const) {
    for (const size of [undefined, 1, 7]) {
      const summary = summarize(body, size)
      assert.equal(summary.hasError, true, `${label}, chunks of ${size}`)
      assert.equal(classifySellerStream(summary, false), 'error', label)
    }
  }
  // Two texts on lines of one event are no error.
  assert.equal(summarize(text + text + '\n').hasError, false)
  // Longer than 4 MiB with no blank line anywhere: read line by line, errors and finish reason preserved.
  const long = repeatSseFrameBeyondInspectionLimit(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(1000) }, finish_reason: null }] })}\n`)
  assert.equal(summarize(long + error + '\n').hasError, true)
  assert.equal(summarize(long + error).hasError, true)
  assert.equal(summarize(long + '\n').hasError, false)
  assert.equal(summarize(long + '\n').streamState, 'no_events', 'line-delimited stream over 4 MiB does not fake a complete event')
  // A large standalone data line (>64 KiB, under 4 MiB) keeps its error and finish reason.
  const longError = `data: ${JSON.stringify({ error: { message: 'e'.repeat(100 * 1024) } })}\n`
  assert.equal(summarize(text + longError + '\n').hasError, true)
  const longFinish = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(100 * 1024) }, finish_reason: 'length' }] })}\n`
  assert.equal(summarize(text + longFinish + '\n').finishReason, 'length')
})

test('an event spread over lines that parses as one object is read as one, error-looking lines included', () => {
  const pretty = 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"items":[\n'
    + 'data: {"error":{"message":"not top-level"}}\n'
    + 'data: ]}\n\n'
  const summary = summarize(pretty)
  assert.equal(summary.hasError, false)
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.finishReason, 'stop')
})

test('a stream with more chat choices than are tracked is not judged on its choices', () => {
  const frames = Array.from({ length: 70 }, (_, index) => `data: ${JSON.stringify({ choices: [{ index, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`).join('')
  assert.equal(summarize(frames).streamState, 'answered')
  const fewer = Array.from({ length: 3 }, (_, index) => `data: ${JSON.stringify({ choices: [{ index, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`).join('')
  assert.equal(summarize(fewer).streamState, 'unfinished')
})

test('an error event is seen, and its precedence kept, whatever the chunks', () => {
  const body = chatFrame({ content: 'par' }) + 'event: error\ndata: upstream failed\n\n'
  for (const size of [1, 3, 7]) {
    const summary = summarize(body, size)
    assert.equal(summary.hasError, true, `chunks of ${size}`)
    assert.equal(classifySellerStream(summary, false), 'error')
  }
  // The error frame of a stream cut off before its blank line still arrived.
  assert.equal(summarize(chatFrame({ content: 'par' }) + 'event: error').hasError, true)
  // A Responses failure named by its event line, cut off in the middle of its data.
  assert.equal(summarize(namedFrame({ type: 'response.output_text.delta', delta: 'par' }) + 'event: response.failed\ndata: {"type":"response.fai', 1).hasError, true)
  assert.equal(summarize(namedFrame({ type: 'response.output_text.delta', delta: 'par' }) + 'event: response.failed').hasError, true)
  assert.equal(summarize(namedFrame({ type: 'response.output_text.delta', delta: 'par' }) + 'event: response.completed\ndata: {"type":"response.compl').hasError, false)
  assert.equal(summarize(chatFrame({ content: 'par' }) + 'data: {"type":"error","error":{"type":"overloaded_error"}}').hasError, true)
  assert.equal(summarize(chatFrame({ content: 'par' }) + 'data: {"type":"err').hasError, false)
  // A cut-off answer counts against the seller only when the client did not leave first.
  const cut = summarize(chatFrame({ role: 'assistant', content: '' }))
  assert.equal(classifySellerStream(cut, false), 'unfinished')
  assert.equal(classifySellerStream(cut, true), 'empty')
  assert.equal(classifySellerStream(summarize(chatFrame({ content: 'hi' })), true), 'other')
})

test('a stream is read the same whatever its chunk boundaries and line endings', () => {
  const events = [
    chatFrame({ role: 'assistant', content: '' }),
    chatFrame({ content: '😀 é 中文' }),
    // One event split over several data lines, its prefix with and without a space.
    'data: {"choices":[{"index":0,"delta":{"content":\ndata:"multi"},"finish_reason":"stop"}]}\n\n',
    ': a comment\nid: 1\nretry: 10\n\n',
    'data: [DONE]\n\n',
  ].join('')
  const variants: Record<string, string> = {
    lf: events,
    crlf: events.replace(/\n/g, '\r\n'),
    cr: events.replace(/\n/g, '\r'),
  }
  for (const [name, body] of Object.entries(variants)) {
    for (const size of [1, 3, body.length]) {
      const summary = summarize(body, size)
      assert.equal(summary.streamState, 'answered', `${name}, chunks of ${size}`)
      assert.equal(summary.finishReason, 'stop', `${name}, chunks of ${size}`)
      assert.equal(summary.hasError, false)
    }
  }
  // Without its [DONE] or finish reason the same text is cut off, in every variant.
  for (const [name, body] of Object.entries(variants)) {
    const cut = body.slice(0, body.indexOf('data: {"choices":[{"index":0,"delta":{"content":'))
    for (const size of [1, 3]) assert.equal(summarize(cut, size).streamState, 'unfinished', `${name}, chunks of ${size}`)
  }
  // A text with only its first byte of a multi-byte character, then the rest, is the same text.
  const emoji = Buffer.from(chatFrame({ content: '😀' }) + chatFrame({}, 'stop'))
  assert.equal(summarize(emoji, 1).streamState, 'answered')
  // A data field with no space after its colon, and an event name with none.
  assert.equal(summarize('event:error\ndata:x\n\n').hasError, true)
  assert.equal(summarize('event:  error \ndata: x\n\n').hasError, true)
  assert.equal(summarize('data:{"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n').streamState, 'answered')
})

test('an empty chunk between a carriage return and its line feed keeps them one line break', () => {
  const body = Buffer.from(chatFrame({ content: 'hi' }).replace(/\n/g, '\r\n') + chatFrame({}, 'stop').replace(/\n/g, '\r\n'))
  const tracker = new SseStreamTracker(SSE_TYPE)
  for (const byte of body) {
    tracker.feed(Uint8Array.of(byte))
    tracker.feed(new Uint8Array(0))
  }
  assert.equal(tracker.finish().streamState, 'answered')
  // Were the `\r` and `\n` read as two line breaks, this event would end after its first data line, and neither half is JSON.
  const split = new SseStreamTracker(SSE_TYPE)
  for (const part of ['data: {"choices":[{"delta":{"content":\r', '', '\ndata: "hi"},"finish_reason":"stop"}]}\r', '', '\n\r', '', '\n']) split.feed(Buffer.from(part))
  assert.equal(split.finish().streamState, 'answered')
  // A bare `\r\r` is a line break and a blank line.
  const bare = summarize('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\r\r', 1)
  assert.equal(bare.streamState, 'answered')
})

const choiceLine = (index: number, delta: object, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index, delta, finish_reason: finish }] })}\n`
const choiceStop = (index: number) => choiceLine(index, {}, 'stop')
const twoHalves = choiceLine(0, { content: 'a' }, null) + choiceLine(1, { content: 'b' }, null)
const chatLine = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n`

test('a line-delimited stream, with no blank line between its JSON objects, is still judged on its text and finish reason', () => {
  const empty = chatLine({ role: 'assistant', content: '' }) + chatLine({}, 'stop') + 'data: [DONE]\n\n'
  const answered = chatLine({ role: 'assistant', content: '' }) + chatLine({ content: 'hello' }) + chatLine({}, 'stop') + 'data: [DONE]\n\n'
  for (const size of [undefined, 1, 7]) {
    const none = summarize(empty, size)
    assert.equal(none.isEmpty, true, `empty, chunks of ${size}`)
    assert.equal(classifySellerStream(none, false), 'empty')
    assert.equal(none.finishReason, 'stop')
    const some = summarize(answered, size)
    assert.equal(some.isEmpty, false, `answered, chunks of ${size}`)
    assert.equal(classifySellerStream(some, false), 'other')
    assert.equal(some.finishReason, 'stop')
    // Its lines are no complete event: they never make the stream a whole answer.
    assert.equal(none.streamState, 'no_events')
    assert.equal(some.streamState, 'no_events')
  }
  assert.equal(isEmptyAnswer(SSE_TYPE, Buffer.from(empty)), true)
  assert.equal(isEmptyAnswer(SSE_TYPE, Buffer.from(answered)), false)
  // A standalone line exceeding 4 MiB is not read: it counts as text.
  const hugeLine = chatLine({ content: 'x'.repeat(5 * 1024 * 1024) })
  assert.equal(summarize(chatLine({ role: 'assistant', content: '' }) + hugeLine + chatLine({}, 'stop') + '\n').isEmpty, false)
  assert.equal(summarize(hugeLine + chatLine({ content: '' }) + chatLine({}, 'stop') + '\n').isEmpty, false, 'a huge first line')
  // An answer cut at the output cap is not judged, line by line either.
  assert.equal(summarize(chatLine({ role: 'assistant', content: '' }) + chatLine({}, 'length') + '\n').isEmpty, false)
  // Lines that join into one object are read as one: a line of it that parses on its own is part of it.
  const pretty = 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"items":[\n'
    + 'data: {"choices":[{"index":0,"delta":{"content":""},"finish_reason":"length"}]}\n'
    + 'data: ]}\n\n'
  assert.equal(summarize(pretty).finishReason, 'stop')
  assert.equal(summarize(pretty).streamState, 'answered')
})

test('a last event with no blank line after it has its text and finish reason read, but does not end the stream', () => {
  const role = chatFrame({ role: 'assistant', content: '' })
  const last = chatLine({ content: 'hello' }, 'stop')
  for (const [label, body] of [['ended by a line break', role + last], ['with no line break', role + last.trimEnd()]] as const) {
    for (const size of [undefined, 1, 7]) {
      const summary = summarize(body, size)
      assert.equal(summary.isEmpty, false, `${label}, chunks of ${size}`)
      assert.equal(summary.finishReason, 'stop', label)
      assert.equal(summary.streamState, 'unfinished', label)
    }
    assert.equal(isEmptyAnswer(SSE_TYPE, Buffer.from(body)), false, label)
  }
  // One with no text in it is still empty.
  assert.equal(isEmptyAnswer(SSE_TYPE, Buffer.from(role + chatLine({}, 'stop'))), true)
  // Larger than 4 MiB: unread content counts as present, but does not end the stream.
  const hugePending = summarize(role + chatLine({ content: 'x'.repeat(5 * 1024 * 1024) }, 'stop'))
  assert.equal(hugePending.isEmpty, false)
  assert.equal(hugePending.streamState, 'unfinished')
})

test('a chat answer of audio or images is an answer', () => {
  const audio = { id: 'audio_1', data: 'AAAA', transcript: '' }
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: null, audio }, finish_reason: 'stop' }] })), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: '', images: [image] }, finish_reason: 'stop' }] })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: { audio: { data: 'AAAA' } } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]')), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: { images: [image] } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]')), false)
  // Neither of them, or none in it: still empty.
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: null, audio: null, images: [] }, finish_reason: 'stop' }] })), true)
  // Longer than 4 MiB: the streams most likely to be.
  const long = chatFrame({ role: 'assistant' }) + repeatSseFrameBeyondInspectionLimit(chatFrame({ audio: { data: 'A'.repeat(48_000) } })) + chatFrame({}, 'stop') + 'data: [DONE]\n\n'
  const summary = summarize(long)
  assert.equal(summary.streamState, 'answered')
  assert.equal(classifySellerStream(summary, false), 'other')
})

test('an event name stands in for a type only when it names a stream event', () => {
  // `message` is the name an SSE event has by default: it does not make its data an Anthropic message.
  const named = summarize('event: message\ndata: {"id":"x","content":[],"stop_reason":"end_turn"}\n\n')
  assert.equal(named.streamState, 'answered')
  assert.equal(classifySellerStream(named, false), 'other')
  assert.equal(named.finishReason, 'unknown')
  // An error is an error under any spelling of its event.
  assert.equal(summarize('event: error\ndata: {"message":"boom"}\n\n').hasError, true)
  assert.equal(summarize('event: response.failed\ndata: {"response":{"status":"failed"}}\n\n').hasError, true)
})

test('a Responses answer that only calls a tool is an answer, whichever tool', () => {
  for (const type of ['function_call', 'custom_tool_call', 'computer_call', 'local_shell_call', 'mcp_call', 'web_search_call', 'image_generation_call', 'mcp_approval_request']) {
    assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', status: 'completed', output: [{ type, id: 'x' }] })), false, type)
    const stream = summarize(namedFrame({ type: 'response.created', response: { status: 'in_progress', output: [] } })
      + namedFrame({ type: 'response.completed', response: { status: 'completed', output: [{ type, id: 'x' }] } }))
    assert.equal(classifySellerStream(stream, false), 'other', type)
    assert.equal(stream.streamState, 'answered', type)
  }
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', status: 'completed', output: [{ type: 'reasoning' }, { type: 'mcp_list_tools' }] })), true)
  // A call the client runs ends the turn as a tool call; one the API ran itself, before its text, does not.
  const finishOf = (output: object[]) => summarize(namedFrame({ type: 'response.completed', response: { status: 'completed', output } })).finishReason
  for (const type of ['function_call', 'custom_tool_call', 'computer_call', 'local_shell_call', 'shell_call', 'apply_patch_call']) {
    assert.equal(finishOf([{ type, id: 'x' }]), 'tool_call', type)
  }
  assert.equal(finishOf([{ type: 'web_search_call', id: 'x' }, { type: 'message', content: [{ type: 'output_text', text: 'hi' }] }]), 'stop')
})

test('a reply sent over the streaming transport that is one JSON body is read as one', () => {
  const body = (content: string) => json({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  const read = (contentType: string | undefined, bytes: Uint8Array) => {
    // As the buyer proxy reads it: a stream sent with no content type is read as SSE.
    const tracked = summarize(bytes, undefined, contentType || SSE_TYPE)
    return summarizeStreamedReply(contentType, tracked, { byteLength: bytes.length, read: () => bytes })
  }
  for (const contentType of [undefined, '', JSON_TYPE]) {
    const empty = read(contentType, body(''))
    assert.equal(empty.isEmpty, true, `empty, sent as ${contentType}`)
    assert.equal(classifySellerStream(empty, false), 'empty')
    assert.equal(empty.finishReason, 'stop')
    const answered = read(contentType, body('a whole answer'))
    assert.equal(answered.isEmpty, false, `answered, sent as ${contentType}`)
    assert.equal(classifySellerStream(answered, false), 'other')
    assert.equal(answered.finishReason, 'stop')
  }
  // A stream is judged as one, whatever it was sent as: its body is not read again.
  const stream = sse({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'length' }] }, '[DONE]')
  for (const contentType of [undefined, SSE_TYPE]) {
    const tracked = summarize(stream, undefined, SSE_TYPE)
    assert.equal(summarizeStreamedReply(contentType, tracked, { byteLength: stream.length, read: () => assert.fail('read again') }), tracked, `sent as ${contentType}`)
  }
  // An oversized non-SSE JSON fallback is skipped before invoking the body reader.
  const tracked = summarize(new Uint8Array(), undefined, JSON_TYPE)
  const huge = summarizeStreamedReply(JSON_TYPE, tracked, { byteLength: 5 * 1024 * 1024, read: () => assert.fail('should not allocate') })
  assert.equal(huge.isEmpty, false)
  assert.equal(huge.finishReason, 'unknown')
  // No SSE event and no JSON either: an answer in a format this does not read.
  const other = read(undefined, Buffer.from('plain text'))
  assert.equal(classifySellerStream(other, false), 'other')
  assert.equal(other.finishReason, 'unknown')
  // A line-delimited stream sent with no content type keeps what its lines said.
  const lines = read(undefined, Buffer.from(chatLine({ role: 'assistant', content: '' }) + chatLine({}, 'stop') + '\n'))
  assert.equal(lines.isEmpty, true)
  assert.equal(lines.finishReason, 'stop')
})

test('how a stream ended for its client', () => {
  const half = chatFrame({ content: 'half' })
  const stop = chatFrame({}, 'stop')
  const done = 'data: [DONE]\n\n'
  const usage = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`
  const error = 'data: {"error":{"message":"boom"}}\n\n'
  const messages = namedFrame({ type: 'message_start', message: { type: 'message', content: [] } })
    + namedFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } })
  const stopReason = (reason: string) => namedFrame({ type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 2 } })
  const responses = namedFrame({ type: 'response.output_text.delta', delta: 'half' })
  const completed = namedFrame({ type: 'response.completed', response: { status: 'completed', output: [bigMessage(1)] } })
  const choices = (count: number) => Array.from({ length: count }, (_, index) => `data: ${JSON.stringify({ choices: [{ index, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`).join('')
  const oversized = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(5 * 1024 * 1024) } }] })}\n\n`

  const ping = namedFrame({ type: 'ping' })
  const cases: Array<[label: string, body: string, ending: string]> = [
    ['chat, whole', half + stop + done, 'finished'],
    ['chat, whole with a usage chunk', half + stop + usage + done, 'finished'],
    ['chat, whole with an empty delta that carries the usage', half + stop + chatFrame({ content: '' }) + done, 'finished'],
    ['chat, no finish reason', half + done, 'finished'],
    ['chat, no [DONE]', half + stop, 'stopped'],
    ['chat, no [DONE] after the usage chunk', half + stop + usage, 'stopped'],
    ['chat, a finish reason on every chunk', chatFrame({ content: 'a' }, 'stop') + chatFrame({ content: 'b' }, 'stop'), 'stopped'],
    ['chat, half', half, 'cut_off'],
    // SDKs throw on JSON after a blank that is not ASCII.
    ...['\u00a0', '\u3000', '\ufeff'].flatMap((blank): typeof cases => [
      [`chat, whole, its text after ${JSON.stringify(blank)}`, half.replace('data: ', `data: ${blank}`) + stop + done, 'cut_off'],
      ...(['chat', 'Messages', 'Responses'] as const).flatMap((protocol, index): typeof cases => [
        [`${protocol}, an error after ${JSON.stringify(blank)}`, `${[half, messages, responses][index]}data: ${blank}{"error":{"message":"boom"}}\n\n`, 'cut_off'],
      ]),
      [`chat, whole, then an error after ${JSON.stringify(blank)}`, half + stop + done + error.replace('data: ', `data: ${blank}`), 'cut_off'],
      [`chat, whole, then an error after ${JSON.stringify(blank)} on a line of its own`, `${half}${stop}${done}data: {"a":1}\n${error.replace('data: ', `data: ${blank}`)}`, 'cut_off'],
      [`chat, whole, then an event with no error after ${JSON.stringify(blank)}`, `${half}${stop}${done}data: ${blank}{"error":null,"a":1}\n\n`, 'finished'],
      // An event with nothing of the answer: SDKs throw on it too, and get nothing after it.
      ...([['message_start', messages, stopReason('end_turn') + namedFrame({ type: 'message_stop' })], ['response.created', namedFrame({ type: 'response.created', response: { id: 'r1' } }) + responses, completed], ['a usage chunk', usage + half, stop + done]] as const)
        .map(([name, start, end]): typeof cases[number] => [`${name} after ${JSON.stringify(blank)}, then a whole answer`, start.replace('data: ', `data: ${blank}`) + end, 'cut_off']),
      [`Messages, the stop reason after ${JSON.stringify(blank)}`, messages + stopReason('end_turn').replace('data: ', `data: ${blank}`) + namedFrame({ type: 'message_stop' }), 'cut_off'],
      [`chat, a usage chunk after ${JSON.stringify(blank)}, after the end`, half + stop + done + usage.replace('data: ', `data: ${blank}`), 'finished'],
      [`only an error after ${JSON.stringify(blank)}`, error.replace('data: ', `data: ${blank}`), 'cut_off'],
      [`chat, whole, ${JSON.stringify(blank)} before its last [DONE]`, `${half}${stop}data: ${blank}[DONE]\n\n`, 'finished'],
      [`chat, over 4 MiB of ${JSON.stringify(blank)} and [DONE] before the answer`, `data: ${blank.repeat(5 * 1024 * 1024)}[DONE]\n\n${half}${stop}${done}`, 'cut_off'],
      [`chat, over 4 MiB of ${JSON.stringify(blank)} and other text before the answer`, `data: ${blank.repeat(5 * 1024 * 1024)}[DONT]\n\n${half}${stop}${done}`, 'unknown'],
    ]),
    ['chat, half with an empty finish reason', chatFrame({ content: 'half' }, ''), 'cut_off'],
    ['chat, more text after the finish reason', half + stop + half, 'cut_off'],
    ['chat, more text after [DONE]', half + stop + done + half, 'cut_off'],
    ['chat, [DONE] on a line of a chunk', half + chatLine({ content: '!' }) + done, 'cut_off'],
    ['chat, [DONE] and an error in one event', half + 'data: [DONE]\ndata: {"error":{"message":"boom"}}\n\n', 'cut_off'],
    ['Messages, whole', messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' }), 'finished'],
    ['Messages, a second message_delta after message_stop', messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' }) + stopReason('end_turn'), 'finished'],
    ['Messages, no message_stop', messages + stopReason('end_turn') + stopReason('end_turn'), 'stopped'],
    ['Messages, an empty stop reason', messages + stopReason(''), 'cut_off'],
    ['Messages, more text after the stop reason', messages + stopReason('end_turn') + messages, 'cut_off'],
    ['Messages, half and [DONE]', messages + done, 'cut_off'],
    ['Messages, only a ping', ping, 'cut_off'],
    ['Messages, pings and comments', ping + ': keepalive\n\n' + ping, 'cut_off'],
    ['Messages, a ping with no blank line after it', ping.trimEnd(), 'cut_off'],
    ['Messages, a ping with no type in its data', 'event: ping\ndata: {}\n\n', 'cut_off'],
    ['Messages, a ping with an error of null', ping.replace('}', ',"error":null}'), 'cut_off'],
    ['Messages, a ping before a whole answer', ping + messages + ping + stopReason('end_turn') + namedFrame({ type: 'message_stop' }), 'finished'],
    ['chat, a ping before a whole answer', ping + half + stop + done, 'finished'],
    ['a ping and another format', ping + 'data: {"progress":1}\n\n', 'unknown'],
    ['a ping and text that is no event', ping + 'hello\n\n', 'unknown'],
    ['Responses, whole', responses + completed, 'finished'],
    ['Responses, incomplete', responses + namedFrame({ type: 'response.incomplete', response: { status: 'incomplete', output: [] } }), 'finished'],
    ['Responses, half and [DONE]', responses + done, 'cut_off'],
    ['Responses, failed', responses + namedFrame({ type: 'response.failed', response: { status: 'failed', output: [] } }), 'failed'],
    ['chat, whole, then more text and [DONE] again', half + stop + done + half + done, 'cut_off'],
    ['chat, whole, then all of it again', (half + stop + done).repeat(2), 'cut_off'],
    ['Messages, whole, then more text and its end again', (messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' })).repeat(2), 'cut_off'],
    ['Responses, whole, then more text and its end again', (responses + completed).repeat(2), 'cut_off'],
    ['chat, [DONE] twice', half + stop + done + done, 'finished'],
    ['Messages, more text after the stop reason, then its end', messages + stopReason('end_turn') + messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' }), 'finished'],
    // A usage chunk that cannot be read, after every choice has its finish reason or before.
    ...[usage.replace('}\n\n', '\n\n'), usage.replace('data: ', 'data: \u00a0')].flatMap((broken): typeof cases => [
      ['chat, broken usage after the finish reason', half + stop + broken, 'stopped'],
      ['chat, broken usage after the finish reason, and [DONE]', half + stop + broken + done, 'finished'],
      ['chat, broken usage after both choices finished', choices(2) + [0, 1].map((index) => `data: ${JSON.stringify({ choices: [{ index, delta: {}, finish_reason: 'stop' }] })}\n\n`).join('') + broken + done, 'finished'],
      ['chat, broken usage while one choice goes on', choices(2) + stop + broken + done, 'cut_off'],
      ['chat, broken usage first', broken + half + stop + done, 'cut_off'],
    ]),
    // The joined data of a complete event is no JSON, though each line of it is, or something comes before it.
    ['chat, two usage chunks in one event first', `${usage.trimEnd()}\n${usage}${half}${stop}${done}`, 'cut_off'],
    ...['data: {"type":"content_block_stop"}\ndata: {"index":0}', 'data: \u200b{"type":"content_block_stop","index":0}'].map((data): typeof cases[number] => [
      `Messages, ${JSON.stringify(data)} before its end`, `${messages}event: content_block_stop\n${data}\n\n${stopReason('end_turn')}${namedFrame({ type: 'message_stop' })}`, 'cut_off']),
    ['chat, text after a zero-width space', half + half.replace('data: ', 'data: \u200b') + stop + done, 'cut_off'],
    // Fields further in say nothing of the event.
    ...['data: \u00a0{"type":"metadata","poll":{"choices":[]}}', 'data: {"type":"metadata","poll":{"choices":[]}', 'data: {"note":"\\"choices\\":[]","poll":{"type":"message_start"}'].map((data): typeof cases[number] => [
      `Messages, metadata as ${JSON.stringify(data)}`, `event: metadata\n${data}\n\n${messages}${stopReason('end_turn')}${namedFrame({ type: 'message_stop' })}`, 'finished']),
    ['another format with broken data that has choices further in', 'data: \u00a0{"type":"forecast","poll":{"choices":[]}}\n\ndata: {"type":"forecast"}\n\n', 'unknown'],
    // A client reads an error by its own protocol; plain text is none of any.
    ...[half, messages, responses].map((start, index): [string, string, string] => [`an error event in plain text, ${index}`, start + 'event: error\ndata: upstream failed\n\n', 'cut_off']),
    ['an error event in plain text alone', 'event: error\ndata: upstream failed\n\n', 'cut_off'],
    ['Messages, an error event', messages + namedFrame({ type: 'error', error: { type: 'api_error', message: 'x' } }), 'failed'],
    ['Messages, an error event with no name', messages + error, 'cut_off'],
    ...['error ', ' error'].map((name): [string, string, string] => [`Messages, an error event named "${name}"`, messages + `event: ${name}\ndata: {"type":"error","error":{"message":"x"}}\n\n`, 'cut_off']),
    ['Responses, an error event', responses + namedFrame({ type: 'error', message: 'x' }), 'failed'],
    ['chat, an error event with no error in it', half + namedFrame({ type: 'error', message: 'x' }), 'cut_off'],
    ['an error after the finish reason', half + stop + error, 'failed'],
    // The OpenAI SDKs stop reading at the first [DONE], whatever comes before or after it.
    ['an error after [DONE]', half + stop + done + error, 'cut_off'],
    ['an error before [DONE]', half + error + done, 'failed'],
    ['Responses, an error after [DONE]', responses + done + namedFrame({ type: 'error', message: 'x' }), 'cut_off'],
    ['Messages, an error after [DONE]', messages + done + namedFrame({ type: 'error', error: { message: 'x' } }), 'failed'],
    ['chat, [DONE] first', done + half + stop + done, 'cut_off'],
    ['chat, [DONE] first, then only a stop', done + stop, 'cut_off'],
    ['chat, [DONE] and more in its event first', 'data: [DONE]\ndata: garbage\n\n' + half + stop + done, 'cut_off'],
    ['chat, [DONE] and more on its line first', 'data: [DONE] garbage\n\n' + half + stop + done, 'cut_off'],
    ...([['with 4 MiB on its next line', `data: [DONE]\ndata: ${'x'.repeat(4 * 1024 * 1024)}\n\n`], ['with 4 MiB of spaces before it', `data: ${' '.repeat(4 * 1024 * 1024)}[DONE]\n\n`],
      ['with 4 MiB of spaces after it', `data: [DONE]${' '.repeat(4 * 1024 * 1024)}\n\n`]] as const).flatMap(([label, long]): Array<[string, string, string]> => [
      [`chat, [DONE] ${label} first`, long + half + stop + done, 'cut_off'],
      [`chat, whole, and [DONE] ${label}`, half + stop + long, 'finished'],
      [`chat, half, [DONE] ${label}, and more`, half + long + half + stop + done, 'cut_off'],
    ]),
    ['chat, an event too large to read that only has a [DONE] further on', `data: ${'x'.repeat(4 * 1024 * 1024)} [DONE]\n\n` + half + stop + done, 'unknown'],
    ['Messages, [DONE] and more in its event first', 'data: [DONE]\ndata: garbage\n\n' + messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' }), 'finished'],
    ['chat, a usage chunk and [DONE] first', usage + done + half + stop + done, 'cut_off'],
    ['Messages, whole after a [DONE]', done + messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' }), 'finished'],
    ['Responses, whole after a [DONE]', done + responses + completed, 'finished'],
    ...[half, messages, responses].flatMap((start, index): Array<[string, string, string]> => [
      [`an error of 0, ${index}`, start + 'event: error\ndata: {"error":0}\n\n', 'cut_off'],
      [`an error object whose code is 0, ${index}`, start + 'event: error\ndata: {"error":{"code":0}}\n\n', 'failed'],
      [`an error event in plain text too large to read, ${index}`, start + `event: error\ndata: ${'x'.repeat(4 * 1024 * 1024 + 1)}\n\n`, 'cut_off'],
    ]),
    ['an error that is text', half + 'data: {"error":"boom"}\n\n' + stop + done, 'failed'],
    ...['null', '{}', '[]', '""'].map((empty): [string, string, string] => [`an error of ${empty}`, half + `data: {"error":${empty}}\n\n` + stop + done, 'cut_off']),
    ['an error of null, then one that says something', half + 'data: {"error":null}\n\n' + error, 'failed'],
    ['an error event with an empty error', half + 'event: error\ndata: {"type":"error","error":{}}\n\n', 'cut_off'],
    ['chat, whole with an error of null in every chunk', (half + stop).replaceAll('{"choices"', '{"error":null,"choices"') + done, 'finished'],
    ['chat, whole with an error of "" in every chunk', (half + stop).replaceAll('{"choices"', '{"error":"","choices"') + done, 'finished'],
    ['Responses, whole with an error of null in its response', responses + completed.replace('"status"', '"error":null,"status"'), 'finished'],
    ['an error event with no blank line after it', half + 'event: error\ndata: upstream failed', 'cut_off'],
    ['an error event with no data', half + 'event: error\n\n', 'cut_off'],
    ['an error event cut in its data', half + 'event: error\ndata: {"type":"err', 'cut_off'],
    ['an error object with no blank line after it', half + error.trimEnd(), 'cut_off'],
    ['an error event with no blank line after a whole answer', half + stop + done + 'event: error\ndata: x', 'cut_off'],
    ['only keepalive comments', ': keepalive\n\n', 'cut_off'],
    ['keepalive comments and a retry time', ': keepalive\n\nretry: 1000\n\n', 'cut_off'],
    ['only an event id', 'id: 1\n\n', 'cut_off'],
    ['only an event name', 'event: ping\n\n', 'cut_off'],
    ['keepalive comments and the start of an event', ': keepalive\n\nda', 'cut_off'],
    ['keepalive comments and an event with no data yet', ': keepalive\n\ndata: ', 'cut_off'],
    ['the start of an event', 'd', 'cut_off'],
    ['nothing', '', 'unknown'],
    ['no SSE at all', 'not json at all', 'unknown'],
    ['a first chunk with no blank line after it', ': keepalive\n\n' + half.trimEnd(), 'cut_off'],
    ['a first and last chunk with no blank line after it', stop.trimEnd(), 'cut_off'],
    ['a first Messages event with no blank line after it', namedFrame({ type: 'message_start', message: { type: 'message', content: [] } }).trimEnd(), 'cut_off'],
    ['a first Responses event with no blank line after it', responses.trimEnd(), 'cut_off'],
    ['a first event cut in its data', half.slice(0, 30), 'cut_off'],
    ['more text after the finish reason, with no blank line after it', half + stop + half.trimEnd(), 'cut_off'],
    ['the usage after the finish reason, with no blank line after it', half + stop + usage.trimEnd(), 'stopped'],
    ['one object per line, half', chatLine({ content: 'a' }) + chatLine({ content: 'b' }), 'cut_off'],
    ['one object per line, whole', chatLine({ content: 'a' }) + chatLine({}, 'stop') + 'data: [DONE]', 'unknown'],
    ['another format with no blank line after it', 'data: {"progress":1}', 'unknown'],
    ['a whole JSON body', '{"choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]}', 'unknown'],
    ['Responses, half, a usage chunk and [DONE]', responses + usage + done, 'cut_off'],
    ['Messages, half, a usage chunk and [DONE]', messages + usage + done, 'cut_off'],
    ['Responses, half and the end of a chat stream', responses + stop + done, 'cut_off'],
    ['chat, a usage chunk first', usage + half + stop + done, 'finished'],
    ['Responses, only its first event', namedFrame({ type: 'response.created', response: { id: 'r1', status: 'in_progress' } }), 'cut_off'],
    ['Responses, tool arguments after the end', responses + completed + namedFrame({ type: 'response.function_call_arguments.delta', delta: '{"a":1}' }), 'cut_off'],
    ['a first event cut between its lines', 'data: {"choices":[\ndata: {"index":0,"delta":{"content":"half"}}', 'cut_off'],
    ['a first event cut between its lines, with a blank line', 'data: {"choices":[\ndata: {"index":0,"delta":{"content":"half"}}\n\n', 'cut_off'],
    ['a first event over several lines, whole', 'data: {"choices":[\ndata: {"index":0,"delta":{"content":"half"},"finish_reason":"stop"}\ndata: ]}\n\n', 'stopped'],
    ['one object per line, half and [DONE]', chatLine({ content: 'a' }) + done, 'cut_off'],
    ['one object per line, half, with a blank line', chatLine({ content: 'a' }) + chatLine({ content: 'b' }) + '\n', 'cut_off'],
    ['one object per line, the last one cut', chatLine({ content: 'a' }) + chatLine({}, 'stop') + 'data: {"choices":[{"ind', 'cut_off'],
    ['one object per line, whole, with a blank line', chatLine({ content: 'a' }) + chatLine({}, 'stop') + '\n', 'unknown'],
    ['one object per line, whole, in two events', chatLine({ content: 'a' }) + chatLine({ content: 'b' }) + '\n' + chatLine({ content: 'c' }) + chatLine({}, 'stop') + done, 'unknown'],
    ['one object per line, one choice of two finished', twoHalves + choiceStop(0) + '\n', 'cut_off'],
    ['one object per line, one choice of two finished, with no blank line', twoHalves + choiceStop(0), 'cut_off'],
    ['one object per line, one choice of two finished, and its end again', twoHalves + '\n' + choiceStop(0) + choiceStop(0) + '\n', 'cut_off'],
    ['one object per line, one choice of two finished, and [DONE]', twoHalves + choiceStop(0) + '\n' + done, 'unknown'],
    ['one object per line, both choices finished', twoHalves + choiceStop(0) + choiceStop(1) + '\n', 'unknown'],
    ['one object per line, both choices finished in two events', twoHalves + choiceStop(0) + '\n' + choiceStop(1) + `data: ${JSON.stringify({ choices: [] })}\n\n`, 'unknown'],
    ['one object per line, another format', 'data: {"progress":1}\ndata: {"progress":2}\n\n', 'unknown'],
    ['two objects in one event of a whole stream', half + chatLine({ content: 'a' }) + chatLine({ content: 'b' }) + '\n' + stop + done, 'cut_off'],
    ['a named event without its closing brace', 'event: response.output_text.delta\ndata: {"delta":"half"\n\n', 'cut_off'],
    ['a chunk without its closing brace in a whole stream', half + half.replace('}\n\n', '\n\n') + stop + done, 'cut_off'],
    ['broken data of another format in a whole stream', half + 'data: {progress: 1}\n\n' + stop + done, 'finished'],
    ['broken data of another format', 'data: {progress: 1}\n\n', 'unknown'],
    ['a chunk cut after the finish reason', half + stop + half.slice(0, -10), 'cut_off'],
    ['a chunk cut after [DONE]', half + stop + done + half.slice(0, -10), 'cut_off'],
    ['the usage cut after the finish reason', half + stop + usage.slice(0, -10), 'stopped'],
    ['the usage cut after [DONE]', half + stop + done + usage.slice(0, -10), 'finished'],
    ['a Responses event cut after the end', responses + completed + responses.slice(0, -10), 'cut_off'],
    ['a Messages event cut after the end', messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' }) + messages.slice(0, -10), 'cut_off'],
    ['a Messages end cut after the stop reason', messages + stopReason('end_turn') + namedFrame({ type: 'message_stop' }).slice(0, -4), 'stopped'],
    ['an event too large to read with no blank line after it', half + stop + done + oversized.trimEnd(), 'cut_off'],
    ['a content filter reason twice', half + chatFrame({}, 'content_filter') + chatFrame({}, 'content_filter') + done, 'finished'],
    ['another format whose type is message', 'data: {"type":"message","data":"hello"}\n\n', 'unknown'],
    ['Responses with an empty choices list, and [DONE]', namedFrame({ type: 'response.created', response: { id: 'r1' }, choices: [] }) + done, 'cut_off'],
    ['Responses with empty choices lists, whole', responses + namedFrame({ type: 'response.completed', response: { status: 'completed', output: [] }, choices: [] }), 'finished'],
    ['Responses and a large Messages end', responses + `event: message_stop\ndata: {"type":"message_stop"${' '.repeat(4 * 1024 * 1024)}}\n\n`, 'cut_off'],
    ['Messages and a large Messages end', messages + `event: message_stop\ndata: {"type":"message_stop"${' '.repeat(4 * 1024 * 1024)}}\n\n`, 'finished'],
    ['Messages and a large Responses end', messages + `event: response.completed\ndata: {"type":"response.completed"${' '.repeat(4 * 1024 * 1024)}}\n\n`, 'cut_off'],
    ['Responses, reasoning only and its end', namedFrame({ type: 'response.reasoning_summary_text.delta', delta: 'hm' }) + completed, 'finished'],
    ['another format', namedFrame({ type: 'image_generation.partial_image', b64_json: 'AAAA' }), 'unknown'],
    ['another format and [DONE]', namedFrame({ type: 'image_generation.partial_image', b64_json: 'AAAA' }) + done, 'unknown'],
    ['more choices than are tracked', choices(65), 'unknown'],
    ['more choices than are tracked, and [DONE]', choices(65) + done, 'unknown'],
    ['an event too large to read', half + oversized, 'unknown'],
    ['an event too large to read, then a whole answer', oversized + half + stop + done, 'unknown'],
  ]
  for (const [label, body, ending] of cases) {
    assert.equal(summarize(body).ending, ending, label)
    if (body.length < 10_000) {
      assert.equal(summarize(body, 1).ending, ending, `${label}, one byte at a time`)
      for (const lineBreak of ['\r\n', '\r']) assert.equal(summarize(body.replaceAll('\n', lineBreak)).ending, ending, `${label}, other line breaks`)
    }
  }
  assert.equal(summarize('ID3 audio', undefined, 'audio/mpeg').ending, 'unknown', 'no SSE')

  // What cannot be judged is still not held against its seller; keepalives alone are, as in a translated stream.
  for (const body of [choices(65), oversized, half + oversized]) assert.equal(classifySellerStream(summarize(body), false), 'other')
  for (const body of [': keepalive\n\n', ping]) assert.equal(classifySellerStream(summarize(body), false), 'unfinished')
  assert.equal(classifySellerStream(summarize(': keepalive\n\n'), true), 'other', 'the client left first')
})

test('a Messages client gets nothing from an event named ping, whatever its data', () => {
  const start = namedFrame({ type: 'message_start', message: { type: 'message', content: [] } }) + namedFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  const text = namedFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } })
  const stop = namedFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })
  const end = namedFrame({ type: 'message_stop' })
  const whole = start + text + stop + end
  const ping = (data: string): string => `event: ping\ndata: ${data}\n\n`
  const asPing = (frame: string): string => frame.replace(/^event: .*/, 'event: ping')
  const chat = '{"type":"ping","choices":[{"delta":{"content":"ghost"},"finish_reason":"stop"}]}'
  const cases: Array<[label: string, body: string, ending: string]> = [
    // Data with nothing of an answer in it: a heartbeat, which alone is no answer and takes none away.
    ...['{"type":"ping"}', '{}', '[]', '{"type":"other"}', '{"broken', 'still here', '[DONE]', '{"type":"other"}\ndata: {"type":"other"}'].flatMap((data): typeof cases => [
      [`only ${data}`, ping(data), 'cut_off'],
      [`only ${data}, with no blank line after it`, ping(data).trimEnd(), 'cut_off'],
      [`${data} before and in a whole answer`, ping(data) + start + ping(data) + text + stop + end + ping(data), 'finished'],
    ]),
    // Part of an answer, or its end, in an event the client skips.
    ...[chat, `${chat}\ndata: ${chat}`, '{"type":"content_block_delta","delta":{"type":"text_delta","text":"cut'].flatMap((data): typeof cases => [
      [`only ${data}`, ping(data), 'cut_off'],
      [`${data} in a whole answer`, start + ping(data) + text + stop + end, 'cut_off'],
    ]),
    ['too large to read', start + ping(`{"note":"${'x'.repeat(4 * 1024 * 1024)}"}`) + text + stop + end, 'cut_off'],
    ['its text', start + asPing(text) + stop + end, 'cut_off'],
    ['its stop reason and its end', start + text + asPing(stop) + asPing(end), 'cut_off'],
    ['all of it', [start, text, stop, end].join('').replace(/^event: .*/gm, 'event: ping'), 'cut_off'],
    ['an error', whole + ping('{"type":"error","error":{"type":"api_error","message":"boom"}}'), 'cut_off'],
  ]
  const read = (body: string, client: ServiceApiProtocol | null, step = body.length) => {
    const tracker = new SseStreamTracker('text/event-stream', client)
    const bytes = Buffer.from(body)
    for (let at = 0; at < bytes.length; at += step) tracker.feed(bytes.subarray(at, at + step))
    return tracker.finish()
  }
  for (const [label, body, ending] of cases) {
    for (const step of body.length < 10_000 ? [body.length, 1] : [body.length]) {
      const summary = read(body, 'anthropic-messages', step)
      assert.equal(summary.ending, ending, label)
      assert.equal(classifySellerStream(summary, false), ending === 'finished' ? 'other' : summary.hasError ? 'error' : 'unfinished', label)
      assert.equal(summary.hasError, label === 'an error', label)
    }
  }
  assert.equal(read(ping(chat), 'anthropic-messages').finishReason, 'unknown', 'no stop reason from it')
  // The OpenAI SDKs and a translation read an event's data whatever its name.
  for (const client of ['openai-chat-completions', null] as const) assert.equal(read(ping(chat), client).ending, 'stopped')
})

test('an unclosed trailing event after an empty stream does not mark streamState answered', () => {
  const emptyMessages = namedFrame({ type: 'message_start', message: { id: 'm1', type: 'message', content: [] } })
    + namedFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })
    + namedFrame({ type: 'message_stop' })
  const emptyResponses = namedFrame({ type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [] } })
    + namedFrame({ type: 'response.completed', response: { id: 'r1', status: 'completed', output: [] } })
  const emptyChat = `${chatFrame({ content: '' }, 'stop')}data: [DONE]\n\n`
  const unclosedCompleted = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"tail"}]}]}}'
  const unclosedRefusal = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}'
  const unclosedMaxTokens = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}'

  for (const [label, body, state] of [
    ['empty Messages + unclosed refusal delta', emptyMessages + unclosedRefusal, 'empty'],
    ['empty Messages + unclosed max_tokens delta', emptyMessages + unclosedMaxTokens, 'empty'],
    ['empty Responses + unclosed response.completed with text', emptyResponses + unclosedCompleted, 'empty'],
    // The end of another protocol ends nothing here, so the text in it is lost.
    ['empty Chat + unclosed response.completed with text', emptyChat + unclosedCompleted, 'unfinished'],
  ] as const) {
    assert.equal(summarize(body).streamState, state, label)
  }
})
