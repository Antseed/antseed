import assert from 'node:assert/strict'
import test from 'node:test'
import { hasStreamError, isEmptyAnswer, streamAnswerState } from './response-quality.js'

const json = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value))
const sse = (...events: unknown[]): Uint8Array => Buffer.from(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''))
const JSON_TYPE = 'application/json'
const SSE_TYPE = 'text/event-stream'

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
  // A Messages stream is recognised by its events: one that opens and ends its message with no content block in
  // between had nothing in it, as the same message sent as one JSON body has nothing.
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start' }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } })), true, 'a Messages stream with no content block is empty')
  // One its output cap cut is not judged, and a refusal is an answer.
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start' }, { type: 'message_delta', delta: { stop_reason: 'max_tokens' } })), false)
  assert.equal(isEmptyAnswer(SSE_TYPE, sse({ type: 'message_start' }, { type: 'message_delta', delta: { stop_reason: 'refusal' } })), false)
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
  const long = chunk.repeat(Math.ceil((5 * 1024 * 1024) / chunk.length))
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
  // Routing and seller health judge it as they judge the same message sent as one JSON body.
  assert.equal(isEmptyAnswer(SSE_TYPE, emptyMessage), true, 'an empty Messages stream is an empty answer')
  assert.equal(isEmptyAnswer('application/json', Buffer.from(JSON.stringify({ type: 'message', content: [], stop_reason: 'end_turn' }))), true)
  const output = { type: 'response.output_text.delta', delta: 'hi' }
  assert.equal(streamAnswerState(SSE_TYPE, sse(output, { type: 'response.completed', response: { status: 'completed', output: [] } })), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, sse(output)), 'unfinished')
  // Whole events: data fields join, and an event with no blank line after it never arrived.
  const multiline = Buffer.from(`data: {"choices":[{"delta":{"content":\ndata: "hi"}}]}\n\n` + 'data: [DONE]\n\n')
  assert.equal(streamAnswerState(SSE_TYPE, multiline), 'answered')
  const cutBeforeTheBlankLine = Buffer.from(`data: ${JSON.stringify(chat({ content: 'hi' }))}\n\ndata: ${JSON.stringify(chat({}, 'stop'))}\n`)
  assert.equal(streamAnswerState(SSE_TYPE, cutBeforeTheBlankLine), 'unfinished')
  assert.equal(streamAnswerState(SSE_TYPE, sse({ type: 'message_stop' })), 'empty', 'an Anthropic stream that only ends')
  // What it does not read counts as an answer: another format, a body too long, a cut at the output cap.
  assert.equal(streamAnswerState(SSE_TYPE, sse({ unknown: 'shape' })), 'answered')
  assert.equal(streamAnswerState(JSON_TYPE, json({ choices: [{ message: { content: '' } }] })), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20)), 'answered')
  assert.equal(streamAnswerState(SSE_TYPE, sse(chat({ content: '' }, 'length'))), 'answered')
})

test('a background Responses job still queued or running has answered: retrying it would start a second paid job (AP9)', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', status: 'queued', background: true, output: [] })), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', status: 'in_progress', output: [] })), false)
})

test('an answer of an item other than a message or reasoning, or of audio, has answered (AP11)', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', status: 'completed', output: [{ type: 'mcp_approval_request', id: 'x' }] })), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', status: 'completed', output: [{ type: 'computer_call', id: 'x' }] })), false)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: null, audio: { id: 'audio_1', data: 'AAAA' } }, finish_reason: 'stop' }] })), false)
  // Reasoning alone is still no answer.
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ object: 'response', status: 'completed', output: [{ type: 'reasoning', summary: [] }] })), true)
})

test('a refusal sent as a content part has answered (NE11)', () => {
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ choices: [{ message: { content: [{ type: 'refusal', refusal: 'No.' }] }, finish_reason: 'stop' }] })), false)
})

test('every check reads an event whose data spans several lines, and a stream sent without its content type (AP12)', () => {
  const multiLine = Buffer.from('data: {"choices":[{"delta":\ndata: {"content":"hi"}}]}\n\ndata: [DONE]\n\n')
  assert.equal(isEmptyAnswer(SSE_TYPE, multiLine), false)
  const empty = sse({ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]')
  assert.equal(isEmptyAnswer(undefined, empty), true)
  const failed = Buffer.from('data: {"choices":[{"delta":\ndata: {}}],\ndata: "error":{"message":"boom"}}\n\n')
  assert.equal(hasStreamError(SSE_TYPE, failed), true)
})

test('a Chat stream that ends with finish_reason error has failed (NE7)', () => {
  assert.equal(hasStreamError(SSE_TYPE, sse({ choices: [{ delta: { content: 'a' } }] }, { choices: [{ delta: {}, finish_reason: 'error' }] }, '[DONE]')), true)
})

test('the output limit that counts decides whether a request asks for no output (AP14)', async () => {
  const { requestAsksForNoOutput } = await import('./response-quality.js')
  // Chat reads max_completion_tokens over the deprecated max_tokens, as the translation does.
  assert.equal(requestAsksForNoOutput({ max_completion_tokens: 10, max_tokens: 0 }), false)
  assert.equal(requestAsksForNoOutput({ max_completion_tokens: 0, max_tokens: 10 }), true)
  assert.equal(requestAsksForNoOutput({ max_output_tokens: 0 }), true)
})

test('a request that asks for no output is priced for none (AP14)', async () => {
  const { requestShape } = await import('./buyer-proxy.js')
  const shape = (body: unknown) => requestShape({ requestId: 'r', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) })
  assert.equal(shape({ input: 'x', max_output_tokens: 0 }).outputTokens, 0)
  assert.equal(shape({ input: 'x', prompt_cache_options: { prewarm: true } }).outputTokens, 0)
  assert.equal(shape({ input: 'x', max_output_tokens: 100 }).outputTokens, 100)
  assert.equal(shape({ messages: [], max_completion_tokens: 50, max_tokens: 0 }).outputTokens, 50)
})

test('a Messages answer that filled the model\'s context window is cut, not empty', () => {
  const thinking = { type: 'thinking', thinking: 'Working through it.', signature: 'sig' }
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [thinking], stop_reason: 'model_context_window_exceeded' })), false)
  const stream = sse(
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Working through it.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' } },
    { type: 'message_stop' },
  )
  assert.equal(isEmptyAnswer(SSE_TYPE, stream), false)
  assert.equal(streamAnswerState(SSE_TYPE, stream), 'answered')
})

test('a Messages compaction answer, whole or streamed, is an answer; a compaction that produced no summary is not', () => {
  // On-demand compaction "returns the block alone with stop_reason compaction"; streamed, the block arrives whole
  // in its content_block_start, with no content_block_delta.
  const block = { type: 'compaction', content: 'Summary of the conversation.', signature: 's' }
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [block], stop_reason: 'compaction' })), false)
  const onDemand = sse(
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'compaction' } },
    { type: 'message_stop' },
  )
  assert.equal(isEmptyAnswer(SSE_TYPE, onDemand), false)
  assert.equal(streamAnswerState(SSE_TYPE, onDemand), 'answered')
  // Threshold compaction streams its summary in one compaction_delta.
  const threshold = sse(
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'compaction', content: null } },
    { type: 'content_block_delta', index: 0, delta: { type: 'compaction_delta', content: 'Summary of the conversation.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'compaction' } },
    { type: 'message_stop' },
  )
  assert.equal(isEmptyAnswer(SSE_TYPE, threshold), false)
  assert.equal(streamAnswerState(SSE_TYPE, threshold), 'answered')
  // A summarization that ended otherwise is "a 200 with empty content", and a failed one's block holds null.
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [], stop_reason: 'end_turn' })), true)
  assert.equal(isEmptyAnswer(JSON_TYPE, json({ type: 'message', content: [{ type: 'compaction', content: null }], stop_reason: 'end_turn' })), true)
})
