import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as tls from 'node:tls'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildBuyerForwardRequest,
  ConversationSseAdapter,
  ResponsesSseNormalizer,
  rewriteRequestBody,
  transformRequestBody,
  shouldSystemProxyRequest,
  SystemProxyServer,
} from './proxy-server.js'
import { CAManager } from './ca-manager.js'
import { CertCache } from './cert-cache.js'
import { STREAM_ERROR_CODE_TRAILER, STREAM_ERROR_MESSAGE_TRAILER, STREAM_ERROR_TRAILER_HEADER } from '../http/stream-interruption.js'
import type { SystemProxyForwardRule } from './types.js'
import { collectStreamingHttpOutcome, type StreamingHttpOutcome } from '../proxy/proxy-test-support.js'

const CONVERSATION_FORWARD_RULE: SystemProxyForwardRule = {
  source: 'conversation',
  targetPath: '/v1/chat/completions',
  headers: 'browser-sse',
  request: {
    kind: 'chat-completions-from-messages',
    messagesPath: ['messages'],
    modelPath: ['model'],
    missingModel: 'auto',
    stream: true,
  },
  response: { kind: 'conversation-sse', assistantParent: 'user-message' },
}

const WORKFLOW_FORWARD_RULE: SystemProxyForwardRule = {
  source: 'workflow',
  targetPath: '/v1/responses',
  headers: 'browser-sse',
  request: {
    kind: 'responses-from-messages',
    messagesPath: ['input', 'messages'],
    modelPath: ['model'],
    stream: true,
  },
  cors: { allowOrigin: 'request', allowCredentials: true, allowHeaders: 'request' },
  response: {
    kind: 'responses-sse',
    injectResponseId: true,
    stripDataType: true,
    stripItemPhase: true,
    emptyContentPartDoneText: true,
    emptyOutputItemDoneContent: true,
    messageOutputIndex: 1,
    messageItemId: 'agent-node:llm:0',
  },
}

// ── Unit tests for rewriteRequestBody ────────────────────────────────────────

test('rewriteRequestBody: injects peerId into model field', () => {
  const body = Buffer.from(JSON.stringify({ model: 'model-default', messages: [] }))
  const result = rewriteRequestBody(body, 'peer123')
  const parsed = JSON.parse(result.body.toString('utf8')) as { model: string }
  assert.equal(parsed.model, 'peer123@model-default')
  assert.equal(result.modelRouted, true)
})

test('rewriteRequestBody: leaves other fields intact', () => {
  const input = { model: 'model-legacy', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }
  const result = rewriteRequestBody(Buffer.from(JSON.stringify(input)), 'peer')
  const parsed = JSON.parse(result.body.toString('utf8')) as typeof input
  assert.deepEqual(parsed.messages, input.messages)
  assert.equal(parsed.max_tokens, 100)
})

test('rewriteRequestBody: no-op when model field is absent', () => {
  const body = Buffer.from(JSON.stringify({ input: 'hello', stream: true }))
  const result = rewriteRequestBody(body, 'peer123')
  const parsed = JSON.parse(result.body.toString('utf8')) as { input: string; model?: string }
  assert.equal(parsed.model, undefined)
  assert.equal(parsed.input, 'hello')
  assert.equal(result.modelRouted, false)
})

test('rewriteRequestBody: no-op for empty peerId', () => {
  const body = Buffer.from(JSON.stringify({ model: 'model-default' }))
  const result = rewriteRequestBody(body, '')
  const parsed = JSON.parse(result.body.toString('utf8')) as { model: string }
  assert.equal(parsed.model, 'model-default')
  assert.equal(result.modelRouted, false)
})

test('rewriteRequestBody: passes through non-JSON unchanged', () => {
  const raw = Buffer.from('not json at all')
  const result = rewriteRequestBody(raw, 'peer')
  assert.deepEqual(result.body, raw)
  assert.equal(result.modelRouted, false)
})

test('rewriteRequestBody: passes through empty buffer unchanged', () => {
  const result = rewriteRequestBody(Buffer.alloc(0), 'peer')
  assert.equal(result.body.length, 0)
  assert.equal(result.modelRouted, false)
})

test('rewriteRequestBody: handles model as non-string (leaves unchanged)', () => {
  const body = Buffer.from(JSON.stringify({ model: 42 }))
  const result = rewriteRequestBody(body, 'peer')
  const parsed = JSON.parse(result.body.toString('utf8')) as { model: unknown }
  assert.equal(parsed.model, 42)
  assert.equal(result.modelRouted, false)
})

test('rewriteRequestBody: uses default model when requested model is not served by the peer', () => {
  const body = Buffer.from(JSON.stringify({ model: 'gpt-5.5', messages: [] }))
  const result = rewriteRequestBody(body, 'peer', {
    defaultModel: 'model-large',
    servedModels: new Set(['model-large']),
  })
  const parsed = JSON.parse(result.body.toString('utf8')) as { model: string }
  assert.equal(parsed.model, 'peer@model-large')
  assert.equal(result.modelRouted, true)
})

test('rewriteRequestBody: selected default overrides a client model served by the peer', () => {
  const body = Buffer.from(JSON.stringify({ model: 'model-large', messages: [] }))
  const result = rewriteRequestBody(body, 'peer', {
    defaultModel: 'model-small',
    servedModels: new Set(['model-large', 'model-small']),
  })
  const parsed = JSON.parse(result.body.toString('utf8')) as { model: string }
  assert.equal(parsed.model, 'peer@model-small')
  assert.equal(result.modelRouted, true)
})

test('shouldSystemProxyRequest: only matches configured model API routes', () => {
  const routes = new Map<string, Set<string>>([
    ['api-a.example.test', new Set(['/v1/messages', '/v1/complete'])],
    ['api-b.example.test', new Set(['/v1/responses', '/v1/chat/completions'])],
  ])

  assert.equal(shouldSystemProxyRequest('api-a.example.test', '/v1/messages', routes), true)
  assert.equal(shouldSystemProxyRequest('api-a.example.test', '/v1/messages?beta=true', routes), true)
  assert.equal(shouldSystemProxyRequest('api-b.example.test', '/v1/responses', routes), true)
  assert.equal(shouldSystemProxyRequest('api-a.example.test', '/auth', routes), false)
  assert.equal(shouldSystemProxyRequest('api-a.example.test', '/v1/oauth/token', routes), false)
  assert.equal(shouldSystemProxyRequest('console.example.test', '/v1/messages', routes), false)
})

test('transformRequestBody: converts configured message body to chat completions completions', () => {
  const body = Buffer.from(JSON.stringify({
    action: 'next',
    model: 'auto',
    messages: [
      {
        id: 'msg-1',
        author: { role: 'user' },
        content: { content_type: 'text', parts: ['hello from profile'] },
      },
    ],
  }))

  const result = transformRequestBody(body, 'peer123', CONVERSATION_FORWARD_RULE.request!)
  assert.ok(result)
  const parsed = JSON.parse(result.toString('utf8')) as {
    model: string
    messages: Array<{ role: string; content: string }>
    stream: boolean
  }
  assert.equal(parsed.model, 'peer123@auto')
  assert.deepEqual(parsed.messages, [{ role: 'user', content: 'hello from profile' }])
  assert.equal(parsed.stream, true)
})

test('transformRequestBody: maps auto model to selected default model', () => {
  const body = Buffer.from(JSON.stringify({
    action: 'next',
    model: 'auto',
    messages: [
      {
        id: 'msg-1',
        author: { role: 'user' },
        content: { content_type: 'text', parts: ['hello from profile'] },
      },
    ],
  }))

  const result = transformRequestBody(body, 'peer123', CONVERSATION_FORWARD_RULE.request!, {
    defaultModel: 'model-large',
    servedModels: new Set(['model-large']),
  })
  assert.ok(result)
  const parsed = JSON.parse(result.toString('utf8')) as { model: string }
  assert.equal(parsed.model, 'peer123@model-large')
})

test('transformRequestBody: returns null for configured message transform without messages', () => {
  const body = Buffer.from(JSON.stringify({
    action: 'next',
    model: 'auto',
    client_prepare_state: 'none',
    client_contextual_info: { app_name: 'conversation.com' },
  }))

  assert.equal(transformRequestBody(body, 'peer123', CONVERSATION_FORWARD_RULE.request!), null)
})

test('buildBuyerForwardRequest: routes conversation message requests to chat completions completions', () => {
  const routes = new Map<string, Set<string>>([
    ['conversation.com', new Set(['/profile-api/conversation'])],
  ])
  const rawBody = Buffer.from(JSON.stringify({
    model: 'auto',
    messages: [
      {
        author: { role: 'user' },
        content: { parts: ['hello'] },
      },
    ],
  }))

  const result = buildBuyerForwardRequest({
    host: 'conversation.com',
    path: '/profile-api/conversation',
    rawBody,
    isJson: true,
    peerId: 'peer123',
    prefixesByHost: routes,
    forwardRulesByHost: new Map([
      ['conversation.com', CONVERSATION_FORWARD_RULE],
    ]),
  })

  assert.ok(result)
  assert.equal(result.path, '/v1/chat/completions')
  assert.equal(result.source, 'conversation')
  assert.equal(result.modelRouted, true)
  assert.ok(result.conversation)
  assert.equal(result.conversation.conversationId.length > 0, true)
  assert.equal(result.conversation.modelSlug, 'auto')
})

test('buildBuyerForwardRequest: passes conversation prepare requests through when no messages are present', () => {
  const routes = new Map<string, Set<string>>([
    ['conversation.com', new Set(['/profile-api/conversation'])],
  ])

  const result = buildBuyerForwardRequest({
    host: 'conversation.com',
    path: '/profile-api/conversation/prepare',
    rawBody: Buffer.from(JSON.stringify({ model: 'auto', client_prepare_state: 'none' })),
    isJson: true,
    peerId: 'peer123',
    prefixesByHost: routes,
    forwardRulesByHost: new Map([
      ['conversation.com', CONVERSATION_FORWARD_RULE],
    ]),
  })

  assert.equal(result, null)
})

test('buildBuyerForwardRequest: attributes standard proxy routes to the matched profile source', () => {
  const routes = new Map<string, Set<string>>([
    ['api.anthropic.com', new Set(['/v1/messages'])],
  ])
  const result = buildBuyerForwardRequest({
    host: 'api.anthropic.com',
    path: '/v1/messages',
    rawBody: Buffer.from(JSON.stringify({ model: 'claude', messages: [] })),
    isJson: true,
    peerId: 'peer123',
    prefixesByHost: routes,
    sourcesByHost: new Map([
      ['api.anthropic.com', new Map([['/v1/messages', 'custom-api-anthropic-com']])],
    ]),
  })

  assert.ok(result)
  assert.equal(result.source, 'custom-api-anthropic-com')
})

test('transformRequestBody: converts configured nested message body to responses', () => {
  const body = Buffer.from(JSON.stringify({
    input: {
      messages: [
        {
          content: [
            { annotations: [], text: 'hi', type: 'output_text' },
          ],
          id: 'workflow-msg-1',
          role: 'user',
          status: 'completed',
          type: 'message',
        },
      ],
    },
  }))

  const result = transformRequestBody(body, 'peer123', WORKFLOW_FORWARD_RULE.request!, {
    defaultModel: 'model-large',
    servedModels: new Set(['model-large']),
  })
  assert.ok(result)
  const parsed = JSON.parse(result.toString('utf8')) as {
    model: string
    input: Array<{ role: string; content: string }>
    stream: boolean
  }
  assert.equal(parsed.model, 'peer123@model-large')
  assert.deepEqual(parsed.input, [{ role: 'user', content: 'hi' }])
  assert.equal(parsed.stream, true)
})

test('buildBuyerForwardRequest: routes workflow requests to responses', () => {
  const routes = new Map<string, Set<string>>([
    ['workflow.example.test', new Set(['/profile-api/workflow'])],
  ])
  const rawBody = Buffer.from(JSON.stringify({
    input: {
      messages: [
        {
          role: 'user',
          content: [{ text: 'hello workflow', type: 'output_text' }],
        },
      ],
    },
  }))

  const result = buildBuyerForwardRequest({
    host: 'workflow.example.test',
    path: '/profile-api/workflow',
    rawBody,
    isJson: true,
    peerId: 'peer123',
    defaultModel: 'model-default',
    servedModels: new Set(['model-default']),
    prefixesByHost: routes,
    forwardRulesByHost: new Map([
      ['workflow.example.test', WORKFLOW_FORWARD_RULE],
    ]),
  })

  assert.ok(result)
  assert.equal(result.path, '/v1/responses')
  assert.equal(result.source, 'workflow')
  const parsed = JSON.parse(result.body.toString('utf8')) as {
    model: string
    input: Array<{ role: string; content: string }>
    stream: boolean
  }
  assert.equal(parsed.model, 'peer123@model-default')
  assert.deepEqual(parsed.input, [{ role: 'user', content: 'hello workflow' }])
  assert.equal(parsed.stream, true)
})

test('ConversationSseAdapter: converts chat completions SSE into conversation events', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  })
  const input = [
    'data: {"id":"chatcmpl_1","choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
    '',
    'data: {"id":"chatcmpl_1","choices":[{"delta":{"content":" there"},"finish_reason":null}]}',
    '',
    'data: {"id":"chatcmpl_1","choices":[{"delta":{},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n')

  const output = adapter.feed(Buffer.from(input), true).map((chunk) => chunk.toString('utf8')).join('')
  assert.ok(output.includes('"conversation_id":"conv-1"'))
  assert.ok(output.includes('"id":"assistant-1"'))
  assert.ok(output.includes('"parts":["hi"]'))
  assert.ok(output.includes('"parts":["hi there"]'))
  assert.ok(output.includes('"status":"finished_successfully"'))
  assert.ok(output.includes('"message_type":"next"'))
  assert.ok(output.includes('"parent_id":"parent-1"'))
  assert.ok(output.includes('"is_complete":true'))
  assert.ok(output.includes('"content_references":[]'))
  assert.ok(output.includes('data: [DONE]'))
})

test('ConversationSseAdapter: passes text on at once, and the end when the stream ends', () => {
  const adapter = new ConversationSseAdapter({ conversationId: 'conv-1', parentMessageId: 'parent-1', userMessageId: 'user-1', assistantMessageId: 'assistant-1' })
  const feed = (text: string, done = false) => adapter.feed(Buffer.from(text), done).join('')
  assert.match(feed('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n'), /"parts":\["hi"\].*"status":"in_progress"/)
  assert.match(feed('data: {"choices":[{"delta":{"content":" there"},"finish_reason":"stop"}]}\n\n'), /"parts":\["hi there"\].*"status":"in_progress"[^\n]*\n\n$/)
  assert.equal(feed('data: {"choices":[],"usage":{"completion_tokens":2}}\n\ndata: [DONE]\n\n'), '')
  assert.match(feed('', true), /^data: [^\n]*"parts":\["hi there"\][^\n]*"status":"finished_successfully"[^\n]*\n\ndata: \[DONE\]\n\n$/)
})

test('ConversationSseAdapter: can parent assistant messages to the user message', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    assistantParent: 'user-message',
  })

  const output = adapter
    .feed(Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'), false)
    .map((chunk) => chunk.toString('utf8'))
    .join('')
  assert.ok(output.includes('"parent_id":"user-1"'))
  assert.equal(output.includes('"parent_id":"parent-1"'), false)
})

test('ConversationSseAdapter: preserves configured assistant create time', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    assistantCreateTime: 123.456,
  })

  const output = adapter
    .feed(Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'), false)
    .map((chunk) => chunk.toString('utf8'))
    .join('')
  assert.ok(output.includes('"create_time":123.456'))
})

test('ConversationSseAdapter: converts non-streaming chat completions JSON into conversation events', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  })
  const body = Buffer.from(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  }))

  const output = adapter.fromJsonResponse(body).map((chunk) => chunk.toString('utf8')).join('')
  assert.ok(output.includes('"parts":["hello"]'))
  assert.ok(output.includes('"status":"finished_successfully"'))
  assert.ok(output.includes('data: [DONE]'))
})

test('ResponsesSseNormalizer: removes duplicate terminal text payloads', () => {
  const normalizer = new ResponsesSseNormalizer({
    kind: 'responses-sse',
    injectResponseId: true,
    stripDataType: true,
    stripItemPhase: true,
    emptyContentPartDoneText: true,
    emptyOutputItemDoneContent: true,
    messageOutputIndex: 1,
    messageItemId: 'agent-node:llm:0',
  })
  const input = [
    'event: response.created',
    'data: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","status":"in_progress"}}',
    '',
    'event: response.output_item.added',
    'data: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"in_progress","content":[],"phase":"final_answer"}}',
    '',
    'event: response.output_text.done',
    'data: {"type":"response.output_text.done","sequence_number":2,"output_index":0,"item_id":"msg_1","text":"Hi"}',
    '',
    'event: response.content_part.done',
    'data: {"type":"response.content_part.done","sequence_number":3,"output_index":0,"item_id":"msg_1","part":{"type":"output_text","text":"Hi","annotations":[]}}',
    '',
    'event: response.output_item.done',
    'data: {"type":"response.output_item.done","sequence_number":4,"output_index":0,"item":{"type":"message","id":"msg_1","content":[{"type":"output_text","text":"Hi"}],"phase":"final_answer"}}',
    '',
    '',
  ].join('\n')

  const output = normalizer.feed(Buffer.from(input), true).map((chunk) => chunk.toString('utf8')).join('')
  assert.equal(output.includes('"type":"response.output_text.done"'), false)
  assert.ok(output.includes('"response_id":"resp_1"'))
  assert.ok(output.includes('"text":"Hi"'))
  assert.ok(output.includes('"item":{"type":"message","id":"agent-node:llm:0","role":"assistant","status":"in_progress","content":[]}'))
  assert.ok(output.includes('"item_id":"agent-node:llm:0"'))
  assert.ok(output.includes('"output_index":1'))
  assert.equal(output.includes('"phase":"final_answer"'), false)
  assert.ok(output.includes('"part":{"type":"output_text","text":"","annotations":[]}'))
  assert.ok(output.includes('"item":{"type":"message","id":"agent-node:llm:0","content":[]}'))
})

test('ConversationSseAdapter: reads SSE lines with no space after the colon', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  })
  const input = [
    'data:{"id":"chatcmpl_1","choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
    '',
    'data:{"id":"chatcmpl_1","choices":[{"delta":{},"finish_reason":"stop"}]}',
    '',
    'data:[DONE]',
    '',
    '',
  ].join('\n')

  const output = adapter.feed(Buffer.from(input), true).map((chunk) => chunk.toString('utf8')).join('')
  assert.ok(output.includes('"parts":["hi"]'), output)
  assert.equal(output.split('"status":"finished_successfully"').length - 1, 1, output)
})

test('ResponsesSseNormalizer: rewrites events with no space after the colon', () => {
  const normalizer = new ResponsesSseNormalizer({
    kind: 'responses-sse',
    stripDataType: true,
    messageItemId: 'agent-node:llm:0',
  })
  const input = [
    'event:response.output_item.added',
    'data:{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_1","content":[]}}',
    '',
    '',
  ].join('\n')

  const output = normalizer.feed(Buffer.from(input), true).map((chunk) => chunk.toString('utf8')).join('')
  assert.equal(
    output,
    'event: response.output_item.added\ndata: {"output_index":0,"item":{"type":"message","id":"agent-node:llm:0","content":[]}}\n\n',
  )
})

test('ConversationSseAdapter: keeps a character split across chunks', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  })
  const bytes = Buffer.from('data: {"choices":[{"delta":{"content":"✓"}}]}\n\n')
  const inside = bytes.indexOf(0xe2) + 1

  const output = [...adapter.feed(bytes.subarray(0, inside), false), ...adapter.feed(bytes.subarray(inside), true)]
    .map((chunk) => chunk.toString('utf8'))
    .join('')
  assert.ok(output.includes('"parts":["✓"]'), output)
})

test('ConversationSseAdapter: skips a byte order mark at the start of the stream', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  })
  const input = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')])

  const output = adapter.feed(input, true).map((chunk) => chunk.toString('utf8')).join('')
  assert.ok(output.includes('"parts":["hi"]'), output)
})

test('ResponsesSseNormalizer: keeps a character split across chunks', () => {
  const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse', stripDataType: true })
  const bytes = Buffer.from('event: a\ndata: {"type":"a","delta":"✓"}\n\n')
  const inside = bytes.indexOf(0xe2) + 1

  const output = [...normalizer.feed(bytes.subarray(0, inside), false), ...normalizer.feed(bytes.subarray(inside), true)]
    .map((chunk) => chunk.toString('utf8'))
    .join('')
  assert.equal(output, 'event: a\ndata: {"delta":"✓"}\n\n')
})

test('ConversationSseAdapter: finishes once at [DONE] with no space after the colon', () => {
  const adapter = new ConversationSseAdapter({
    conversationId: 'conv-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  })

  const output = adapter
    .feed(Buffer.from('data:{"choices":[{"delta":{"content":"hi"}}]}\n\ndata:[DONE]\n\n'), true)
    .map((chunk) => chunk.toString('utf8'))
    .join('')
  assert.equal(output.split('"status":"finished_successfully"').length - 1, 1, output)
})

test('ResponsesSseNormalizer: passes a frame it cannot name through unchanged', () => {
  const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse', stripDataType: true })
  const input = ': keep-alive\n\ndata:{"type":"unnamed"}\n\ndata: [DONE]\n\n'

  const output = normalizer.feed(Buffer.from(input), true).map((chunk) => chunk.toString('utf8')).join('')
  assert.equal(output, input)
})

test('ResponsesSseNormalizer: keeps a passthrough frame clean after a CRLF blank line split across chunks', () => {
  const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse', stripDataType: true })
  const out = [
    ...normalizer.feed(Buffer.from('event: a\r\ndata: {"type":"a","n":1}\r\n\r'), false),
    ...normalizer.feed(Buffer.from('\ndata: [DONE]\r\n\r\n'), true),
  ].map((chunk) => chunk.toString('utf8')).join('')
  assert.equal(out, 'event: a\ndata: {"n":1}\n\ndata: [DONE]\n\n')
})

test('ResponsesSseNormalizer: keeps what follows the last event up to a limit, which the last event does not count to', () => {
  const last = `event: response.completed\ndata: {"response":{"id":"resp_1","pad":"${'x'.repeat(2 * 1024 * 1024)}"}}\n\n`
  const ping = ': ping\n\n'
  const wide = `: ${'x'.repeat(256 * 1024 - 4)}\n\n`
  const run = (tail: string) => {
    const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse', stripDataType: true })
    const out = [...normalizer.feed(Buffer.from(last + tail), false), ...(normalizer.gaveUp ? [] : normalizer.feed(Buffer.alloc(0), true))]
    return { out: Buffer.concat(out).toString('utf8'), gaveUp: normalizer.gaveUp }
  }
  for (const tail of ['', ping.repeat(1_024), wide.repeat(4)]) {
    const { out, gaveUp } = run(tail)
    assert.equal(gaveUp, false)
    assert.ok(out === last + tail, `${out.length} characters of ${last.length + tail.length}`)
  }
  for (const tail of [ping.repeat(1_025), ping.repeat(250_000), wide.repeat(4) + ping]) {
    const { out, gaveUp } = run(tail)
    assert.equal(gaveUp, true)
    assert.match(out, /^event: error\ndata: \{"code":"stream_tail_limit"[^\n]*\}\n\n$/)
  }
})

test('ResponsesSseNormalizer: counts an event that has not ended to the limit of what follows the last event', () => {
  for (const eol of ['\n', '\r\n']) {
    for (const line of ['x'.repeat(64 * 1024), `data: ${'x'.repeat(1_000)}${eol}`]) {
      const last = `event: response.completed${eol}data: {"response":{"id":"resp_1"}}${eol}${eol}`
      const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse' })
      assert.equal(normalizer.feed(Buffer.from(`${last}data: `), false).length, 0)
      let sent = 0
      const out: Buffer[] = []
      while (!normalizer.gaveUp && sent < 2 * 1024 * 1024) {
        out.push(...normalizer.feed(Buffer.from(line), false))
        sent += line.length
      }
      assert.equal(normalizer.gaveUp, true)
      assert.ok(sent >= 1024 * 1024 && sent < 1.1 * 1024 * 1024, `gave up after ${sent}`)
      assert.match(Buffer.concat(out).toString('utf8'), /^event: error\ndata: \{"type":"error","code":"stream_tail_limit"[^\n]*\}\n\n$/)
    }
  }
  // One that stays within the limit is passed on.
  const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse' })
  const body = `event: response.completed\ndata: {"type":"response.completed"}\n\n: ${'x'.repeat(1_000_000)}`
  assert.equal(normalizer.feed(Buffer.from(body), false).length, 0)
  assert.ok(Buffer.concat(normalizer.feed(Buffer.alloc(0), true)).toString('utf8') === `${body}\n\n`)
})

test('ResponsesSseNormalizer: tells an error in an event of no failure type once, in a form clients read', () => {
  const trailer = { code: 'upstream_stream_interrupted', message: 'The seller did not finish' }
  for (const [event, code, message] of [
    ['data: {"error":{"code":"rate_limit_exceeded","message":"busy"}}', 'rate_limit_exceeded', 'busy'],
    ['data: {"error":"busy"}', 'upstream_stream_interrupted', 'busy'],
    ['event: response.in_progress\ndata: {"error":{"message":"busy"}}', 'upstream_stream_interrupted', 'busy'],
  ] as const) {
    const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse' })
    const out = [...normalizer.feed(Buffer.from(`${event}\n\n`), false), ...normalizer.error(trailer)]
    assert.equal(Buffer.concat(out).toString('utf8'), `event: error\ndata: ${JSON.stringify({ type: 'error', code, message, param: null })}\n\n`)
  }
  // An event that says it has no error is none.
  const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse' })
  const plain = 'data: {"type":"response.in_progress","error":null}\n\n'
  assert.equal(Buffer.concat(normalizer.feed(Buffer.from(plain), false)).toString('utf8'), plain)
})

test('ResponsesSseNormalizer: flushes an unfinished passthrough block identically for LF and CRLF', () => {
  for (const eol of ['\n', '\r\n']) {
    const normalizer = new ResponsesSseNormalizer({ kind: 'responses-sse', stripDataType: true })
    const out = normalizer.feed(Buffer.from(`: keep-alive${eol}`), true).map((chunk) => chunk.toString('utf8')).join('')
    assert.equal(out, ': keep-alive\n\n', `eol=${JSON.stringify(eol)}`)
  }
})

test('ResponsesSseNormalizer: trims padded event names before matching and re-emitting', () => {
  const normalizer = new ResponsesSseNormalizer({
    kind: 'responses-sse',
    stripDataType: true,
    emptyOutputItemDoneContent: true,
  })
  const input = [
    'event: response.output_item.done ',
    'data: {"type":"response.output_item.done","item":{"type":"message","id":"msg_1","content":[{"type":"output_text","text":"hi"}]}}',
    '',
    '',
  ].join('\n')

  const output = normalizer.feed(Buffer.from(input), true).map((chunk) => chunk.toString('utf8')).join('')
  assert.equal(
    output,
    'event: response.output_item.done\ndata: {"item":{"type":"message","id":"msg_1","content":[]}}\n\n',
  )
})

// ── Integration tests ─────────────────────────────────────────────────────────
// Tests connect directly to the inner TLS server (innerTlsPort), bypassing the
// CONNECT tunnel. This keeps tests reliable while covering the critical
// handleDecrypted logic: body rewriting, header stripping, response forwarding.

async function startFakeBuyerProxy(
  /** Optional pre-handler; return true when the response was written. */
  respond?: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => boolean,
): Promise<{
  port: number
  captured: { method: string; path: string; headers: http.IncomingHttpHeaders; body: Buffer }[]
  close: () => Promise<void>
}> {
  const captured: { method: string; path: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      captured.push({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers: req.headers,
        body,
      })
      if (respond?.(req, res, body)) return
      if (req.url === '/v1/responses') {
        const responseBody = [
          'event: response.created',
          'data: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress"}}',
          '',
          'event: response.output_item.added',
          'data: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"in_progress","content":[],"phase":"final_answer"}}',
          '',
          'event: response.content_part.added',
          'data: {"type":"response.content_part.added","sequence_number":2,"output_index":0,"item_id":"msg_1","content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}',
          '',
          'event: response.output_text.delta',
          'data: {"type":"response.output_text.delta","sequence_number":3,"output_index":0,"item_id":"msg_1","content_index":0,"delta":"Hi"}',
          '',
          'event: response.output_text.done',
          'data: {"type":"response.output_text.done","sequence_number":4,"output_index":0,"item_id":"msg_1","content_index":0,"text":"Hi"}',
          '',
          'event: response.content_part.done',
          'data: {"type":"response.content_part.done","sequence_number":5,"output_index":0,"item_id":"msg_1","content_index":0,"part":{"type":"output_text","text":"Hi","annotations":[]}}',
          '',
          'event: response.output_item.done',
          'data: {"type":"response.output_item.done","sequence_number":6,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Hi","annotations":[]}],"phase":"final_answer"}}',
          '',
          'data: [DONE]',
          '',
          '',
        ].join('\n')
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'content-length': String(Buffer.byteLength(responseBody)),
          'connection': 'close',
        })
        res.end(responseBody)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'connection': 'close' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

// Send one HTTP/1.1 request over a TLS connection directly to the inner server.
function tlsHttpRequest(opts: {
  host: string
  port: number
  servername: string
  caCert: string
  method: string
  path: string
  headers: Record<string, string>
  body: Buffer
}): Promise<{ statusCode: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: opts.host, port: opts.port, servername: opts.servername, ca: opts.caCert, rejectUnauthorized: true },
      () => {
        const headerPairs = [
          `${opts.method} ${opts.path} HTTP/1.1`,
          `Host: ${opts.servername}`,
          `Connection: close`,
          ...Object.entries(opts.headers).map(([k, v]) => `${k}: ${v}`),
          `Content-Length: ${opts.body.length}`,
          '',
        ]
        socket.write(headerPairs.join('\r\n') + '\r\n')
        if (opts.body.length > 0) socket.write(opts.body)
      },
    )

    const chunks: Buffer[] = []
    socket.on('data', (c: Buffer) => chunks.push(c))
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const bodyStart = raw.indexOf('\r\n\r\n')
      const headerLines = (bodyStart >= 0 ? raw.slice(0, bodyStart) : raw).split('\r\n')
      const statusLine = headerLines[0] ?? ''
      const statusMatch = /HTTP\/\d+\.?\d* (\d+)/.exec(statusLine)
      const headers: Record<string, string> = {}
      for (const line of headerLines.slice(1)) {
        const separator = line.indexOf(':')
        if (separator <= 0) continue
        headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim()
      }
      resolve({
        statusCode: statusMatch ? parseInt(statusMatch[1]!, 10) : 0,
        headers,
        body: bodyStart >= 0 ? Buffer.from(raw.slice(bodyStart + 4)) : Buffer.alloc(0),
      })
    })
    socket.on('error', reject)
    setTimeout(() => { socket.destroy(); reject(new Error('TLS request timed out')) }, 8_000)
  })
}

async function makeProxy(tmpDir: string, buyerPort: number) {
  const caManager = new CAManager(tmpDir)
  const caKeys = await caManager.generate()
  const certCache = new CertCache(caKeys)
  const proxy = new SystemProxyServer({
    port: 0,
    buyerProxyPort: buyerPort,
    certCache,
    proxiedDomains: new Set(['api-b.example.test', 'api-a.example.test', 'conversation.com', 'workflow.example.test']),
    proxiedPathPrefixes: new Map([
      ['api-b.example.test', new Set(['/v1/audio/transcriptions', '/v1/chat/completions'])],
      ['api-a.example.test', new Set(['/v1/messages'])],
      ['conversation.com', new Set(['/profile-api/conversation', '/profile-api/conversation/prepare'])],
      ['workflow.example.test', new Set(['/profile-api/workflow'])],
    ]),
    proxiedSources: new Map([
      ['api-b.example.test', new Map([
        ['/v1/audio/transcriptions', 'api-b-profile'],
        ['/v1/chat/completions', 'api-b-profile'],
      ])],
      ['api-a.example.test', new Map([['/v1/messages', 'api-a-profile']])],
      ['conversation.com', new Map([
        ['/profile-api/conversation', 'conversation'],
        ['/profile-api/conversation/prepare', 'conversation'],
      ])],
      ['workflow.example.test', new Map([['/profile-api/workflow', 'workflow']])],
    ]),
    systemProxyForwardRules: new Map([
      ['conversation.com', CONVERSATION_FORWARD_RULE],
      ['workflow.example.test', WORKFLOW_FORWARD_RULE],
    ]),
    defaultPeerId: 'testPeer',
    defaultModel: 'model-default',
    servedModels: new Set(['model-default']),
  })
  await proxy.start()
  return { proxy, caKeys }
}

test('Proxy: rewrites model field and strips Authorization header', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const requestBody = Buffer.from(JSON.stringify({ model: 'model-default', messages: [{ role: 'user', content: 'hi' }] }))
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'api-b.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer sk-secret-key',
        },
        body: requestBody,
      })

      assert.equal(result.statusCode, 200, 'should get 200 from buyer proxy')
      assert.equal(buyer.captured.length, 1, 'buyer proxy should receive exactly one request')

      const captured = buyer.captured[0]!
      const capturedBody = JSON.parse(captured.body.toString('utf8')) as { model: string }
      assert.equal(capturedBody.model, 'testPeer@model-default', 'model should be rewritten with peerId prefix')
      assert.equal(captured.headers['authorization'], undefined, 'Authorization header should be stripped')
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: strips every client credential header (#1104)', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'api-b.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer sk-secret-key',
          'x-api-key': 'sk-ant-secret',
          'x-goog-api-key': 'AIza-secret',
          'api-key': 'azure-secret',
          'cookie': 'session=secret',
        },
        body: Buffer.from(JSON.stringify({ model: 'model-default', messages: [] })),
      })
      assert.equal(result.statusCode, 200)
      const captured = buyer.captured[0]!
      assert.equal(captured.headers['authorization'], undefined)
      assert.equal(captured.headers['x-api-key'], undefined)
      assert.equal(captured.headers['x-goog-api-key'], undefined)
      assert.equal(captured.headers['api-key'], undefined)
      assert.equal(captured.headers['cookie'], undefined)
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: drops the intercepted page Origin and Sec-Fetch headers', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'api-b.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          'content-type': 'application/json',
          'origin': 'https://app.example.test',
          'referer': 'https://app.example.test/chat',
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'cors',
        },
        body: Buffer.from(JSON.stringify({ model: 'model-default', messages: [] })),
      })
      assert.equal(result.statusCode, 200)
      const captured = buyer.captured[0]!
      assert.equal(captured.headers['host'], `127.0.0.1:${buyer.port}`)
      assert.equal(captured.headers['origin'], undefined)
      assert.equal(captured.headers['referer'], undefined)
      assert.equal(captured.headers['sec-fetch-site'], undefined)
      assert.equal(captured.headers['sec-fetch-mode'], undefined)
      assert.equal(captured.headers['content-type'], 'application/json')
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: passes non-JSON body through without modification', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const rawBody = Buffer.from('raw binary data')
      await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'api-b.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/v1/audio/transcriptions',
        headers: { 'content-type': 'application/octet-stream' },
        body: rawBody,
      })

      assert.equal(buyer.captured.length, 1)
      assert.deepEqual(buyer.captured[0]!.body, rawBody)
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: forwards correct path to buyer proxy', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'api-a.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json', 'profile-version': '2023-06-01' },
        body: Buffer.from(JSON.stringify({ model: 'model-legacy', messages: [] })),
      })

      assert.equal(buyer.captured[0]?.path, '/v1/messages', 'path should be preserved')
      assert.equal(buyer.captured[0]?.headers['profile-version'], '2023-06-01', 'non-hop-by-hop headers preserved')
      assert.equal(buyer.captured[0]?.headers['x-antseed-system-proxy-source'], 'api-a-profile')
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: strips oversized conversation browser headers before forwarding', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const requestBody = Buffer.from(JSON.stringify({
        action: 'next',
        model: 'auto',
        messages: [
          {
            id: 'msg-1',
            author: { role: 'user' },
            content: { content_type: 'text', parts: ['hi'] },
          },
        ],
        parent_message_id: 'client-created-root',
      }))
      const hugeHeader = 'x'.repeat(48 * 1024)
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'conversation.com',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/profile-api/conversation',
        headers: {
          'accept': 'text/event-stream',
          'content-type': 'application/json',
          'authorization': `Bearer ${hugeHeader}`,
          'cookie': `session=${hugeHeader}`,
          'x-large-profile-token': hugeHeader,
          'x-profile-route-token': hugeHeader,
        },
        body: requestBody,
      })

      assert.equal(result.statusCode, 200, 'should get 200 from buyer proxy')
      assert.equal(buyer.captured.length, 1, 'buyer proxy should receive exactly one request')

      const captured = buyer.captured[0]!
      assert.equal(captured.path, '/v1/chat/completions')
      assert.equal(captured.headers['accept'], 'text/event-stream')
      assert.equal(captured.headers['content-type'], 'application/json')
      assert.equal(captured.headers['authorization'], undefined)
      assert.equal(captured.headers['cookie'], undefined)
      assert.equal(captured.headers['x-large-profile-token'], undefined)
      assert.equal(captured.headers['x-profile-route-token'], undefined)

      const capturedBody = JSON.parse(captured.body.toString('utf8')) as {
        model: string
        messages: Array<{ role: string; content: string }>
        stream: boolean
      }
      assert.equal(capturedBody.model, 'testPeer@model-default')
      assert.deepEqual(capturedBody.messages, [{ role: 'user', content: 'hi' }])
      assert.equal(capturedBody.stream, true)
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: routes workflow requests to responses and strips browser headers', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const requestBody = Buffer.from(JSON.stringify({
        input: {
          messages: [
            {
              id: 'workflow-msg-1',
              role: 'user',
              status: 'completed',
              type: 'message',
              content: [{ annotations: [], text: 'hi', type: 'output_text' }],
            },
          ],
        },
      }))
      const hugeHeader = 'x'.repeat(48 * 1024)
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'workflow.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/profile-api/workflow',
        headers: {
          'accept': 'text/event-stream',
          'content-type': 'application/json',
          'origin': 'https://app.example.test',
          'cookie': `session=${hugeHeader}`,
          'x-workflow-distinct-id': hugeHeader,
        },
        body: requestBody,
      })

      assert.equal(result.statusCode, 200, 'should get 200 from buyer proxy')
      assert.equal(result.headers['access-control-allow-origin'], 'https://app.example.test')
      assert.equal(result.headers['access-control-allow-credentials'], 'true')
      assert.equal(result.headers['vary'], 'Origin')
      const responseText = result.body.toString('utf8')
      assert.equal(responseText.includes('"type":"response.output_text.delta"'), false)
      assert.ok(responseText.includes('"response_id":"resp_1"'))
      assert.ok(responseText.includes('"item_id":"agent-node:llm:0"'))
      assert.ok(responseText.includes('"output_index":1'))
      assert.equal(responseText.includes('"phase":"final_answer"'), false)
      assert.ok(responseText.includes('"part":{"type":"output_text","text":"","annotations":[]}'))
      assert.ok(responseText.includes('"item":{"type":"message","id":"agent-node:llm:0","role":"assistant","status":"completed","content":[]}'))
      assert.equal(buyer.captured.length, 1, 'buyer proxy should receive exactly one request')

      const captured = buyer.captured[0]!
      assert.equal(captured.path, '/v1/responses')
      assert.equal(captured.headers['accept'], 'text/event-stream')
      assert.equal(captured.headers['content-type'], 'application/json')
      assert.equal(captured.headers['cookie'], undefined)
      assert.equal(captured.headers['x-workflow-distinct-id'], undefined)

      const capturedBody = JSON.parse(captured.body.toString('utf8')) as {
        model: string
        input: Array<{ role: string; content: string }>
        stream: boolean
      }
      assert.equal(capturedBody.model, 'testPeer@model-default')
      assert.deepEqual(capturedBody.input, [{ role: 'user', content: 'hi' }])
      assert.equal(capturedBody.stream, true)
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: handles profile CORS preflight without forwarding', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy()
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'workflow.example.test',
        caCert: caKeys.certPem,
        method: 'OPTIONS',
        path: '/profile-api/workflow?agentModelId=kimi-k2-5',
        headers: {
          'origin': 'https://app.example.test',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,x-workflow-version,x-workflow-distinct-id',
        },
        body: Buffer.alloc(0),
      })

      assert.equal(result.statusCode, 204)
      assert.equal(result.headers['access-control-allow-origin'], 'https://app.example.test')
      assert.equal(result.headers['access-control-allow-credentials'], 'true')
      assert.equal(result.headers['access-control-allow-methods'], 'GET, POST, OPTIONS')
      assert.equal(result.headers['access-control-allow-headers'], 'content-type,x-workflow-version,x-workflow-distinct-id')
      assert.equal(result.headers['access-control-max-age'], '600')
      assert.equal(buyer.captured.length, 0, 'preflight should not hit buyer proxy')
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

// ── 402 → plain-text out-of-credits notice ───────────────────────────────────

function respond402PaymentRequired(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  const body = JSON.stringify({
    error: 'payment_required',
    code: 'insufficient_deposits',
    peerId: 'testPeer',
    message: 'You are out of Antseed credits for this request.',
  })
  res.writeHead(402, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    'connection': 'close',
  })
  res.end(body)
  return true
}

test('Proxy: rewrites a 402 body into a plain-text out-of-credits notice', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy(respond402PaymentRequired)
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const requestBody = Buffer.from(JSON.stringify({
        model: 'model-default',
        stream: true,
        max_tokens: 128,
        messages: [{ role: 'user', content: 'hi' }],
      }))
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'api-a.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: requestBody,
      })

      assert.equal(result.statusCode, 402, 'payment failures keep their 402 status')
      assert.ok(result.headers['content-type']?.includes('text/plain'), 'body is plain text, not JSON')
      const text = result.body.toString('utf8')
      assert.ok(text.includes('out of credits'), 'notice tells the user what happened')
      assert.ok(text.includes('Antseed Desktop'), 'notice tells the user where to fix it')
      assert.ok(!text.includes('payment_required'), 'raw error JSON never reaches the client')
      assert.ok(!text.includes('{'), 'no JSON syntax leaks into the notice')
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: rewrites non-chat 402s with the same plain-text notice', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy(respond402PaymentRequired)
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const result = await tlsHttpRequest({
        host: '127.0.0.1',
        port: proxy.innerTlsPort,
        servername: 'api-b.example.test',
        caCert: caKeys.certPem,
        method: 'POST',
        path: '/v1/audio/transcriptions',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from('raw audio'),
      })

      assert.equal(result.statusCode, 402)
      assert.ok(result.headers['content-type']?.includes('text/plain'))
      assert.ok(result.body.toString('utf8').includes('out of credits'))
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

function httpsStreamRequest(opts: {
  port: number
  servername: string
  caCert: string
  path: string
  body: Buffer
  onData?: (chunk: string) => void
  timeoutMs?: number
}): Promise<StreamingHttpOutcome> {
  return collectStreamingHttpOutcome(
    (onResponse) => https.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        servername: opts.servername,
        ca: opts.caCert,
        rejectUnauthorized: true,
        method: 'POST',
        path: opts.path,
        headers: {
          host: opts.servername,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'content-length': String(opts.body.length),
        },
      },
      onResponse,
    ),
    {
      body: opts.body,
      onData: opts.onData,
      timeoutMs: opts.timeoutMs ?? 2_000,
    },
  )
}

test('Proxy: aborts the intercepted client transfer when the buyer proxy destroys a native SSE stream mid-response', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    let releaseAbort!: () => void
    const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve })
    const buyer = await startFakeBuyerProxy((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.write('data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"partial"}}]}\n\n')
      void abortGate.then(() => {
        res.destroy()
      })
      return true
    })
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const outcome = await httpsStreamRequest({
        port: proxy.innerTlsPort,
        servername: 'api-b.example.test',
        caCert: caKeys.certPem,
        path: '/v1/chat/completions',
        body: Buffer.from(JSON.stringify({ model: 'model-default', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
        onData: () => releaseAbort(),
      })

      assert.equal(outcome.timedOut, false, 'intercepted client must not hang after buyer destroys stream')
      assert.equal(outcome.statusCode, 200)
      assert.match(outcome.body, /partial/)
      assert.equal(outcome.endedCleanly, false, 'intercepted client must not observe a clean chunked EOF')
      assert.equal(outcome.complete, false, 'intercepted response must be incomplete on abrupt upstream abort')
      assert.equal(outcome.failed, true, 'intercepted client must observe a failed/aborted transfer')
    } finally {
      releaseAbort()
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: aborts the intercepted client transfer when the buyer proxy destroys a Responses SSE stream mid-response', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    let releaseAbort!: () => void
    const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve })
    const buyer = await startFakeBuyerProxy((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.write(
        'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress"}}\n\n'
        + 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"output_index":0,"item_id":"msg_1","content_index":0,"delta":"partial"}\n\n',
      )
      void abortGate.then(() => {
        res.destroy()
      })
      return true
    })
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const outcome = await httpsStreamRequest({
        port: proxy.innerTlsPort,
        servername: 'workflow.example.test',
        caCert: caKeys.certPem,
        path: '/profile-api/workflow',
        body: Buffer.from(JSON.stringify({
          input: {
            messages: [{ role: 'user', content: [{ text: 'hi', type: 'output_text' }] }],
          },
        })),
        onData: () => releaseAbort(),
      })

      assert.equal(outcome.timedOut, false, 'intercepted Responses client must not hang after buyer destroys stream')
      assert.equal(outcome.statusCode, 200)
      assert.match(outcome.body, /partial/)
      assert.equal(outcome.endedCleanly, false, 'intercepted Responses client must not observe a clean EOF')
      assert.equal(outcome.complete, false)
      assert.equal(outcome.failed, true)
    } finally {
      releaseAbort()
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: tells a Responses client once that its stream failed when the buyer says so in a trailer', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  const partial = 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n'
    + 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_1","delta":"partial"}\n\n'
  const failed = 'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_1","status":"failed"}}\n\n'
  const completed = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[]}}\n\n'
  const incomplete = 'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"resp_1","status":"incomplete","output":[]}}\n\n'
  const workflow = { servername: 'workflow.example.test', path: '/profile-api/workflow', body: Buffer.from(JSON.stringify({ input: { messages: [{ role: 'user', content: [{ text: 'hi', type: 'output_text' }] }] } })) }
  let frames = ''
  let trailer = true
  const buyer = await startFakeBuyerProxy((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close', trailer: STREAM_ERROR_TRAILER_HEADER })
    res.write(frames)
    if (trailer) res.addTrailers({ [STREAM_ERROR_CODE_TRAILER]: 'upstream_stream_interrupted', [STREAM_ERROR_MESSAGE_TRAILER]: 'The seller did not finish' })
    res.end()
    return true
  })
  const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
  try {
    for (const [label, body, withTrailer, errors, failures, lastEvent] of [
      ['the stream itself says nothing', partial, true, 1, 0, null],
      ['the stream already said it', partial + failed, true, 0, 1, null],
      ['an error event whose data loses its name', partial + 'event: error\ndata: [DONE]\n\n', true, 1, 0, null],
      ['a failure event whose data loses its name', partial + 'event: response.failed\ndata: [DONE]\n\n', true, 1, 0, null],
      ['a last event clients cannot read', partial + 'event: response.completed\ndata: {\n\n', true, 1, 0, 'event: response.completed'],
      ['its last event came before the failure', partial + completed, true, 1, 0, null],
      ['so did an incomplete answer, and [DONE]', partial + incomplete + 'data: [DONE]\n\n', true, 1, 0, null],
      ['the stream said it after its last event', partial + completed + failed, true, 0, 1, null],
      ['the stream said it with no event name', partial + 'data: {"error":{"message":"The seller did not finish"}}\n\n', true, 1, 0, null],
      ['the same, then response.failed', partial + 'data: {"error":{"message":"The seller did not finish"}}\n\n' + failed, true, 1, 0, null],
      ['response.failed twice', partial + failed + failed, true, 0, 1, null],
      ['the same after its last event', partial + completed + 'data: {"error":{"message":"The seller did not finish"}}\n\n', true, 1, 0, null],
      ['no trailer', partial, false, 0, 0, null],
      ['no trailer, and response.failed again after the last event', partial + failed + completed + failed, false, 0, 1, null],
      ['no trailer, and an error after response.failed and the last event', partial + failed + completed + 'event: error\ndata: {"type":"error","message":"again"}\n\n', false, 0, 1, null],
    ] as const) {
      frames = body
      trailer = withTrailer
      const outcome = await httpsStreamRequest({ port: proxy.innerTlsPort, caCert: caKeys.certPem, ...workflow })
      assert.equal(outcome.endedCleanly, true, label)
      assert.match(outcome.body, /partial/, label)
      assert.equal(outcome.body.split('event: error\n').length - 1, errors, label)
      assert.equal(outcome.body.split('event: response.failed\n').length - 1, failures, label)
      assert.equal(outcome.body.split('The seller did not finish').length - 1, errors, label)
      assert.equal(outcome.body.match(/event: response\.(completed|incomplete)/)?.[0] ?? null, lastEvent, label)
    }
    // Without the trailer the answer is whole: its last event, and what follows it, arrive in order.
    trailer = false
    for (const last of [completed, incomplete]) {
      frames = partial + last + 'data: [DONE]\n\n'
      const outcome = await httpsStreamRequest({ port: proxy.innerTlsPort, caCert: caKeys.certPem, ...workflow })
      assert.equal(outcome.endedCleanly, true)
      assert.match(outcome.body, /partial[^]*event: response\.(completed|incomplete)\n[^\n]*\n\ndata: \[DONE\]\n\n$/)
      assert.doesNotMatch(outcome.body, /event: error/)
    }
  } finally {
    await proxy.stop()
    await buyer.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: gives up on a Responses stream that goes on after its last event, and lets go of the buyer', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  let tail: string[] = []
  let buyerClosed!: () => void
  const buyer = await startFakeBuyerProxy((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n')
    res.write('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n')
    // It never ends by itself.
    for (const part of tail) res.write(part)
    res.once('close', buyerClosed)
    return true
  })
  const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
  try {
    for (tail of [
      [': ping\n\n'.repeat(2_000)],
      // An event with no blank line after it.
      ['data: ', ...Array.from({ length: 20 }, () => 'x'.repeat(64 * 1024))],
    ]) {
      const closed = new Promise<void>((resolve) => { buyerClosed = resolve })
      const outcome = await httpsStreamRequest({ port: proxy.innerTlsPort, caCert: caKeys.certPem, servername: 'workflow.example.test', path: '/profile-api/workflow', body: Buffer.from(JSON.stringify({ input: { messages: [{ role: 'user', content: [{ text: 'hi', type: 'output_text' }] }] } })) })
      assert.equal(outcome.timedOut, false)
      assert.equal(outcome.endedCleanly, true)
      assert.match(outcome.body, /partial[^]*\n\nevent: error\ndata: [^\n]*"code":"stream_tail_limit"[^\n]*\n\n$/)
      assert.doesNotMatch(outcome.body, /response\.completed|: ping|xxx/)
      await closed
    }
  } finally {
    await proxy.stop()
    await buyer.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: tells the client of a conversation that a stream with no event in it failed', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  let breaksOff = false
  const buyer = await startFakeBuyerProxy((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    res.flushHeaders()
    if (breaksOff) setTimeout(() => res.destroy(), 20)
    else res.end()
    return true
  })
  const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
  const conversation = { servername: 'conversation.com', path: '/profile-api/conversation', body: Buffer.from(JSON.stringify({ model: 'model-default', conversation_id: 'conv-none-1', parent_message_id: 'parent-1', messages: [{ id: 'user-1', author: { role: 'user' }, content: { parts: ['hi'] } }] })) }
  try {
    for (breaksOff of [false, true]) {
      const outcome = await httpsStreamRequest({ port: proxy.innerTlsPort, caCert: caKeys.certPem, ...conversation })
      assert.match(outcome.body, /"error":"[^"]+"/)
      assert.doesNotMatch(outcome.body, /finished_successfully/)
    }
  } finally {
    await proxy.stop()
    await buyer.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: tells the client of a conversation how the stream ended once, and only when the buyer has', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  const text = 'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'
  const stop = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
  const done = 'data: [DONE]\n\n'
  const error = 'data: {"error":{"message":"upstream failed"}}\n\n'
  let frames = ''
  let end: 'whole' | 'trailer' | 'broken' = 'whole'
  const buyer = await startFakeBuyerProxy((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close', trailer: STREAM_ERROR_TRAILER_HEADER })
    res.write(frames)
    if (end === 'broken') {
      setTimeout(() => res.destroy(), 20)
      return true
    }
    if (end === 'trailer') res.addTrailers({ [STREAM_ERROR_CODE_TRAILER]: 'upstream_stream_interrupted', [STREAM_ERROR_MESSAGE_TRAILER]: 'The seller did not finish' })
    res.end()
    return true
  })
  const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
  const conversation = { servername: 'conversation.com', path: '/profile-api/conversation', body: Buffer.from(JSON.stringify({ model: 'model-default', conversation_id: 'conv-end-1', parent_message_id: 'parent-1', messages: [{ id: 'user-1', author: { role: 'user' }, content: { parts: ['hi'] } }] })) }
  try {
    for (const [label, body, ending, told] of [
      ['a failure after the finish reason', text + stop, 'trailer', /"error":"The seller did not finish"/],
      ['a failure after [DONE]', text + stop + done, 'trailer', /"error":"The seller did not finish"/],
      ['an error in the stream after its end', text + stop + done + error, 'whole', /"error":"upstream failed"/],
      ['an error in the stream after its end, and the trailer', text + stop + done + error, 'trailer', /"error":"upstream failed"/],
      ['a connection that breaks after the end', text + stop + done, 'broken', /"error":"[^"]+"/],
      ['a whole answer', text + stop + done, 'whole', null],
      ['a whole answer with no [DONE]', text + stop, 'whole', null],
      ['text after the end is no part of it', text + stop + text + done, 'whole', null],
    ] as const) {
      frames = body
      end = ending
      const outcome = await httpsStreamRequest({ port: proxy.innerTlsPort, caCert: caKeys.certPem, ...conversation })
      assert.equal(outcome.endedCleanly, true, label)
      assert.match(outcome.body, /^data: [^\n]*"parts":\["partial"\][^\n]*"status":"in_progress"/, label)
      assert.equal(outcome.body.split('"error":"').length - 1, told ? 1 : 0, label)
      if (told) assert.match(outcome.body, told, label)
      assert.equal(outcome.body.split('"status":"finished_successfully"').length - 1, told ? 0 : 1, label)
      assert.doesNotMatch(outcome.body, /partialpartial/, label)
      assert.equal(outcome.body.split(done).length - 1, 1, label)
      assert.ok(outcome.body.endsWith(done), label)
    }
  } finally {
    await proxy.stop()
    await buyer.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: passes on the trailer that says a stream failed, and no other', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  const failure = { [STREAM_ERROR_CODE_TRAILER]: 'upstream_stream_interrupted', [STREAM_ERROR_MESSAGE_TRAILER]: 'The seller did not finish' }
  let head: http.OutgoingHttpHeaders = {}
  let trailers: http.OutgoingHttpHeaders = {}
  const buyer = await startFakeBuyerProxy((_req, res) => {
    res.writeHead(200, { connection: 'close', ...head })
    res.write(partial)
    res.addTrailers(trailers)
    res.end()
    return true
  })
  const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
  const chat = { servername: 'api-b.example.test', path: '/v1/chat/completions', body: Buffer.from(JSON.stringify({ model: 'model-default', stream: true, messages: [{ role: 'user', content: 'hi' }] })) }
  const workflow = { servername: 'workflow.example.test', path: '/profile-api/workflow', body: Buffer.from(JSON.stringify({ input: { messages: [{ role: 'user', content: [{ text: 'hi', type: 'output_text' }] }] } })) }
  const sse = { 'content-type': 'text/event-stream' }
  const ours = { trailer: STREAM_ERROR_TRAILER_HEADER }
  try {
    for (const [label, request, headers, sent, announced, received] of [
      ['a stream that failed', chat, { ...sse, ...ours }, failure, STREAM_ERROR_TRAILER_HEADER, failure],
      ['a stream that finished', chat, { ...sse, ...ours }, {}, STREAM_ERROR_TRAILER_HEADER, {}],
      ['a failed reply to a Responses route that is no event stream', workflow, { 'content-type': 'application/json', ...ours }, failure, STREAM_ERROR_TRAILER_HEADER, failure],
      ['another trailer beside it', chat, { ...sse, trailer: `X-Example-Note, ${STREAM_ERROR_TRAILER_HEADER}` }, { ...failure, 'x-example-note': 'not for clients' }, STREAM_ERROR_TRAILER_HEADER, failure],
      ['only another trailer', chat, { ...sse, trailer: 'x-example-note' }, { 'x-example-note': 'not for clients' }, undefined, {}],
    ] as const) {
      head = headers
      trailers = sent
      const outcome = await httpsStreamRequest({ port: proxy.innerTlsPort, caCert: caKeys.certPem, ...request })
      assert.equal(outcome.statusCode, 200, label)
      assert.equal(outcome.endedCleanly, true, label)
      assert.equal(outcome.body, partial, label)
      assert.equal(outcome.headers['trailer'], announced, label)
      assert.deepEqual({ ...outcome.trailers }, received, label)
    }

    // An HTTP/1.0 client has no trailers: its connection is cut, without the closing message of TLS.
    head = { ...sse, ...ours }
    for (const [sent, whole] of [[failure, false], [{}, true]] as const) {
      trailers = sent
      let served: tls.TLSSocket | undefined
      ;(proxy as any).innerTlsServer.once('secureConnection', (socket: tls.TLSSocket) => { served = socket })
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = tls.connect({ host: '127.0.0.1', port: proxy.innerTlsPort, servername: chat.servername, ca: caKeys.certPem }, () => {
          socket.write(`POST ${chat.path} HTTP/1.0\r\nHost: ${chat.servername}\r\nContent-Type: application/json\r\nContent-Length: ${chat.body.length}\r\n\r\n`)
          socket.write(chat.body)
        })
        let text = ''
        socket.setEncoding('utf8')
        socket.setTimeout(3_000, () => reject(new Error('no whole reply in time')))
        socket.on('data', (chunk) => { text += chunk })
        socket.once('error', () => {})
        socket.once('close', () => resolve(text))
      })
      assert.doesNotMatch(reply, /trailer|x-antseed-stream-error/i)
      assert.equal(served?.writableFinished, whole)
      if (whole) assert.ok(reply.endsWith(partial))
    }
  } finally {
    await proxy.stop()
    await buyer.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Proxy: omits the stream error trailer on HEAD, 204 and 304 replies without throwing', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  let rawReply = ''
  const buyer = await startFakeBuyerProxy((_req, res) => {
    res.socket?.end(rawReply)
    return true
  })
  const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
  const uncaught: Error[] = []
  const onUncaught = (err: Error) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  try {
    for (const [label, method, path, expectedStatus, wire] of [
      ['HEAD 200', 'HEAD', '/v1/chat/completions', 200, `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTrailer: ${STREAM_ERROR_TRAILER_HEADER}\r\nConnection: close\r\n\r\n`],
      ['GET 204', 'GET', '/v1/chat/completions', 204, `HTTP/1.1 204 No Content\r\nTrailer: ${STREAM_ERROR_TRAILER_HEADER}\r\nConnection: close\r\n\r\n`],
      ['GET 304', 'GET', '/v1/chat/completions', 304, `HTTP/1.1 304 Not Modified\r\nTrailer: ${STREAM_ERROR_TRAILER_HEADER}\r\nConnection: close\r\n\r\n`],
    ] as const) {
      rawReply = wire
      uncaught.length = 0
      const result = await new Promise<{ statusCode: number; trailer: string | undefined }>((resolve, reject) => {
        const req = https.request({
          hostname: '127.0.0.1',
          port: proxy.innerTlsPort,
          servername: 'api-b.example.test',
          ca: caKeys.certPem,
          method,
          path,
          headers: { host: 'api-b.example.test' },
        }, (res) => {
          res.resume()
          res.once('end', () => resolve({ statusCode: res.statusCode ?? 0, trailer: res.headers['trailer'] }))
        })
        req.setTimeout(2_000, () => req.destroy(new Error(`timed out on ${label}`)))
        req.once('error', reject)
        req.end()
      })
      assert.deepEqual(uncaught, [], label)
      assert.equal(result.statusCode, expectedStatus, label)
      assert.equal(result.trailer, undefined, label)
    }
  } finally {
    process.off('uncaughtException', onUncaught)
    await proxy.stop()
    await buyer.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('ConversationSseAdapter: emits error event and suppresses finished_successfully on translated Chat Completions error frames', () => {
  const ctx = {
    conversationId: 'conv-err-1',
    parentMessageId: 'parent-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  }

  const adapter = new ConversationSseAdapter(ctx)
  const deltaChunk = Buffer.from(
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
  )
  const errorChunk = Buffer.from(
    'data: {"error":{"message":"Response exceeded local stream buffer limit","type":"buyer_stream_limit"}}\n\n',
  )
  const output = [
    ...adapter.feed(deltaChunk, false),
    ...adapter.feed(errorChunk, false),
    ...adapter.feed(Buffer.alloc(0), true),
  ].map((chunk) => chunk.toString('utf8')).join('')

  assert.match(output, /"parts":\["partial"\]/)
  assert.match(output, /"error":"Response exceeded local stream buffer limit"/)
  assert.equal(output.includes('"status":"finished_successfully"'), false, output)

  const stringErrorAdapter = new ConversationSseAdapter(ctx)
  const stringOut = [
    ...stringErrorAdapter.feed(Buffer.from('data: {"error":"plain upstream failure"}\n\n'), false),
    ...stringErrorAdapter.feed(Buffer.alloc(0), true),
  ].map((chunk) => chunk.toString('utf8')).join('')
  assert.match(stringOut, /"error":"plain upstream failure"/)
  assert.equal(stringOut.includes('"status":"finished_successfully"'), false, stringOut)

  const emptyErrorAdapter = new ConversationSseAdapter(ctx)
  const emptyOut = [
    ...emptyErrorAdapter.feed(Buffer.from('data: {"error":{"message":""}}\n\n'), false),
    ...emptyErrorAdapter.feed(Buffer.alloc(0), true),
  ].map((chunk) => chunk.toString('utf8')).join('')
  assert.match(emptyOut, /"error":"Buyer proxy returned an error\."/)
  assert.equal(emptyOut.includes('"status":"finished_successfully"'), false, emptyOut)

  for (const error of ['null', '{}', '[]', '""']) {
    const text = new ConversationSseAdapter(ctx)
      .feed(Buffer.from(`${deltaChunk}data: {"error":${error}}\n\ndata: [DONE]\n\n`), true).join('')
    assert.match(text, /"error":"Buyer proxy returned an error\."/, error)
    assert.equal(text.includes('"status":"finished_successfully"'), false, text)
  }
  const failedChoice = new ConversationSseAdapter(ctx)
    .feed(Buffer.from('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"error"}]}\n\ndata: [DONE]\n\n'), true).join('')
  assert.match(failedChoice, /"error":"Buyer proxy returned an error\."/)
  assert.equal(failedChoice.includes('"status":"finished_successfully"'), false, failedChoice)
  // A choice's own error is the seller's text.
  for (const error of ['{"message":"choice failed"}', '"choice failed"']) {
    const text = new ConversationSseAdapter(ctx)
      .feed(Buffer.from(`data: {"choices":[{"delta":{},"finish_reason":"error","error":${error}}]}\n\n`), true).join('')
    assert.match(text, /"error":"Buyer proxy returned an error\."/)
    assert.doesNotMatch(text, /choice failed/)
  }
  for (const error of ['null', '""']) {
    const text = new ConversationSseAdapter(ctx)
      .feed(Buffer.from(`data: {"error":${error},"choices":[{"delta":{"content":"whole"},"finish_reason":"stop"}]}\n\n`), true).join('')
    assert.match(text, /"status":"finished_successfully"/, `an error of ${error} beside the answer is none`)
  }

  const eventErrorAdapter = new ConversationSseAdapter(ctx)
  const eventErrorOut = [
    ...eventErrorAdapter.feed(Buffer.from('event: error\ndata: Upstream stream failed\n\n'), false),
    ...eventErrorAdapter.feed(Buffer.alloc(0), true),
  ].map((chunk) => chunk.toString('utf8')).join('')
  assert.match(eventErrorOut, /"error":"Upstream stream failed"/)
  assert.equal(eventErrorOut.includes('"status":"finished_successfully"'), false, eventErrorOut)

  const typedErrorAdapter = new ConversationSseAdapter(ctx)
  const typedErrorOut = [
    ...typedErrorAdapter.feed(Buffer.from('data: {"type":"error","message":"Typed upstream failure"}\n\n'), false),
    ...typedErrorAdapter.feed(Buffer.alloc(0), true),
  ].map((chunk) => chunk.toString('utf8')).join('')
  assert.match(typedErrorOut, /"error":"Typed upstream failure"/)
  assert.equal(typedErrorOut.includes('"status":"finished_successfully"'), false, typedErrorOut)

  const emptyEventErrorAdapter = new ConversationSseAdapter(ctx)
  const emptyEventErrorOut = [
    ...emptyEventErrorAdapter.feed(Buffer.from('event: error\ndata:\n\n'), false),
    ...emptyEventErrorAdapter.feed(Buffer.alloc(0), true),
  ].map((chunk) => chunk.toString('utf8')).join('')
  assert.match(emptyEventErrorOut, /"error":"Buyer proxy returned an error\."/)
  assert.equal(emptyEventErrorOut.includes('"status":"finished_successfully"'), false, emptyEventErrorOut)
})

test('Proxy: surfaces translated Chat Completions buffer-limit error frames to conversation clients without finished_successfully', { timeout: 15_000 }, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'antseed-proxy-test-'))
  try {
    const buyer = await startFakeBuyerProxy((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.write('data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n')
      res.write('data: {"error":{"message":"Response exceeded local stream buffer limit","type":"buyer_stream_limit"}}\n\n')
      res.end()
      return true
    })
    const { proxy, caKeys } = await makeProxy(tmpDir, buyer.port)
    try {
      const outcome = await httpsStreamRequest({
        port: proxy.innerTlsPort,
        servername: 'conversation.com',
        caCert: caKeys.certPem,
        path: '/profile-api/conversation',
        body: Buffer.from(JSON.stringify({
          model: 'model-default',
          conversation_id: 'conv-limit-1',
          parent_message_id: 'parent-1',
          messages: [{ id: 'user-1', author: { role: 'user' }, content: { parts: ['hi'] } }],
        })),
      })

      assert.equal(outcome.timedOut, false)
      assert.equal(outcome.statusCode, 200)
      assert.equal(outcome.endedCleanly, true)
      assert.match(outcome.body, /"parts":\["partial"\]/)
      assert.match(outcome.body, /"error":"Response exceeded local stream buffer limit"/)
      assert.equal(outcome.body.includes('"status":"finished_successfully"'), false, outcome.body)
    } finally {
      await proxy.stop()
      await buyer.close()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
