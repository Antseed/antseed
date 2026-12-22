import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import {
  continuedRequest,
  deriveSession,
  hasEarlierTurns,
  extractConversationIdentity,
  isCompletionRequestPath,
  isTitleGenerationRequest,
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
  assert.deepEqual(identity, { tool: 'opencode', sessionKey: 'ses_abc', parentSessionKey: 'ses_parent', isUserThread: true })
})

test('any x-<tool>-session-id header identifies the tool generically', () => {
  const identity = extractConversationIdentity({
    'user-agent': 'SomeNewTool/0.1',
    'x-cursor-session-id': 'sess-42',
  }, null)
  assert.deepEqual(identity, { tool: 'cursor', sessionKey: 'sess-42', parentSessionKey: null, isUserThread: true })
})

test('x-parent-session-id is never mistaken for a tool session header', () => {
  const identity = extractConversationIdentity({
    'user-agent': 'opencode/1.0',
    'x-session-id': 'ses_child',
    'x-parent-session-id': 'ses_parent',
  }, null)
  assert.deepEqual(identity, { tool: 'opencode', sessionKey: 'ses_child', parentSessionKey: 'ses_parent', isUserThread: true })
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
    return withUpstreamSessionHeader(headers, identity)['session_id']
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
  assert.equal(withUpstreamSessionHeader(headers, identity), headers)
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

test('a request with no identity gets a session id derived from its opening, bound to the buyer', () => {
  const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null }
  const id = (body: Record<string, unknown>, headers: Record<string, string> = {}, s = scope) => deriveSession(headers, body, s)?.id ?? null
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
  assert.notEqual(id({ messages: opening }, {}, { secret: randomBytes(32), buyerIdentity: null }), first)
  assert.notEqual(id({ messages: opening }, {}, { ...scope, buyerIdentity: 'team-a' }), first)

  // Nothing to derive from: the client's own session_id, a stored Responses conversation, no user message.
  assert.equal(id({ messages: opening }, { Session_Id: 'client' }), null)
  assert.equal(id({ previous_response_id: 'resp_1', input: 'And 3+3?' }), null)
  assert.equal(id({ conversation: 'conv_1', input: 'And 3+3?' }), null)
  assert.equal(id({ messages: [opening[0]] }), null)
  assert.equal(id({ model: 'x' }), null)
})

test('a derived session id is the same for one opening in any shape: a string, a text part, a typed message, a moved cache marker', () => {
  const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null }
  const id = (body: Record<string, unknown>) => deriveSession({}, body, scope)?.id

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
  const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null }
  assert.deepEqual(deriveSession({}, { messages: [], input: 'hello' }, scope), deriveSession({}, { input: 'hello' }, scope))
})

test('a derived session\'s history tells a request that continues an earlier one from one that only opens alike', () => {
  const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null }
  const session = (body: Record<string, unknown>) => deriveSession({}, body, scope)!
  const answered = (...bodies: Record<string, unknown>[]) => new Map(bodies.map(body => [session(body).history.at(-1)!, true]))
  const continues = (later: Record<string, unknown>, earlier: Record<string, unknown>) => continuedRequest(session(later), answered(earlier)) !== undefined

  // The first turn comes back in the shapes an SDK sends, then the answer and the next message.
  const marker = { cache_control: { type: 'ephemeral' } }
  const first = { input: 'Say hello' }
  const second = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] },
    { type: 'function_call', call_id: 'call_1', name: 'greet', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'hello' },
  ]
  assert.equal(continues({ input: second }, first), true)
  assert.equal(continues({ input: [...second, { role: 'assistant', content: 'Hello!' }, { role: 'user', content: 'Again' }] }, { input: second }), true)
  assert.equal(continues(
    { messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello!' }, { role: 'user', content: [{ type: 'text', text: 'Again', ...marker }] }] },
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', ...marker }] }] },
  ), true)

  const toolTurn = (mark: object) => [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'ls', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt', ...mark }] }]
  assert.equal(continues({ messages: [...toolTurn({}), { role: 'assistant', content: 'One file.' }, { role: 'user', content: 'Open it' }] }, { messages: toolTurn(marker) }), true)

  // An answer counts as the last message too, and so does any item of the model's; the longest request wins.
  const user = (content: string) => ({ role: 'user', content })
  const hi = { messages: [user('Hi')] }
  const paused = { messages: [user('Hi'), { role: 'assistant', content: 'One moment' }] }
  assert.equal(continues(paused, hi), true)
  const resumed = session({ messages: [...paused.messages, { role: 'assistant', content: 'Done' }, user('Thanks')] })
  assert.equal(continuedRequest(resumed, answered(paused, hi)), session(paused).history.at(-1))
  // An answered request sent again, alone or with more user messages, continues nothing: not a shorter one either.
  const asked = { messages: [...paused.messages, user('Go on')] }
  assert.equal(continuedRequest(session(asked), answered(asked, hi)), undefined)
  assert.equal(continuedRequest(session({ messages: [...asked.messages, user('Now')] }), answered(asked, hi)), undefined)
  assert.equal(continues({ messages: [{ role: 'system', content: 'Be brief' }, ...paused.messages] }, { messages: [{ role: 'system', content: 'Be brief' }, user('Hi')] }), true)
  for (const type of ['reasoning', 'local_shell_call', 'mcp_approval_request', 'some_future_call']) {
    assert.equal(continues({ input: [user('Hi'), { type }] }, { input: 'Hi' }), true, type)
  }

  // Only what the client adds: more messages, tool outputs, an approval.
  for (const added of [user('And this'), { role: 'system', content: 'Be brief' }, { role: 'tool', content: 'ok' }, { type: 'message', content: 'x' },
    { type: 'function_call_output', output: 'ok' }, { type: 'mcp_approval_response', approve: true }]) {
    assert.equal(continues({ input: [user('Hi'), added, user('Go')] }, { input: 'Hi' }), false, JSON.stringify(added))
  }

  // The same request again, a changed message, a dropped message.
  assert.equal(continues({ input: second }, { input: second }), false)
  assert.equal(continues({ input: [second[0], { ...second[1], name: 'wave' }, second[2], { role: 'user', content: 'Again' }] }, { input: second }), false)
  const calling = (name: string) => [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', function: { name } }] }]
  assert.equal(continues({ messages: [...calling('wave'), { role: 'user', content: 'Again' }] }, { messages: calling('greet') }), false)
  assert.equal(continues({ input: [second[0], second[2], { role: 'user', content: 'Again' }, { role: 'user', content: 'And again' }] }, { input: second }), false)
})
