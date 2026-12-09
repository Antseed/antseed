import assert from 'node:assert/strict'
import test from 'node:test'
import { isEmptyAnswer, SseStreamTracker, summarizeStreamBody, summarizeStreamedReply } from './response-quality.js'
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
  assert.equal(chat.classifySeller(false), 'other')
  const anthropic = summarize(LONG_ANTHROPIC + namedFrame({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }) + namedFrame({ type: 'message_stop' }))
  assert.equal(anthropic.streamState, 'answered')
  assert.equal(anthropic.finishReason, 'length')
})

/** A Responses output item with `count` KiB of text. */
const bigMessage = (count: number) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'y'.repeat(count * 1024) }] })
const FUNCTION_CALL = { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' }

test('a Responses stream whose last event is itself larger than 4 MiB is read to its end', () => {
  for (const withEventLine of [true, false]) {
    const last = (event: { type: string } & Record<string, unknown>) => withEventLine ? namedFrame(event) : `data: ${JSON.stringify(event)}\n\n`
    const completed = (output: object[]) => last({ type: 'response.completed', response: { status: 'completed', output } })
    const text = summarize(LONG_RESPONSES + completed([bigMessage(5 * 1024)]))
    assert.equal(text.streamState, 'answered', `text (event line: ${withEventLine})`)
    assert.equal(text.finishReason, 'stop')
    assert.equal(text.hasError, false)
    const tool = summarize(LONG_RESPONSES + completed([bigMessage(5 * 1024), FUNCTION_CALL]))
    assert.equal(tool.streamState, 'answered')
    assert.equal(tool.finishReason, 'tool_call', `a tool call after 5 MiB of output (event line: ${withEventLine})`)
    // Cut off inside that last event: it never arrived.
    const cut = Buffer.from(LONG_RESPONSES + completed([bigMessage(5 * 1024)]))
    assert.equal(summarize(cut.subarray(0, cut.length - 3)).streamState, 'unfinished')
  }
})

test('a Responses stream ending with a response.incomplete larger than 4 MiB is an answer cut at its output cap', () => {
  // The reason comes after the 5 MiB output, as a seller may order it.
  const incomplete = namedFrame({ type: 'response.incomplete', response: { status: 'incomplete', output: [bigMessage(5 * 1024)], incomplete_details: { reason: 'max_output_tokens' } } })
  const summary = summarize(LONG_RESPONSES + incomplete)
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.isEmpty, false)
  assert.equal(summary.finishReason, 'length')
  // With no text at all it is still not judged empty: the cap may be the request's.
  const nothing = summarize(namedFrame({ type: 'response.incomplete', response: { status: 'incomplete', output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: ' '.repeat(5 * 1024 * 1024) }] }], incomplete_details: { reason: 'max_output_tokens' } } }))
  assert.equal(nothing.streamState, 'answered')
  assert.equal(nothing.isEmpty, false)
})

test('a Responses stream ending with a response.failed larger than 4 MiB reported an error', () => {
  const failed = namedFrame({ type: 'response.failed', response: { status: 'failed', output: [bigMessage(5 * 1024)], error: { code: 'server_error', message: 'boom' } } })
  const summary = summarize(LONG_RESPONSES + failed)
  assert.equal(summary.hasError, true)
  assert.equal(summary.classifySeller(false), 'error')
  assert.equal(summary.classifySeller(true), 'error')
})

test('a stream in a format this does not read counts as an answer, whatever its length', () => {
  const summary = summarize(repeatSseFrameBeyondInspectionLimit(`data: ${JSON.stringify({ unknown: LONG_TEXT })}\n\n`))
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.isEmpty, false)
  assert.equal(summary.classifySeller(false), 'other')
  assert.equal(summarize('not json at all\n\n' + repeatSseFrameBeyondInspectionLimit('data: plain text\n\n')).streamState, 'no_events')
  // A body that is not SSE is not read.
  const json = summarize(JSON.stringify({ choices: [{ message: { content: '' } }] }), undefined, JSON_TYPE)
  assert.deepEqual([json.streamState, json.isEmpty, json.hasError, json.finishReason, json.classifySeller(false)], ['answered', false, false, 'unknown', 'other'])
})

test('JSON-looking text inside a string of an oversized event is only text', () => {
  // Before and after the cut of a string longer than what is kept of it: quotes and backslashes included.
  const fake = '{"type":"response.failed","error":{"message":"x"}} {"finish_reason":"stop"} \\"type\\":\\"error\\" \\\\'
  const sneaky = fake + 'z'.repeat(70 * 1024) + fake
  const chat = summarize(chatFrame({ role: 'assistant', content: '' }) + `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: sneaky }, finish_reason: null }] })}\n\n`)
  assert.equal(chat.hasError, false)
  assert.equal(chat.streamState, 'unfinished', 'no finish reason was sent, only text that looks like one')
  assert.equal(chat.finishReason, 'unknown')
  const responses = summarize(namedFrame({ type: 'response.output_text.delta', delta: sneaky }))
  assert.equal(responses.hasError, false)
  assert.equal(responses.streamState, 'unfinished')
})

test('a string longer than what is kept of it keeps whether it had text', () => {
  const content = (text: string) => chatFrame({ role: 'assistant', content: '' }) + chatFrame({ content: text }) + chatFrame({}, 'stop')
  assert.equal(summarize(content(' '.repeat(70 * 1024))).streamState, 'empty', 'only whitespace')
  assert.equal(summarize(content(' '.repeat(70 * 1024))).isEmpty, true)
  assert.equal(summarize(content(' '.repeat(70 * 1024) + 'a')).streamState, 'answered', 'its only text after the cut')
  assert.equal(summarize(content('\n\t'.repeat(40 * 1024) + 'é')).streamState, 'answered', 'escaped whitespace, then a letter after the cut')
  assert.equal(summarize(content('\n\t'.repeat(40 * 1024))).streamState, 'empty', 'only escaped whitespace')
  assert.equal(summarize(content('a'.repeat(127) + '😀'.repeat(40 * 1024))).streamState, 'answered', 'a surrogate pair across the cut')
})

test('an event too large to read even compacted is judged on its type', () => {
  const huge = (event: object) => {
    const json = JSON.stringify(event)
    // 100,000 output items: their compacted skeleton alone is larger than what is kept.
    return json.replace('"output":[]', `"output":[${Array.from({ length: 100_000 }, () => '{"type":"message","content":[]}').join(',')}]`)
  }
  const completed = summarize(namedFrame({ type: 'response.output_item.added', item: FUNCTION_CALL })
    + `event: response.completed\ndata: ${huge({ type: 'response.completed', response: { status: 'completed', output: [] } })}\n\n`)
  assert.equal(completed.streamState, 'answered')
  assert.equal(completed.finishReason, 'tool_call', 'from the tool call seen before it')
  const incomplete = summarize(`data: ${huge({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } })}\n\n`)
  assert.equal(incomplete.streamState, 'answered')
  assert.equal(incomplete.finishReason, 'length')
  const failed = summarize(LONG_RESPONSES + `data: ${huge({ type: 'response.failed', response: { status: 'failed', output: [] } })}\n\n`)
  assert.equal(failed.hasError, true)
  // An error object at the top, with no type and no event name.
  const errorObject = summarize(LONG_CHAT + `data: ${huge({ error: { message: 'boom' }, response: { output: [] } })}\n\n`)
  assert.equal(errorObject.hasError, true)
  // An error object nested deeper, or text naming one, is not the event's error.
  assert.equal(summarize(LONG_CHAT + `data: ${huge({ note: '"error":{"message":"x"}', response: { error: { message: 'inner' }, output: [] } })}\n\n`).hasError, false)
  // Cut off before its blank line: its error still arrived.
  const cutHuge = `data: ${huge({ type: 'response.failed', response: { status: 'failed', output: [] } })}`
  assert.equal(summarize(LONG_RESPONSES + cutHuge.slice(0, -100)).hasError, true)
  assert.equal(summarize(LONG_RESPONSES + `data: ${huge({ error: { message: 'boom' }, response: { output: [] } })}`.slice(0, -100)).hasError, true)
  assert.equal(summarize(LONG_RESPONSES + `data: ${huge({ type: 'response.in_progress', response: { output: [] } })}`.slice(0, -100)).hasError, false)
  // Text that names a type inside a string never counts as the event's type.
  const named = summarize(LONG_RESPONSES + `data: ${huge({ note: '"type":"response.completed"', type: 'response.in_progress', response: { output: [] } })}\n\n`)
  assert.equal(named.streamState, 'unfinished')
})

/** `count` logprob entries of one token, each with its top alternatives: over 64 KiB compacted from about 1,000. */
const topLogprobs = (count: number) => ({
  content: Array.from({ length: count }, (_, i) => ({ token: `t${i}`, logprob: -0.5, bytes: [116, 48], top_logprobs: [{ token: 'a', logprob: -1, bytes: [97] }, { token: 'b', logprob: -2, bytes: [98] }] })),
})
/** `count` items of metadata no check reads: over 64 KiB compacted from about 2,000. */
const extraMeta = (count: number) => Array.from({ length: count }, (_, i) => ({ k: i, v: [1, 2, 3], w: { z: true } }))
const CHAT_ROLE = chatFrame({ role: 'assistant', content: '' })
const CHAT_END = chatFrame({}, 'stop') + 'data: [DONE]\n\n'
const chatChunk = (chunk: object) => `data: ${JSON.stringify(chunk)}\n\n`

test('a chat chunk too large to keep whole keeps its text: logprobs are dropped, and anything else unread counts as text', () => {
  const answered = summarize(CHAT_ROLE + chatChunk({ choices: [{ index: 0, delta: { content: 'hi' }, logprobs: topLogprobs(4000), finish_reason: null }] }) + CHAT_END)
  assert.equal(answered.streamState, 'answered')
  assert.equal(answered.isEmpty, false)
  assert.equal(answered.finishReason, 'stop')
  // With its logprobs dropped the chunk is read whole, so an empty one is still empty.
  const empty = summarize(CHAT_ROLE + chatChunk({ choices: [{ index: 0, delta: { content: '' }, logprobs: topLogprobs(4000), finish_reason: null }] }) + CHAT_END)
  assert.equal(empty.streamState, 'empty')
  assert.equal(empty.isEmpty, true)
  // Metadata no check reads, too large to keep: the chunk cannot be read, so its text is taken as there.
  const unread = CHAT_ROLE + chatChunk({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }], extra_meta: extraMeta(20_000) })
  for (const size of [undefined, 4093]) {
    const whole = summarize(unread + CHAT_END, size)
    assert.equal(whole.streamState, 'answered', `chunks of ${size}`)
    assert.equal(whole.isEmpty, false)
    assert.equal(whole.finishReason, 'stop')
    assert.equal(summarize(unread, size).streamState, 'unfinished', `cut off, chunks of ${size}`)
  }
  // Its finish reason after the metadata, or before its index, still ends its choice.
  const late = summarize(CHAT_ROLE + chatChunk({ extra_meta: extraMeta(20_000), choices: [{ delta: { content: 'hi' }, extra: extraMeta(20_000), finish_reason: 'stop', index: 0 }] }))
  assert.equal(late.streamState, 'answered')
  assert.equal(late.finishReason, 'stop')
  const two = summarize(chatChunk({ choices: [{ index: 0, delta: { role: 'assistant' } }, { index: 1, delta: { role: 'assistant' } }] })
    + chatChunk({ choices: [{ finish_reason: 'length', index: 1, delta: {} }, { delta: { content: 'hi' }, index: 0, finish_reason: null }], extra_meta: extraMeta(20_000) }))
  assert.equal(two.streamState, 'unfinished', 'choice 0 has not finished')
  assert.equal(two.finishReason, 'length')
})

test('a data-only Responses last event with its type after a huge output is still read', () => {
  const items = (item: string) => Array.from({ length: 100_000 }, () => item).join(',')
  const message = '{"type":"message","content":[]}'
  const lastEvent = (response: string, type: string) => `data: {"response":${response},"type":"${type}"}\n\n`
  const completed = summarize(LONG_RESPONSES + lastEvent(`{"status":"completed","output":[${items(message)}]}`, 'response.completed'))
  assert.equal(completed.streamState, 'answered')
  assert.equal(completed.finishReason, 'stop')
  const toolCall = summarize(LONG_RESPONSES + lastEvent(`{"status":"completed","output":[${items(message)},${JSON.stringify(FUNCTION_CALL)}]}`, 'response.completed'))
  assert.equal(toolCall.finishReason, 'tool_call', 'a tool call after the huge output')
  const incomplete = summarize(LONG_RESPONSES + lastEvent(`{"status":"incomplete","output":[${items(message)}],"incomplete_details":{"reason":"max_output_tokens"}}`, 'response.incomplete'))
  assert.equal(incomplete.streamState, 'answered')
  assert.equal(incomplete.finishReason, 'length')
  const failed = summarize(LONG_RESPONSES + lastEvent(`{"status":"failed","output":[${items(message)}]}`, 'response.failed'))
  assert.equal(failed.hasError, true)
  // A `type` nested deeper than the top is not the event's.
  const nested = summarize(LONG_RESPONSES + `data: {"response":{"output":[${items(message)}],"type":"response.completed"}}\n\n`)
  assert.equal(nested.streamState, 'unfinished')
})

test('an oversized Anthropic event is judged on its stop reason and type', () => {
  const pad = (event: object) => JSON.stringify({ ...event, extra: extraMeta(20_000) })
  const delta = summarize(LONG_ANTHROPIC + `data: ${pad({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } })}\n\n`)
  assert.equal(delta.streamState, 'answered')
  assert.equal(delta.finishReason, 'length')
  const stop = summarize(namedFrame({ type: 'message_start', message: { type: 'message', content: [] } }) + `data: ${pad({ type: 'message_stop' })}\n\n`)
  assert.equal(stop.streamState, 'empty', 'ended with no content block')
  const block = summarize(namedFrame({ type: 'message_start', message: { type: 'message', content: [] } })
    + `data: ${pad({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } })}\n\n` + namedFrame({ type: 'message_stop' }))
  assert.equal(block.streamState, 'answered', 'an unread content block counts as text')
})

test('an oversized Responses opener is still recognised: with no last event after it, the stream is unfinished', () => {
  const created = summarize(namedFrame({ type: 'response.created', response: { status: 'in_progress', output: [], tools: extraMeta(20_000) } }))
  assert.equal(created.streamState, 'unfinished')
  // An `output` array anywhere else is not a Responses event.
  assert.equal(summarize(`data: ${JSON.stringify({ output: [], extra: extraMeta(20_000) })}\n\n`).streamState, 'answered')
})

test('an oversized last event that is not one whole JSON object does not end the stream', () => {
  const deltas = namedFrame({ type: 'response.output_text.delta', delta: 'par' }) + namedFrame({ type: 'response.output_text.delta', delta: 'tial' })
  const completed = JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: extraMeta(20_000) } })
  assert.equal(summarize(deltas + `data: ${completed}\n\n`).streamState, 'answered', 'whole')
  for (const [label, data] of [
    ['missing its closing brace', completed.slice(0, -1)],
    ['missing its closing brackets', completed.slice(0, -3)],
    ['with trailing garbage', `${completed}x`],
    ['with a second object after it', `${completed}{}`],
    ['with a bracket that does not match', `${completed.slice(0, -2)}]}`],
  ] as const) {
    for (const name of ['', 'event: response.completed\n']) {
      const summary = summarize(deltas + `${name}data: ${data}\n\n`)
      assert.equal(summary.streamState, 'unfinished', `${label} ${name ? 'named' : 'data only'}`)
      assert.equal(summary.finishReason, 'unknown', label)
    }
  }
  // An error is still seen in a payload that is not whole JSON.
  const failed = JSON.stringify({ type: 'response.failed', response: { status: 'failed', output: extraMeta(20_000) } })
  assert.equal(summarize(deltas + `data: ${failed}x\n\n`).hasError, true)
  // Whitespace between two scalars in a compactable or overflowed last event stays malformed.
  const compactableBad = `{"type":"response.completed","sequence_number":1 2,"response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"${'x'.repeat(80 * 1024)}"}]}]}}`
  assert.equal(summarize(deltas + `data: ${compactableBad}\n\n`).streamState, 'unfinished', 'compactable invalid scalar')
  const overflowBad = `{"type":"response.completed","sequence_number":1 2,"response":{"status":"completed","output":${JSON.stringify(extraMeta(20_000))}}}`
  assert.equal(summarize(deltas + `data: ${overflowBad}\n\n`).streamState, 'unfinished', 'overflowed invalid scalar')
})

test('an event whose data leaves out its type is read by its event name', () => {
  const summary = summarize(LONG_RESPONSES + 'event: response.completed\ndata: {"response":{"status":"completed","output":[]}}\n\n')
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.finishReason, 'stop')
  assert.equal(summary.classifySeller(false), 'other')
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
      assert.equal(summary.classifySeller(false), 'error', label)
    }
  }
  // Two texts on lines of one event are no error.
  assert.equal(summarize(text + text + '\n').hasError, false)
  // Longer than 4 MiB with no blank line anywhere: one event too large to keep, read line by line.
  const long = repeatSseFrameBeyondInspectionLimit(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(1000) }, finish_reason: null }] })}\n`)
  assert.equal(summarize(long + error + '\n').hasError, true)
  assert.equal(summarize(long + error).hasError, true)
  assert.equal(summarize(long + '\n').hasError, false)
  // A first line longer than is kept whole, compacted to less: the lines after it are not part of it.
  const longLine = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(100 * 1024) }, finish_reason: null }] })}\n`
  assert.equal(summarize(longLine + error + '\n').hasError, true)
  assert.equal(summarize(longLine + text + '\n').hasError, false)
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

test('a line-delimited stream has an error seen on a line longer than is kept', () => {
  const text = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n`
  const long = 'e'.repeat(80 * 1024)
  const errorObject = JSON.stringify({ error: { message: long } })
  for (const [label, line] of [
    ['an error object', errorObject],
    ['a Responses failure, its type after its output', `{"response":{"output":[${JSON.stringify(bigMessage(80))}]},"type":"response.failed"}`],
  ] as const) {
    for (const [ending, end] of [['ended', '\n\n'], ['at the end of the stream', '']] as const) {
      for (const size of [undefined, 4096]) {
        const summary = summarize(text + `data: ${line}` + end, size)
        assert.equal(summary.hasError, true, `${label}, ${ending}, chunks of ${size}`)
        assert.equal(summary.classifySeller(false), 'error', label)
      }
    }
  }
  // A long line with no error in it, or an error line that is not one whole object, is no error.
  const longText = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: long }, finish_reason: null }] })}\n`
  assert.equal(summarize(text + longText + '\n').hasError, false)
  assert.equal(summarize(text + `data: ${errorObject}x\n\n`).hasError, false)
  // Lines that join into one object are read as one, a long error-looking line inside it included.
  const pretty = 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"items":[\n'
    + `data: ${errorObject}\n`
    + 'data: ]}\n\n'
  const summary = summarize(pretty)
  assert.equal(summary.hasError, false)
  assert.equal(summary.streamState, 'answered')
})

test('an oversized Responses event with no output item does not count as an answer', () => {
  const tools = extraMeta(20_000)
  const opener = namedFrame({ type: 'response.created', response: { status: 'in_progress', output: [], tools } })
  const completed = namedFrame({ type: 'response.completed', response: { status: 'completed', output: [] } })
  const empty = summarize(opener + completed)
  assert.equal(empty.streamState, 'empty')
  assert.equal(empty.isEmpty, true)
  assert.equal(summarize(opener + namedFrame({ type: 'response.output_text.delta', delta: 'hi' }) + completed).streamState, 'answered')
  // Nor an oversized last event with none.
  const small = namedFrame({ type: 'response.created', response: { status: 'in_progress', output: [] } })
  assert.equal(summarize(small + namedFrame({ type: 'response.completed', response: { status: 'completed', output: [], tools } })).streamState, 'empty')
  // An item in it was not all read, so it counts as an answer.
  const withItem = namedFrame({ type: 'response.created', response: { status: 'in_progress', output: [{ type: 'message', content: [] }], tools } })
  assert.equal(summarize(withItem + completed).streamState, 'answered')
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
    assert.equal(summary.classifySeller(false), 'error')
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
  assert.equal(cut.classifySeller(false), 'unfinished')
  assert.equal(cut.classifySeller(true), 'empty')
  assert.equal(summarize(chatFrame({ content: 'hi' })).classifySeller(true), 'other')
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
    assert.equal(none.classifySeller(false), 'empty')
    assert.equal(none.finishReason, 'stop')
    const some = summarize(answered, size)
    assert.equal(some.isEmpty, false, `answered, chunks of ${size}`)
    assert.equal(some.classifySeller(false), 'other')
    assert.equal(some.finishReason, 'stop')
    // Its lines are no complete event: they never make the stream a whole answer.
    assert.equal(none.streamState, 'no_events')
    assert.equal(some.streamState, 'no_events')
  }
  assert.equal(isEmptyAnswer(SSE_TYPE, Buffer.from(empty)), true)
  assert.equal(isEmptyAnswer(SSE_TYPE, Buffer.from(answered)), false)
  // A line too long to keep is not read: it counts as text.
  const long = chatLine({ role: 'assistant', content: '' }) + chatLine({ content: 'x'.repeat(100 * 1024) }) + chatLine({}, 'stop') + '\n'
  assert.equal(summarize(long).isEmpty, false)
  assert.equal(summarize(chatLine({ content: 'x'.repeat(100 * 1024) }) + chatLine({ content: '' }) + chatLine({}, 'stop') + '\n').isEmpty, false, 'a long first line')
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
  // Too long to keep whole, and one whole object: not read, so it counts as text.
  assert.equal(summarize(role + chatLine({ content: 'x'.repeat(100 * 1024) }, 'stop')).isEmpty, false)
})

test('an oversized last event that is not valid JSON does not end the stream', () => {
  const deltas = namedFrame({ type: 'response.output_text.delta', delta: 'par' }) + namedFrame({ type: 'response.output_text.delta', delta: 'tial' })
  // Too large to parse even compacted, and small enough to parse once compacted.
  const overflowed = JSON.stringify({ type: 'response.completed', note: 'n', response: { status: 'completed', output: extraMeta(20_000) } })
  const compactable = JSON.stringify({ type: 'response.completed', note: 'n', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'x'.repeat(80 * 1024) }] }] } })
  const broken: Array<[string, (data: string) => string]> = [
    ['no comma between two members', (data) => data.replace('"response.completed",', '"response.completed" ')],
    ['a trailing comma in an object', (data) => `${data.slice(0, -1)},}`],
    ['a trailing comma in an array', (data) => data.replace(']}}', ',]}}')],
    ['a comma with nothing before it', (data) => data.replace('{"type"', '{,"type"')],
    ['no colon after a key', (data) => data.replace('"status":', '"status" ')],
    ['two colons after a key', (data) => data.replace('"status":', '"status"::')],
    ['a key that is not a string', (data) => data.replace('"status":', 'status:')],
    ['a key with no value', (data) => data.replace('"note":"n"', '"note":')],
    ['a value with no key', (data) => data.replace('"note":"n"', '"n"')],
    ['a literal that is not JSON', (data) => data.replace('"note":"n"', '"note":tru')],
    ['a number that is not JSON', (data) => data.replace('"note":"n"', '"note":01')],
    ['a number longer than is kept that is not JSON', (data) => data.replace('"note":"n"', `"note":${'1'.repeat(40)}x`)],
    ['a long number with two points', (data) => data.replace('"note":"n"', `"note":0.${'1'.repeat(40)}.5`)],
    ['a long number of number characters in no order', (data) => data.replace('"note":"n"', `"note":${'1'.repeat(40)}-+e.`)],
    ['a number with no digit after its exponent', (data) => data.replace('"note":"n"', '"note":1e')],
    ['a literal with more after it', (data) => data.replace('"note":"n"', '"note":nullx')],
    ['an escape that is not JSON', (data) => data.replace('"note":"n"', '"note":"\\x"')],
    ['a unicode escape that is not JSON', (data) => data.replace('"note":"n"', '"note":"\\u12g4"')],
    ['a control character in a string', (data) => data.replace('"note":"n"', '"note":"a\tb"')],
  ]
  for (const [form, whole] of [['too large to parse', overflowed], ['parsed once compacted', compactable]] as const) {
    assert.equal(summarize(deltas + `data: ${whole}\n\n`).streamState, 'answered', `${form}: whole`)
    for (const [label, breakIt] of broken) {
      const data = breakIt(whole)
      assert.notEqual(data, whole, label)
      assert.throws(() => JSON.parse(data), SyntaxError, label)
      for (const name of ['', 'event: response.completed\n']) {
        const summary = summarize(deltas + `${name}data: ${data}\n\n`)
        assert.equal(summary.streamState, 'unfinished', `${form}: ${label} ${name ? 'named' : 'data only'}`)
        assert.equal(summary.finishReason, 'unknown', `${form}: ${label}`)
      }
    }
  }
  // Items of the output with no comma between them, deeper than the fields are read from; and what is not JSON however deep it nests.
  const deeply = (inner: string) => overflowed.replace('"note":"n"', `"note":${'['.repeat(1000)}${inner}${']'.repeat(1000)}`)
  for (const data of [overflowed.replace('},{', '} {'), deeply('1 2'), deeply('"x":1'), deeply('}')]) {
    assert.throws(() => JSON.parse(data), SyntaxError)
    assert.equal(summarize(deltas + `data: ${data}\n\n`).streamState, 'unfinished')
  }
})

test('an oversized last event in any valid JSON spelling ends the stream', () => {
  const deltas = namedFrame({ type: 'response.output_text.delta', delta: 'hi' })
  const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`
  const spellings: Array<[string, object]> = [
    ['numbers and literals', { n: [0, -1, 1.5, -0.25, 1e10, 2.5E-3, 1e+2, true, false, null] }],
    ['escapes', { s: 'a"b\\c/d\b\f\n\r\té😀' }],
    ['empty containers', { o: {}, a: [], n: [{}, [], [[]], { a: {} }] }],
  ]
  for (const [label, extra] of spellings) {
    const data = JSON.stringify({ type: 'response.completed', extra, response: { status: 'completed', output: extraMeta(20_000) } })
    assert.equal(summarize(deltas + `data: ${data}\n\n`).streamState, 'answered', label)
    // The same, with spaces and tabs between its tokens.
    const spaced = JSON.stringify(JSON.parse(data), null, '\t').replace(/\n/g, ' ')
    assert.equal(summarize(deltas + `data: ${spaced}\n\n`).streamState, 'answered', `${label}, spaced`)
  }
  // However deep it nests, and whatever the length of a number.
  const deep = `{"type":"response.completed","deep":${nested(1000)},"long":-0.${'1'.repeat(60)}e+${'2'.repeat(40)},"response":{"status":"completed","output":${JSON.stringify(extraMeta(20_000))}}}`
  assert.equal(summarize(deltas + `data: ${deep}\n\n`).streamState, 'answered')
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
  const long = chatFrame({ role: 'assistant' }) + repeatSseFrameBeyondInspectionLimit(chatFrame({ audio: { data: 'A'.repeat(48_000) } })) + CHAT_END
  const summary = summarize(long)
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.classifySeller(false), 'other')
})

test('an event name stands in for a type only when it names a stream event', () => {
  // `message` is the name an SSE event has by default: it does not make its data an Anthropic message.
  const named = summarize('event: message\ndata: {"id":"x","content":[],"stop_reason":"end_turn"}\n\n')
  assert.equal(named.streamState, 'answered')
  assert.equal(named.classifySeller(false), 'other')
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
    assert.equal(stream.classifySeller(false), 'other', type)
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
    return summarizeStreamedReply(contentType, tracked, () => bytes)
  }
  for (const contentType of [undefined, '', JSON_TYPE]) {
    const empty = read(contentType, body(''))
    assert.equal(empty.isEmpty, true, `empty, sent as ${contentType}`)
    assert.equal(empty.classifySeller(false), 'empty')
    assert.equal(empty.finishReason, 'stop')
    const answered = read(contentType, body('a whole answer'))
    assert.equal(answered.isEmpty, false, `answered, sent as ${contentType}`)
    assert.equal(answered.classifySeller(false), 'other')
    assert.equal(answered.finishReason, 'stop')
  }
  // A stream is judged as one, whatever it was sent as: its body is not read again.
  const stream = sse({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'length' }] }, '[DONE]')
  for (const contentType of [undefined, SSE_TYPE]) {
    const tracked = summarize(stream, undefined, SSE_TYPE)
    assert.equal(summarizeStreamedReply(contentType, tracked, () => assert.fail('read again')), tracked, `sent as ${contentType}`)
  }
  // No SSE event and no JSON either: an answer in a format this does not read.
  const other = read(undefined, Buffer.from('plain text'))
  assert.equal(other.classifySeller(false), 'other')
  assert.equal(other.finishReason, 'unknown')
  // A line-delimited stream sent with no content type keeps what its lines said.
  const lines = read(undefined, Buffer.from(chatLine({ role: 'assistant', content: '' }) + chatLine({}, 'stop') + '\n'))
  assert.equal(lines.isEmpty, true)
  assert.equal(lines.finishReason, 'stop')
})

test('an oversized string with raw whitespace control characters is scanned in linear time', () => {
  const deltas = namedFrame({ type: 'response.output_text.delta', delta: 'hi' })
  for (const control of ['\t', '\v', '\f']) {
    const body = deltas + `data: {"type":"response.completed","pad":"${' '.repeat(200)}${(` ${control}`).repeat(100_000)}","response":{"status":"completed","output":[]}}\n\n`
    const startedAt = performance.now()
    const summary = summarize(body)
    const elapsedMs = performance.now() - startedAt
    assert.equal(summary.streamState, 'unfinished', `control 0x${control.charCodeAt(0).toString(16)}`)
    assert.ok(elapsedMs < 1_000, `expected linear scan (<1000 ms), took ${elapsedMs.toFixed(1)} ms`)
  }
})

test('an oversized event decodes Unicode-escaped keys and terminal types before capping their length', () => {
  const escapeAll = (text: string) => [...text].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
  const deltas = namedFrame({ type: 'response.output_text.delta', delta: 'hi' })
  const output = JSON.stringify(extraMeta(20_000))
  const completed = `{"${escapeAll('type')}":"${escapeAll('response.completed')}","response":{"status":"completed","output":${output}}}`
  const summary = summarize(deltas + `data: ${completed}\n\n`)
  assert.equal(summary.streamState, 'answered')
  assert.equal(summary.finishReason, 'stop')
  const failed = `{"${escapeAll('type')}":"${escapeAll('response.failed')}","response":{"status":"failed","output":${output}}}`
  assert.equal(summarize(deltas + `data: ${failed}\n\n`).hasError, true)
})

test('an oversized event deeper than the nesting cap does not end the stream', () => {
  const deltas = namedFrame({ type: 'response.output_text.delta', delta: 'hi' })
  const depth = 5_000
  const deep = `{"type":"response.completed","deep":${'['.repeat(depth)}${']'.repeat(depth)},"response":{"status":"completed","output":${JSON.stringify(extraMeta(20_000))}}}`
  const summary = summarize(deltas + `data: ${deep}\n\n`, 4096)
  assert.equal(summary.streamState, 'unfinished')
  assert.equal(summary.finishReason, 'unknown')
})

test('an oversized non-object or malformed key does not fake an end signal or error', () => {
  const deltas = namedFrame({ type: 'response.output_text.delta', delta: 'hi' })
  const paddedDone = deltas + `data: ${' '.repeat(70 * 1024)}[ D O N E ]\n\n`
  assert.equal(summarize(paddedDone).streamState, 'unfinished')
  const brokenKey = deltas + `data: {"er\u0001ror":{"message":"boom"},"pad":"${'x'.repeat(70 * 1024)}"}\n\n`
  assert.equal(summarize(brokenKey).hasError, false)
})
