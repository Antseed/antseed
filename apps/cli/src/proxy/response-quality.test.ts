import assert from 'node:assert/strict'
import test from 'node:test'
import { classifySellerStream, isEmptyAnswer, SseStreamTracker, summarizeStreamBody, summarizeStreamedReply } from './response-quality.js'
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
  assert.equal(streamAnswerState(SSE_TYPE, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20)), 'no_events', 'a body longer than 4 MiB is read too: this one has no event')
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ content: '' }, 'length'))), 'answered')
})

test('a chat stream with several choices ends only when each of them has its finish reason', () => {
  const choice = (index: number, delta: object, finish: string | null = null) => ({ choices: [{ index, delta, finish_reason: finish }] })
  const bothWrote = [choice(0, { content: 'one' }), choice(1, { content: 'two' })]
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'stop'))), 'unfinished', 'the second choice was cut off')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'length'))), 'unfinished', 'one choice at the output cap does not end the other')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'stop'), choice(1, {}, 'length'))), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, sse(...bothWrote, choice(0, {}, 'stop'), '[DONE]')), 'answered', '[DONE] ends every choice')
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
  // Padded or unpadded [DONE] in a multi-line batch after an earlier complete event still closes the stream.
  assert.equal(summarize(body + chatLine({ content: '!' }) + `data: ${' '.repeat(5 * 1024 * 1024)}[DONE]\n\n`).streamState, 'answered')
  assert.equal(summarize(body + chatLine({ content: '!' }, 'stop') + 'data: [DONE]\n\n').streamState, 'answered')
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

test('a Responses stream that accepted a background job is an accepted job, until an end, an error or another response', () => {
  const job = (type: string, response: object) => namedFrame({ type, response: { id: 'resp_job', object: 'response', ...response } })
  for (const body of [
    job('response.queued', { status: 'queued' }),
    job('response.created', { status: 'in_progress', background: true }),
    job('response.in_progress', { status: 'in_progress', background: true }),
    job('response.created', { status: 'queued', background: true }) + namedFrame({ type: 'response.in_progress', response: { status: 'in_progress' } }),
    `${job('response.queued', { status: 'queued' })}data: [DONE]\n\n`,
  ]) {
    const summary = summarize(body)
    assert.equal(summary.acceptedJob, true, body)
    assert.equal(summary.isEmpty, false)
    assert.equal(summary.hasError, false)
  }
  for (const body of [
    job('response.created', { status: 'in_progress' }),
    namedFrame({ type: 'response.queued', response: { status: 'queued' } }),
    job('response.queued', { status: 'queued' }) + namedFrame({ type: 'response.created', response: { id: 'resp_other', status: 'in_progress' } }),
    job('response.queued', { status: 'queued' }) + 'data: {"error":"boom"}\n\n',
    job('response.queued', { status: 'queued' }) + job('response.cancelled', { status: 'cancelled' }),
    job('response.queued', { status: 'queued' }) + job('response.failed', { status: 'failed', error: { message: 'boom' } }),
    // A terminal event with no data still ends the job.
    `${job('response.queued', { status: 'queued' })}event: response.completed\ndata:\n\n`,
  ]) {
    assert.equal(summarize(body).acceptedJob, undefined, body)
  }
  // An error written as plain text fails the stream, whatever text came before it.
  const textError = summarize(job('response.queued', { status: 'queued' })
    + namedFrame({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'hi' })
    + 'data: {"error":"boom"}\n\ndata: [DONE]\n\n')
  assert.equal(textError.hasError, true)
  assert.equal(textError.acceptedJob, undefined)
  // A completed event over 4 MiB ends the job too: what it answered is no pending job.
  const completed = namedFrame({ type: 'response.completed', response: { status: 'completed', output: [bigMessage(5 * 1024)] } })
  const large = summarize(job('response.queued', { status: 'queued' }) + completed)
  assert.equal(large.acceptedJob, undefined)
  assert.equal(large.streamState, 'answered')
  assert.equal(classifySellerStream(large, false), 'other')
  // So does a cancelled event over 4 MiB.
  const cancelled = namedFrame({ type: 'response.cancelled', response: { status: 'cancelled', output: [bigMessage(5 * 1024)] } })
  assert.equal(summarize(job('response.queued', { status: 'queued' }) + cancelled).acceptedJob, undefined)
})

test('a whole last event with no blank line after it accepts or ends a job, without ending the stream', () => {
  const job = (type: string, response: object) => namedFrame({ type, response: { id: 'resp_job', object: 'response', ...response } })
  // Only the event's `event:` line names its type.
  const unnamed = (type: string, response: object) => `event: ${type}\ndata: ${JSON.stringify({ response: { id: 'resp_job', ...response } })}\n\n`
  const queued = job('response.queued', { status: 'queued', output: [] })
  const cuts = (event: string) => [event.slice(0, -2), event.slice(0, -1)]
  for (const event of [
    queued,
    job('response.in_progress', { status: 'in_progress', background: true, output: [] }),
    unnamed('response.queued', { status: 'queued' }),
  ]) {
    for (const body of cuts(event)) {
      for (const size of [undefined, 1]) {
        const summary = summarize(body, size)
        assert.equal(summary.acceptedJob, true, body)
        assert.equal(summary.isEmpty, false)
        assert.equal(summary.hasError, false)
        assert.equal(summary.streamState, 'no_events')
      }
    }
  }
  for (const event of [
    job('response.in_progress', { status: 'in_progress', output: [] }),
    namedFrame({ type: 'response.queued', response: { status: 'queued', output: [] } }),
  ]) {
    for (const body of cuts(event)) assert.equal(summarize(body).acceptedJob, undefined, body)
  }
  // An acknowledgment cut inside its JSON accepts nothing.
  assert.equal(summarize(queued.slice(0, -6)).acceptedJob, undefined)
  for (const ending of [
    job('response.completed', { status: 'completed', output: [] }),
    job('response.incomplete', { status: 'incomplete', output: [] }),
    job('response.failed', { status: 'failed', error: { message: 'boom' } }),
    job('response.cancelled', { status: 'cancelled' }),
    unnamed('response.completed', { status: 'completed', output: [] }),
    namedFrame({ type: 'response.created', response: { id: 'resp_other', status: 'in_progress' } }),
    // A terminal event too large to read ends the job too.
    namedFrame({ type: 'response.completed', response: { status: 'completed', output: [bigMessage(5 * 1024)] } }),
  ]) {
    for (const tail of cuts(ending)) {
      for (const size of tail.length > 4096 ? [undefined] : [undefined, 1]) {
        const summary = summarize(queued + tail, size)
        assert.equal(summary.acceptedJob, undefined, tail.slice(0, 80))
        assert.equal(summary.streamState, 'unfinished')
      }
    }
  }
})

test('a Responses snapshot that reports an error in its response ends the job an earlier event accepted', () => {
  const job = (type: string, response: object) => namedFrame({ type, response: { id: 'resp_job', object: 'response', ...response } })
  const queued = job('response.queued', { status: 'queued', output: [] })
  const failed = job('response.in_progress', { status: 'in_progress', error: { message: 'boom' } })
  for (const body of [queued + failed, queued + failed.slice(0, -2), queued + failed.slice(0, -1)]) {
    const summary = summarize(body)
    assert.equal(summary.acceptedJob, undefined, body)
    assert.equal(summary.hasError, true)
  }
  // A snapshot whose error is null reports none.
  assert.equal(summarize(queued + job('response.in_progress', { status: 'in_progress', error: null })).acceptedJob, true)
})

test('broken data of a whole Responses event ends the job an earlier event accepted, but a keepalive or a cut event does not', () => {
  const queued = namedFrame({ type: 'response.queued', response: { id: 'resp_job', object: 'response', status: 'queued', output: [] } })
  for (const broken of ['event: response.output_text.delta\ndata: broken\n\n', 'data: broken\n\n', 'event: message\ndata: broken\n\n']) {
    assert.equal(summarize(queued + broken).acceptedJob, undefined, broken)
  }
  for (const tail of ['event: ping\ndata: keepalive\n\n', 'data:\n\n', 'event: response.in_progress\ndata: {"type":']) {
    assert.equal(summarize(queued + tail).acceptedJob, true, tail)
  }
})

test('a whole JSON body of a pending Response is an accepted job only with an ID', () => {
  const reply = (body: object) => summarizeStreamedReply('application/json', summarize('', undefined, 'application/json'), {
    byteLength: JSON.stringify(body).length, read: () => Buffer.from(JSON.stringify(body)),
  })
  for (const status of ['queued', 'in_progress']) {
    assert.equal(reply({ id: 'resp_job', object: 'response', status, output: [] }).acceptedJob, true)
    assert.equal(reply({ id: ' ', object: 'response', status, output: [] }).acceptedJob, undefined)
  }
  // A response in progress in the foreground, or one that carries an error, is no job.
  assert.notEqual(reply({ id: 'resp_job', object: 'response', status: 'in_progress', background: false, output: [] }).acceptedJob, true)
  assert.notEqual(reply({ id: 'resp_job', object: 'response', status: 'queued', error: { message: 'boom' }, output: [] }).acceptedJob, true)
})

test('standalone SSE data lines in one block track Responses job transitions without being fooled by multiline JSON', () => {
  const dataLine = (payload: object) => `data: ${JSON.stringify(payload)}\n`
  const queued = (extra: object = {}) => dataLine({ type: 'response.queued', response: { id: 'resp_job', object: 'response', status: 'queued', ...extra } })
  const sparseInProgress = dataLine({ type: 'response.in_progress', response: { status: 'in_progress' } })
  const created = dataLine({ type: 'response.created', response: { id: 'resp_job', status: 'in_progress' } })
  const queuedNoId = dataLine({ type: 'response.queued', response: { status: 'queued' } })

  for (const block of [
    queued({ output: [] }) + sparseInProgress,
    queued() + sparseInProgress,
    created + queuedNoId,
    `${queued()}data: [DONE]\n`,
    queued({ output: [] }) + dataLine({ type: 'response.created', response: { id: 'resp_other', status: 'in_progress', background: true } }),
  ]) {
    for (const tail of ['\n', '']) {
      for (const size of [undefined, 1]) {
        const summary = summarize(block + tail, size)
        assert.equal(summary.acceptedJob, true, `${block}${tail}`)
        assert.equal(summary.isEmpty, false, `${block}${tail}`)
        assert.equal(summary.hasError, false, `${block}${tail}`)
      }
    }
  }

  for (const [label, tailLine, expectError, expectEmpty, expectCancelled] of [
    ['completed', dataLine({ type: 'response.completed', response: { id: 'resp_job', status: 'completed', output: [] } }), false, true, undefined],
    ['incomplete', dataLine({ type: 'response.incomplete', response: { id: 'resp_job', status: 'incomplete', output: [] } }), false, true, undefined],
    ['failed', dataLine({ type: 'response.failed', response: { id: 'resp_job', status: 'failed', error: { message: 'boom' } } }), true, true, undefined],
    ['cancelled', dataLine({ type: 'response.cancelled', response: { id: 'resp_job', status: 'cancelled' } }), false, false, true],
    ['foreground replacement', dataLine({ type: 'response.created', response: { id: 'resp_other', status: 'in_progress' } }), false, true, undefined],
    ['nested response error', dataLine({ type: 'response.in_progress', response: { id: 'resp_job', status: 'in_progress', error: { message: 'boom' } } }), true, true, undefined],
  ] as const) {
    for (const tail of ['\n', '']) {
      const summary = summarize(queued({ output: [] }) + tailLine + tail)
      assert.equal(summary.acceptedJob, undefined, label)
      assert.equal(summary.hasError, expectError, label)
      assert.equal(summary.isEmpty, expectEmpty, label)
      assert.equal(summary.cancelled, expectCancelled, label)
    }
  }

  // Complete response.cancelled is terminal on the live path too, and never judged empty or unfinished.
  const liveCancelled = summarize(
    namedFrame({ type: 'response.queued', response: { id: 'resp_job', status: 'queued' } })
    + namedFrame({ type: 'response.cancelled', response: { id: 'resp_job', status: 'cancelled' } }),
  )
  assert.equal(liveCancelled.cancelled, true)
  assert.equal(liveCancelled.acceptedJob, undefined)
  assert.equal(liveCancelled.isEmpty, false)
  assert.equal(liveCancelled.hasError, false)
  assert.equal(liveCancelled.streamState, 'answered')
  assert.equal(classifySellerStream(liveCancelled, false), 'other')

  // Sparse response.created followed by a truncated response.cancelled (no blank line) stays unfinished on the live path.
  const truncatedCancelled = summarize(
    namedFrame({ type: 'response.created', response: { id: 'resp_job', status: 'in_progress' } })
    + namedFrame({ type: 'response.cancelled', response: { id: 'resp_job', status: 'cancelled' } }).slice(0, -2),
  )
  assert.equal(truncatedCancelled.cancelled, true)
  assert.equal(truncatedCancelled.streamState, 'unfinished')
  assert.equal(classifySellerStream(truncatedCancelled, false), 'unfinished')

  // A cancelled whole JSON Response is not an empty completion either.
  const cancelledJson = JSON.stringify({ id: 'resp_job', object: 'response', status: 'cancelled', output: [] })
  const cancelledReply = summarizeStreamedReply('application/json', summarize('', undefined, 'application/json'), {
    byteLength: cancelledJson.length, read: () => Buffer.from(cancelledJson),
  })
  assert.equal(cancelledReply.cancelled, true)
  assert.equal(cancelledReply.isEmpty, false)

  // A failed whole JSON Response reports hasError and is never classified as an empty completion to replay.
  for (const failedBody of [
    { id: 'resp_job', object: 'response', status: 'failed', error: { code: 'server_error', message: 'boom' }, output: [] },
    { id: 'resp_job', object: 'response', status: 'failed', error: null, output: [] },
    { id: 'resp_job', object: 'response', status: 'completed', error: { message: 'boom' }, output: [] },
  ]) {
    const raw = JSON.stringify(failedBody)
    const failedReply = summarizeStreamedReply('application/json', summarize('', undefined, 'application/json'), {
      byteLength: raw.length, read: () => Buffer.from(raw),
    })
    assert.equal(failedReply.hasError, true, raw)
    assert.equal(failedReply.isEmpty, false, raw)
  }
  const emptyCompleted = JSON.stringify({ id: 'resp_job', object: 'response', status: 'completed', error: null, output: [] })
  const emptyCompletedReply = summarizeStreamedReply('application/json', summarize('', undefined, 'application/json'), {
    byteLength: emptyCompleted.length, read: () => Buffer.from(emptyCompleted),
  })
  assert.equal(emptyCompletedReply.hasError, false)
  assert.equal(emptyCompletedReply.isEmpty, true)

  // Valid multiline JSON containing a nested job-shaped object does not trigger standalone job tracking.
  const nestedJob = `data: {\ndata: "nested":\n${queued()}data: }\n\n`
  assert.equal(summarize(nestedJob).acceptedJob, undefined)
  const nestedTerminal = `${queued()}\ndata: {\ndata: "nested":\n${dataLine({ type: 'response.completed', response: { id: 'resp_job', status: 'completed', output: [] } })}data: }\n\n`
  assert.equal(summarize(nestedTerminal).acceptedJob, true)

  // Broken pretty-printed fragments never turn nested objects into standalone job transitions,
  // while a standalone nested response.error after a fragment still marks the stream as errored.
  const brokenNestedJob = `data: {\ndata: "nested":\n${queued()}data: "cut\n\n`
  assert.equal(summarize(brokenNestedJob).acceptedJob, undefined)
  const queuedThenFragment = `${queued()}data: {\n${dataLine({ type: 'response.completed', response: { id: 'resp_job', status: 'completed', output: [] } })}data: }\n\n`
  assert.equal(summarize(queuedThenFragment).acceptedJob, true)
  const fragmentThenNestedError = `${queued()}data: broken\n${dataLine({ type: 'response.in_progress', response: { id: 'resp_job', status: 'in_progress', error: { message: 'boom' } } })}\n`
  const erroredAfterFragment = summarize(fragmentThenNestedError)
  assert.equal(erroredAfterFragment.hasError, true)
  assert.equal(erroredAfterFragment.acceptedJob, undefined)
})
