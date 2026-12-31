import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import {
  deriveSession,
  hasEarlierTurns,
  extractConversationIdentity,
  isCompletionRequestPath,
  isTitleGenerationRequest,
  storedReference,
  withUpstreamSessionHeader,
  type SessionHashScope,
} from './conversation-identity.js'

const CURSOR_ENVIRONMENT = `<user_info>
OS Version: darwin 25.2.0
Shell: zsh
Workspace Path: unknown
Is directory a git repo: No
Today's Date: August 25, 2026
</user_info>
<dynamic_tool_catalog>machine-generated tool instructions</dynamic_tool_catalog>`

const cursorQuery = (prompt: string, time = '5:01 PM'): string => `<timestamp>Tuesday, Aug 25, 2026, ${time} (UTC+3)</timestamp>
<user_query>
${prompt}
</user_query>`

test('isCompletionRequestPath matches API turn endpoints', () => {
  assert.equal(isCompletionRequestPath('/v1/messages'), true)
  assert.equal(isCompletionRequestPath('/v1/messages?beta=true'), true)
  assert.equal(isCompletionRequestPath('/v1/chat/completions'), true)
  assert.equal(isCompletionRequestPath('/v1/completions'), true)
  assert.equal(isCompletionRequestPath('/v1/responses'), true)
  assert.equal(isCompletionRequestPath('/v1/models'), false)
  assert.equal(isCompletionRequestPath('/_antseed/route'), false)
})

test('claude code identity comes from x-claude-code-session-id', () => {
  const identity = extractConversationIdentity({
    'user-agent': 'claude-cli/2.1.216 (external, sdk-cli)',
    'x-claude-code-session-id': '43ddc5e7-0b8e-491f-a5d1-f2a6854f689d',
  }, null)
  assert.deepEqual(identity, {
    tool: 'claude-code',
    sessionKey: '43ddc5e7-0b8e-491f-a5d1-f2a6854f689d',
    parentSessionKey: null,
    namedByClient: true,
    isUserThread: true,
  })
})

test('system proxy source profile wins over SDK client identity for intercepted traffic', () => {
  const identity = extractConversationIdentity({
    'user-agent': 'claude-cli/2.1.216 (external, sdk-cli)',
    'x-antseed-system-proxy-source': 'custom-api-anthropic-com',
    'x-claude-code-session-id': '43ddc5e7-0b8e-491f-a5d1-f2a6854f689d',
  }, null)
  assert.deepEqual(identity, {
    tool: 'custom-api-anthropic-com',
    sessionKey: '43ddc5e7-0b8e-491f-a5d1-f2a6854f689d',
    parentSessionKey: null,
    namedByClient: true,
    isUserThread: true,
  })
})

test('turn metadata marks a tool-opened thread as not a user chat', () => {
  const meta = (threadSource: string): string => JSON.stringify({
    thread_id: '019f9adc-ad46-7ba1-bdfc-b9612c116462',
    request_kind: 'turn',
    thread_source: threadSource,
  })
  const headers = (turnMetadata: string): Record<string, string> => ({
    'originator': 'Codex Desktop',
    'thread-id': '019f9adc-ad46-7ba1-bdfc-b9612c116462',
    'x-codex-turn-metadata': turnMetadata,
  })
  // Codex titles a new chat from a system thread of its own.
  assert.equal(extractConversationIdentity(headers(meta('system')), null)?.isUserThread, false)
  assert.equal(extractConversationIdentity(headers(meta('user')), null)?.isUserThread, true)
  // Missing, unparseable or silent metadata is taken as a user chat.
  assert.equal(extractConversationIdentity(headers('{not json'), null)?.isUserThread, true)
  assert.equal(extractConversationIdentity(headers('{}'), null)?.isUserThread, true)
  assert.equal(extractConversationIdentity({ 'thread-id': 't1' }, null)?.isUserThread, true)
})

test('user-agent product token identifies the tool generically', () => {
  const identity = extractConversationIdentity(
    { 'user-agent': 'claude-cli/2.1.216 (external, sdk-cli)' },
    { metadata: { user_id: JSON.stringify({ device_id: 'abc', session_id: 'sess-123' }) } },
  )
  assert.equal(identity?.tool, 'claude-cli')
  assert.equal(identity?.sessionKey, 'sess-123')
})

test('originator header names the client and thread-id wins as session key', () => {
  const identity = extractConversationIdentity({
    'originator': 'codex_exec',
    'user-agent': 'codex_exec/0.138.0 (Mac OS 26.2.0; arm64)',
    'session-id': '019f83b7-0e98-7bc0-9d74-afd5e8844b76',
    'thread-id': '019f83b7-0e98-7bc0-9d74-afd5e8844b76',
  }, null)
  assert.equal(identity?.tool, 'codex-exec')
  assert.equal(identity?.sessionKey, '019f83b7-0e98-7bc0-9d74-afd5e8844b76')
})

test('prompt_cache_key body field works as the session key fallback', () => {
  const identity = extractConversationIdentity(
    { 'user-agent': 'codex_exec/0.138.0' },
    { prompt_cache_key: '019f83b8-2914-7c90-94e6-3b5fc34335cd' },
  )
  assert.equal(identity?.tool, 'codex-exec')
  assert.equal(identity?.sessionKey, '019f83b8-2914-7c90-94e6-3b5fc34335cd')
})

test('opencode identity uses x-session-id and carries the parent session', () => {
  const identity = extractConversationIdentity({
    'user-agent': 'opencode/1.2.3',
    'x-session-id': 'ses_abc',
    'x-session-affinity': 'ses_abc',
    'x-parent-session-id': 'ses_parent',
  }, null)
  assert.deepEqual(identity, { tool: 'opencode', sessionKey: 'ses_abc', namedByClient: true, parentSessionKey: 'ses_parent', isUserThread: true })
})

test('any x-<tool>-session-id header identifies the tool generically', () => {
  const identity = extractConversationIdentity({
    'user-agent': 'SomeNewTool/0.1',
    'x-cursor-session-id': 'sess-42',
  }, null)
  assert.deepEqual(identity, { tool: 'cursor', sessionKey: 'sess-42', namedByClient: true, parentSessionKey: null, isUserThread: true })
})

test('x-parent-session-id is never mistaken for a tool session header', () => {
  const identity = extractConversationIdentity({
    'user-agent': 'opencode/1.0',
    'x-session-id': 'ses_child',
    'x-parent-session-id': 'ses_parent',
  }, null)
  assert.deepEqual(identity, { tool: 'opencode', sessionKey: 'ses_child', namedByClient: true, parentSessionKey: 'ses_parent', isUserThread: true })
})

test('requests without any identity return null', () => {
  assert.equal(extractConversationIdentity({ 'user-agent': 'curl/8.0' }, { model: 'x' }), null)
  assert.equal(extractConversationIdentity({}, null), null)
})

test('identified clients without a session id get a stable synthetic conversation key', () => {
  const firstRequest = {
    model: 'antseed',
    messages: [
      { role: 'system', content: 'You are Hermes.' },
      { role: 'user', content: 'Refactor the payment service.' },
    ],
  }
  const laterRequest = {
    ...firstRequest,
    messages: [
      ...firstRequest.messages,
      { role: 'assistant', content: 'I will inspect it.' },
      { role: 'user', content: 'Start with the retry logic.' },
    ],
  }
  const first = extractConversationIdentity({ originator: 'hermes' }, firstRequest)
  const later = extractConversationIdentity({ originator: 'hermes' }, laterRequest)
  assert.equal(first?.tool, 'hermes')
  assert.match(first?.sessionKey ?? '', /^synthetic-[0-9a-f]{32}$/)
  assert.equal(later?.sessionKey, first?.sessionKey)
})

test('whether the client named its session is told by where the key came from, not by how it looks', () => {
  const body = { messages: [{ role: 'user', content: 'Refactor the payment service.' }] }
  const named = (headers: Record<string, string>, extra: Record<string, unknown> = {}) => extractConversationIdentity({ originator: 'some-tool', ...headers }, { ...body, ...extra })?.namedByClient
  assert.equal(named({}), false)
  for (const headers of [{ 'x-session-id': 'synthetic-job-1' }, { 'x-tool-session-id': 'synthetic-job-1' }, { session_id: 'synthetic-job-1' }] as Array<Record<string, string>>) {
    assert.equal(named(headers), true, JSON.stringify(headers))
  }
  assert.equal(named({}, { prompt_cache_key: 'synthetic-job-1' }), true)
})

test('cursor synthetic conversation keys use the prompt after the environment preamble', () => {
  const headers = {
    'user-agent': 'Cursor/1.0',
    // Covers older tunnel gateways which forwarded Cursor's User-Agent but
    // stamped every request with the generic public-tunnel source.
    'x-antseed-system-proxy-source': 'public-tunnel',
  }
  const first = extractConversationIdentity(headers, {
    messages: [
      { role: 'user', content: CURSOR_ENVIRONMENT },
      { role: 'user', content: cursorQuery('Fix the login bug.') },
    ],
  })
  const later = extractConversationIdentity(headers, {
    messages: [
      { role: 'user', content: CURSOR_ENVIRONMENT },
      { role: 'user', content: cursorQuery('Fix the login bug.') },
      { role: 'assistant', content: 'I will inspect it.' },
      { role: 'user', content: cursorQuery('Start with auth.ts.', '5:02 PM') },
    ],
  })
  const otherChat = extractConversationIdentity(headers, {
    messages: [
      { role: 'user', content: CURSOR_ENVIRONMENT },
      // The prompt can be identical in two newly-opened chats. Cursor's
      // retained first-turn timestamp distinguishes them on later requests.
      { role: 'user', content: cursorQuery('Fix the login bug.', '5:03 PM') },
    ],
  })
  assert.equal(first?.tool, 'cursor')
  assert.match(first?.sessionKey ?? '', /^synthetic-[0-9a-f]{32}$/)
  assert.equal(later?.sessionKey, first?.sessionKey)
  assert.notEqual(otherChat?.sessionKey, first?.sessionKey)
})

test('Cursor User-Agent creates identity without a tunnel source header', () => {
  const identity = extractConversationIdentity({ 'user-agent': 'Cursor/1.0' }, {
    messages: [
      { role: 'user', content: CURSOR_ENVIRONMENT },
      { role: 'user', content: [{ type: 'text', text: cursorQuery('hi') }] },
    ],
  })

  assert.equal(identity?.tool, 'cursor')
  assert.match(identity?.sessionKey ?? '', /^synthetic-[0-9a-f]{32}$/)
})

test('a gateway\'s mark for a client it can\'t name does not make a plain SDK call a chat', () => {
  const body = { messages: [{ role: 'user', content: 'Refactor the payment service.' }] }
  const gateway = { 'user-agent': 'OpenAI/Python 1.99.0', 'x-antseed-system-proxy-source': 'public-tunnel' }
  assert.equal(extractConversationIdentity(gateway, body), null)
  // A session the client names, and an app the system proxy names, still make one.
  assert.equal(extractConversationIdentity({ ...gateway, 'x-session-id': 'chat-1' }, body)?.sessionKey, 'chat-1')
  assert.equal(extractConversationIdentity(gateway, { ...body, prompt_cache_key: 'chat-2' })?.sessionKey, 'chat-2')
  assert.match(extractConversationIdentity({ ...gateway, 'x-antseed-system-proxy-source': 'hermes' }, body)?.sessionKey ?? '', /^synthetic-/)
})

test('a literal session_id header names the session when nothing else does', () => {
  const body = { messages: [{ role: 'user', content: 'Refactor the payment service.' }] }
  const key = (headers: Record<string, string>, extra: Record<string, unknown> = {}) => extractConversationIdentity(headers, { ...body, ...extra })?.sessionKey
  const gateway = { 'user-agent': 'OpenAI/Python 1.99.0', 'x-antseed-system-proxy-source': 'public-tunnel', session_id: 'chat-1' }
  assert.equal(key(gateway), 'chat-1')
  assert.equal(key({ ...gateway, session_id: 'chat-2' }), 'chat-2')
  assert.equal(key({ 'user-agent': 'OpenAI/Python 1.99.0', session_id: ' chat-1 ' }), 'chat-1')
  // The names read before keep their keys.
  assert.equal(key({ ...gateway, 'session-id': 'dashed' }), 'dashed')
  assert.equal(key(gateway, { prompt_cache_key: 'cache-key' }), 'cache-key')
  for (const client of [{ 'user-agent': 'Cursor/1.0' }, { originator: 'hermes' }] as Array<Record<string, string>>) {
    const { session_id: _, ...unnamed }: Record<string, string> = { ...gateway, ...client }
    assert.match(key(unnamed) ?? '', /^synthetic-/)
    assert.equal(key({ ...unnamed, session_id: ' ' }), key(unnamed))
    // Two chats of a named client that open alike are told apart by it.
    assert.deepEqual([key({ ...gateway, ...client }), key({ ...gateway, ...client, session_id: 'chat-2' })], ['chat-1', 'chat-2'])
  }
})

test('synthetic conversation keys ignore title-only housekeeping requests', () => {
  assert.equal(extractConversationIdentity({ originator: 'hermes' }, {
    messages: [{ role: 'user', content: 'Generate a title for this conversation:' }],
  }), null)
})

test('claude desktop title housekeeping is recognized', () => {
  // Claude Desktop fires this from a session id of its own; without the
  // prefix it becomes a phantom chat row per new Claude conversation.
  const body = {
    messages: [{
      role: 'user',
      content: 'You are coming up with a succinct title for an agent chat session based on the messages so far.',
    }],
  }
  assert.equal(isTitleGenerationRequest(body), true)
})

test('title turns are recognised so they cannot define a chat model', () => {
  // OpenCode's verbatim shape: the instruction is its own leading message and
  // the conversation being titled follows it, on the chat's own session id.
  assert.equal(isTitleGenerationRequest({
    messages: [
      { role: 'user', content: 'Generate a title for this conversation:\n' },
      { role: 'user', content: 'hi' },
    ],
  }), true)
  // Claude Code's phrasing, as a Responses-style item list.
  assert.equal(isTitleGenerationRequest({
    input: [{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Please write a 5-10 word title for the following conversation' }],
    }],
  }), true)
  // T3 Code's Claude agent title prompt.
  assert.equal(isTitleGenerationRequest({
    messages: [{ role: 'user', content: 'You write concise thread titles for a coding chat.' }],
  }), true)
  // Factory/Droid puts the real first user message in the user role. Its
  // title-specific system text follows a shared provider preamble, so the
  // marker is not at the start of the instruction block.
  const droidTitleRequest = {
    messages: [
      {
        role: 'system',
        content: `Shared provider compatibility preamble.
You are a helper that generates concise session titles for a session picker.
Input: one user message from the start of a session.`,
      },
      { role: 'user', content: 'wowow' },
    ],
  }
  assert.equal(isTitleGenerationRequest(droidTitleRequest), true)

  assert.equal(isTitleGenerationRequest({
    instructions: `Shared provider compatibility preamble.
You are a helper that generates concise session titles for a session picker.`,
    input: 'wowow',
  }), true)
  assert.equal(isTitleGenerationRequest({
    input: [{
      type: 'message',
      role: 'developer',
      content: 'You are a helper that generates concise session titles for a session picker.',
    }],
  }), true)
})

test('real turns are not mistaken for title turns', () => {
  assert.equal(isTitleGenerationRequest({ messages: [{ role: 'user', content: 'hi' }] }), false)
  // Only the leading message counts — a later turn quoting the instruction
  // (it is in the history once titling ran) is still a real turn.
  assert.equal(isTitleGenerationRequest({
    messages: [
      { role: 'system', content: 'You are a helpful coding assistant.' },
      { role: 'user', content: 'fix the failing tests' },
      { role: 'user', content: 'Generate a title for this conversation:' },
    ],
  }), false)
  // Broad title phrasing in instructions is not enough; instruction-role
  // detection deliberately uses only exact known housekeeping markers.
  assert.equal(isTitleGenerationRequest({
    instructions: 'Generate a title for this session',
    input: 'wowow',
  }), false)
  assert.equal(isTitleGenerationRequest({
    messages: [
      { role: 'system', content: 'Generate a title for this session' },
      { role: 'user', content: 'wowow' },
    ],
  }), false)
  assert.equal(isTitleGenerationRequest(null), false)
  assert.equal(isTitleGenerationRequest({ model: 'x' }), false)
})

test('upstream session header: the conversation key under session_id, whatever the client called it', () => {
  const sessionOf = (headers: Record<string, string>, body: Record<string, unknown> | null) => {
    const identity = extractConversationIdentity(headers, body)
    assert.ok(identity)
    return withUpstreamSessionHeader(headers, identity.sessionKey)['session_id']
  }
  // A dash header, as Codex sends it and as a reverse proxy keeps it.
  assert.equal(sessionOf({ 'session-id': 'codex-1' }, null), 'codex-1')
  assert.equal(sessionOf({ 'x-session-id': 'oc-1' }, null), 'oc-1')
  // Only the body says it: OpenAI prompt_cache_key, Claude Code metadata.
  assert.equal(sessionOf({}, { prompt_cache_key: 'pi-1', input: 'hi' }), 'pi-1')
  assert.equal(sessionOf({}, { metadata: { user_id: JSON.stringify({ session_id: 'cc-1' }) } }), 'cc-1')
})

test('upstream session header: a client session_id is kept as sent', () => {
  const headers = { Session_id: 'client', 'x-session-id': 'other' }
  const identity = extractConversationIdentity(headers, null)
  assert.ok(identity)
  assert.equal(withUpstreamSessionHeader(headers, identity.sessionKey), headers)
})

test('a request carries earlier turns when it has an answered assistant message, a tool call or a previous response', () => {
  assert.equal(hasEarlierTurns(null), false)
  assert.equal(hasEarlierTurns({ messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }] }), false)
  assert.equal(hasEarlierTurns({ input: 'hi' }), false)
  assert.equal(hasEarlierTurns({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'and?' }] }), true)
  assert.equal(hasEarlierTurns({ input: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'and?' }] }), true)
  assert.equal(hasEarlierTurns({ input: [{ type: 'function_call', name: 'read', arguments: '{}' }, { type: 'function_call_output', output: 'ok' }] }), true)
  // A trailing assistant message prefills this turn's answer.
  assert.equal(hasEarlierTurns({ messages: [{ role: 'user', content: 'list three colors' }, { role: 'assistant', content: '1.' }] }), false)
  assert.equal(hasEarlierTurns({ input: [{ role: 'user', content: 'list three colors' }, { role: 'assistant', content: '1.' }] }), false)
  assert.equal(hasEarlierTurns({ input: [{ role: 'user', content: 'and?' }], previous_response_id: 'resp_1' }), true)
})

test('an input names something stored when a file id is anywhere in an item, however deep, and a citation or a tool\'s schema is none', () => {
  const named = (item: unknown): string | null => storedReference({ input: [{ role: 'user', content: 'Hi' }, item] })
  const file = { type: 'input_file', file_id: 'file-1' }
  const output = (value: unknown) => ({ type: 'function_call_output', call_id: 'call_1', output: value })
  const nested = (levels: number): unknown => Array.from({ length: levels }).reduce<unknown>((inner) => ({ inner }), 'text')
  const ran = (more: object) => ({ type: 'code_interpreter_call', id: 'ci_1', status: 'completed', code: 'print(1)', outputs: [{ type: 'logs', logs: '1' }], ...more })
  const searched = (result: unknown, more = {}) => ({ type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['title'], results: [result], ...more })
  const found = { file_id: 'file-1', filename: 'a.txt', score: 1, text: 'Title', attributes: { page: 1 } }
  const schema = (properties: unknown) => ({ type: 'tool_search_output', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties } }] })
  const listed = (properties: unknown) => ({ type: 'mcp_list_tools', id: 'mcpl_1', server_label: 'files', tools: [{ name: 'read', input_schema: { type: 'object', properties } }] })
  const cite = (annotation: unknown, type = 'output_text') => ({ type: 'message', role: 'assistant', content: [{ type, text: 'See the plan.', annotations: [annotation] }] })

  for (const item of [
    { role: 'user', content: [{ type: 'input_text', text: 'Read it.' }, file] },
    { type: 'message', role: 'user', content: file },
    { role: 'user', content: [{ type: 'input_image', file_id: 'file-1', image_url: null }] },
    output([file]), output(file), output([{ type: 'input_image', file_id: 'file-1' }]), output([[{ parts: { file } }]]),
    { type: 'custom_tool_call_output', call_id: 'call_1', output: [file] },
    { type: 'computer_call_output', call_id: 'call_1', output: { type: 'computer_screenshot', file_id: 'file-1' } },
    output([{ type: 'input_file', file_id: 1 }]), output([{ type: 'input_file', file_id: ['file-1'] }]), output([{ type: 'input_file', file_id: { file_id: 'file-1' } }]),
    cite(file), cite({ type: 'file_citation', file_id: 'file-1' }, 'input_text'),
    // Only the citation's own id says where the text came from.
    cite({ type: 'file_citation', file_id: 'file-1', extra: file }), cite({ type: 'file_citation', file_id: 'file-1', extra: nested(110) }), cite({ type: 'file_citation', file_id: ['file-1'] }),
    // So for a result of a file search: one that has its text, in a search that is done.
    searched({ ...found, extra: [file] }), searched({ ...found, text: undefined }), searched({ ...found, type: 'input_file' }), searched([found]),
    searched(found, { status: 'in_progress' }), searched(found, { type: 'web_search_call' }), searched(found, { file_id: 'file-1' }), output(searched(found)),
    // The attributes of a result are the client's own, and nothing else in it is.
    searched({ ...found, attributes: { file } }), searched({ ...found, attributes: { container_id: ['cntr_1'] } }), searched({ ...found, extra: { container_id: 'cntr_1' } }),
    searched({ ...found, text: undefined, file_id: undefined, attributes: { container_id: 'cntr_1' } }), cite({ type: 'file_citation', file_id: 'file-1', attributes: { container_id: 'cntr_1' } }),
    listed({ file_id: 'file-1' }), listed({ container_id: 'cntr_1' }), { ...schema({}), extra: file }, output(schema({ file_id: 'file-1' })), output({ file_id: true }),
    // A container of an earlier call, which a tool that makes its own may go on in.
    ran({ container_id: 'cntr_1' }), ran({ container_id: 'cntr_1', container: { type: 'auto' } }), ran({ container_id: ['cntr_1'] }),
    { type: 'shell_call', call_id: 'call_1', action: { commands: ['ls'] }, environment: { type: 'container_reference', container_id: 'cntr_1' } },
    cite({ type: 'container_file_citation', container_id: 'cntr_1', extra: ran({ container_id: 'cntr_1' }) }),
  ]) assert.equal(named(item), 'input', JSON.stringify(item).slice(0, 200))
  // Too deep for `JSON.stringify` on a small stack, so it is not in the list above.
  assert.equal(named(output(nested(5_000))), 'input', 'nested too deep to read')

  for (const item of [
    { role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,AA==' }, { type: 'input_file', file_url: 'https://example.com/a.pdf' }] },
    { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==', file_id: null }, { type: 'input_image', image_url: 'https://example.com/a.png', file_id: '' }] },
    // Text, also when it looks like one.
    output(JSON.stringify([file])), { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"file_id":"file-1"}' },
    cite({ type: 'file_citation', file_id: 'file-1', filename: 'plan.md', index: 3 }), cite({ type: 'container_file_citation', container_id: 'cntr_1', file_id: 'cfile_1' }), cite({ type: 'file_path', file_id: 'file-1', index: 0 }),
    { type: 'tool_search_output', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { file_id: { type: 'string' } }, required: ['file_id'] } }] },
    output([{ type: 'input_text', text: 'ok', extra: nested(20) }]),
    ran({}), ran({ container_id: null }), ran({ container_id: '', container: { type: 'auto' } }), schema({ container_id: true }), schema({ container_id: { type: 'string' } }),
    searched({ ...found, attributes: { container_id: 'warehouse-4', file_id: 'mine' } }), listed({ file_id: true, container_id: { type: 'string' } }),
    // A tool found by a search is the client's own, as one in `tools` is.
    schema({ file_id: 'file-1' }), schema({ container_id: 'cntr_1' }), schema({ file: { default: file } }),
    searched(found), searched(found, { results: [found, { ...found, file_id: 'file-2' }] }), searched(found, { results: null }), schema({ file_id: true }), schema({ file_id: false, path: { type: 'object', properties: { file_id: true } } }),
  ]) assert.equal(named(item), null, JSON.stringify(item))
})

test('a request names something stored when a tool the upstream runs, or its prompt, does; a client\'s own tools never do', () => {
  const byTool = (tool: unknown): string | null => storedReference({ input: 'Hi', tools: [{ type: 'web_search' }, tool] })
  const byFoundTool = (tool: unknown): string | null => storedReference({ input: [{ type: 'tool_search_output', call_id: 'call_1', tools: [tool] }] })
  const deep = Array.from({ length: 200 }).reduce<unknown>((inner) => ({ inner }), 'text')
  for (const tool of [
    { type: 'file_search', vector_store_ids: ['vs_1'] },
    { type: 'code_interpreter', container: 'cntr_1' }, { type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-1'] } },
    { type: 'image_generation', input_image_mask: { file_id: 'file-1' } },
    { type: 'shell', environment: { type: 'container_reference', container_id: 'cntr_1' } }, { type: 'shell', environment: { type: 'container_auto', file_ids: ['file-1'] } },
    { type: 'shell', environment: { type: 'container_auto', skills: [{ type: 'skill_reference', skill_id: 'skill_1' }] } },
    { type: 'some_new_tool', source: [{ file_id: 'file-1' }] }, { vector_store_ids: ['vs_1'] },
    { type: 'namespace', name: 'crm', tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] }, { type: 'web_search', filters: deep },
  ]) assert.deepEqual([byTool(tool), byFoundTool(tool)], ['tools', 'input'], JSON.stringify(tool).slice(0, 200))

  const parameters = { type: 'object', examples: [{ container_id: 'box-1', file_id: 'mine' }], properties: { file_id: { type: 'string' }, container_id: { type: 'string' }, container: { type: 'string', default: 'x' }, vector_store_ids: { type: 'array' } }, required: ['file_id'] }
  for (const tool of [
    { type: 'function', name: 'read', parameters }, { type: 'custom', name: 'patch', format: { type: 'text' } }, { type: 'namespace', name: 'crm', tools: [{ type: 'function', name: 'read', parameters }] },
    { type: 'mcp', server_label: 'files', server_url: 'https://example.com/mcp', headers: { container_id: 'mine' } }, { type: 'web_search', filters: { allowed_domains: ['example.com'] } },
    { type: 'code_interpreter', container: { type: 'auto', memory_limit: '4g' } }, { type: 'code_interpreter', container: { type: 'auto', file_ids: [] } },
    { type: 'image_generation', input_image_mask: { image_url: 'data:image/png;base64,AA==', file_id: null } },
    { type: 'shell', environment: { type: 'local', skills: [{ name: 'a', description: 'b', path: '/c' }] } }, { type: 'shell', environment: { type: 'container_auto' } },
  ]) assert.deepEqual([byTool(tool), byTool({ ...tool, description: 'a file_id' }), byFoundTool(tool)], [null, null, null], JSON.stringify(tool))

  assert.equal(storedReference({ input: 'Hi', prompt: { id: 'pmpt_1' } }), 'prompt')
  for (const prompt of [undefined, null, '', {}]) assert.equal(storedReference({ input: 'Hi', prompt, tools: null }), null)
  // Beside a response of the key's own too.
  assert.equal(storedReference({ input: 'Hi', previous_response_id: 'resp_1', tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] }), 'tools')
})

test('a request with no identity gets a session id derived from its opening, bound to the buyer', () => {
  const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null, keyScope: null }
  const id = (body: Record<string, unknown>, s = scope) => deriveSession(body, s)?.id ?? null
  const opening = [{ role: 'system', content: 'You are terse.' }, { role: 'user', content: 'What is 2+2?' }]

  const first = id({ model: 'model-a', messages: opening })
  assert.match(first ?? '', /^synthetic-[0-9a-f]{32}$/)
  // The same as the conversation grows, changes model or gains tools.
  assert.equal(id({ model: 'model-b', tools: [{ type: 'function' }], messages: [...opening, { role: 'assistant', content: '4' }, { role: 'user', content: 'And 3+3?' }] }), first)
  assert.notEqual(id({ messages: [opening[0], { role: 'user', content: 'What is 5+5?' }] }), first)

  // Responses: a string input is one user message; instructions and system are part of the opening.
  const responses = id({ instructions: 'You are terse.', input: 'What is 2+2?' })
  assert.equal(id({ instructions: 'You are terse.', input: [{ role: 'user', content: 'What is 2+2?' }, { role: 'assistant', content: '4' }, { role: 'user', content: 'And 3+3?' }] }), responses)
  assert.notEqual(id({ instructions: 'You are verbose.', input: 'What is 2+2?' }), responses)
  assert.notEqual(id({ system: 'A', messages: [opening[1]] }), id({ system: 'B', messages: [opening[1]] }))

  // Another buyer or wallet never derives the same id.
  assert.notEqual(id({ messages: opening }, { secret: randomBytes(32), buyerIdentity: null, keyScope: null }), first)
  assert.notEqual(id({ messages: opening }, { ...scope, buyerIdentity: 'team-a' }), first)
  // Nor do two API keys of one gateway, or one of them and a direct call.
  const ofKeys = ['key-1', 'key-2'].map((keyScope) => id({ messages: opening }, { ...scope, keyScope }))
  assert.equal(new Set([first, ...ofKeys]).size, 3)

  // Nothing to derive from: a stored Responses conversation, no user message.
  assert.equal(id({ previous_response_id: 'resp_1', input: 'And 3+3?' }), null)
  assert.equal(id({ conversation: 'conv_1', input: 'And 3+3?' }), null)
  assert.equal(id({ messages: [opening[0]] }), null)
  assert.equal(id({ model: 'x' }), null)
})

test('a derived session id is the same for one opening in any shape: a string, a text part, a typed message, a moved cache marker', () => {
  const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null, keyScope: null }
  const id = (body: Record<string, unknown>) => deriveSession(body, scope)?.id

  // Responses: a string input, then the same turn replayed as a message in the forms an SDK sends.
  const responses = id({ instructions: 'be concise', input: 'Say hello' })
  assert.match(responses ?? '', /^synthetic-[0-9a-f]{32}$/)
  for (const replayed of [
    { content: 'Say hello', role: 'user' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] },
  ]) {
    assert.equal(id({ instructions: 'be concise', input: [replayed, { role: 'assistant', content: 'Hello!' }, { role: 'user', content: 'Again' }] }), responses)
  }

  // Messages: the cache marker moves off the first user message on turn 2, and a string is also a text block.
  const marker = { cache_control: { type: 'ephemeral' } }
  const messages = id({ system: 'You are terse.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Refactor the payment service.', ...marker }] }] })
  assert.equal(id({
    system: [{ type: 'text', text: 'You are terse.', ...marker }],
    messages: [
      { role: 'user', content: 'Refactor the payment service.' },
      { role: 'assistant', content: 'On it.' },
      { role: 'user', content: [{ type: 'text', text: 'Now the tests.', ...marker }] },
    ],
  }), messages)

  // A part that is not text counts by its content.
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } }
  const withImage = id({ messages: [{ role: 'user', content: [image] }] })
  assert.equal(id({ messages: [{ content: [{ ...image, ...marker }], role: 'user' }] }), withImage)
  assert.notEqual(id({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB', detail: 'low' } }] }] }), withImage)

  // Still apart: a text that spells the part, another role, another participant name.
  assert.notEqual(id({ messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(image) }] }] }), withImage)
  assert.notEqual(id({ messages: [{ role: 'developer', content: 'x' }, { role: 'user', content: 'y' }] }), id({ messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'y' }] }))
  assert.notEqual(id({ messages: [{ role: 'user', name: 'alice', content: 'Start' }] }), id({ messages: [{ role: 'user', name: 'bob', content: 'Start' }] }))
})

test('a derived session id reads the input when the messages list holds no user message', () => {
  const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null, keyScope: null }
  assert.deepEqual(deriveSession({ messages: [], input: 'hello' }, scope), deriveSession({ input: 'hello' }, scope))
})
