import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import * as http from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { DEFAULT_BUYER_IDENTITY } from '@antseed/node'
import { addActiveMember, call, FakeConsoleAuth, memberPrincipal, startConsole, tempDataDir, testDeps } from '../console-api/test-support.js'
import { CHAT_KEY_LABEL, chatRouteRegistrar, estimateCost } from './routes.js'

const PEER = 'ab'.repeat(20)

interface Upstream { port: number; requests: Array<{ path: string; auth: string; level: unknown; body: any }>; close: () => Promise<void> }

/** A stand-in for the gateway's own /v1: one model, a tool call on the first turn, text after the tool result. */
async function fakeGateway(
  validKey: (keyId: string, control: string) => boolean,
  onTurn: () => void = () => {},
  toolCall: { name: string; arguments: string } = { name: 'list_files', arguments: '{}' },
  offer: object = {},
  others: object[] = [],
  hold: (path: string) => Promise<void> | undefined = () => undefined,
): Promise<Upstream> {
  const requests: Upstream['requests'] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', async () => {
      const auth = String(req.headers['x-antseed-gateway-key'] ?? '')
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      requests.push({ path: req.url ?? '', auth, level: req.headers['x-antseed-tee-level'], body })
      if (!validKey(auth, String(req.headers['x-antseed-gateway-auth'] ?? ''))) { res.writeHead(401).end('{}'); return }
      await hold(req.url ?? '')
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'agent-model', name: 'Agent Model', type: 'text', capability_coverage: { tool_use: 1 }, peers: [{ peerId: PEER, displayName: 'Peer One', capabilities: { toolUse: true }, inputUsdPerMillion: 2, outputUsdPerMillion: 10, ...offer }, ...others] }] }))
        return
      }
      onTurn()
      const last = body.messages[body.messages.length - 1]
      const toolTurn = last.role !== 'tool' && !String(JSON.stringify(last.content)).includes('second question')
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-peer-id': PEER })
      const send = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      if (toolTurn) {
        send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: toolCall }] })
        send({}, 'tool_calls')
      } else {
        send({ role: 'assistant', content: last.role === 'tool' ? 'Your scratch space is empty.' : 'Second answer.' })
        send({}, 'stop')
      }
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as { port: number }).port, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

test('POST /chat runs the agent through the gateway with the member\'s Web chat key and names the peer that answered', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('dana', memberPrincipal(store, member.id))
  // The conversation is listed before the first model call returns.
  const listedDuringTurn: boolean[] = []
  const upstream = await fakeGateway(
    (keyId, control) => control === 'test-secret' && store.getKey(keyId)?.status === 'active',
    () => listedDuringTurn.push(store.getChatThread('chat_1') !== null),
  )
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  try {
    const models = await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who: 'dana' })
    assert.equal(models.status, 200)
    assert.deepEqual((models.body as Array<{ id: string; peers: Array<{ name: string }> }>).map((m) => [m.id, m.peers[0]?.name]), [['agent-model', 'Peer One']])

    const reply = await call(server.port, 'POST', '/console/api/chat', {
      who: 'dana',
      body: { workspaceId: workspace.id, model: 'agent-model', peerId: PEER, id: 'chat_1', messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'What is in my scratch space?' }] }] },
    })
    assert.equal(reply.status, 200)
    assert.match(String(reply.headers['content-type']), /text\/event-stream/)
    const events = reply.text.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)))
    const types = events.map((event) => event.type)
    assert.ok(types.includes('tool-input-available') && types.includes('tool-output-available'), types.join(','))
    assert.equal(events.find((event) => event.type === 'tool-output-available').output.files.length, 0)
    assert.ok(events.some((event) => event.type === 'text-delta' && /scratch space is empty/.test(event.delta)))
    const finish = events.find((event) => event.type === 'finish')
    // Two calls of 1,000 in / 100 out tokens at $2 / $10 per million: $0.003 each.
    assert.deepEqual(finish.messageMetadata, {
      model: 'agent-model', pinnedPeerId: PEER, peers: [{ peerId: PEER, name: 'Peer One' }],
      usage: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 200 }, costUsd: 0.006,
    })
    assert.deepEqual(listedDuringTurn, [true, true])

    // The key that pays, as the chat shows it.
    const context = await call(server.port, 'GET', `/console/api/chat/context?workspace=${workspace.id}`, { who: 'dana' })
    assert.equal(context.status, 200)
    assert.equal((context.body as { key: { label: string; ownerMemberId: string } }).key.label, CHAT_KEY_LABEL)
    assert.equal((context.body as { key: { ownerMemberId: string } }).key.ownerMemberId, member.id)
    assert.equal((context.body as { workspaceName: string }).workspaceName, workspace.name)

    // Both model calls were pinned (`peer@model`) and made as one Web chat key owned by the member.
    const turns = upstream.requests.filter((request) => request.path === '/v1/chat/completions')
    assert.equal(turns.length, 2)
    assert.ok(turns.every((turn) => turn.body.model === `${PEER}@agent-model`))
    const keys = store.listKeys({ workspaceId: workspace.id, ownerMemberId: member.id })
    assert.deepEqual(keys.map((key) => [key.label, key.status]), [[CHAT_KEY_LABEL, 'active']])
    assert.ok(turns.every((turn) => turn.auth === keys[0]!.id))
    // A member gets no shell.
    assert.ok(!JSON.stringify(turns[0]!.body.tools).includes('run_command'))

    // The conversation was saved; a follow-up sends only its new message and the model sees the whole history.
    const threads = await call(server.port, 'GET', `/console/api/chat/threads?workspace=${workspace.id}`, { who: 'dana' })
    assert.deepEqual((threads.body as Array<{ id: string; title: string; peerId: string }>).map((t) => [t.id, t.title, t.peerId]), [['chat_1', 'What is in my scratch space?', PEER]])
    const followUp = await call(server.port, 'POST', '/console/api/chat', {
      who: 'dana',
      body: { workspaceId: workspace.id, model: 'agent-model', id: 'chat_1', messages: [{ id: 'u2', role: 'user', parts: [{ type: 'text', text: 'And a second question?' }] }] },
    })
    assert.equal(followUp.status, 200)
    const third = upstream.requests.filter((request) => request.path === '/v1/chat/completions')[2]!
    assert.deepEqual(third.body.messages.map((m: { role: string }) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'user'])
    const saved = await call(server.port, 'GET', `/console/api/chat/threads/chat_1?workspace=${workspace.id}`, { who: 'dana' })
    assert.equal((saved.body as { messages: unknown[] }).messages.length, 4)
    assert.equal((await call(server.port, 'DELETE', `/console/api/chat/threads/chat_1?workspace=${workspace.id}`, { who: 'dana' })).status, 204)
    assert.equal((await call(server.port, 'GET', `/console/api/chat/threads/chat_1?workspace=${workspace.id}`, { who: 'dana' })).status, 404)
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('POST /chat asks for the TEE level of the offer it is pinned to, counts that offer\'s price and tools, and keeps the level with the conversation', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('dana', memberPrincipal(store, member.id))
  const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0, teeTier: 'none', capabilities: {} }
  const upstream = await fakeGateway(() => true, undefined, undefined, { ...free, teeOffer: { peerId: PEER, capabilities: { toolUse: true }, inputUsdPerMillion: 2, outputUsdPerMillion: 10, teeTier: 'private' } })
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  const ask = (id: string, extra: object) => call(server.port, 'POST', '/console/api/chat', {
    who: 'dana', body: { workspaceId: workspace.id, model: 'agent-model', peerId: PEER, id, messages: [{ id: 'u1', role: 'user', metadata: { teeLevel: 'sealed' }, parts: [{ type: 'text', text: 'A second question' }] }], ...extra },
  })
  const saved = async (id: string) => ((await call(server.port, 'GET', `/console/api/chat/threads/${id}?workspace=${workspace.id}`, { who: 'dana' })).body as { messages: Array<{ metadata?: { teeLevel?: string; costUsd?: number } }> }).messages
  try {
    await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who: 'dana' })
    assert.equal((await ask('chat_private', { teeLevel: 'private' })).status, 200)
    assert.equal((await ask('chat_any', { teeLevel: 'none' })).status, 200)
    const turns = upstream.requests.filter(({ path }) => path === '/v1/chat/completions')
    assert.deepEqual(turns.map(({ level, body }) => [level, body.model, Boolean(body.tools)]), [['private', `${PEER}@agent-model`, true], [undefined, `${PEER}@agent-model`, false]])
    // The level is the one this request asked for, not what the message was sent with.
    assert.deepEqual((await saved('chat_private')).map(({ metadata }) => [metadata?.teeLevel, metadata?.costUsd]), [['private', undefined], ['private', 0.003]])
    assert.deepEqual((await saved('chat_any')).map(({ metadata }) => [metadata?.teeLevel, metadata?.costUsd]), [[undefined, undefined], [undefined, 0]])
    // A level it doesn't know is refused, not dropped.
    const unknown = await ask('chat_unknown', { teeLevel: 'platinum' })
    assert.deepEqual([unknown.status, upstream.requests.filter(({ path }) => path === '/v1/chat/completions').length], [400, 2])
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('POST /chat keeps a Private turn Private when it goes on or its conversation is resumed', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const admin = addActiveMember(store, 'Ada', { orgRole: 'admin', workspaces: [{ workspaceId: workspace.id, role: 'admin' }] })
  const auth = new FakeConsoleAuth()
  auth.as('ada', memberPrincipal(store, admin.id))
  // What the store holds of the conversation's last message while the model answers.
  let during: () => void = () => {}
  const upstream = await fakeGateway(() => true, () => during(), { name: 'run_command', arguments: JSON.stringify({ command: 'true' }) }, { teeTier: 'private' })
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who: 'ada' })
  /** The levels this request's model calls asked for. */
  const send = async (id: string, message: object, extra: object = {}) => {
    const before = upstream.requests.length
    const reply = await call(server.port, 'POST', '/console/api/chat', { who: 'ada', body: { workspaceId: workspace.id, model: 'agent-model', id, messages: [message], ...extra } })
    assert.equal(reply.status, 200, reply.text)
    return upstream.requests.slice(before).filter(({ path }) => path.endsWith('/completions')).map(({ level }) => level)
  }
  const user = (id: string, text = 'A second question') => ({ id, role: 'user', parts: [{ type: 'text', text }] })
  const approval = (id: string) => {
    const open = store.getChatThread(id)!.messages.at(-1) as { id: string; parts: Array<Record<string, any>> }
    return { ...open, parts: open.parts.map((part) => (part['state'] === 'approval-requested' ? { ...part, state: 'approval-responded', approval: { ...part['approval'], approved: true } } : part)) }
  }
  const answerLevel = (id: string) => (store.getChatThread(id)!.messages.at(-1) as { metadata?: { teeLevel?: string } }).metadata?.teeLevel
  try {
    for (const [name, lowered] of [['omitted', {}], ['lowered', { teeLevel: 'none' }], ['sealed', { teeLevel: 'sealed' }]] as const) {
      assert.deepEqual(await send(`approve_${name}`, user('u1', 'Run something'), { teeLevel: 'private' }), ['private'])
      assert.deepEqual(await send(`approve_${name}`, approval(`approve_${name}`), lowered), ['private'], `approval, level ${name}`)
      assert.equal(answerLevel(`approve_${name}`), 'private')
      // The same message again is the same turn.
      assert.deepEqual(await send(`approve_${name}`, user('u1'), lowered), ['private'], `retry, level ${name}`)
      // A new message without a level, as `antseed chat --resume` sends it, goes on at the conversation's.
      assert.deepEqual(await send(`approve_${name}`, user('u2')), ['private'])
    }
    // Each new message sends the Private turns again, so none asks for less, whatever the client says; a turn may ask for more.
    for (const [index, lowered] of [{ teeLevel: 'none' }, { teeLevel: 'sealed' }, {}, { teeLevel: 'none', model: 'another-model' }].entries()) {
      assert.deepEqual(await send('approve_omitted', user(`later_${index}`), lowered), ['private'], JSON.stringify(lowered))
      assert.equal(answerLevel('approve_omitted'), 'private')
    }
    assert.deepEqual(await send('a_new_one', user('u1'), { teeLevel: 'none' }), [undefined])
    assert.deepEqual(await send('raise', user('u1', 'Run something'), { teeLevel: 'sealed' }), ['sealed'])
    let kept: unknown
    during = () => { kept = answerLevel('raise') }
    assert.deepEqual(await send('raise', approval('raise'), { teeLevel: 'private' }), ['private'])
    // The approval raised the turn: a new message after it, and its own sent again, stay there.
    const raised = [kept, await send('raise', user('u2')), await send('raise', user('u1')), await send('raise', user('u1'), { teeLevel: 'none' })]
    // In an older conversation an answer may not say its level: its question does.
    const older = [{ ...user('u1'), metadata: { teeLevel: 'private' } }, { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'An answer' }] }]
    const save = (id: string, messages: unknown[]) => store.saveChatThread({ id, owner: { kind: 'member', id: admin.id, workspaceId: workspace.id }, title: 'Older', model: 'agent-model', peerId: null, messages })
    save('older', older)
    assert.deepEqual([...raised, await send('older', user('u2'))], ['private', ['private'], ['private'], ['private'], ['private']])
    save('older_none', older)
    assert.deepEqual(await send('older_none', user('u2'), { teeLevel: 'none' }), ['private'])
    // One that an earlier version let go on at less is held to its strictest turn again, but not by turns a retry takes out.
    const mixed = [...older, user('u2'), { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'An answer' }] }]
    save('mixed', mixed)
    assert.deepEqual(await send('mixed', user('u3')), ['private'])
    save('mixed_retry', [user('u0'), { id: 'a0', role: 'assistant', parts: [{ type: 'text', text: 'An answer' }] }, ...older])
    assert.deepEqual(await send('mixed_retry', user('u0'), { teeLevel: 'none' }), [undefined])
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('POST /chat keeps a turn at the level its key asked for when that key asks for less by the time it goes on', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const admin = addActiveMember(store, 'Ada', { orgRole: 'admin', workspaces: [{ workspaceId: workspace.id, role: 'admin' }] })
  const auth = new FakeConsoleAuth()
  auth.as('ada', memberPrincipal(store, admin.id))
  const upstream = await fakeGateway(() => true, undefined, { name: 'run_command', arguments: JSON.stringify({ command: 'true' }) }, { teeTier: 'private' })
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  const stored = (id: string) => store.getChatThread(id)!.messages as Array<{ id: string; parts: Array<Record<string, any>>; metadata?: { teeLevel?: string } }>
  /** The level each model call of this request asked for, and the one each stored message keeps. */
  const send = async (id: string, message: object, extra: object = {}) => {
    const before = upstream.requests.length
    const reply = await call(server.port, 'POST', '/console/api/chat', { who: 'ada', body: { workspaceId: workspace.id, model: 'agent-model', id, messages: [message], ...extra } })
    assert.equal(reply.status, 200, reply.text)
    return [upstream.requests.slice(before).filter(({ path }) => path.endsWith('/completions')).map(({ level }) => level), stored(id).map(({ metadata }) => metadata?.teeLevel)]
  }
  const user = (id: string, text: string) => ({ id, role: 'user', parts: [{ type: 'text', text }] })
  const keyLevel = (routingPolicy: object | null) => store.updateWorkspace(workspace.id, { routingPolicy })
  try {
    for (const extra of [{}, { teeLevel: 'none' }]) {
      const id = `c_${Object.keys(extra).length}`
      keyLevel({ requireTee: true, teeLevel: 'private' })
      assert.deepEqual(await send(id, user('u1', 'Run something'), extra), [['private'], ['private', 'private']])
      keyLevel(null)
      const open = stored(id).at(-1)!
      const approved = { ...open, parts: open.parts.map((part) => (part['state'] === 'approval-requested' ? { ...part, state: 'approval-responded', approval: { ...part['approval'], approved: true } } : part)) }
      assert.deepEqual(await send(id, approved, extra), [['private'], ['private', 'private']], 'approval')
      assert.deepEqual(await send(id, user('u1', 'A second question'), extra), [['private'], ['private', 'private']], 'sent again')
    }
    // A new message sends that turn again, so it stays there too, though the key asks for nothing now. A new conversation doesn't.
    assert.deepEqual(await send('c_1', user('u2', 'A second question'), { teeLevel: 'none' }), [['private'], ['private', 'private', 'private', 'private']])
    assert.deepEqual(await send('c_2', user('u1', 'A second question')), [[undefined], [undefined, undefined]])
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('POST /chat keeps a turn sent with a preset at the level that preset asks for when the conversation goes on with a plain model', async () => {
  const h = await chatHarness()
  try {
    const { workspaceId } = h.body('c0', {})
    const preset = (slug: string, workspace: string, teeLevel?: 'sealed' | 'private') => h.store.createPreset({
      slug, name: slug, workspaceId: workspace, model: 'agent-model', routingPolicy: teeLevel ? { requireTee: true, teeLevel } : null, systemPrompt: null, params: {},
    })
    preset('secret', workspaceId, 'private')
    preset('open', workspaceId)
    preset('elsewhere', h.store.createWorkspace({ name: 'Other', buyerIdentity: 'other' }).id, 'private')
    const levels = (id: string) => (h.store.getChatThread(id)!.messages as Array<{ metadata?: { teeLevel?: string } }>).map(({ metadata }) => metadata?.teeLevel)
    const turns = async (id: string, model: string) => {
      const before = h.sent().length
      for (const [message, extra] of [['u1', { model }], ['u2', {}], ['u3', { teeLevel: 'none' }]] as const) {
        assert.equal((await h.call('POST', '', h.body(id, textMessage(message), extra))).status, 200)
      }
      return [h.sent().slice(before), levels(id)]
    }
    const all = (level: string | undefined, count: number) => Array.from({ length: count }, () => level)
    assert.deepEqual(await turns('c1', '@preset/secret'), [all('private', 3), all('private', 6)])
    // One without a level asks for none, and so does another workspace's, which this key can't use.
    for (const model of ['@preset/open', '@preset/elsewhere']) assert.deepEqual(await turns(model.slice(8), model), [all(undefined, 3), all(undefined, 6)], model)
    // Tools go out with it as with the model it stands for.
    assert.ok(h.bodies().at(0).tools?.length > 0)
  } finally {
    await h.close()
  }
})

test('POST /chat sends tools at a TEE level, its own or its key\'s, only when every offer that may answer takes them', async () => {
  const offer = (peerId: string, teeTier: string, toolUse: boolean, teeOffer?: object) => ({ peerId: peerId.repeat(40), teeTier, capabilities: { toolUse }, inputUsdPerMillion: 1, outputUsdPerMillion: 1, ...(teeOffer ? { teeOffer } : {}) })
  for (const [name, peers, atPrivate] of [
    ['only a seller below the level takes tools', [offer('a', 'none', true), offer('b', 'private', false)], false],
    ['only the cheaper offer of the seller takes tools', [offer('a', 'none', true, offer('a', 'private', false))], false],
    ['the Private offers disagree', [offer('a', 'private', true), offer('b', 'private', false)], false],
    ['the Private offer takes tools', [offer('a', 'none', false), offer('b', 'private', true)], true],
  ] as const) {
    const { dir, store, cleanup } = tempDataDir()
    const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
    const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
    const auth = new FakeConsoleAuth()
    auth.as('dana', memberPrincipal(store, member.id))
    const upstream = await fakeGateway(() => true, undefined, undefined, peers[0], peers.slice(1))
    const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
    const tools = async (id: string, extra: object) => {
      const reply = await call(server.port, 'POST', '/console/api/chat', { who: 'dana', body: { workspaceId: workspace.id, model: 'agent-model', id, messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'A second question' }] }], ...extra } })
      assert.equal(reply.status, 200)
      return Boolean(upstream.requests.at(-1)!.body.tools)
    }
    try {
      await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who: 'dana' })
      assert.equal(await tools('asked', { teeLevel: 'private' }), atPrivate, name)
      // Without a level one seller that takes tools is enough, as before.
      assert.equal(await tools('any', {}), true, name)
      store.updateWorkspace(workspace.id, { routingPolicy: { requireTee: true, teeLevel: 'private' } })
      assert.equal(await tools('inherited', {}), atPrivate, `${name}, by the key's policy`)
    } finally {
      await server.close()
      await upstream.close()
      cleanup()
    }
  }
})

test('POST /chat takes a pinned seller\'s tools and price from the offer its key\'s TEE level leaves, with no level in the request', async () => {
  for (const privateTools of [false, true]) {
    const { dir, store, cleanup } = tempDataDir()
    const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
    const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
    const auth = new FakeConsoleAuth()
    auth.as('dana', memberPrincipal(store, member.id))
    const upstream = await fakeGateway(() => true, undefined, undefined, {
      teeTier: 'none', inputUsdPerMillion: 0, outputUsdPerMillion: 0, capabilities: { toolUse: !privateTools },
      teeOffer: { peerId: PEER, teeTier: 'private', inputUsdPerMillion: 2, outputUsdPerMillion: 10, capabilities: { toolUse: privateTools } },
    })
    const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
    /** Whether tools went out, and what the answer is said to have cost. */
    const ask = async (id: string) => {
      const reply = await call(server.port, 'POST', '/console/api/chat', { who: 'dana', body: { workspaceId: workspace.id, model: 'agent-model', peerId: PEER, id, messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'A second question' }] }] } })
      assert.equal(reply.status, 200)
      const { costUsd } = (store.getChatThread(id)!.messages.at(-1) as { metadata: { costUsd: number } }).metadata
      return [Boolean(upstream.requests.at(-1)!.body.tools), costUsd]
    }
    try {
      // Listed before the workspace asked for a level: the seller's lower offer is still in the list.
      await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who: 'dana' })
      assert.deepEqual(await ask('before'), [!privateTools, 0])
      store.updateWorkspace(workspace.id, { routingPolicy: { requireTee: true, teeLevel: 'private' } })
      assert.deepEqual(await ask('after'), [privateTools, 0.003])
    } finally {
      await server.close()
      await upstream.close()
      cleanup()
    }
  }
})

test('POST /chat after a restart sends a Private conversation its tools only once the offers say they take them', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('dana', memberPrincipal(store, member.id))
  /** One message on a console just started on this store, whose page has listed no models: each `/v1` call, and whether tools went out. */
  const resumed = async (id: string, toolUse: boolean, { extra = {}, listing = true, teeTier = 'private' }: { extra?: object; listing?: boolean; teeTier?: string } = {}) => {
    let calls = 0
    const upstream = await fakeGateway(() => listing || (calls += 1) > 1, undefined, undefined, { teeTier, capabilities: { toolUse } })
    const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
    try {
      const reply = await call(server.port, 'POST', '/console/api/chat', { who: 'dana', body: { workspaceId: workspace.id, model: 'agent-model', id, messages: [{ id: `u${Math.random()}`.replace('.', ''), role: 'user', parts: [{ type: 'text', text: 'A second question' }] }], ...extra } })
      assert.equal(reply.status, 200, reply.text)
      return [...upstream.requests.map(({ path }) => path.slice(4)), upstream.requests.at(-1)!.level, Boolean(upstream.requests.at(-1)!.body.tools)]
    } finally {
      await server.close()
      await upstream.close()
    }
  }
  try {
    assert.deepEqual(await resumed('c1', false, { extra: { teeLevel: 'private' } }), ['models', 'chat/completions', 'private', false])
    assert.deepEqual(await resumed('c1', false), ['models', 'chat/completions', 'private', false])
    assert.deepEqual(await resumed('c1', true), ['models', 'chat/completions', 'private', true])
    assert.deepEqual(await resumed('c1', true, { extra: { peerId: PEER } }), ['models', 'chat/completions', 'private', true])
    // Still not known: the list fails, or shows no offer at the level yet.
    assert.deepEqual(await resumed('c1', true, { listing: false }), ['models', 'chat/completions', 'private', false])
    assert.deepEqual(await resumed('c1', true, { teeTier: 'none' }), ['models', 'chat/completions', 'private', false])
    assert.deepEqual(await resumed('c1', true, { teeTier: 'none', extra: { peerId: PEER } }), ['models', 'chat/completions', 'private', false])
    // Without a level nothing is asked first, and tools go as before.
    assert.deepEqual(await resumed('c2', false), ['chat/completions', undefined, true])
  } finally {
    cleanup()
  }
})

test('POST /chat keeps the level and the newer reply when a message is sent again while its first request is still held', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const admin = addActiveMember(store, 'Ada', { orgRole: 'admin', workspaces: [{ workspaceId: workspace.id, role: 'admin' }] })
  const auth = new FakeConsoleAuth()
  auth.as('ada', memberPrincipal(store, admin.id))
  const u1 = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Run something' }] }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50))
  /**
   * A console just started on this store. `first` is sent and its first call to `held` waits; the client leaves (or `stays`),
   * sends `u1` again, and only then does that call return. Says what went out, and whether the second reply is still the stored one.
   */
  const sentAgain = async (id: string, first: object, { held = '/v1/models', stays = false, again = {} }: { held?: string; stays?: boolean; again?: object } = {}) => {
    let release = () => {}
    let reached = () => {}
    const waiting = new Promise<void>((resolve) => { reached = resolve })
    let holding = true
    const upstream = await fakeGateway(() => true, undefined, { name: 'run_command', arguments: '{"command":"true"}' }, { teeTier: 'private' }, [], (path) => {
      if (path !== held || !holding) return undefined
      holding = false
      reached()
      return new Promise<void>((resolve) => { release = resolve })
    })
    const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
    try {
      const body = { workspaceId: workspace.id, model: 'agent-model', id }
      let status: number | undefined
      const request = http.request({ hostname: '127.0.0.1', port: server.port, method: 'POST', path: '/console/api/chat', headers: { cookie: 'who=ada', 'x-antseed-console': '1', 'content-type': 'application/json' } }, (res) => { status = res.statusCode; res.resume() })
      request.on('error', () => {})
      request.end(JSON.stringify({ ...body, ...first }))
      await waiting
      if (!stays) request.destroy()
      await settled()
      const reply = await call(server.port, 'POST', '/console/api/chat', { who: 'ada', body: { ...body, messages: [u1], ...again } })
      assert.equal(reply.status, 200, reply.text)
      const saved = store.getChatThread(id)!.messages
      release()
      await settled()
      return {
        sent: upstream.requests.filter(({ path }) => path.endsWith('/completions')).map(({ level }) => level),
        kept: JSON.stringify(store.getChatThread(id)!.messages) === JSON.stringify(saved),
        ...(stays ? { status } : {}),
      }
    } finally {
      await server.close()
      await upstream.close()
    }
  }
  /** A turn sent at Sealed that waits for an approval, and the Private approval of it. */
  const approval = async (id: string) => {
    const upstream = await fakeGateway(() => true, undefined, { name: 'run_command', arguments: '{"command":"true"}' }, { teeTier: 'private' })
    const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
    await call(server.port, 'POST', '/console/api/chat', { who: 'ada', body: { workspaceId: workspace.id, model: 'agent-model', id, teeLevel: 'sealed', messages: [u1] } })
    await server.close()
    await upstream.close()
    const open = store.getChatThread(id)!.messages.at(-1) as unknown as { parts: Array<{ state?: string; approval?: object }> }
    const parts = open.parts.map((part) => (part.state === 'approval-requested' ? { ...part, state: 'approval-responded', approval: { ...part.approval, approved: true } } : part))
    assert.notDeepEqual(parts, open.parts)
    return { teeLevel: 'private', messages: [{ ...open, parts }] }
  }
  const fresh = { teeLevel: 'private', messages: [u1] }
  try {
    assert.deepEqual({
      'an approval that raised the level': await sentAgain('c1', await approval('c1')),
      'the same, sent again at Private': await sentAgain('c2', await approval('c2'), { again: { teeLevel: 'private' } }),
      'a first message': await sentAgain('c3', fresh),
      'a first message whose client is still there': await sentAgain('c4', fresh, { stays: true }),
      'an answer under way': await sentAgain('c5', { messages: [u1] }, { held: '/v1/chat/completions', stays: true }),
    }, {
      'an approval that raised the level': { sent: ['private'], kept: true },
      'the same, sent again at Private': { sent: ['private'], kept: true },
      'a first message': { sent: ['private'], kept: true },
      'a first message whose client is still there': { sent: ['private'], kept: true, status: 409 },
      'an answer under way': { sent: [undefined, undefined], kept: true, status: 200 },
    })
  } finally {
    cleanup()
  }
})

/** A console on a fresh store with one member, whose upstream can hold one call, and a way to post chat turns. */
async function chatHarness() {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('dana', memberPrincipal(store, member.id))
  const releases: Array<() => void> = []
  let held: { path: string; reached: () => void; until: Promise<void> } | undefined
  const upstream = await fakeGateway(() => true, undefined, undefined, { teeTier: 'private' }, [], (path) => {
    if (path !== held?.path) return undefined
    const { reached, until } = held
    held = undefined
    reached()
    return until
  })
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  const body = (id: string, message: object, extra: object = {}) => ({ workspaceId: workspace.id, model: 'agent-model', id, messages: [message], ...extra })
  return {
    dir, store, body,
    /** The level of each completion that went out. */
    sent: () => upstream.requests.filter(({ path }) => path.endsWith('/completions')).map(({ level }) => level),
    bodies: () => upstream.requests.filter(({ path }) => path.endsWith('/completions')).map(({ body }) => body),
    texts: (id: string) => ((store.getChatThread(id)?.messages ?? []) as Array<{ parts: Array<{ text?: string }> }>).map(({ parts }) => parts.map(({ text }) => text ?? '').join('')),
    call: (method: string, path: string, payload?: object) => call(server.port, method, `/console/api/chat${path}`, { who: 'dana', body: payload }),
    /** Post a turn whose client can leave. */
    open: (payload: object) => {
      const request = http.request({ hostname: '127.0.0.1', port: server.port, method: 'POST', path: '/console/api/chat', headers: { cookie: 'who=dana', 'x-antseed-console': '1', 'content-type': 'application/json' } }, (res) => res.resume())
      request.on('error', () => {})
      request.end(JSON.stringify(payload))
      return request
    },
    /** Hold the next call to `path`: `reached` resolves when it arrives, `release` lets it go on. */
    hold: (path: string) => {
      let release = () => {}
      const until = new Promise<void>((resolve) => { release = resolve })
      releases.push(release)
      const reached = new Promise<void>((resolve) => { held = { path, reached: resolve, until } })
      return { reached, release }
    },
    // A call still held, as when a check failed before its release, would keep both servers open.
    close: async () => { for (const release of releases) release(); await server.close(); await upstream.close(); cleanup() },
  }
}
const textMessage = (id: string) => ({ id, role: 'user', parts: [{ type: 'text', text: `${id}, a second question` }] })
const pause = () => new Promise((resolve) => setTimeout(resolve, 50))

test('POST /chat sends nothing when the turn and its TEE level cannot be saved, and leaves the turn before it alone', async () => {
  const h = await chatHarness()
  // The chat key exists already: only the conversation is left to write.
  await h.call('GET', `/context?workspace=${h.body('', {}).workspaceId}`)
  ;(h.store as unknown as { _db: Database.Database })._db.pragma('busy_timeout = 50')
  const other = new Database(join(h.dir, 'gateway', 'gateway.db'))
  try {
    const answer = h.hold('/v1/chat/completions')
    const under = h.call('POST', '', h.body('c2', textMessage('u1')))
    await answer.reached
    other.exec('BEGIN IMMEDIATE')
    const refused = [await h.call('POST', '', h.body('c1', textMessage('u1'), { teeLevel: 'private' })), await h.call('POST', '', h.body('c2', textMessage('u2')))]
    other.exec('ROLLBACK')
    assert.deepEqual(refused.map(({ status, body }) => [status, (body as { error?: { code: string } } | null)?.error?.code]), Array(2).fill([503, 'chat_storage_unavailable']))
    assert.deepEqual([h.sent(), h.store.getChatThread('c1')], [[undefined], null])
    // The answer under way when the later message was refused is still saved.
    answer.release()
    await under
    assert.deepEqual(h.texts('c2'), ['u1, a second question', 'Second answer.'])
    // Tried again, the turn goes out at its level, and keeps it from there.
    for (const extra of [{ teeLevel: 'private' }, {}]) assert.equal((await h.call('POST', '', h.body('c1', textMessage('u1'), extra))).status, 200)
    assert.deepEqual(h.sent(), [undefined, 'private', 'private'])
  } finally {
    other.close()
    await h.close()
  }
})

test('POST /chat refuses a message no model can be sent without touching the conversation or the answer under way', async () => {
  const h = await chatHarness()
  try {
    assert.equal((await h.call('POST', '', h.body('c1', textMessage('u1'), { teeLevel: 'private' }))).status, 200)
    const before = h.store.getChatThread('c1')!.messages
    const answer = h.hold('/v1/chat/completions')
    const under = h.call('POST', '', h.body('c2', textMessage('u1')))
    await answer.reached
    const file = (url: string) => ({ type: 'file', mediaType: 'image/png', url })
    const bad: Record<string, unknown[]> = {
      'no URL': [file('missing')],
      'no content in the data URL': [file('data:image/png;base64')],
      'empty content in the data URL': [file('data:image/png;base64,')],
      'content that is not base64': [file('data:image/svg+xml,%3Csvg/%3E')],
      'a type the provider does not take': [file('data:application/zip;base64,UEsDBA==')],
      'an address that is not on the web': [file('ftp://files.example.test/a.png')],
      'text that is no text': [{ type: 'text', text: 5 }],
      'no part object': [null],
      'no parts': [],
      'only blank text': [{ type: 'text', text: ' ' }],
      'only an unknown part': [{ type: 'bogus' }],
      'an unknown part beside text': [...textMessage('u1').parts, { type: 'bogus' }],
    }
    const sent = h.sent().length
    const statuses: Record<string, number[]> = {}
    for (const [why, parts] of Object.entries(bad)) {
      statuses[why] = []
      for (const id of ['c1', 'c2']) statuses[why].push((await h.call('POST', '', h.body(id, { id: 'u1', role: 'user', parts }))).status)
    }
    const dispatched = h.sent().length - sent
    answer.release()
    await under
    assert.deepEqual({ statuses, dispatched, kept: h.store.getChatThread('c1')!.messages, under: h.texts('c2') }, {
      statuses: Object.fromEntries(Object.keys(bad).map((why) => [why, [400, 400]])),
      dispatched: 0, kept: before, under: ['u1, a second question', 'Second answer.'],
    })
    // Valid files pass, and the conversation goes on.
    const files = ['data:image/png;base64,iVBORw0KGgo=', 'data:image/png,iVBORw0KGgo', 'data:application/pdf;base64,JVBERi0=', 'data:text/plain;charset=utf-8;base64,SGVsbG8_', 'data:audio/wav;base64,UklGRg==']
    for (const [index, url] of files.entries()) {
      const next = await h.call('POST', '', h.body('c1', { ...textMessage(`u${index + 2}`), parts: [...textMessage('u2').parts, file(url)] }))
      assert.deepEqual([next.status, next.text.includes('"type":"error"'), h.texts('c1').length, h.texts('c1').at(-1)], [200, false, 2 * index + 4, 'Second answer.'], url)
    }
  } finally {
    await h.close()
  }
})

test('POST /chat refuses a file on the web of a type no model can be sent, and leaves the conversation as it was', async () => {
  const h = await chatHarness()
  const files = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream' }).end('%PDF-1.4') })
  await new Promise<void>((resolve) => files.listen(0, '127.0.0.1', resolve))
  try {
    assert.equal((await h.call('POST', '', h.body('c1', textMessage('u1')))).status, 200)
    const before = h.store.getChatThread('c1')
    const sent = h.sent().length
    const { port } = files.address() as { port: number }
    const file = (mediaType: unknown, url = `http://127.0.0.1:${port}/a`) => ({ ...textMessage('u2'), parts: [...textMessage('u2').parts, { type: 'file', mediaType, url }] })
    for (const type of ['application/zip', 'application/octet-stream', 'application', 'audio/ogg', 'audio', 'font/woff2', 'application/pdfx', '', undefined, 7]) {
      for (const url of ['https://files.example.test/a', undefined]) {
        const refused = await h.call('POST', '', h.body('c1', file(type, url)))
        assert.deepEqual([refused.status, (refused.body as any)?.error?.code ?? (refused.body as any)?.error], [400, 'invalid_messages'], String(type))
      }
    }
    assert.deepEqual([h.store.getChatThread('c1'), h.sent().length], [before, sent])
    // Those a model can be sent are still taken, and kept with the conversation.
    for (const type of ['image/png', 'image/*', 'image', 'video/mp4', 'text/plain', 'audio/wav', 'audio/mp3', 'audio/mpeg', 'application/pdf']) {
      assert.equal((await h.call('POST', '', h.body(`c_${type.replace(/\W/g, '_')}`, file(type)))).status, 200, type)
    }
  } finally {
    files.close()
    await h.close()
  }
})

test('DELETE /chat/threads/:id ends the turn at work in the conversation, and it stays deleted', async () => {
  const h = await chatHarness()
  const workspace = `?workspace=${h.body('', {}).workspaceId}`
  try {
    const outcome: Record<string, unknown> = {}
    for (const [id, path] of [['listing', '/v1/models'], ['answering', '/v1/chat/completions']] as const) {
      const held = h.hold(path)
      const before = h.sent().length
      const turn = h.call('POST', '', h.body(id, textMessage('u1'), { teeLevel: 'private' }))
      await held.reached
      const deleted = await h.call('DELETE', `/threads/${id}${workspace}`)
      held.release()
      const { status } = await turn
      await pause()
      outcome[id] = { deleted: deleted.status, status, sent: h.sent().length - before, stored: h.store.getChatThread(id) }
    }
    assert.deepEqual(outcome, {
      listing: { deleted: 204, status: 409, sent: 0, stored: null },
      answering: { deleted: 204, status: 200, sent: 1, stored: null },
    })
    // The id can be used again.
    assert.equal((await h.call('POST', '', h.body('listing', textMessage('u1')))).status, 200)
    assert.equal(h.texts('listing').length, 2)
  } finally {
    await h.close()
  }
})

test('a message sent again ends the answer under way, and deleting the conversation ends them both', async () => {
  const h = await chatHarness()
  const workspace = `?workspace=${h.body('', {}).workspaceId}`
  // The model answers this one with a tool call, whose result would go out in another completion.
  const u1 = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'List my files' }] }
  try {
    const outcome: Record<string, unknown> = {}
    for (const deleted of [false, true]) {
      const id = deleted ? 'deleted' : 'kept'
      const before = h.sent().length
      const first = h.hold('/v1/chat/completions')
      const older = h.call('POST', '', h.body(id, u1, { teeLevel: 'private' }))
      await first.reached
      const second = h.hold('/v1/chat/completions')
      const newer = h.call('POST', '', h.body(id, u1))
      await second.reached
      const answer = deleted ? (await h.call('DELETE', `/threads/${id}${workspace}`)).status : null
      first.release()
      await older
      await pause()
      const meanwhile = h.sent().length - before
      second.release()
      await newer
      await pause()
      outcome[id] = { answer, meanwhile, levels: h.sent().slice(before), stored: h.texts(id).at(-1) }
    }
    assert.deepEqual(outcome, {
      // The third one is the newer answer's own, with its tool result.
      kept: { answer: null, meanwhile: 2, levels: ['private', 'private', 'private'], stored: 'Your scratch space is empty.' },
      deleted: { answer: 204, meanwhile: 2, levels: ['private', 'private'], stored: undefined },
    })
  } finally {
    await h.close()
  }
})

test('POST /chat keeps nothing of a turn in memory once it is over, however it ends', async () => {
  // The route keeps one controller per conversation at work: find that map by what is put in it.
  const { set } = Map.prototype
  let turns: Map<unknown, unknown> | undefined
  Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (value instanceof AbortController) turns = this
    return set.call(this, key, value)
  }
  const h = await chatHarness()
  try {
    const left: Record<string, unknown> = {}
    for (const [id, path] of [['left while listing', '/v1/models'], ['left while answering', '/v1/chat/completions']] as const) {
      const thread = id.replaceAll(' ', '_')
      const held = h.hold(path)
      const request = h.open(h.body(thread, textMessage('u1'), { teeLevel: 'private' }))
      await held.reached
      const during = turns?.has(thread)
      request.destroy()
      await pause()
      held.release()
      await pause()
      left[id] = [during, turns?.has(thread)]
    }
    // Stored by an older version: the message is fine, its conversation can't be sent.
    const { owner, workspaceId } = h.store.getChatThread('left_while_listing')!
    h.store.saveChatThread({ id: 'failed', owner: { ...owner, workspaceId }, title: 'T', model: 'agent-model', peerId: null, messages: [{ id: 'u0', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url: 'missing' }] }] })
    const failed = await h.call('POST', '', h.body('failed', textMessage('u1')))
    await pause()
    left['failed'] = [failed.status, turns?.has('failed')]
    assert.equal((await h.call('POST', '', h.body('answered', textMessage('u1')))).status, 200)
    left['answered'] = turns?.has('answered')
    assert.deepEqual(left, { 'left while listing': [true, false], 'left while answering': [true, false], failed: [500, false], answered: false })
  } finally {
    Map.prototype.set = set
    await h.close()
  }
})

test('POST /chat leaves an approval open while the gateway is still starting', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('dana', memberPrincipal(store, member.id))
  const messages = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Run something' }] },
    { id: 'a1', role: 'assistant', parts: [{ type: 'tool-run_command', toolCallId: 't1', state: 'approval-requested', input: { command: 'true' }, approval: { id: 'p1' } }] },
  ]
  store.saveChatThread({ id: 'c1', owner: { kind: 'member', id: member.id, workspaceId: workspace.id }, title: 'T', model: 'agent-model', peerId: null, messages: messages as never })
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => 0 })])
  try {
    const approved = { ...messages[1], parts: [{ ...messages[1]!.parts[0], state: 'approval-responded', approval: { id: 'p1', approved: true } }] }
    const reply = await call(server.port, 'POST', '/console/api/chat', { who: 'dana', body: { workspaceId: workspace.id, model: 'agent-model', id: 'c1', messages: [approved] } })
    assert.equal(reply.status, 503, reply.text)
    assert.deepEqual(store.getChatThread('c1')!.messages, messages)
  } finally {
    await server.close()
    cleanup()
  }
})

test('POST /chat refuses outsiders and bad input', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const outsider = addActiveMember(store, 'Out', { workspaces: [] })
  const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('out', memberPrincipal(store, outsider.id))
  auth.as('dana', memberPrincipal(store, member.id))
  auth.as('token', { kind: 'token', tokenId: 't', scope: 'admin' })
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => 1 })])
  try {
    const body = { workspaceId: workspace.id, model: 'm', id: 'c1', messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] }
    assert.equal((await call(server.port, 'POST', '/console/api/chat', { who: 'out', body })).status, 403)
    assert.equal((await call(server.port, 'POST', '/console/api/chat', { who: 'token', bearer: true, body })).status, 403)
    assert.equal((await call(server.port, 'POST', '/console/api/chat', { who: 'dana', body: { ...body, model: '' } })).status, 400)
    assert.equal((await call(server.port, 'POST', '/console/api/chat', { who: 'dana', body: { ...body, messages: [] } })).status, 400)
  } finally {
    await server.close()
    cleanup()
  }
})

test('an API-key session chats as that key, with its own history', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const { key } = store.createKey({ label: 'laptop', workspaceId: workspace.id, ownerMemberId: null, limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  const other = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('laptop', { kind: 'key', keyId: key.id, sessionId: 's-key' })
  auth.as('dana', memberPrincipal(store, other.id))
  const upstream = await fakeGateway((keyId, control) => control === 'test-secret' && store.getKey(keyId)?.status === 'active')
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  try {
    const reply = await call(server.port, 'POST', '/console/api/chat', {
      who: 'laptop',
      body: { model: 'agent-model', id: 'cli_1', messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] },
    })
    assert.equal(reply.status, 200)
    assert.ok(upstream.requests.filter((r) => r.path === '/v1/chat/completions').every((r) => r.auth === key.id))
    assert.deepEqual((await call(server.port, 'GET', '/console/api/chat/threads', { who: 'laptop' })).body, [
      { id: 'cli_1', title: 'hi', model: 'agent-model', peerId: null, createdAt: (store.getChatThread('cli_1')!).createdAt, updatedAt: (store.getChatThread('cli_1')!).updatedAt },
    ])
    // Someone else cannot read or continue it.
    assert.deepEqual((await call(server.port, 'GET', `/console/api/chat/threads?workspace=${workspace.id}`, { who: 'dana' })).body, [])
    assert.equal((await call(server.port, 'GET', `/console/api/chat/threads/cli_1?workspace=${workspace.id}`, { who: 'dana' })).status, 404)
    const hijack = await call(server.port, 'POST', '/console/api/chat', {
      who: 'dana',
      body: { workspaceId: workspace.id, model: 'agent-model', id: 'cli_1', messages: [{ id: 'u9', role: 'user', parts: [{ type: 'text', text: 'mine now' }] }] },
    })
    assert.equal(hijack.status, 404)
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('the chat models list is cached per chat key, since each key\'s policy narrows it', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const { key } = store.createKey({ label: 'laptop', workspaceId: workspace.id, ownerMemberId: null, limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  const member = addActiveMember(store, 'Dana', { workspaces: [{ workspaceId: workspace.id, role: 'member' }] })
  const auth = new FakeConsoleAuth()
  auth.as('laptop', { kind: 'key', keyId: key.id, sessionId: 's-key' })
  auth.as('dana', memberPrincipal(store, member.id))
  const upstream = await fakeGateway((keyId, control) => control === 'test-secret' && store.getKey(keyId)?.status === 'active')
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  try {
    for (const who of ['dana', 'laptop', 'dana', 'laptop']) {
      assert.equal((await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who })).status, 200)
    }
    const listings = upstream.requests.filter((request) => request.path === '/v1/models')
    assert.equal(listings.length, 2)
    assert.equal(new Set(listings.map((request) => request.auth)).size, 2)
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('an org admin chats in a workspace they do not belong to with an unowned key in their name', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const admin = addActiveMember(store, 'Ada', { orgRole: 'admin', workspaces: [] })
  const auth = new FakeConsoleAuth()
  auth.as('ada', memberPrincipal(store, admin.id))
  const upstream = await fakeGateway((keyId, control) => control === 'test-secret' && store.getKey(keyId)?.status === 'active')
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  try {
    assert.equal((await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who: 'ada' })).status, 200)
    const keys = store.listKeys({ workspaceId: workspace.id }).filter((key) => key.label.startsWith(CHAT_KEY_LABEL))
    assert.deepEqual(keys.map((key) => [key.label, key.ownerMemberId]), [[`${CHAT_KEY_LABEL} (Ada)`, null]])
    // Reused, not recreated.
    await call(server.port, 'GET', `/console/api/chat/threads?workspace=${workspace.id}`, { who: 'ada' })
    assert.equal(store.listKeys({ workspaceId: workspace.id }).filter((key) => key.label.startsWith(CHAT_KEY_LABEL)).length, 1)
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('an admin\'s shell command runs only after they approve that exact call', async () => {
  const { dir, store, cleanup } = tempDataDir()
  const workspace = store.ensureWorkspaceForIdentity(DEFAULT_BUYER_IDENTITY)
  const admin = addActiveMember(store, 'Ada', { orgRole: 'admin', workspaces: [{ workspaceId: workspace.id, role: 'admin' }] })
  const auth = new FakeConsoleAuth()
  auth.as('ada', memberPrincipal(store, admin.id))
  // The seller's model asks for a command; it must not run on its say-so.
  const upstream = await fakeGateway((keyId, control) => control === 'test-secret' && store.getKey(keyId)?.status === 'active', () => {}, { name: 'run_command', arguments: JSON.stringify({ command: 'touch ran' }) })
  const server = await startConsole(testDeps(store, dir), auth, [chatRouteRegistrar({ gatewayPort: () => upstream.port })])
  const scratch = (threadId: string) => join(dir, 'gateway', 'chat', admin.id, threadId)
  const events = (text: string) => text.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)))
  const ask = (threadId: string) => call(server.port, 'POST', '/console/api/chat', {
    who: 'ada',
    body: { workspaceId: workspace.id, model: 'agent-model', id: threadId, messages: [{ id: `u-${threadId}`, role: 'user', parts: [{ type: 'text', text: 'Run something' }] }] },
  })
  /** The stored open answer, with the client's decision on its approval request (and optionally a tampered command). */
  const answer = (threadId: string, approved: boolean, command?: string) => {
    const open = store.getChatThread(threadId)!.messages.at(-1) as { id: string; parts: Array<Record<string, any>> }
    const parts = open.parts.map((part) => (part['state'] === 'approval-requested'
      ? { ...part, state: 'approval-responded', approval: { ...part['approval'], approved }, ...(command ? { input: { command } } : {}) }
      : part))
    return call(server.port, 'POST', '/console/api/chat', { who: 'ada', body: { workspaceId: workspace.id, model: 'agent-model', id: threadId, messages: [{ ...open, role: 'assistant', parts }] } })
  }
  const completions = () => upstream.requests.filter((request) => request.path === '/v1/chat/completions').length
  try {
    await call(server.port, 'GET', `/console/api/chat/models?workspace=${workspace.id}`, { who: 'ada' })

    // Asked: the answer stops at an approval request; nothing ran.
    const asked = events((await ask('t_deny')).text)
    assert.ok(asked.some((event) => event.type === 'tool-approval-request'), asked.map((event) => event.type).join(','))
    assert.ok(!asked.some((event) => event.type === 'tool-output-available'))
    assert.equal(existsSync(join(scratch('t_deny'), 'ran')), false)
    const pending = store.getChatThread('t_deny')!.messages.at(-1) as { parts: Array<{ state?: string; approval?: { signature?: string } }> }
    assert.ok(pending.parts.some((part) => part.state === 'approval-requested' && typeof part.approval?.signature === 'string'))

    // Denied: it does not run, and the model is told.
    const turnsBefore = completions()
    const denied = await answer('t_deny', false)
    assert.equal(denied.status, 200)
    assert.ok(events(denied.text).some((event) => event.type === 'tool-output-denied'))
    assert.equal(existsSync(join(scratch('t_deny'), 'ran')), false)
    assert.equal(completions(), turnsBefore + 1)
    // The decision cannot be replayed as an approval: the request is closed.
    assert.equal((await answer('t_deny', true)).status, 400)
    assert.equal(existsSync(join(scratch('t_deny'), 'ran')), false)

    // Approved: the stored command runs (not one the client rewrote), once.
    await ask('t_ok')
    assert.equal(existsSync(join(scratch('t_ok'), 'ran')), false)
    const approved = await answer('t_ok', true, 'touch tampered')
    assert.equal(approved.status, 200)
    const output = events(approved.text).find((event) => event.type === 'tool-output-available')
    assert.ok(output, approved.text)
    assert.equal(output.output.exitCode, 0)
    assert.equal(existsSync(join(scratch('t_ok'), 'ran')), true)
    assert.equal(existsSync(join(scratch('t_ok'), 'tampered')), false)
    assert.equal((await answer('t_ok', true)).status, 400)

    // An approval left in stored history (an answer cut off before it ran) never runs on a later turn.
    await ask('t_stale')
    const thread = store.getChatThread('t_stale')!
    const messages = thread.messages.map((message: any, index: number) => (index === thread.messages.length - 1
      ? { ...message, parts: message.parts.map((part: any) => (part.state === 'approval-requested' ? { ...part, state: 'approval-responded', approval: { ...part.approval, approved: true } } : part)) }
      : message))
    store.saveChatThread({ id: 't_stale', owner: { ...thread.owner, workspaceId: thread.workspaceId }, title: thread.title, model: thread.model, peerId: thread.peerId, messages })
    const later = await call(server.port, 'POST', '/console/api/chat', {
      who: 'ada',
      body: { workspaceId: workspace.id, model: 'agent-model', id: 't_stale', messages: [{ id: 'u-later', role: 'user', parts: [{ type: 'text', text: 'And a second question?' }] }] },
    })
    assert.equal(later.status, 200)
    assert.equal(existsSync(join(scratch('t_stale'), 'ran')), false)
    // Nor by answering it again.
    assert.equal((await answer('t_stale', true)).status, 400)
    assert.equal(existsSync(join(scratch('t_stale'), 'ran')), false)
  } finally {
    await server.close()
    await upstream.close()
    cleanup()
  }
})

test('estimateCost prices each token kind at the serving peer\'s advertised rates', () => {
  const peer = { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.5 }
  assert.equal(estimateCost({ inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100 }, peer), (600 * 2 + 400 * 0.5 + 100 * 10) / 1_000_000)
  assert.equal(estimateCost({ inputTokens: 1000, cachedInputTokens: 400, outputTokens: 0 }, { ...peer, cachedInputUsdPerMillion: null }), 1000 * 2 / 1_000_000)
  assert.equal(estimateCost({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 1 }, undefined), null)
  assert.equal(estimateCost({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, undefined), 0)
})
