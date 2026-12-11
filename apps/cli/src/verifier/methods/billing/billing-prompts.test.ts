import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ANTHROPIC_VERSION,
  RESPONSES_MIN_OUTPUT_TOKENS,
  billingFallbackVariant,
  billingNonce,
  buildBillingRequest,
  buildChatBody,
  buildMessagesBody,
  buildResponsesBody,
  chooseBillingVariant,
  editLaterMessage,
  editView,
  isBillingPromptText,
  longUserTurn,
  piecesOf,
  systemPrompt,
  userTurn,
  type BillingPromptView,
} from './billing-prompts.js'

const NONCE = billingNonce('epoch-1/run-1/auditor/peer/session-0')

/** A conversation of `turns` user turns, each earlier one answered with its expected value. */
function conversation(turns: number, long = false): BillingPromptView {
  return {
    system: systemPrompt(NONCE),
    turns: Array.from({ length: turns }, (_, i) => {
      const turn = long && i > 0 ? longUserTurn(NONCE, i + 1) : userTurn(NONCE, i + 1)
      return { user: turn.text, answer: turn.expect }
    }),
  }
}

test('prompts are drawn from their seed: the same nonce gives the same bytes, another nonce others', () => {
  assert.match(NONCE, /^[0-9a-f]{16}$/)
  assert.equal(billingNonce('epoch-1/run-1/auditor/peer/session-0'), NONCE)
  assert.notEqual(billingNonce('epoch-1/run-1/auditor/peer/session-1'), NONCE)
  assert.equal(systemPrompt(NONCE), systemPrompt(NONCE))
  assert.deepEqual(userTurn(NONCE, 3), userTurn(NONCE, 3))
  const other = billingNonce('other')
  assert.notEqual(systemPrompt(other), systemPrompt(NONCE))
  assert.notEqual(userTurn(other, 1).text, userTurn(NONCE, 1).text)
  assert.notEqual(userTurn(NONCE, 1).text, userTurn(NONCE, 2).text)
  assert.notEqual(longUserTurn(NONCE, 2).text, userTurn(NONCE, 2).text)
})

test('the system prompt starts with the nonce at character 0, so no earlier session shares a prefix with call 1', () => {
  const system = systemPrompt(NONCE)
  assert.ok(system.startsWith(`Session ${NONCE}. You are a terse coding assistant`))
  const other = systemPrompt(billingNonce('other'))
  let shared = 0
  while (shared < system.length && system[shared] === other[shared]) shared += 1
  assert.ok(shared <= 'Session '.length + 1, `shared prefix ${shared}`)
})

test('prompt sizes: a ~5.5k-token system prompt, ~420-token turns and ~1,300-token long turns', () => {
  // About 3 characters a token for the map and 2.3 for the digit-heavy tool results, in the audited tokenizers.
  const system = systemPrompt(NONCE).length
  assert.ok(system > 15_000 && system < 20_000, `system ${system}`)
  const turn = userTurn(NONCE, 1).text.length
  assert.ok(turn > 850 && turn < 1_400, `turn ${turn}`)
  const long = longUserTurn(NONCE, 2).text.length
  assert.ok(long > 2_600 && long < 3_800, `long turn ${long}`)
  assert.ok(long > 2.5 * turn, 'a long turn is about three standard turns')
})

test('each turn asks for the 7th constant of its tool result, and its expected value is in it', () => {
  for (const turn of [userTurn(NONCE, 4), longUserTurn(NONCE, 5)]) {
    const asked = /what is ([A-Z]+_\d+_7)\?/.exec(turn.text)?.[1]
    assert.ok(asked)
    assert.ok(turn.text.includes(`export const ${asked} = ${turn.expect} `))
  }
})

test('every text written is billing prompt text: each line safe for every honest tokenizer (isSafeProbe)', () => {
  const view = conversation(4, true)
  const texts = [
    systemPrompt(NONCE), userTurn(NONCE, 1).text, longUserTurn(NONCE, 8).text,
    ...piecesOf(editView(view, 0.75, 1).view),
    ...piecesOf(editView(view, 0, 2).view),
    ...piecesOf(editLaterMessage(view, 3, 0.5, 1).view),
  ]
  for (const text of texts) assert.equal(isBillingPromptText(text), true)
  for (let seed = 0; seed < 50; seed++) {
    const nonce = billingNonce(`sweep-${seed}`)
    assert.equal(isBillingPromptText(systemPrompt(nonce)), true)
    assert.equal(isBillingPromptText(userTurn(nonce, 1 + (seed % 8)).text), true)
    assert.equal(isBillingPromptText(longUserTurn(nonce, 1 + (seed % 8)).text), true)
  }
  assert.equal(isBillingPromptText(''), false)
  assert.equal(isBillingPromptText('line one\n\nline three'), false, 'an empty line')
  assert.equal(isBillingPromptText('the seller\'s answer'), false, 'an apostrophe before a letter')
  assert.equal(isBillingPromptText('a <|im_start|> token'), false, 'a control token opener')
  assert.equal(isBillingPromptText('tab\there'), false, 'a control character')
})

test('nonces and turn numbers are checked', () => {
  assert.throws(() => systemPrompt('XYZ'), RangeError)
  assert.throws(() => userTurn(NONCE, 0), RangeError)
  assert.throws(() => longUserTurn(NONCE, 1.5), RangeError)
})

test('a growing conversation: every prompt is a strict prefix of the next one', () => {
  for (let k = 1; k < 8; k++) {
    const now = buildChatBody({ service: 'test-model', view: conversation(k), maxTokens: 32, cacheControl: false })
    const next = buildChatBody({ service: 'test-model', view: conversation(k + 1), maxTokens: 32, cacheControl: false })
    const nowMessages = now['messages'] as unknown[]
    const nextMessages = next['messages'] as unknown[]
    assert.deepEqual(nextMessages.slice(0, nowMessages.length), nowMessages)
    assert.equal(nextMessages.length, nowMessages.length + 2)
  }
  const text = (view: BillingPromptView) => piecesOf(view).join('')
  assert.ok(text(conversation(5)).startsWith(text(conversation(4))))
})

test('editView keeps the first share of the characters and changes every line after the cut', () => {
  const view = conversation(2)
  const total = piecesOf(view).join('').length
  const same = editView(view, 1, 1)
  assert.deepEqual(same.view, view)
  assert.equal(same.kept, 1)
  const full = editView(view, 0, 2)
  assert.equal(full.kept, 0)
  for (const line of full.view.system.split('\n')) assert.ok(line.startsWith('#2 '), 'every line from character 0 changed')
  assert.notEqual(full.view.system.slice(0, 40), view.system.slice(0, 40))
  const sys = editView(view, 0.75, 1)
  assert.ok(Math.abs(sys.kept - 0.75) < 0.02, `kept ${sys.kept}`)
  const keptChars = Math.round(sys.kept * total)
  assert.equal(piecesOf(sys.view).join('').slice(0, keptChars), piecesOf(view).join('').slice(0, keptChars))
  assert.notEqual(sys.view.system, view.system, 'a 75% cut of call 2 lands inside the system prompt')
  assert.ok(sys.view.system.startsWith(view.system.slice(0, keptChars)))
  assert.equal(view.system[keptChars - 1], '\n', 'the cut is at a line start')
  assert.notEqual(sys.view.turns[1]!.user, view.turns[1]!.user)
  assert.throws(() => editView(view, 1.5, 1), RangeError)
  assert.throws(() => editView(view, 0.5, 0), RangeError)
})

test('editLaterMessage edits inside a later turn and leaves the system prompt and earlier turns untouched', () => {
  const view = conversation(3, true)
  const pieces = piecesOf(view)
  const edited = editLaterMessage(view, 3, 0.5, 1)
  const out = piecesOf(edited.view)
  assert.equal(out[0], pieces[0], 'the system prompt is untouched')
  assert.equal(out[1], pieces[1])
  assert.equal(out[2], pieces[2])
  assert.notEqual(out[3], pieces[3], 'turn 2 is edited')
  const cut = edited.kept * pieces.join('').length - pieces.slice(0, 3).join('').length
  assert.ok(cut > 0 && cut < pieces[3]!.length, 'the cut lands inside turn 2')
  assert.equal(out[3]!.slice(0, Math.round(cut)), pieces[3]!.slice(0, Math.round(cut)))
  assert.equal(pieces[3]![Math.round(cut) - 1], '\n', 'at a line start')
  assert.notEqual(out[4], pieces[4], 'everything after the cut is changed')
  const before = pieces.slice(0, 3).join('').length / pieces.join('').length
  const through = pieces.slice(0, 4).join('').length / pieces.join('').length
  assert.ok(edited.kept > before && edited.kept < through)
  // A share past the last line start moves the cut back inside the piece, never into an earlier one.
  const late = editLaterMessage(view, 3, 1, 1)
  assert.equal(piecesOf(late.view)[2], pieces[2])
  assert.notEqual(piecesOf(late.view)[3], pieces[3])
  assert.throws(() => editLaterMessage(view, 0, 0.5, 1), RangeError, 'the system prompt is no later message')
  assert.throws(() => editLaterMessage(view, pieces.length, 0.5, 1), RangeError)
})

test('a native Messages body: breakpoints on the system prompt and the last user turn only', () => {
  const view = conversation(3)
  const request = buildBillingRequest('messages+cc', { service: 'test-model', view, maxTokens: 48 })
  assert.equal(request.path, '/v1/messages')
  assert.deepEqual(request.headers, { 'anthropic-version': ANTHROPIC_VERSION })
  const body = request.body
  assert.equal(body['model'], 'test-model')
  assert.equal(body['max_tokens'], 48)
  assert.equal(body['stream'], false)
  assert.deepEqual(body['system'], [{ type: 'text', text: view.system, cache_control: { type: 'ephemeral' } }])
  const messages = body['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user'])
  assert.deepEqual(messages[4]!.content, [{ type: 'text', text: view.turns[2]!.user, cache_control: { type: 'ephemeral' } }])
  assert.deepEqual(messages[0]!.content, [{ type: 'text', text: view.turns[0]!.user }])
  assert.deepEqual(messages[1]!.content, [{ type: 'text', text: view.turns[0]!.answer }])
})

test('a native Responses body: store false, a developer system prompt, a cache key only when given', () => {
  const view = conversation(2)
  const plain = buildResponsesBody({ service: 'test-model', view, maxTokens: 48 })
  assert.equal(plain['store'], false)
  assert.equal(plain['max_output_tokens'], RESPONSES_MIN_OUTPUT_TOKENS)
  assert.equal('prompt_cache_key' in plain, false)
  assert.deepEqual(plain['input'], [
    { role: 'developer', content: view.system },
    { role: 'user', content: view.turns[0]!.user },
    { role: 'assistant', content: view.turns[0]!.answer },
    { role: 'user', content: view.turns[1]!.user },
  ])
  const keyed = buildBillingRequest('responses+key', { service: 'test-model', view, maxTokens: 512, cacheKey: `canary-${NONCE}` })
  assert.equal(keyed.path, '/v1/responses')
  assert.deepEqual(keyed.headers, {})
  assert.equal(keyed.body['prompt_cache_key'], `canary-${NONCE}`)
  assert.equal(keyed.body['max_output_tokens'], 512)
  assert.throws(() => buildBillingRequest('responses+key', { service: 'test-model', view, maxTokens: 48 }), RangeError)
  assert.throws(() => buildResponsesBody({ service: 'test-model', view, maxTokens: 48, cacheKey: 'has space' }), RangeError)
})

test('a native Chat body with breakpoints (chat+cc), and the plain fallback after a refusal', () => {
  const view = conversation(2)
  const cc = buildBillingRequest('chat+cc', { service: 'test-model', view, maxTokens: 48 })
  assert.equal(cc.path, '/v1/chat/completions')
  const messages = cc.body['messages'] as Array<{ role: string; content: unknown }>
  assert.deepEqual(messages[0], { role: 'system', content: [{ type: 'text', text: view.system, cache_control: { type: 'ephemeral' } }] })
  assert.equal(messages[1]!.content, view.turns[0]!.user, 'an earlier user turn is a plain string')
  assert.deepEqual(messages[3], { role: 'user', content: [{ type: 'text', text: view.turns[1]!.user, cache_control: { type: 'ephemeral' } }] })
  assert.equal(billingFallbackVariant('chat+cc'), 'chat')
  assert.equal(billingFallbackVariant('chat'), null)
  assert.equal(billingFallbackVariant('messages+cc'), null)
  const plain = buildBillingRequest('chat', { service: 'test-model', view, maxTokens: 48 })
  assert.equal(JSON.stringify(plain.body).includes('cache_control'), false)
  assert.equal((plain.body['messages'] as Array<{ content: unknown }>)[0]!.content, view.system)
})

test('the seller\'s thinking suppression is applied, but never changes the fixed fields', () => {
  const view = conversation(1)
  const thinking = { overrides: { model: 'other', max_tokens: 9999, messages: [], stream: true, reasoning_effort: 'none' }, assistantPrefill: 'Answer:' }
  const chat = buildChatBody({ service: 'test-model', view, maxTokens: 32, cacheControl: false, thinking })
  assert.equal(chat['model'], 'test-model')
  assert.equal(chat['max_tokens'], 32)
  assert.equal(chat['stream'], false)
  assert.equal(chat['reasoning_effort'], 'none')
  assert.deepEqual((chat['messages'] as unknown[]).at(-1), { role: 'assistant', content: 'Answer:' })
  const messages = buildMessagesBody({ service: 'test-model', view, maxTokens: 32, thinking: { overrides: { thinking: { type: 'disabled' }, system: 'x' } } })
  assert.deepEqual(messages['thinking'], { type: 'disabled' })
  assert.notEqual(messages['system'], 'x')
  assert.throws(() => buildChatBody({ service: '', view, maxTokens: 32, cacheControl: false }), RangeError)
  assert.throws(() => buildChatBody({ service: 'test-model', view, maxTokens: 0, cacheControl: false }), RangeError)
})

test('the native variant follows the APIs the seller advertises', () => {
  assert.equal(chooseBillingVariant({ protocols: ['anthropic-messages', 'openai-chat-completions'], model: 'claude-sonnet-5' }), 'messages+cc')
  assert.equal(chooseBillingVariant({ protocols: ['anthropic-messages'], model: 'other-model' }), 'messages+cc', 'Messages is all it speaks')
  assert.equal(chooseBillingVariant({ protocols: ['anthropic-messages', 'openai-responses'], model: 'gpt-test' }), 'responses+key')
  assert.equal(chooseBillingVariant({ protocols: ['openai-responses', 'openai-chat-completions'], model: 'gpt-test' }), 'responses+key')
  assert.equal(chooseBillingVariant({ protocols: ['openai-chat-completions'], model: 'anthropic/claude-opus-5' }), 'chat+cc')
  assert.equal(chooseBillingVariant({ protocols: ['openai-chat-completions'], model: 'kimi-test' }), 'chat')
  assert.equal(chooseBillingVariant({ protocols: [], model: 'claude-test' }), 'chat', 'nothing advertised: plain Chat')
  assert.equal(chooseBillingVariant({ model: 'kimi-test' }), 'chat')
})
