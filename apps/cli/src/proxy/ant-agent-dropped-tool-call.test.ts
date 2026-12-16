import assert from 'node:assert/strict'
import test from 'node:test'
import { AntAgentProvider, DROPPED_TOOL_CALL_NOTICE, UNFINISHED_ANSWER_NOTICE, type AntAgentDefinition } from '@antseed/ant-agent'
import type { Provider, SerializedHttpRequest } from '@antseed/node'
import { classifySellerStream, isEmptyAnswer, summarizeStreamBody } from './response-quality.js'

// An ant agent that drops buyer tools removes a call to a tool that is not its
// own. When that call was the whole answer, the buyer must not read the reply
// as a seller that failed to answer: an empty answer is retried on another
// seller, or counted against this one. The same holds when the agent's last
// allowed call answers with only a call to one of its own tools.

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const JSON_TYPE = 'application/json'
const SSE_TYPE = 'text/event-stream'

const AGENT: AntAgentDefinition = { name: 'scoped', persona: 'You answer questions about one topic.', guardrails: ['Stay on topic.'], knowledge: [] }

const named = (...events: Record<string, unknown>[]): string => events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('')
const chunks = (...events: Record<string, unknown>[]): string => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
const chatChunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ id: 'chatcmpl_1', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })
const responsesCall = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' }
const responsesMessage = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '', annotations: [] }] }
const responsesBody = (output: unknown[]) => ({ id: 'resp_1', object: 'response', status: 'completed', model: 'm', output })

interface Fixture {
  path: string
  request: Record<string, unknown>
  /** The model's whole answer is one call to a tool the buyer's client named. */
  onlyBuyerCall: { json: Record<string, unknown>; sse: string }
  /** The model answered with nothing at all: no text and no call. */
  nothing: { json: Record<string, unknown>; sse: string }
}

const FIXTURES: Record<string, Fixture> = {
  'Anthropic Messages': {
    path: '/v1/messages',
    request: { model: 'm', max_tokens: 64, messages: [{ role: 'user', content: 'run ls' }] },
    onlyBuyerCall: {
      json: { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } }], stop_reason: 'tool_use' },
      sse: named(
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'bash', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
        { type: 'message_stop' },
      ),
    },
    nothing: {
      json: { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: '' }], stop_reason: 'end_turn' },
      sse: named(
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ),
    },
  },
  'OpenAI Chat Completions': {
    path: '/v1/chat/completions',
    request: { model: 'm', messages: [{ role: 'user', content: 'run ls' }] },
    onlyBuyerCall: {
      json: { id: 'chatcmpl_1', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] }, finish_reason: 'tool_calls' }] },
      sse: chunks(
        chatChunk({ role: 'assistant', content: '' }),
        chatChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] }),
        chatChunk({}, 'tool_calls'),
      ),
    },
    nothing: {
      json: { id: 'chatcmpl_1', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] },
      sse: chunks(chatChunk({ role: 'assistant', content: '' }), chatChunk({}, 'stop')),
    },
  },
  'OpenAI Responses': {
    path: '/v1/responses',
    request: { model: 'm', input: [{ role: 'user', content: 'run ls' }] },
    onlyBuyerCall: {
      json: responsesBody([responsesCall]),
      sse: named(
        { type: 'response.created', response: { ...responsesBody([]), status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...responsesCall, arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: responsesCall.arguments },
        { type: 'response.output_item.done', output_index: 0, item: responsesCall },
        { type: 'response.completed', response: responsesBody([responsesCall]) },
      ),
    },
    nothing: {
      json: responsesBody([responsesMessage]),
      sse: named(
        { type: 'response.created', response: { ...responsesBody([]), status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...responsesMessage, status: 'in_progress', content: [] } },
        { type: 'response.output_item.done', output_index: 0, item: responsesMessage },
        { type: 'response.completed', response: responsesBody([responsesMessage]) },
      ),
    },
  },
}

/** A seller's upstream that answers every request with the same body. */
function upstream(answer: { json: Record<string, unknown>; sse: string }): Provider {
  return {
    name: 'fake',
    services: ['m'],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': JSON_TYPE }, body: encoder.encode(JSON.stringify(answer.json)) }),
    handleRequestStream: async (req, callbacks) => {
      const headers = { 'content-type': SSE_TYPE }
      callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers, body: new Uint8Array(0) })
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(answer.sse), done: false })
      callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true })
      return { requestId: req.requestId, statusCode: 200, headers, body: encoder.encode(answer.sse) }
    },
  }
}

/** What a buyer receives from the agent seller: the buffered body, and the streamed bytes. */
async function throughAgent(fixture: Fixture, answer: { json: Record<string, unknown>; sse: string }, definition: AntAgentDefinition = AGENT): Promise<{ buffered: Uint8Array; streamed: Uint8Array }> {
  const agent = new AntAgentProvider(upstream(answer), definition)
  const request = (stream: boolean): SerializedHttpRequest => ({
    requestId: 'request-1',
    method: 'POST',
    path: fixture.path,
    headers: { 'content-type': JSON_TYPE },
    body: encoder.encode(JSON.stringify({ ...fixture.request, stream })),
  })
  const buffered = await agent.handleRequest(request(false))
  const sent: Uint8Array[] = []
  await agent.handleRequestStream!(request(true), {
    onResponseStart: () => {},
    onResponseChunk: (chunk) => { sent.push(chunk.data) },
  })
  return { buffered: buffered.body, streamed: Buffer.concat(sent) }
}

for (const [format, fixture] of Object.entries(FIXTURES)) {
  test(`${format}: an agent seller's answer whose only tool call was dropped is not an empty answer`, async () => {
    const { buffered, streamed } = await throughAgent(fixture, fixture.onlyBuyerCall)

    assert.ok(decoder.decode(buffered).includes(JSON.stringify(DROPPED_TOOL_CALL_NOTICE)), 'buffered reply carries the notice')
    assert.ok(!decoder.decode(buffered).includes('bash'), 'buffered reply carries no tool call')
    assert.equal(isEmptyAnswer(JSON_TYPE, buffered), false, 'buffered reply is not retried on another seller')

    assert.ok(decoder.decode(streamed).includes(JSON.stringify(DROPPED_TOOL_CALL_NOTICE)), 'streamed reply carries the notice')
    assert.ok(!decoder.decode(streamed).includes('bash'), 'streamed reply carries no tool call')
    const summary = summarizeStreamBody(SSE_TYPE, streamed)
    assert.equal(summary.streamState, 'answered')
    assert.equal(classifySellerStream(summary, false), 'other', 'streamed reply is not counted against the seller')
  })

  test(`${format}: an agent seller's answer with nothing in it is still an empty answer`, async () => {
    const { buffered, streamed } = await throughAgent(fixture, fixture.nothing)

    assert.ok(!decoder.decode(buffered).includes(DROPPED_TOOL_CALL_NOTICE))
    assert.equal(isEmptyAnswer(JSON_TYPE, buffered), true)
    assert.ok(!decoder.decode(streamed).includes(DROPPED_TOOL_CALL_NOTICE))
    assert.equal(classifySellerStream(summarizeStreamBody(SSE_TYPE, streamed), false), 'empty')
  })
}

test('OpenAI Responses: a dropped call that appears only in the closing event still leaves a notice', async () => {
  const fixture = FIXTURES['OpenAI Responses']!
  const sse = named(
    { type: 'response.created', sequence_number: 0, response: { ...responsesBody([]), status: 'in_progress' } },
    { type: 'response.completed', sequence_number: 1, response: responsesBody([responsesCall]) },
  )
  const { streamed } = await throughAgent(fixture, { json: fixture.onlyBuyerCall.json, sse })

  assert.ok(decoder.decode(streamed).includes(JSON.stringify(DROPPED_TOOL_CALL_NOTICE)), 'streamed reply carries the notice')
  assert.ok(!decoder.decode(streamed).includes('bash'), 'streamed reply carries no tool call')
  const summary = summarizeStreamBody(SSE_TYPE, streamed)
  assert.equal(summary.hasError, false)
  assert.equal(summary.streamState, 'answered')
  assert.equal(classifySellerStream(summary, false), 'other', 'streamed reply is not counted against the seller')
})

test("an agent seller whose last allowed call only calls its own tool answers with a notice, not an empty answer", async () => {
  const fixture = FIXTURES['Anthropic Messages']!
  const call = { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: { name: 'guide' } }
  const answer = {
    json: { id: 'msg_1', type: 'message', role: 'assistant', content: [call], stop_reason: 'tool_use' },
    sse: named(
      { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
      { type: 'content_block_start', index: 0, content_block: { ...call, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":"guide"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ),
  }
  const agent: AntAgentDefinition = { ...AGENT, knowledge: [{ name: 'guide', description: 'The guide.', content: 'Text of the guide.' }] }
  const { buffered, streamed } = await throughAgent(fixture, answer, agent)

  assert.ok(decoder.decode(buffered).includes(JSON.stringify(UNFINISHED_ANSWER_NOTICE)), 'buffered reply carries the notice')
  assert.equal(isEmptyAnswer(JSON_TYPE, buffered), false)
  assert.ok(decoder.decode(streamed).includes(JSON.stringify(UNFINISHED_ANSWER_NOTICE)), 'streamed reply carries the notice')
  assert.ok(!decoder.decode(streamed).includes('antseed_load_knowledge'), 'streamed reply carries no agent tool call')
  const summary = summarizeStreamBody(SSE_TYPE, streamed)
  assert.equal(summary.streamState, 'answered')
  assert.equal(classifySellerStream(summary, false), 'other')
})
