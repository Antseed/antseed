import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import type { SessionHashScope } from './conversation-identity.js'
import { DerivedAffinity, isOnRoute, readAnonymousTurn, ReplyReader, type SellerRoute } from './derived-affinity.js'

type Body = Record<string, unknown>

const scope: SessionHashScope = { secret: randomBytes(32), buyerIdentity: null }
const turnOf = (body: Body, buyerIdentity: string | null = null) => readAnonymousTurn(body, { ...scope, buyerIdentity })!
const user = (content: string) => ({ role: 'user', content })
const assistant = (content: string) => ({ role: 'assistant', content })
const routeTo = (peerId: string): SellerRoute => ({ peerId, provider: 'openai', serviceId: 'example-model' })

/** A whole reply; an array is the output of a Responses one. */
function replyOf(body: Body | unknown[]): ReplyReader {
  const reply = new ReplyReader()
  reply.readBody('application/json', Buffer.from(JSON.stringify(Array.isArray(body) ? { output: body } : body)))
  return reply
}

function streamOf(...events: Body[]): ReplyReader {
  const reply = new ReplyReader()
  reply.readBody('text/event-stream', Buffer.from(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
  return reply
}

/** Whether `later` goes back to the seller that answered `earlier` with `reply`. */
function continues(later: Body, earlier: Body, reply: Body | unknown[] | ReplyReader): boolean {
  const affinity = new DerivedAffinity()
  affinity.record(turnOf(earlier), reply instanceof ReplyReader ? reply : replyOf(reply), routeTo('seller'))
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
  affinity.record(turnOf(hi), say('One moment'), routeTo('first'))
  assert.equal(affinity.routeFor(turnOf(asked))?.peerId, 'first')
  affinity.record(turnOf(asked), say('Done'), routeTo('second'))
  assert.equal(affinity.routeFor(turnOf({ messages: [...asked.messages, assistant('Done'), user('Thanks')] }))?.peerId, 'second')
  // Sent again, or with one more message: free, not the shorter request's seller.
  assert.equal(affinity.routeFor(turnOf(asked)), null)
  assert.equal(affinity.routeFor(turnOf({ messages: [...asked.messages, user('Now')] })), null)
  // Nothing answered that it starts with, and nothing answered at all.
  assert.equal(affinity.routeFor(turnOf({ messages: [{ role: 'system', content: 'Be brief' }, user('Hey'), assistant('Done')] })), null)
  assert.equal(new DerivedAffinity().routeFor(turnOf(asked)), null)
})

test('one opening keeps 8 answers, and a turn takes the place of the one it continues', () => {
  const affinity = new DerivedAffinity()
  const say = (text: string) => replyOf({ choices: [{ message: assistant(text) }] })
  const conversation = (name: string, turns: number) => ({ messages: [user('Hi'), ...Array.from({ length: turns }, (_, n) => [assistant(`${name} ${n}`), user('Go on')]).flat()] })
  for (let n = 0; n < 7; n += 1) affinity.record(turnOf(conversation('', 0)), say(`c${n} 0`), routeTo(`seller-${n}`))
  for (let turns = 1; turns < 20; turns += 1) affinity.record(turnOf(conversation('c6', turns)), say(`c6 ${turns}`), routeTo('seller-6'))
  assert.equal(affinity.routeFor(turnOf(conversation('c0', 1)))?.peerId, 'seller-0', 'a long conversation pushes no other one out')
  affinity.record(turnOf(conversation('', 0)), say('c8 0'), routeTo('seller-8'))
  assert.equal(affinity.routeFor(turnOf(conversation('c0', 1))), null, 'the oldest answer goes first')
  assert.equal(affinity.routeFor(turnOf(conversation('c1', 1)))?.peerId, 'seller-1')
})

test('the buyer remembers at most 10,000 derived sessions and 10,000 stored responses, dropping the oldest', () => {
  const affinity = new DerivedAffinity()
  for (let n = 0; n <= 10_000; n += 1) {
    const reply = new ReplyReader()
    reply.readEvent({ type: 'response.completed', response: { id: `resp_${n}`, output: [{ role: 'assistant', content: 'Done' }] } })
    affinity.record(turnOf({ input: `Task ${n}` }), reply, routeTo('seller'))
  }
  const next = (n: number) => affinity.routeFor(turnOf({ input: [user(`Task ${n}`), assistant('Done'), user('Go on')] }))
  const chained = (n: number) => affinity.routeFor(turnOf({ input: 'Go on', previous_response_id: `resp_${n}` }))
  assert.deepEqual([next(0), next(1)?.peerId, next(10_000)?.peerId], [null, 'seller', 'seller'])
  assert.deepEqual([chained(0), chained(1)?.peerId, chained(10_000)?.peerId], [null, 'seller', 'seller'])
})

test('a stored response is found by its id, for the wallet that got it, whichever model continues it', () => {
  const affinity = new DerivedAffinity()
  const stored = (id: string, extra: Body = {}) => replyOf({ id, output: [], ...extra })
  const routeOf = (id: string, wallet: string | null = null) => affinity.routeFor(turnOf({ input: 'Go on', previous_response_id: id }, wallet))
  affinity.record(turnOf({ input: 'Hi' }), stored('resp_1'), routeTo('Seller'))
  const route = routeOf('resp_1')!
  assert.equal(isOnRoute(route, 'seller', 'OpenAI', 'another-model'), true)
  assert.equal(isOnRoute(route, 'seller', 'other', 'example-model'), false)
  assert.equal(routeOf('resp_1', 'team-a'), null)

  // Nobody stored these: the client or the seller says so, or the id is one the buyer made in translation.
  affinity.record(turnOf({ input: 'Hi', store: false }), stored('resp_2'), routeTo('seller'))
  affinity.record(turnOf({ input: 'Hi' }), stored('resp_3', { store: false }), routeTo('seller'))
  const translated = stored('resp_4')
  translated.translated = true
  affinity.record(turnOf({ input: 'Hi' }), translated, routeTo('seller'))
  assert.deepEqual(['resp_2', 'resp_3', 'resp_4'].map(id => routeOf(id)), [null, null, null])
})
