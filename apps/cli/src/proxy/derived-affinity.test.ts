import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { deriveSession, type SessionHashScope } from './conversation-identity.js'
import { DerivedAffinity } from './derived-affinity.js'
import { ReplyReader } from './reply-reader.js'
import { readAnswerBody } from './response-quality.js'
import { isOnRoute, type SellerRoute } from './seller-route.js'
import { StoredResponses, type ResponseHolder } from './stored-responses.js'

type Body = Record<string, unknown>

const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null, keyScope: null }
const turnOf = (body: Body, buyerIdentity: string | null = null) => deriveSession(body, { ...scope, buyerIdentity })!
const holder: ResponseHolder = { buyerIdentity: null, keyScope: null }
const user = (content: string) => ({ role: 'user', content })
const assistant = (content: string) => ({ role: 'assistant', content })
const routeTo = (peerId: string): SellerRoute => ({ peerId, provider: 'openai', serviceId: 'example-model' })

/** A whole reply; an array is the output of a Responses one. */
function replyOf(body: Body | unknown[]): ReplyReader {
  const reply = new ReplyReader()
  readAnswerBody('application/json', Buffer.from(JSON.stringify(Array.isArray(body) ? { output: body } : body)), reply)
  return reply
}

function streamOf(...events: Body[]): ReplyReader {
  const reply = new ReplyReader()
  readAnswerBody('text/event-stream', Buffer.from(events.map(event => `${event['type'] ? `event: ${event['type']}\n` : ''}data: ${JSON.stringify(event)}\n\n`).join('')), reply)
  return reply
}

/** Whether `later` goes back to the seller that answered `earlier` with `reply`. */
function continues(later: Body, earlier: Body, reply: Body | unknown[] | ReplyReader): boolean {
  const affinity = new DerivedAffinity()
  affinity.record(turnOf(earlier), (reply instanceof ReplyReader ? reply : replyOf(reply)).answerDigests(), routeTo('seller'))
  return affinity.routeFor(turnOf(later))?.peerId === 'seller'
}

test('a request continues an earlier one when it sends its messages and its answer back, in any shape', () => {
  const marker = { cache_control: { type: 'ephemeral' } }
  const call = { type: 'function_call', call_id: 'call_1', name: 'greet', arguments: '{"to":"you","n":1}' }
  const second = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] },
    call,
    { type: 'function_call_output', call_id: 'call_1', output: 'hello' },
  ]
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] }
  assert.equal(continues({ input: second }, { input: 'Say hello' }, [reasoning, call]), true)
  assert.equal(continues({ input: [second[0], { ...call, arguments: '{ "n": 1, "to": "you" }' }, second[2]] }, { input: 'Say hello' }, [call]), true, 'the same input, written otherwise')
  assert.equal(continues({ input: [...second, assistant('Hello!'), user('Again')] }, { input: second },
    [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello!\n', annotations: [] }] }]), true)
  assert.equal(continues(
    { messages: [user('Hi'), assistant('Hello!'), { role: 'user', content: [{ type: 'text', text: 'Again', ...marker }] }] },
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', ...marker }] }] },
    { content: [{ type: 'thinking', thinking: 'Hm.' }, { type: 'text', text: 'Hello!' }] },
  ), true)
  assert.equal(continues({ messages: [user('Hi'), { role: 'assistant', content: null, refusal: 'No.' }, user('Why?')] }, { messages: [user('Hi')] },
    { choices: [{ message: { role: 'assistant', content: null, refusal: 'No.' } }] }), true)
  // An item that is neither text nor a call is told by its id.
  const approval = { type: 'mcp_approval_request', id: 'mcpr_1' }
  assert.equal(continues({ input: [user('Hi'), approval, { type: 'mcp_approval_response', approve: true }] }, { input: 'Hi' }, [approval]), true)
  assert.equal(continues({ input: [user('Hi'), approval, { type: 'mcp_approval_response', approve: true }] }, { input: 'Hi' }, [{ ...approval, id: 'mcpr_2' }]), false)
})

test('a request that sends back another answer, or none, continues nothing', () => {
  const hi = { messages: [user('Hi')] }
  const hello = { choices: [{ message: assistant('Hello!') }] }
  assert.equal(continues({ messages: [user('Hi'), assistant('Hello!'), user('Go')] }, hi, hello), true)
  assert.equal(continues({ messages: [user('Hi'), assistant('Good morning!'), user('Go')] }, hi, hello), false)
  assert.equal(continues(hi, hi, hello), false)
  assert.equal(continues({ messages: [user('Hey'), assistant('Hello!'), user('Go')] }, hi, hello), false)
  assert.equal(continues({ messages: [user('Hi'), assistant(''), user('Go')] }, hi, { choices: [{ message: assistant('') }] }), false, 'an empty answer tells nothing')
  assert.equal(continues({ messages: [user('Hi'), assistant('Hello!')] }, hi, { error: 'x' }), false)
  // Only what the client adds comes next.
  for (const added of [user('And this'), { role: 'system', content: 'Be brief' }, { role: 'tool', content: 'ok' }, { type: 'message', content: 'x' },
    { type: 'function_call_output', output: 'ok' }, { type: 'mcp_approval_response', approve: true }]) {
    assert.equal(continues({ input: [user('Hi'), added, assistant('Hello!'), user('Go')] }, { input: 'Hi' }, hello), false, JSON.stringify(added))
  }
  // Models number their calls alike: the name and the input count too.
  const calling = (name: string, args: string) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name, arguments: args } }] })
  const asked = { messages: [user('Hi'), calling('read', '{"path":"a"}'), { role: 'tool', tool_call_id: 'call_0', content: 'ok' }] }
  for (const [name, args, same] of [['read', '{"path":"a"}', true], ['read', '{"path":"b"}', false], ['write', '{"path":"a"}', false]] as const) {
    assert.equal(continues(asked, hi, { choices: [{ message: calling(name, args) }] }), same, `${name} ${args}`)
  }
})

test('a streamed tool call is the same answer as the whole one a client sends back', () => {
  const input = { path: 'a.txt', lines: [1, 2] }
  const [head, tail] = [JSON.stringify(input).slice(0, 9), JSON.stringify(input).slice(9)]
  const chat = (delta: Body) => ({ choices: [{ index: 0, delta }] })
  assert.equal(continues(
    { messages: [user('Hi'), { role: 'assistant', content: 'Reading.', tool_calls: [
      { id: 'call_0', type: 'function', function: { name: 'read', arguments: JSON.stringify(input) } },
      { id: 'call_1', type: 'function', function: { name: 'list', arguments: '{}' } }] }] },
    { messages: [user('Hi')] },
    streamOf(chat({ role: 'assistant', content: 'Read' }), chat({ content: 'ing.' }), { choices: [{ index: 1, delta: { content: 'Another choice.' } }] },
      chat({ tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'read', arguments: '' } }] }),
      chat({ tool_calls: [{ index: 0, function: { arguments: head } }] }),
      chat({ tool_calls: [{ index: 1, id: 'call_1', type: 'function', function: { name: 'list', arguments: '' } }] }),
      chat({ tool_calls: [{ index: 0, function: { arguments: tail } }] }), { choices: [], usage: {} }),
  ), true)

  // Messages: a tool the API runs itself comes in the same events, and is no call of the client's.
  const search = { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'x' } }
  const delta = (index: number, partial_json: string) => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
  assert.equal(continues(
    { messages: [user('Hi'), { role: 'assistant', content: [search, { type: 'tool_use', id: 'toolu_1', name: 'read', input }] }] },
    { messages: [user('Hi')] },
    streamOf({ type: 'content_block_start', index: 0, content_block: { ...search, input: {} } }, delta(0, '{"query":"x"}'),
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} } }, delta(1, head), delta(1, tail)),
  ), true)

  // Responses: an item each, or all of them in the last event only.
  const call = { type: 'custom_tool_call', call_id: 'call_1', name: 'patch', input: '*** Begin' }
  for (const events of [
    [{ type: 'response.output_item.done', item: call }, { type: 'response.completed', response: { id: 'resp_1', output: [call] } }],
    [{ type: 'response.output_item.done', item: call }, { type: 'response.completed', response: { id: 'resp_1', output: [] } }],
    [{ type: 'response.completed', response: { id: 'resp_1', output: [call] } }],
  ]) assert.equal(continues({ input: [user('Hi'), call] }, { input: 'Hi' }, streamOf(...events)), true)
})

test('the longest answered request counts, and a request that was itself answered goes back to nobody', () => {
  const affinity = new DerivedAffinity()
  const hi = { messages: [user('Hi')] }
  const asked = { messages: [user('Hi'), assistant('One moment'), user('Go on')] }
  const say = (text: string) => replyOf({ choices: [{ message: assistant(text) }] })
  affinity.record(turnOf(hi), say('One moment').answerDigests(), routeTo('first'))
  assert.equal(affinity.routeFor(turnOf(asked))?.peerId, 'first')
  affinity.record(turnOf(asked), say('Done').answerDigests(), routeTo('second'))
  assert.equal(affinity.routeFor(turnOf({ messages: [...asked.messages, assistant('Done'), user('Thanks')] }))?.peerId, 'second')
  // Sent again, or with one more message: free, not the shorter request's seller.
  assert.equal(affinity.routeFor(turnOf(asked)), null)
  assert.equal(affinity.routeFor(turnOf({ messages: [...asked.messages, user('Now')] })), null)
  // Nothing answered that it starts with, and nothing answered at all.
  assert.equal(affinity.routeFor(turnOf({ messages: [{ role: 'system', content: 'Be brief' }, user('Hey'), assistant('Done')] })), null)
  assert.equal(new DerivedAffinity().routeFor(turnOf(asked)), null)
})

test('an answer that several sellers gave to one request goes back to none of them', () => {
  const hi = { messages: [user('Hi')] }
  const next = { messages: [user('Hi'), assistant('Hello!'), user('Go on')] }
  const say = (text: string) => replyOf({ choices: [{ message: assistant(text) }] }).answerDigests()
  const routedTo = (...routes: SellerRoute[]) => {
    const affinity = new DerivedAffinity()
    for (const route of routes) affinity.record(turnOf(hi), say('Hello!'), route)
    return { affinity, peerId: affinity.routeFor(turnOf(next))?.peerId ?? null }
  }
  const [first, second] = [routeTo('first'), routeTo('second')]
  assert.equal(routedTo(first, second).peerId, null)
  assert.equal(routedTo(first, second, second).peerId, null, 'it stays unknown whose it is')
  assert.equal(routedTo(first, { ...first, provider: 'other' }).peerId, null)
  assert.equal(routedTo(first, { ...first, serviceId: 'other-model' }).peerId, null)
  assert.equal(routedTo(first, { ...first, peerId: 'First' }).peerId, 'First', 'one seller, however its id is written')

  const { affinity } = routedTo(first, second)
  // More answers to the same opening push out neither seller alone.
  for (let n = 0; n < 7; n += 1) affinity.record(turnOf(hi), say(`Hello ${n}`), second)
  assert.equal(affinity.routeFor(turnOf(next)), null)
  assert.equal(affinity.routeFor(turnOf({ messages: [user('Hi'), assistant('Hello 0'), user('Go on')] }))?.peerId, 'second')
  // The next answer tells the conversations apart again.
  affinity.record(turnOf(next), say('Done'), first)
  assert.equal(affinity.routeFor(turnOf({ messages: [...next.messages, assistant('Done'), user('Thanks')] }))?.peerId, 'first')
})

test('one opening keeps 8 answers, and a turn takes the place of the one it continues', () => {
  const affinity = new DerivedAffinity()
  const say = (text: string) => replyOf({ choices: [{ message: assistant(text) }] })
  const conversation = (name: string, turns: number) => ({ messages: [user('Hi'), ...Array.from({ length: turns }, (_, n) => [assistant(`${name} ${n}`), user('Go on')]).flat()] })
  for (let n = 0; n < 7; n += 1) affinity.record(turnOf(conversation('', 0)), say(`c${n} 0`).answerDigests(), routeTo(`seller-${n}`))
  for (let turns = 1; turns < 20; turns += 1) affinity.record(turnOf(conversation('c6', turns)), say(`c6 ${turns}`).answerDigests(), routeTo('seller-6'))
  assert.equal(affinity.routeFor(turnOf(conversation('c0', 1)))?.peerId, 'seller-0', 'a long conversation pushes no other one out')
  affinity.record(turnOf(conversation('', 0)), say('c8 0').answerDigests(), routeTo('seller-8'))
  assert.equal(affinity.routeFor(turnOf(conversation('c0', 1))), null, 'the oldest answer goes first')
  assert.equal(affinity.routeFor(turnOf(conversation('c1', 1)))?.peerId, 'seller-1')
})

test('the buyer remembers at most 10,000 derived sessions and 10,000 stored responses, dropping the oldest', () => {
  const affinity = new DerivedAffinity()
  const responses = new StoredResponses()
  for (let n = 0; n <= 10_000; n += 1) {
    const reply = new ReplyReader()
    reply.readEvent({ type: 'response.completed', response: { id: `resp_${n}`, output: [{ role: 'assistant', content: 'Done' }] } })
    affinity.record(turnOf({ input: `Task ${n}` }), reply.answerDigests(), routeTo('seller'))
    responses.record(holder, null, reply.responseId, routeTo('seller'))
  }
  const next = (n: number) => affinity.routeFor(turnOf({ input: [user(`Task ${n}`), assistant('Done'), user('Go on')] }))
  const chained = (n: number) => responses.ownersOf(holder, `resp_${n}`)[0] ?? null
  assert.deepEqual([next(0), next(1)?.peerId, next(10_000)?.peerId], [null, 'seller', 'seller'])
  assert.deepEqual([chained(0), chained(1)?.peerId, chained(10_000)?.peerId], [null, 'seller', 'seller'])
})

test('a stored response is found by its id, for the wallet and gateway key that got it, whichever model continues it', () => {
  const responses = new StoredResponses()
  const stored = (id: string, extra: Body = {}) => replyOf({ id, output: [], ...extra })
  const routeOf = (id: string, other: Partial<ResponseHolder> = {}) => responses.ownersOf({ ...holder, ...other }, id)[0] ?? null
  responses.record(holder, null, stored('resp_1').responseId, routeTo('Seller'))
  const route = routeOf('resp_1')!
  assert.equal(isOnRoute(route, 'seller', 'OpenAI', 'another-model'), true)
  assert.equal(isOnRoute(route, 'seller', 'other', 'example-model'), false)
  assert.equal(routeOf('resp_1', { buyerIdentity: 'team-a' }), null)
  assert.equal(routeOf('resp_1', { keyScope: 'key-a' }), null)

  // Nobody stored these: the seller says so, or the id is one the buyer made in translation.
  responses.record(holder, null, stored('resp_2', { store: false }).responseId, routeTo('seller'))
  const translated = stored('resp_3')
  translated.translated = true
  responses.record(holder, null, translated.responseId, routeTo('seller'))
  assert.deepEqual(['resp_2', 'resp_3'].map(id => routeOf(id)), [null, null])

  // Read for its id alone, a reply holds no answer to go on with.
  const idOnly = new ReplyReader(false)
  readAnswerBody('application/json', Buffer.from(JSON.stringify({ id: 'resp_4', output: [assistant('Hello!')] })), idOnly)
  assert.deepEqual([idOnly.responseId, idOnly.answerDigests()], ['resp_4', []])
})

test('each provider that gave a wallet a response with the same id is remembered once, the last eight of them', () => {
  const responses = new StoredResponses()
  const store = (peerId: string, provider: string) => responses.record(holder, null, replyOf({ id: 'resp_1', output: [] }).responseId, { peerId, provider, serviceId: 'example-model' })
  const owners = () => responses.ownersOf(holder, 'resp_1').map(({ peerId, provider }) => `${peerId}/${provider}`)
  for (const [peerId, provider] of [['a', 'openai'], ['b', 'openai'], ['a', 'other'], ['A', 'OpenAI']] as const) store(peerId, provider)
  assert.deepEqual(owners(), ['b/openai', 'a/other', 'A/OpenAI'])
  for (let n = 0; n < 7; n += 1) store(`s${n}`, 'openai')
  assert.deepEqual(owners(), ['A/OpenAI', ...Array.from({ length: 7 }, (_, n) => `s${n}/openai`)])
  assert.deepEqual(responses.ownersOf({ ...holder, buyerIdentity: 'team-a' }, 'resp_1'), [])
})

test('an older tool call written otherwise is the same history, in any protocol', () => {
  const input = { path: 'a.txt', lines: { from: 1, to: 2 } }
  const same = { lines: { to: 2, from: 1 }, path: 'a.txt' }
  const shapes: Array<(value: unknown) => unknown[]> = [
    value => [{ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: JSON.stringify(value) } }] }, { role: 'tool', tool_call_id: 'call_1', content: 'ok' }],
    value => [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: value }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] }],
    value => [{ type: 'function_call', call_id: 'call_1', name: 'read', arguments: JSON.stringify(value) }, { type: 'function_call_output', call_id: 'call_1', output: 'ok' }],
  ]
  for (const [index, call] of shapes.entries()) {
    const list = index === 2 ? 'input' : 'messages'
    const affinity = new DerivedAffinity()
    const next = (value: unknown) => turnOf({ [list]: [user('Hi'), ...call(value), assistant('Read.'), user('Go on')] })
    affinity.record(turnOf({ [list]: [user('Hi')] }), replyOf(index === 2 ? [call(input)[0]] : index === 1 ? call(input)[0] as Body : { choices: [{ message: call(input)[0] }] }).answerDigests(), routeTo('first'))
    affinity.record(turnOf({ [list]: [user('Hi'), ...call(input)] }), replyOf({ choices: [{ message: assistant('Read.') }] }).answerDigests(), routeTo('second'))
    assert.equal(affinity.routeFor(next(same))?.peerId, 'second', `shape ${index}`)
    assert.notEqual(affinity.routeFor(next({ ...same, path: 'b.txt' }))?.peerId, 'second', `shape ${index}, another call`)
  }
})

test('a turn sent again after later ones goes back to nobody, not to the seller of the opening', () => {
  const affinity = new DerivedAffinity()
  const say = (text: string) => replyOf({ choices: [{ message: assistant(text) }] })
  const turn = (answers: number) => turnOf({ messages: [user('Hi'), ...Array.from({ length: answers }, (_, n) => [assistant(`Answer ${n}`), user(`Turn ${n + 2}`)]).flat()] })
  for (let answers = 0; answers < 40; answers += 1) affinity.record(turn(answers), say(`Answer ${answers}`).answerDigests(), routeTo(answers < 2 ? 'first' : 'second'))
  for (let answers = 1; answers < 40; answers += 1) assert.equal(affinity.routeFor(turn(answers)), null, `turn ${answers + 1}`)
  assert.equal(affinity.routeFor(turn(40))?.peerId, 'second')
  // Another conversation that got the same first answer still goes on with it.
  assert.equal(affinity.routeFor(turnOf({ messages: [user('Hi'), assistant('Answer 0'), user('Something else')] }))?.peerId, 'first')
})

test('each of several choices is an answer the client may go on with', () => {
  const texts = ['One.', 'Two.', 'Three.']
  const whole = replyOf({ choices: texts.map((text, index) => ({ index, message: assistant(text) })) })
  const streamed = streamOf(...texts.map((text, index) => ({ choices: [{ index, delta: { content: text.slice(0, 2) } }] })),
    ...texts.map((text, index) => ({ choices: [{ index, delta: { content: text.slice(2) } }] })))
  for (const reply of [whole, streamed]) {
    for (const text of texts) assert.equal(continues({ messages: [user('Hi'), assistant(text), user('Go')] }, { messages: [user('Hi')], n: 3 }, reply), true, text)
    assert.equal(continues({ messages: [user('Hi'), assistant('Four.'), user('Go')] }, { messages: [user('Hi')], n: 3 }, reply), false)
  }
  // Within the same limit of 8 answers to one opening.
  const affinity = new DerivedAffinity()
  affinity.record(turnOf({ messages: [user('Hi')], n: 20 }), replyOf({ choices: Array.from({ length: 20 }, (_, index) => ({ index, message: assistant(`${index}`) })) }).answerDigests(), routeTo('seller'))
  const kept = Array.from({ length: 20 }, (_, index) => affinity.routeFor(turnOf({ messages: [user('Hi'), assistant(`${index}`), user('Go')] }))).filter(Boolean)
  assert.equal(kept.length, 8)
})

test('a seller that says anywhere in a stream that it did not store the response has not', () => {
  const events = (...stores: Array<boolean | undefined>) => stores.map((store, index) => ({
    type: index === stores.length - 1 ? 'response.completed' : index === 0 ? 'response.created' : 'response.in_progress',
    response: { id: 'resp_1', output: [], ...(store === undefined ? {} : { store }) },
  }))
  for (const [stores, stored] of [
    [[undefined, undefined], true], [[true, true], true], [[undefined, false], false], [[false, undefined], false], [[true, false, true], false],
  ] as Array<[Array<boolean | undefined>, boolean]>) {
    const responses = new StoredResponses()
    responses.record(holder, null, streamOf(...events(...stores)).responseId, routeTo('seller'))
    assert.equal(responses.ownersOf(holder, 'resp_1').length > 0, stored, JSON.stringify(stores))
  }
})

test('an answer of more than 4 MiB is not read for affinity, however it comes; the id of its stored response is', () => {
  const MIB = 1024 * 1024
  const part = 'x'.repeat(MIB)
  const hi = { messages: [user('Hi')] }
  const text = (parts: number) => streamOf(...Array.from({ length: parts }, () => ({ choices: [{ index: 0, delta: { content: part } }] })))
  const input = (parts: number) => streamOf({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"text":"' } },
    ...Array.from({ length: parts }, () => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: part } })),
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"}' } })
  for (const parts of [3, 5]) {
    const small = parts === 3
    const long = part.repeat(parts)
    assert.equal(continues({ messages: [user('Hi'), assistant(long), user('Go')] }, hi, text(parts)), small, `${parts} MiB of streamed text`)
    assert.equal(continues({ messages: [user('Hi'), assistant(long), user('Go')] }, hi, { choices: [{ message: assistant(long) }] }), small, `${parts} MiB body`)
    assert.equal(continues({ messages: [user('Hi'), { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'write', input: { text: long } }] }] }, hi, input(parts)), small, `${parts} MiB of tool input`)
  }
  // Several choices share the limit.
  assert.equal(continues({ messages: [user('Hi'), assistant(part.repeat(3)), user('Go')] }, hi,
    streamOf(...[0, 1].flatMap(index => Array.from({ length: 3 }, () => ({ choices: [{ index, delta: { content: part } }] }))))), false)
  // One event too long to read leaves the answer incomplete: what else came is not taken for it.
  const long = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: part.repeat(5) }] }
  const affinity = new DerivedAffinity()
  const responses = new StoredResponses()
  const cut = streamOf({ type: 'response.created', response: { id: 'resp_1', output: [] } },
    { type: 'response.output_item.done', item: { ...long, content: [{ type: 'output_text', text: 'Short.' }] } }, { type: 'response.output_item.done', item: long })
  affinity.record(turnOf({ input: 'Hi' }), cut.answerDigests(), routeTo('seller'))
  responses.record(holder, null, cut.responseId, routeTo('seller'))
  assert.equal(affinity.routeFor(turnOf({ input: [user('Hi'), assistant('Short.'), user('Go')] })), null)
  assert.equal(responses.ownersOf(holder, 'resp_1')[0]?.peerId, 'seller')
})

test('whether a stored response is remembered is read from events of any length', () => {
  const long = 'x'.repeat(5 * 1024 * 1024)
  const response = (type: string, more: Body = {}) => ({ type, response: { id: 'resp_1', output: [], ...more } })
  const item = { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: long }] } }
  const whole = { output: [item.item] }
  const cases: Array<[string, Body[], boolean]> = [
    ['a long completion', [response('response.created'), response('response.completed', { ...whole, store: false })], false],
    ['a long incomplete end', [response('response.created'), response('response.incomplete', { ...whole, store: false })], false],
    ['a long completion that stores', [response('response.created'), response('response.completed', { ...whole, store: true })], true],
    ['a long item, no end', [response('response.created'), item], true],
    ['a long item, then a readable end', [response('response.created'), item, response('response.completed')], true],
    ['a long item, then a readable veto', [response('response.created'), item, response('response.completed', { store: false })], false],
    ['a long start, then a readable end', [response('response.created', { instructions: long }), response('response.completed')], true],
  ]
  for (const [name, events, stored] of cases) {
    for (const named of [true, false]) {
      const reply = new ReplyReader()
      readAnswerBody('text/event-stream', Buffer.from(events.map(event => `${named ? `event: ${event['type']}\n` : ''}data: ${JSON.stringify(event)}\n\n`).join('')), reply)
      const responses = new StoredResponses()
      responses.record(holder, null, reply.responseId, routeTo('seller'))
      assert.equal(responses.ownersOf(holder, 'resp_1').length > 0, stored, `${name}, ${named ? 'named' : 'unnamed'}`)
    }
  }
})

test('the 4 MiB read for affinity are bytes, whatever the script', () => {
  const hi = { messages: [user('Hi')] }
  // 3 bytes a character, so 6 MiB in 2 Mi characters.
  for (const [parts, read] of [[32, false], [16, true]] as const) {
    const part = '界'.repeat(65_536)
    const long = part.repeat(parts)
    const text = streamOf(...Array.from({ length: parts }, () => ({ choices: [{ index: 0, delta: { content: part } }] })))
    const call = streamOf({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write', input: {} } },
      ...['{"text":"', ...Array.from({ length: parts }, () => part), '"}'].map(partial => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: partial } })))
    assert.equal(text.answerDigests().length, read ? 1 : 0, `${parts} parts of text`)
    assert.equal(call.answerDigests().length, read ? 1 : 0, `${parts} parts of tool input`)
    assert.equal(continues({ messages: [user('Hi'), assistant(long), user('Go')] }, hi, text), read)
  }
  const item = { type: 'function_call', call_id: 'call_1', name: 'write', arguments: { text: '界'.repeat(2 * 1024 * 1024) } }
  assert.equal(streamOf({ type: 'response.output_item.done', item }).answerDigests().length, 0, 'input that is no string')
})

test('an index that is no whole number leaves its choice out, and never stops the reply', () => {
  const hi = { messages: [user('Hi')] }
  const goOn = { messages: [user('Hi'), assistant('Hello!'), user('Go')] }
  for (const index of [{ toString: null, valueOf: null }, {}, [], '0', -1, 0.5, true]) {
    const name = JSON.stringify(index)
    assert.equal(continues(goOn, hi, { choices: [{ index, message: assistant('Hello!') }] }), false, name)
    assert.equal(continues(goOn, hi, streamOf({ choices: [{ index, delta: { content: 'Hello!' } }] })), false, name)
    assert.equal(continues(goOn, hi, { choices: [{ index, message: assistant('Other.') }, { index: 0, message: assistant('Hello!') }] }), true, name)
  }
  assert.equal(continues(goOn, hi, { choices: [{ index: null, message: assistant('Hello!') }] }), true, 'no index: its place in the list')
})

test('a reply that can not be read is not remembered, and reading it never throws', () => {
  const reply = streamOf({ type: 'response.created', response: { id: 'resp_1', output: [] } })
  assert.equal(reply.responseId, 'resp_1')
  reply.readEvent({ get type() { throw new Error('unreadable') } })
  reply.readEvent({ type: 'response.completed', response: { id: 'resp_1', output: [assistant('Hello!')] } })
  assert.deepEqual([reply.responseId, reply.answerDigests()], [null, []])
})

test('an answer longer than is read steers no later turn, however its seller sends it', () => {
  const later = { messages: [user('Hi'), assistant('Hello'), user('Go on.')] }
  for (const answer of [{ content: 'Hello' }, { content: [{ type: 'text', text: 'Hello' }] }, { output: [assistant('Hello')] }, { choices: [{ message: assistant('Hello') }] }]) {
    for (const [metadata, steers] of [['', true], ['x'.repeat(5 * 1024 * 1024), false]] as const) {
      assert.equal(continues(later, { messages: [user('Hi')] }, { id: 'msg_1', ...answer, metadata }), steers, `${JSON.stringify(answer)}, ${metadata.length} bytes more`)
    }
  }
})
