import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import type { PeerInfo, RequestStreamCallbacks } from '@antseed/node'
import type { PostHogEvent } from '@antseed/telemetry'
import { BuyerProxy } from '../proxy/buyer-proxy.js'
import { repeatSseFrameBeyondInspectionLimit, streamingSellerStub } from '../proxy/proxy-test-support.js'
import { BuyerTelemetry, ConversationMemory, MAX_ATTEMPT_EVENTS, RequestTrace, RetryMemory, attemptEventProperties, publicModelId, telemetryClientTool } from './buyer.js'
import { finishReasonFromBody } from './finish-reason.js'
import { replyFacts } from './reply-facts.js'
import type { CompletedPeerDispatch } from '../proxy/dispatch-result.js'
import { CLIENT_TOOLS, CLI_EVENT_CATALOG } from './catalog.js'
import { sanitizeEventProperties } from '@antseed/telemetry'
import { DEFAULT_APP_PROFILES } from '@antseed/connected-apps/defaults'
import { GatewayTelemetry, gatewayStepForAudit, observeCliGatewayAudit } from './gateway.js'
import { GatewayStore } from '../gateway/store.js'
import { posthogConfig, readConfiguredTelemetry, resolveCliConsent, writeConfiguredTelemetry } from './settings.js'
import { createProgram } from '../cli/program.js'

const WALLET = '0x1111111111111111111111111111111111111111'
const CONFIGURED = { POSTHOG_HOST: 'https://posthog.example.com', POSTHOG_PROJECT_API_KEY: 'phc_test' }
const SECRET_PEER = 'abcdef0123456789abcdef0123456789abcdef01'

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-telemetry-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}

/** A config file where the user turned telemetry on: it is off by default. */
async function optedInConfig(dir: string): Promise<string> {
  const path = join(dir, 'config.json')
  await writeFile(path, JSON.stringify({ telemetry: { enabled: true } }))
  return path
}

function capture(): { events: PostHogEvent[]; sender: (batch: PostHogEvent[]) => Promise<void> } {
  const events: PostHogEvent[] = []
  return { events, sender: async (batch) => { events.push(...batch) } }
}

test('consent: off by default; on only once turned on; config opt-out, DO_NOT_TRACK and CI turn it off', async (t) => {
  const dir = await tempDir(t)
  const configPath = join(dir, 'config.json')
  // Never turned on: off, with or without a config file.
  assert.deepEqual(resolveCliConsent(configPath, CONFIGURED), { enabled: false, reason: 'not_enabled' })
  await writeFile(configPath, JSON.stringify({ buyer: { proxyPort: 9999 } }))
  assert.deepEqual(resolveCliConsent(configPath, CONFIGURED), { enabled: false, reason: 'not_enabled' })
  await writeConfiguredTelemetry(configPath, true)
  // A release build bakes the project in, so without one in the env this depends on the build.
  if (posthogConfig({}) === null) {
    assert.equal(resolveCliConsent(configPath, {}).enabled, false, 'a source build bakes no project')
  } else {
    assert.equal(resolveCliConsent(configPath, {}).enabled, true, 'a release build is configured by its baked project')
  }
  assert.equal(resolveCliConsent(configPath, CONFIGURED).enabled, true)
  assert.equal(resolveCliConsent(configPath, { ...CONFIGURED, DO_NOT_TRACK: '1' }).enabled, false)
  assert.equal(resolveCliConsent(configPath, { ...CONFIGURED, ANTSEED_TELEMETRY: '0' }).enabled, false)
  assert.equal(resolveCliConsent(configPath, { ...CONFIGURED, CI: 'true' }).enabled, false)

  await writeFile(configPath, JSON.stringify({ buyer: { proxyPort: 9999 } }))
  await writeConfiguredTelemetry(configPath, false)
  assert.equal(readConfiguredTelemetry(configPath), false)
  assert.deepEqual(resolveCliConsent(configPath, CONFIGURED), { enabled: false, reason: 'user_disabled' })
  const written = JSON.parse(await readFile(configPath, 'utf8'))
  assert.deepEqual(written, { buyer: { proxyPort: 9999 }, telemetry: { enabled: false } }, 'other keys untouched, no defaults written')
})

test('antseed telemetry writes like the other config edits: symlink kept, mode kept, invalid JSON refused', async (t) => {
  const dir = await tempDir(t)
  const target = join(dir, 'real-config.json')
  const link = join(dir, 'config.json')
  await writeFile(target, JSON.stringify({ buyer: { proxyPort: 9999 } }, null, 4))
  await chmod(target, 0o600)
  await symlink(target, link)
  await writeConfiguredTelemetry(link, false)
  assert.equal((await lstat(link)).isSymbolicLink(), true, 'the link is still a link')
  assert.equal((await stat(target)).mode & 0o777, 0o600, 'the mode is kept')
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { buyer: { proxyPort: 9999 }, telemetry: { enabled: false } })

  const broken = join(dir, 'broken.json')
  await writeFile(broken, '{ not json')
  await assert.rejects(writeConfiguredTelemetry(broken, true), /not valid JSON/)
  assert.equal(await readFile(broken, 'utf8'), '{ not json', 'an unreadable file is never overwritten')
})

test('the CLI registers antseed telemetry enable|disable|status', () => {
  const program = createProgram()
  const telemetry = program.commands.find((command) => command.name() === 'telemetry')!
  assert.deepEqual(telemetry.commands.map((command) => command.name()).sort(), ['disable', 'enable', 'status'])
})

test('public models live on the network are reported by their registry id, not custom_or_unknown', () => {
  for (const [spelling, id] of [
    ['kimi-k3-1-pro', 'kimi-k3.1-pro'], ['moonshotai/Kimi-K3.1-Pro', 'kimi-k3.1-pro'],
    ['glm-5.3', 'glm-5.3'], ['z-ai-glm-5-3', 'glm-5.3'],
    ['gpt-6-luna', 'gpt-6-luna'], ['gpt-6.1-terra', 'gpt-6.1-terra'], ['minimax-m3.1-flash', 'minimax-m3.1-flash'],
  ] as const) assert.equal(publicModelId(spelling), id, spelling)
})

test('request trace: failure taxonomy, fallbacks and buckets', () => {
  const trace = new RequestTrace(1_000, true)
  trace.protocol = 'openai-chat-completions'
  trace.model = 'gpt-5'
  trace.noteAttempt(SECRET_PEER)
  trace.noteAttempt('2'.repeat(40))
  trace.noteFailure({ statusCode: 502, responseBody: Buffer.from(`P2P request failed: Connection to ${SECRET_PEER} failed`), errorMessage: null })
  const props = trace.finish(502, false, 4_000)!
  assert.equal(props['outcome'], 'failed')
  assert.equal(props['failure_reason'], 'seller_unreachable')
  assert.equal(props['http_status'], 502)
  assert.equal(props['sellers_tried'], '2')
  assert.equal(props['fell_back'], true)
  assert.equal(props['public_model_id'], 'gpt-5')
  assert.equal(props['seller_id'], '2'.repeat(40), 'the seller of the final attempt')
  assert.equal(JSON.stringify(props).includes(SECRET_PEER), false, 'the request event names only its final seller, and never the error text')
  // Every seller tried is reported on its own attempt event, with its own result.
  const attempts = attemptEventProperties(trace)
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts.map((attempt) => attempt['seller_id']), [SECRET_PEER, '2'.repeat(40)])
  assert.deepEqual(attempts.map((attempt) => attempt['attempt_number']), [1, 2])
  assert.equal(attempts[0]!['outcome'], 'failed')
  assert.equal(attempts[0]!['failure_reason'], 'unknown', 'an attempt the proxy did not report a result for')
  assert.equal(attempts[1]!['failure_reason'], 'seller_unreachable', 'the last attempt takes the request\'s result')
  assert.equal(attempts[0]!['request_id'], props['request_id'])
  assert.equal(JSON.stringify(attempts).includes('P2P request failed'), false, 'never the error text')
  assert.equal(props['seller_choice'], 'no_conversation')
  assert.equal(props['conversation_key_source'], 'none')
  assert.equal('turn_bucket' in props, false)
  assert.equal(trace.finish(502, false, 5_000), null, 'reported once')

  assert.equal(publicModelId('my-private-finetune-xyz'), 'custom_or_unknown')
  // One name per model, whatever spelling or vendor path the client sent.
  assert.equal(publicModelId('anthropic/claude-opus-4-6'), 'claude-opus-4.6')
  assert.equal(publicModelId('acme-secret-corp/claude-opus-4-6'), 'claude-opus-4.6', 'a made-up vendor path is never sent')
  assert.equal(publicModelId('Claude-Opus-4.6-latest'), 'claude-opus-4.6')
  assert.equal(telemetryClientTool('claude-code'), 'claude-code')
  assert.equal(telemetryClientTool('my-secret-tool'), 'custom')
  // Each Codex app names itself differently; all of them are Codex.
  for (const codex of ['codex-exec', 'codex_exec', 'codex-desktop', 'Codex Desktop', 'codex_vscode', 'codex-tui']) {
    assert.equal(telemetryClientTool(codex), 'codex', codex)
  }
  assert.equal(telemetryClientTool('claude-cli'), 'claude-code')
  assert.equal(telemetryClientTool('codexfoo'), 'custom', 'only the tool itself, not a name that starts the same')
  assert.equal(telemetryClientTool('claude-desktop'), 'claude-desktop')
  assert.equal(telemetryClientTool('gooeypi'), 'gooeypi')
  assert.equal(telemetryClientTool('hermes-agent'), 'hermes', 'a second slug of the same app')
  assert.equal(telemetryClientTool('cursor'), 'cursor', 'a recognized tool that is not a connected app')
  assert.equal(telemetryClientTool('  '), 'none')
})

test('every connected app is reported under its own name, never custom', () => {
  assert.ok(DEFAULT_APP_PROFILES.length > 0)
  for (const profile of DEFAULT_APP_PROFILES) {
    const name = profile['name'] as string
    const slugs = (profile['toolSlugs'] as string[] | undefined) ?? [name]
    for (const tool of [name, ...slugs]) {
      assert.equal(telemetryClientTool(tool), name, tool)
      assert.equal(CLIENT_TOOLS.has(telemetryClientTool(tool)), true, `${tool} passes the catalog`)
    }
  }
})

function makePeer(peerId = SECRET_PEER): PeerInfo {
  return {
    peerId: peerId as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['openai'],
    reputationScore: 80,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } },
    providerServiceApiProtocols: { openai: { services: { 'gpt-5': ['openai-chat-completions'] } } },
  } as unknown as PeerInfo
}

/**
 * A response that, like a Node ServerResponse, emits `close` once it ends. `completion`:
 * `flushed` closes once its bytes are flushed, after the proxy has reported its attempt, as a
 * real one does; `undelivered` is a reply the client went away from while it was still being
 * sent (ended, never finished).
 */
class FakeResponse extends EventEmitter {
  statusCode = 0
  headersSent = false
  writableEnded = false
  writableFinished = false
  body = ''
  headers: Record<string, string> = {}
  constructor(private readonly completion: 'default' | 'flushed' | 'undelivered' = 'default') { super() }
  writeHead(statusCode: number, headers?: Record<string, string>) { this.statusCode = statusCode; this.headers = { ...headers }; this.headersSent = true; return this }
  setHeader() { return this }
  write(chunk: string | Uint8Array) { this.body += Buffer.from(chunk).toString(); return true }
  end(chunk?: string | Uint8Array) {
    if (chunk !== undefined) this.write(chunk)
    this.writableEnded = true
    this.writableFinished = this.completion !== 'undelivered'
    const close = () => this.emit('close')
    if (this.completion === 'flushed') setImmediate(close)
    else queueMicrotask(close)
    return this
  }
  /** A destroyed socket closes on a later tick, after the proxy has reported the attempt. */
  destroy() {
    setImmediate(() => this.emit('close'))
    return this
  }
}

function request(body: object, headers: Record<string, string> = {}): Readable {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & Record<string, unknown>
  req['method'] = 'POST'
  req['url'] = '/v1/chat/completions'
  req['headers'] = { 'content-type': 'application/json', 'user-agent': 'claude-code/1.0', ...headers }
  req['complete'] = true
  return req
}

const OK_BODY = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }

/**
 * `answers`: what the one seller answers with, or each seller's peer id and what it answers with.
 * A status comes with `okBody` (an error from 400 up); a body (an object as JSON, or raw bytes)
 * comes with status 200.
 */
async function proxyWithTelemetry(t: TestContext, env: NodeJS.ProcessEnv, answers: number | Record<string, number | object>, okBody: object = OK_BODY) {
  const dir = await tempDir(t)
  const { events, sender } = capture()
  const configPath = await optedInConfig(dir)
  const telemetry = new BuyerTelemetry({ configPath, getDistinctId: () => WALLET, env: { ...CONFIGURED, ...env }, sender })
  const bySeller = typeof answers === 'number' ? { [SECRET_PEER]: answers } : answers
  const peers = Object.keys(bySeller).map((peerId) => makePeer(peerId))
  const forwarded: Record<string, string>[] = []
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    telemetry,
    node: {
      router: { allowsPeerForPolicy: () => true, onResult: () => {} },
      sendRequest: async (peer: PeerInfo, req: { requestId: string; headers: Record<string, string> }) => {
        forwarded.push(req.headers)
        const answer = bySeller[peer.peerId]!
        const statusCode = typeof answer === 'number' ? answer : 200
        const body = typeof answer === 'number' ? (statusCode < 400 ? okBody : { error: { message: 'upstream failed' } }) : answer
        const bytes = body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(JSON.stringify(body))
        return { requestId: req.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: bytes }
      },
    } as never,
  })
  ;(proxy as any)._getPeers = async () => peers
  ;(proxy as any)._cachedPeers = peers
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  return { proxy, telemetry, events, forwarded, configPath }
}

/** Turns telemetry on or off the way a user does: in the config, which the buyer then reloads. */
async function setConsent(telemetry: BuyerTelemetry, configPath: string, enabled: boolean): Promise<void> {
  await writeConfiguredTelemetry(configPath, enabled)
  telemetry.reloadConsent()
}

async function send(proxy: BuyerProxy, req: Readable, res = new FakeResponse()): Promise<FakeResponse> {
  await (proxy as any)._handleRequest(req, res)
  await new Promise((resolve) => setImmediate(resolve))
  return res
}

/** Turns of one chat, each pinned to the seller it names. */
function pinnedTurns(proxy: BuyerProxy, session: Record<string, string>) {
  return (seller: string, content: string, res?: FakeResponse): Promise<FakeResponse> => send(proxy, request(
    { model: 'gpt-5', messages: [{ role: 'user', content }] },
    { ...session, 'x-antseed-pin-peer': seller },
  ), res)
}

test('a request pinned to a seller reports that seller\'s advertised tier', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200)
  const res = await send(proxy, request(
    { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
    { 'x-antseed-pin-peer': SECRET_PEER },
  ))
  assert.equal(res.statusCode, 200)
  await telemetry.close()
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  assert.equal(props['route_mode'], 'pinned')
  assert.equal(props['seller_tier'], 'paid')
  const attempt = events.find((event) => event.event === 'buyer_seller_attempt')!.properties
  assert.equal(attempt['seller_tier'], 'paid')
})

test('buyer_request_finished: one per request, enums only, nothing added to what a seller receives', async (t) => {
  const { proxy, telemetry, events, forwarded } = await proxyWithTelemetry(t, {}, 200)
  const res = await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'my secret prompt' }] }))
  assert.equal(res.statusCode, 200)
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished')
  assert.equal(finished.length, 1)
  const props = finished[0]!.properties
  assert.equal(props['product'], 'buyer')
  assert.equal(props['buyer_host'], 'standalone')
  assert.equal(props['outcome'], 'success')
  assert.equal(props['failure_reason'], 'none')
  assert.equal(props['protocol'], 'openai-chat-completions')
  assert.equal(props['public_model_id'], 'gpt-5')
  assert.equal(props['route_mode'], 'auto')
  assert.equal(props['client_tool'], 'claude-code')
  assert.equal(props['sellers_tried'], '1')
  assert.equal(props['seller_tier'], 'paid')
  assert.equal(props['$geoip_disable'], true)
  assert.equal(props['seller_id'], SECRET_PEER, 'the public peer id of the seller that answered')
  assert.equal(props['candidates_bucket'], '1')
  assert.equal(props['chosen_rank'], '1')
  assert.equal(props['seller_choice'], 'no_conversation')
  assert.equal(typeof props['ttft_ms'], 'number', 'timings are exact; percentiles are computed in PostHog')
  assert.equal(typeof props['duration_ms'], 'number')
  assert.equal('ttft_bucket' in props, false, 'no range copies of the exact timings')
  assert.equal('duration_bucket' in props, false)
  const body = JSON.stringify(events)
  assert.equal(body.includes('my secret prompt'), false)
  assert.equal(forwarded.length, 1)
  assert.equal(Object.keys(forwarded[0]!).some((name) => name.includes('telemetry')), false)
})

/** The `buyer_request_finished` properties, as sent, of one request through a telemetry-enabled proxy. */
async function finishedProps(
  t: TestContext,
  req: Readable,
  options: { okBody?: object; env?: NodeJS.ProcessEnv } = {},
): Promise<{ props: Record<string, unknown>; res: FakeResponse; forwarded: Record<string, string>[]; sentBodies: unknown[]; events: PostHogEvent[] }> {
  const { proxy, telemetry, events, forwarded } = await proxyWithTelemetry(t, options.env ?? {}, 200, options.okBody)
  const sentBodies: unknown[] = []
  const sendRequest = (proxy as any)._node.sendRequest
  ;(proxy as any)._node.sendRequest = async (peer: PeerInfo, outbound: { requestId: string; headers: Record<string, string>; body: Uint8Array }) => {
    sentBodies.push(JSON.parse(Buffer.from(outbound.body).toString('utf8')))
    return sendRequest(peer, outbound)
  }
  const res = await send(proxy, req)
  await telemetry.close()
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  return { props, res, forwarded, sentBodies, events }
}

function responsesRequest(body: object, headers: Record<string, string> = {}): Readable {
  const req = request(body, headers)
  ;(req as unknown as Record<string, unknown>)['url'] = '/v1/responses'
  return req
}

test('reply facts: reasoning tokens, tool calls and a text-only reply, as buckets, from the seller\'s answer', async (t) => {
  const toolReply = {
    choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 10, completion_tokens: 1_500, completion_tokens_details: { reasoning_tokens: 1_234 } },
  }
  const tool = (await finishedProps(t, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }), { okBody: toolReply })).props
  assert.equal(tool['reasoning_tokens_bucket'], '1000_9999')
  assert.equal(tool['tool_calls_bucket'], '1')
  assert.equal(tool['text_only_reply'], false)

  const textReply = { choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 0 } } }
  const text = (await finishedProps(t, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }), { okBody: textReply })).props
  assert.equal(text['reasoning_tokens_bucket'], '0', 'a reported zero is a zero, the signal of a reply that did not think')
  assert.equal(text['tool_calls_bucket'], '0')
  assert.equal(text['text_only_reply'], true)

  // No itemised reasoning: no bucket, rather than a zero the seller never said.
  const plain = (await finishedProps(t, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }))).props
  assert.equal('reasoning_tokens_bucket' in plain, false)
})

test('reply facts: tool calls, text and reasoning tokens from each protocol, streamed or whole', () => {
  const sse = (...events: object[]) => Buffer.from(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n')
  // Chat stream: two calls built over several deltas, reasoning in the final usage chunk.
  assert.deepEqual(replyFacts('text/event-stream', sse(
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'run', arguments: '' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'b', function: { name: 'read', arguments: '{}' } }] } }] },
    { choices: [], usage: { completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 40 } } },
  ), 'openai-chat-completions'), { toolCalls: 2, hasText: false, reasoningTokens: 40 })
  // Anthropic stream: text, then one tool use; thinking tokens where Messages itemises them.
  assert.deepEqual(replyFacts('text/event-stream', sse(
    { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me look.' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'run', input: {} } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20, output_tokens_details: { thinking_tokens: 12 } } },
  ), 'anthropic-messages'), { toolCalls: 1, hasText: true, reasoningTokens: 12 })
  // Responses stream: the same call seen added, done and in the completed response counts once.
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'run', arguments: '{}' }
  assert.deepEqual(replyFacts('text/event-stream', sse(
    { type: 'response.output_item.added', output_index: 0, item: call },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: { output: [call], usage: { output_tokens: 9, output_tokens_details: { reasoning_tokens: 0 } } } },
  ), 'openai-responses'), { toolCalls: 1, hasText: false, reasoningTokens: 0 })
  // Whole chat answer; another API's reasoning field is not read.
  assert.deepEqual(replyFacts('application/json', Buffer.from(JSON.stringify({
    choices: [{ message: { content: 'Hello.' } }], usage: { output_tokens_details: { reasoning_tokens: 7 } },
  })), 'openai-chat-completions'), { toolCalls: 0, hasText: true, reasoningTokens: null })
  assert.equal(replyFacts('application/json', Buffer.from('not json'), 'openai-chat-completions'), null)

  // The same call announced with its item id and finished with its call id counts once, by its place.
  assert.equal(replyFacts('text/event-stream', sse(
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', name: 'run', arguments: '' } },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'run', arguments: '{}' } },
  ), 'openai-responses')?.toolCalls, 1)
  // A built-in tool is the seller's own: a reply with a web search and text has no client tool call.
  assert.deepEqual(replyFacts('application/json', Buffer.from(JSON.stringify({
    object: 'response',
    output: [{ type: 'web_search_call', id: 'ws_1' }, { type: 'message', content: [{ type: 'output_text', text: 'Found it.' }] }],
  })), 'openai-responses'), { toolCalls: 0, hasText: true, reasoningTokens: null })
  // The same for Messages: a server-side search with text is no client tool call.
  assert.deepEqual(replyFacts('application/json', Buffer.from(JSON.stringify({
    type: 'message',
    content: [{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} }, { type: 'text', text: 'Found it.' }],
  })), 'anthropic-messages'), { toolCalls: 0, hasText: true, reasoningTokens: null })
  // Event lines may end in a lone CR, as SSE allows.
  assert.deepEqual(replyFacts('text/event-stream', Buffer.from(
    'data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}\r\rdata: [DONE]\r\r',
  ), 'openai-chat-completions'), { toolCalls: 0, hasText: true, reasoningTokens: null })
  // One event over several `data:` lines is one JSON object; one object per line with no blank line is several.
  assert.deepEqual(replyFacts('text/event-stream', Buffer.from(
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"a"}]}}],\ndata: "usage":{"completion_tokens_details":{"reasoning_tokens":40}}}\n\n',
  ), 'openai-chat-completions'), { toolCalls: 1, hasText: false, reasoningTokens: 40 })
  assert.deepEqual(replyFacts('text/event-stream', Buffer.from(
    'data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}\ndata: {"choices":[],"usage":{"completion_tokens_details":{"reasoning_tokens":3}}}\ndata: [DONE]\n',
  ), 'openai-chat-completions'), { toolCalls: 0, hasText: true, reasoningTokens: 3 })
  // An image, speech or decision answer is no reply.
  assert.equal(replyFacts('application/json', Buffer.from('{"created":1,"data":[{"b64_json":"aGk="}]}'), 'openai-images'), null)
})

test('translation and seller protocol: passed through, or translated to the seller\'s API', async (t) => {
  const passthrough = (await finishedProps(t, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }))).props
  assert.equal(passthrough['translation'], 'passthrough')
  assert.equal(passthrough['seller_protocol'], 'openai-chat-completions')

  const translated = (await finishedProps(t, responsesRequest({ model: 'gpt-5', input: 'hi' }))).props
  assert.equal(translated['protocol'], 'openai-responses')
  assert.equal(translated['translation'], 'translated')
  assert.equal(translated['seller_protocol'], 'openai-chat-completions')
})

test('reasoning replay: how many reasoning items the client sent, and how many went on to the seller', async (t) => {
  const mine = { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'Check the disk.' }], encrypted_content: 'antseed.reasoning.v1:gpt-5' }
  const foreign = { type: 'reasoning', id: 'rs_2', summary: [], content: [{ type: 'reasoning_text', text: 'Another model.' }], encrypted_content: 'antseed.reasoning.v1:other-model' }
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How full is the disk?' }] },
    mine,
    { type: 'function_call', call_id: 'call_1', name: 'run', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: '40%' },
    foreign,
    { type: 'function_call', call_id: 'call_2', name: 'run', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_2', output: 'ok' },
  ]
  const { props, sentBodies } = await finishedProps(t, responsesRequest({ model: 'gpt-5', input, include: ['reasoning.encrypted_content'] }))
  assert.equal(props['reasoning_items_received'], '2_3')
  assert.equal(props['reasoning_items_replayed'], '1')
  assert.equal(props['reasoning_items_dropped'], '1')
  const messages = (sentBodies[0] as { messages: Array<{ reasoning_content?: string }> }).messages
  assert.deepEqual(messages.filter((message) => message.reasoning_content).map((message) => message.reasoning_content), ['Check the disk.'])

  // Two items of one turn travel together on one assistant message: both replayed, none dropped.
  const split = { ...mine, id: 'rs_3', content: [{ type: 'reasoning_text', text: 'Then the logs.' }] }
  const merged = await finishedProps(t, responsesRequest({ model: 'gpt-5', input: [input[0], mine, split, ...input.slice(2, 4)], include: ['reasoning.encrypted_content'] }))
  assert.equal(merged.props['reasoning_items_received'], '2_3')
  assert.equal(merged.props['reasoning_items_replayed'], '2_3')
  assert.equal(merged.props['reasoning_items_dropped'], '0')

  // Dropped items whose words the kept item also holds are not counted as replayed.
  const other = (id: string, text: string) => ({ ...foreign, id, content: [{ type: 'reasoning_text', text }] })
  const overlap = await finishedProps(t, responsesRequest({ model: 'gpt-5', input: [input[0], other('rs_4', 'Check'), other('rs_5', 'disk'), ...input.slice(1, 4)], include: ['reasoning.encrypted_content'] }))
  assert.equal(overlap.props['reasoning_items_received'], '2_3')
  assert.equal(overlap.props['reasoning_items_replayed'], '1')
  assert.equal(overlap.props['reasoning_items_dropped'], '2_3')

  // A request without reasoning items says nothing about replay.
  const none = (await finishedProps(t, responsesRequest({ model: 'gpt-5', input: 'hi' }))).props
  assert.equal(none['reasoning_items_received'], '0')
  assert.equal(none['reasoning_items_dropped'], '0')
  const chat = (await finishedProps(t, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }))).props
  assert.equal('reasoning_items_received' in chat, false, 'only Responses clients send reasoning items back')
})

test('request_id is the x-antseed-request-id the client received', async (t) => {
  const { props, res } = await finishedProps(t, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }))
  assert.match(String(res.headers['x-antseed-request-id']), /^[0-9a-f-]{36}$/)
  assert.equal(props['request_id'], res.headers['x-antseed-request-id'])
})

test('a request id a local client supplies names its request but is never sent as request_id', async (t) => {
  const randomV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  // A v4 id the client chose may be one it reuses (a session or an account id): never a join key.
  // A v1 id also carries a MAC address and a time.
  for (const supplied of ['DEADBEEF-DEAD-4EEF-8EAD-DEADBEEFDEAD', 'c232ab00-9414-11ec-b3c8-9e6bdeced846']) {
    const { res, props } = await finishedProps(t, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }, { 'x-antseed-request-id': supplied }))
    assert.equal(res.headers['x-antseed-request-id'], supplied, 'the HTTP contract keeps the client\'s id')
    assert.notEqual(String(props['request_id']).toLowerCase(), supplied.toLowerCase())
    assert.match(String(props['request_id']), randomV4)
  }
})

test('the longest silence between stream writes to the client, as a bucket', () => {
  const trace = new RequestTrace(0, true)
  trace.noteAttempt('a'.repeat(40), 0)
  trace.noteFirstByte(1_000)
  trace.noteStreamWrite(1_400)
  trace.noteStreamWrite(8_000)
  trace.noteStreamWrite(8_100)
  const props = trace.finish(200, false, 9_000)!
  assert.equal(props['max_stream_gap_bucket'], '5_30s')
  const whole = new RequestTrace(0, true)
  whole.noteAttempt('a'.repeat(40), 0)
  whole.noteAnswered(500, 200)
  assert.equal('max_stream_gap_bucket' in whole.finish(200, false, 600)!, false, 'only for a streamed answer')

  // A stream that goes silent until the client gives up: the silence at the end is the gap.
  const stalled = new RequestTrace(0, true)
  stalled.noteAttempt('a'.repeat(40), 0)
  stalled.noteFirstByte(1_000)
  stalled.noteStreamWrite(1_100)
  const cancelled = stalled.finish(200, true, 400_000)!
  assert.equal(cancelled['outcome'], 'cancelled')
  assert.equal(cancelled['max_stream_gap_bucket'], '120s_plus')

  // A stream silent for minutes before its last write still ends normally.
  const late = new RequestTrace(0, true)
  late.noteAttempt('a'.repeat(40), 0)
  late.noteFirstByte(1_000)
  late.noteStreamWrite(1_000)
  late.noteStreamWrite(200_000)
  const success = late.finish(200, false, 200_050)!
  assert.equal(success['outcome'], 'success')
  assert.equal(success['max_stream_gap_bucket'], '120s_plus')

  // A start frame with no body is not a write: the wait for the first token is no stall.
  const slowStart = new RequestTrace(0, true)
  slowStart.noteAttempt('a'.repeat(40), 0)
  slowStart.noteFirstByte(1_000)
  slowStart.noteStreamWrite(9_000)
  slowStart.noteStreamWrite(9_100)
  assert.equal(slowStart.finish(200, false, 9_150)!['max_stream_gap_bucket'], '0_1s')
})

test('test traffic: tagged by a request header or the buyer\'s environment, and never forwarded', async (t) => {
  const body = { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }
  const tagged = await finishedProps(t, request(body, { 'x-antseed-telemetry-traffic': 'test' }))
  assert.equal(tagged.props['traffic'], 'test')
  assert.equal(tagged.events.find((event) => event.event === 'buyer_seller_attempt')!.properties['traffic'], 'test', 'per-seller counts can leave test traffic out')
  assert.equal(Object.keys(tagged.forwarded[0]!).some((name) => name.includes('traffic')), false)

  const unknown = await finishedProps(t, request(body, { 'x-antseed-telemetry-traffic': 'my-secret-campaign' }))
  assert.equal('traffic' in unknown.props, false, 'only the allowlisted value is sent')
  assert.equal(Object.keys(unknown.forwarded[0]!).some((name) => name.includes('traffic')), false)

  const env = await finishedProps(t, request(body), { env: { ANTSEED_TELEMETRY_TRAFFIC: 'test' } })
  assert.equal(env.props['traffic'], 'test')
  assert.equal('traffic' in (await finishedProps(t, request(body))).props, false)
})

test('seller choice: first turn, kept, and each kind of switch', () => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const turn = (previous: string | null, tried: string[], status = 200, skipped: RequestTrace['previousSkipped'] = null) => {
    const trace = new RequestTrace(0, true)
    trace.conversationKey = 'claude-code:session'
    trace.conversationKeySource = 'tool_session'
    trace.turn = previous ? 4 : 1
    trace.previousSeller = previous
    trace.previousSkipped = skipped
    for (const seller of tried) trace.noteAttempt(seller)
    return trace.finish(status, false, 100)!
  }
  assert.equal(turn(null, [A])['seller_choice'], 'first_turn')
  assert.equal(turn(null, [A])['turn_bucket'], '1')
  assert.equal(turn(A, [A])['seller_choice'], 'kept_previous')
  assert.equal(turn(A, [A])['turn_bucket'], '2_5')
  assert.equal('switch_reason' in turn(A, [A]), false)
  const failedOver = turn(A, [A, B])
  assert.equal(failedOver['seller_choice'], 'switched')
  assert.equal(failedOver['switch_reason'], 'previous_failed')
  assert.equal(failedOver['seller_id'], B)
  assert.equal(turn(A, [B], 200, 'previous_cooling_down')['switch_reason'], 'previous_cooling_down')
  assert.equal(turn(A, [B])['switch_reason'], 'other')
  assert.equal(turn(A, [A], 503)['seller_choice'], 'no_answer', 'a failed turn kept or switched nothing')

  const restarted = new RequestTrace(0, true)
  restarted.conversationKey = 'k'
  restarted.turn = null
  restarted.noteAttempt(A)
  const resumed = restarted.finish(200, false, 1)!
  assert.equal(resumed['turn_bucket'], 'unknown', 'a conversation older than this buyer')
  assert.equal(resumed['seller_choice'], 'unknown_previous', 'its last seller is not known')
})

test('token counts: exact, and only as the seller reported them', () => {
  const reported = new RequestTrace(0, true)
  reported.noteUsage({ inputTokens: 40_000, cachedInputTokens: 34_000, source: 'usage' })
  const props = reported.finish(200, false, 1)!
  assert.equal(props['input_tokens'], 40_000)
  assert.equal(props['cached_input_tokens'], 34_000)
  assert.equal(props['usage_reported'], true)

  const estimated = new RequestTrace(0, true)
  estimated.noteUsage({ inputTokens: 2_000, cachedInputTokens: 0, source: 'estimated' })
  const guess = estimated.finish(200, false, 1)!
  assert.equal(guess['usage_reported'], false)
  assert.equal('input_tokens' in guess, false, 'an estimate is not sent as a count')
  assert.equal('cached_input_tokens' in guess, false, 'an estimate cannot see the cache')

  const failed = new RequestTrace(0, true)
  failed.noteUsage({ inputTokens: 5_000, cachedInputTokens: 4_000, source: 'usage' })
  assert.equal('input_tokens' in failed.finish(503, false, 1)!, false, 'counts only for a successful answer')
})

test('conversation memory: counts turns, remembers the seller of a resumed conversation without inventing a turn count, stays bounded', () => {
  const memory = new ConversationMemory(3)
  const once = { retry: false }
  const fresh = { earlierTurns: () => false, lastSeller: null }
  const withHistory = { earlierTurns: () => true, lastSeller: null }
  assert.deepEqual(memory.noteTurn('a', fresh, once), { turn: 1, previousSeller: null })
  memory.answered('a', 'seller-1')
  assert.deepEqual(memory.noteTurn('a', withHistory, once), { turn: 2, previousSeller: 'seller-1' }, 'a conversation with an entry keeps counting')
  assert.deepEqual(memory.noteTurn('old', withHistory, once), { turn: null, previousSeller: null }, 'first seen with history: neither turn nor seller known')
  memory.answered('old', 'seller-2')
  assert.deepEqual(memory.noteTurn('old', withHistory, once), { turn: null, previousSeller: 'seller-2' })
  assert.deepEqual(memory.noteTurn('unseen', { earlierTurns: () => false, lastSeller: 'seller-3' }, once), { turn: null, previousSeller: 'seller-3' }, 'answered while telemetry was off')
  memory.noteTurn('c', fresh, once)
  assert.deepEqual(memory.noteTurn('a', fresh, once), { turn: 1, previousSeller: null }, 'the least recent conversation was dropped')
  // The request's history is read only for a conversation with no entry.
  const notRead = { earlierTurns: () => { throw new Error('read for a known conversation') }, lastSeller: null }
  assert.deepEqual(memory.noteTurn('a', notRead, once), { turn: 2, previousSeller: null })
  // The buyer's record of the last answer wins over the last one counted here.
  memory.answered('a', 'seller-1')
  assert.deepEqual(memory.noteTurn('a', { ...notRead, lastSeller: 'seller-4' }, once), { turn: 3, previousSeller: 'seller-4' })
  // A retry is the same turn again, compared with the buyer's latest record too.
  assert.deepEqual(memory.noteTurn('a', { ...notRead, lastSeller: 'seller-5' }, { retry: true }), { turn: 3, previousSeller: 'seller-5' })
})

test('a conversation first seen with history keeps an unknown turn count but remembers its answering seller', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200, OK_BODY)
  const headers = { 'x-claude-code-session-id': '2b7d9e10-4c3a-4f8e-9d21-6a5c0e8f1b37' }
  // The first request this buyer sees already carries the chat's earlier turns.
  const history = [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'answer' }]
  await send(proxy, request({ model: 'gpt-5', messages: [...history, { role: 'user', content: 'second' }] }, headers))
  await send(proxy, request({ model: 'gpt-5', messages: [...history, { role: 'user', content: 'third' }] }, headers))
  await telemetry.close()
  const [resumed, next] = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(resumed!['turn_bucket'], 'unknown')
  assert.equal(resumed!['seller_choice'], 'unknown_previous')
  assert.equal(next!['turn_bucket'], 'unknown')
  assert.equal(next!['seller_choice'], 'kept_previous')
})

test('a chat answered while telemetry was off keeps its seller as the one before, when telemetry is turned on', async (t) => {
  const { proxy, telemetry, events, configPath } = await proxyWithTelemetry(t, {}, 200, OK_BODY)
  const headers = { 'x-claude-code-session-id': '4e8a1c3f-7b29-4d60-8f15-c2a9d7e0b641' }
  await setConsent(telemetry, configPath, false)
  // A client that sends only its latest prompt.
  await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'first' }] }, headers))
  await setConsent(telemetry, configPath, true)
  await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'second' }] }, headers))
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(finished.length, 1)
  assert.equal(finished[0]!['turn_bucket'], 'unknown')
  assert.equal(finished[0]!['seller_choice'], 'kept_previous')
})

test('after telemetry was off for a while, a chat starts over from the seller that answered meanwhile', async (t) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const { proxy, telemetry, events, configPath } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: 200 })
  const session = { 'x-claude-code-session-id': '7d3e9b20-1f64-4a8c-b5e7-3c0a9f2d6e18' }
  const turn = pinnedTurns(proxy, session)
  await turn(A, 'first')
  await setConsent(telemetry, configPath, false)
  await turn(B, 'second')
  await turn(B, 'third')
  await setConsent(telemetry, configPath, true)
  await turn(B, 'fourth')
  await telemetry.close()
  const fourth = events.filter((event) => event.event === 'buyer_request_finished').at(-1)!.properties
  // Not a switch away from A, and not turn 2: two turns went by uncounted.
  assert.equal(fourth!['seller_id'], B)
  assert.equal(fourth!['seller_choice'], 'kept_previous')
  assert.equal(fourth!['turn_bucket'], 'unknown')
})

test('a pinned seller that answered with an error is not the one that answered before', async (t) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  // A pinned request is never sent to another seller, so the client gets B's 400.
  const { proxy, telemetry, events, configPath } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: 400 })
  const session = { 'x-claude-code-session-id': '5a2f8c61-9e03-4b7d-a1c4-8e6b0d3f2a97' }
  const turn = pinnedTurns(proxy, session)
  await setConsent(telemetry, configPath, false)
  await turn(A, 'first')
  await turn(B, 'second')
  await setConsent(telemetry, configPath, true)
  await turn(A, 'third')
  await telemetry.close()
  const [third] = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(third!['seller_id'], A)
  assert.equal(third!['seller_choice'], 'kept_previous')
})

test('a pinned seller that answered with no text is not the one that answered before', async (t) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const empty = { choices: [{ message: { content: '' }, finish_reason: 'stop' }] }
  // A pinned request is never sent to another seller, so the client gets B's empty answer.
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: empty })
  const session = { 'x-claude-code-session-id': '3b9e6f12-8c47-4d05-a2e1-7f4c0b8d9a63' }
  const turn = pinnedTurns(proxy, session)
  await turn(A, 'first')
  await turn(B, 'second', new FakeResponse('flushed'))
  await turn(A, 'third')
  await telemetry.close()
  const [, second, third] = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(second!['seller_id'], B)
  assert.equal(second!['seller_choice'], 'no_answer', 'an empty answer kept or switched nothing')
  assert.equal('switch_reason' in second!, false)
  assert.equal(third!['seller_id'], A)
  assert.equal(third!['seller_choice'], 'kept_previous')
})

test('a pinned seller that answered with no body at all is not the one that answered before', async (t) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: new Uint8Array() })
  const turn = pinnedTurns(proxy, { 'x-claude-code-session-id': '4f8b2e60-7a19-4c3d-9e85-b0d6a1c7f329' })
  await turn(A, 'first')
  await turn(B, 'second', new FakeResponse('flushed'))
  await turn(A, 'third')
  await telemetry.close()
  const bAttempt = events.filter((event) => event.event === 'buyer_seller_attempt' && event.properties['seller_id'] === B).at(-1)!.properties
  assert.equal(bAttempt['empty_answer'], true)
  const [, second, third] = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(second!['seller_choice'], 'no_answer')
  assert.equal(third!['seller_id'], A)
  assert.equal(third!['seller_choice'], 'kept_previous')
})

test('an answer that finishes after telemetry is turned on still becomes the one before', async (t) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const C = 'c'.repeat(40)
  const { proxy, telemetry, events, configPath } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: 200, [C]: 400 })
  // B's answer is held until the test lets it go.
  let releaseB!: () => void
  const bHeld = new Promise<void>((resolve) => { releaseB = resolve })
  const node = (proxy as any)._node
  const sendRequest = node.sendRequest
  node.sendRequest = async (peer: PeerInfo, ...rest: unknown[]) => {
    if (peer.peerId === B) await bHeld
    return sendRequest(peer, ...rest)
  }
  const session = { 'x-claude-code-session-id': '8f0a4d27-6b13-4e9c-b358-1d7e2c5a0f94' }
  const turn = pinnedTurns(proxy, session)
  await setConsent(telemetry, configPath, false)
  await turn(A, 'first')
  const slow = turn(B, 'second')
  await setConsent(telemetry, configPath, true)
  // The first traced turn fails while B is still answering.
  await turn(C, 'third')
  releaseB()
  await slow
  await turn(B, 'fourth')
  await telemetry.close()
  const fourth = events.filter((event) => event.event === 'buyer_request_finished').at(-1)!.properties
  assert.equal(fourth['seller_id'], B)
  assert.equal(fourth['seller_choice'], 'kept_previous')
})

test('a seller whose reply never fully reached the client is not the one that answered before', async (t) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: 200 })
  const turn = pinnedTurns(proxy, { 'x-claude-code-session-id': '0e6c3a91-2d78-4f5b-9c14-a8b7e2f05d36' })
  await turn(A, 'first')
  await turn(B, 'second', new FakeResponse('undelivered'))
  await turn(A, 'third')
  await telemetry.close()
  const third = events.filter((event) => event.event === 'buyer_request_finished').at(-1)!.properties
  assert.equal(third['seller_id'], A)
  assert.equal(third['seller_choice'], 'kept_previous')
})

test('a pinned stream with no text and no content type is an empty answer, not the one before', async (t) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: 200 })
  const empty = 'data: ' + JSON.stringify({ choices: [{ delta: { content: '' } }] }) + '\n\n'
    + 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n'
  // The upstream leaves out its content type; the buyer serves the stream as SSE.
  streamingSeller(proxy, empty, {})
  const session = { 'x-claude-code-session-id': '6d1f9b47-3a20-4c8e-b7d5-2e9a0c4f8b13' }
  const turn = pinnedTurns(proxy, session)
  await turn(A, 'first')
  await send(proxy, request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'second' }] }, { ...session, 'x-antseed-pin-peer': B }), new FakeResponse('flushed'))
  await turn(A, 'third')
  await telemetry.close()
  const streamedAttempt = events.filter((event) => event.event === 'buyer_seller_attempt' && event.properties['seller_id'] === B).at(-1)!.properties
  assert.equal(streamedAttempt['empty_answer'], true)
  const third = events.filter((event) => event.event === 'buyer_request_finished').at(-1)!.properties
  assert.equal(third['seller_choice'], 'kept_previous')
})

test('a traced request that ends after telemetry was turned off and on again is not sent', async (t) => {
  const { proxy, telemetry, events, configPath } = await proxyWithTelemetry(t, {}, 200)
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const node = (proxy as any)._node
  const sendRequest = node.sendRequest
  node.sendRequest = async (...args: unknown[]) => {
    await held
    return sendRequest(...args)
  }
  const pending = send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }, { 'x-claude-code-session-id': '1c7e5a20-9b34-4d6f-8e02-b5a9d3f7c681' }))
  await new Promise((resolve) => setImmediate(resolve))
  await setConsent(telemetry, configPath, false)
  await setConsent(telemetry, configPath, true)
  release()
  await pending
  await telemetry.close()
  assert.deepEqual(events.filter((event) => event.event === 'buyer_request_finished' || event.event === 'buyer_seller_attempt'), [])
})

/** A seller that streams `chunks` (one string: a single chunk) as its whole answer, with `headers`. */
function streamingSeller(proxy: BuyerProxy, chunks: string | string[], headers?: Record<string, string>): void {
  ;(proxy as any)._node.sendRequestStream = streamingSellerStub(typeof chunks === 'string' ? [chunks] : chunks, headers)
}

/**
 * Seller A answers, pinned seller B streams `stream` (on `path`; `bProtocol`: the protocol B
 * speaks, for a stream the adapter rewrites), then A answers again: B's turn and the next.
 */
async function streamedTurnBetweenAnswers(t: TestContext, stream: string | string[], { path = '/v1/chat/completions', bProtocol }: { path?: string; bProtocol?: string } = {}) {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, { [A]: 200, [B]: 200 })
  if (bProtocol) {
    const seller = ((await (proxy as any)._getPeers()) as PeerInfo[]).find((peer) => peer.peerId === B)!
    seller.providerServiceApiProtocols = { openai: { services: { 'gpt-5': [bProtocol] } } } as never
  }
  streamingSeller(proxy, stream)
  const session = { 'x-claude-code-session-id': '2e7c9a14-5b38-4f60-9d21-c4a8b0e6f357' }
  const turn = pinnedTurns(proxy, session)
  await turn(A, 'first')
  const streamed = request({ model: 'gpt-5', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'second' }] }, { ...session, 'x-antseed-pin-peer': B })
  ;(streamed as unknown as Record<string, unknown>)['url'] = path
  await send(proxy, streamed, new FakeResponse('flushed'))
  await turn(A, 'third')
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  const bAttempt = events.filter((event) => event.event === 'buyer_seller_attempt' && event.properties['seller_id'] === B).at(-1)!.properties
  return { streamedTurn: finished[1]!, next: finished[2]!, bAttempt }
}

const chatEvent = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`

test('a stream with nothing but its terminator is no answer', async (t) => {
  const { streamedTurn, next, bAttempt } = await streamedTurnBetweenAnswers(t, 'data: [DONE]\n\n')
  assert.equal(bAttempt['empty_answer'], true)
  assert.equal(streamedTurn['seller_choice'], 'no_answer')
  assert.equal(next['seller_choice'], 'kept_previous')
})

test('a stream that stops after some text, with no end signal, is no answer', async (t) => {
  const { streamedTurn, next, bAttempt } = await streamedTurnBetweenAnswers(t, chatEvent({ content: 'The first half of' }))
  assert.equal(bAttempt['empty_answer'], false, 'it had text: not empty, only unfinished')
  assert.equal(streamedTurn['seller_choice'], 'no_answer')
  assert.equal(next['seller_choice'], 'kept_previous')
})

test('a refusal the protocol adapter carries over is an answer for the client that asked', async (t) => {
  // An Anthropic client, an OpenAI chat seller: the adapter carries the refusal delta as the answer's text.
  const refusal = chatEvent({ refusal: 'I cannot help with that.' }) + chatEvent({}, 'stop') + 'data: [DONE]\n\n'
  const { streamedTurn, next, bAttempt } = await streamedTurnBetweenAnswers(t, refusal, { path: '/v1/messages' })
  assert.equal(bAttempt['empty_answer'], false)
  assert.equal(streamedTurn['seller_choice'], 'switched')
  assert.equal(next['seller_choice'], 'switched', 'A answers after B did')
})

/**
 * An Anthropic seller's stream that sends text and then closes without message_stop, as its chunks: the
 * transport's last, empty chunk makes the protocol adapter end the client's stream as if it had.
 */
function unfinishedAnthropicStream(): [string, string] {
  const event = (data: object) => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`
  const partial = event({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'gpt-5', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
    + event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    + event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The first half of' } })
  return [partial, '']
}

test('an end the adapter writes for a stream its seller never ended does not make it a whole answer', async (t) => {
  // A chat client and an Anthropic seller that never ends its stream.
  const { streamedTurn, next } = await streamedTurnBetweenAnswers(t, unfinishedAnthropicStream(), { bProtocol: 'anthropic-messages' })
  assert.equal(streamedTurn['seller_choice'], 'no_answer')
  assert.equal(next['seller_choice'], 'kept_previous')
})

test('an empty stream sent without a content type is read as the SSE it is served as: an empty answer of an automatically chosen seller', async (t) => {
  const { proxy, telemetry } = await proxyWithTelemetry(t, {}, 200)
  const empty = chatEvent({ content: '' }) + chatEvent({}, 'stop') + 'data: [DONE]\n\n'
  streamingSeller(proxy, empty, {})
  const health: string[] = []
  ;(proxy as any)._recordSellerFailure = (peerId: string) => { health.push(`failure ${peerId}`) }
  ;(proxy as any)._recordSellerSuccess = (peerId: string) => { health.push(`success ${peerId}`) }
  const session = '5c0e8a3f-1d72-4b96-a4e8-9f3b2d7c6e10'
  await send(proxy, request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-claude-code-session-id': session }), new FakeResponse('flushed'))
  await telemetry.close()
  // Every check reads the stream as the client gets it, SSE: it had nothing in it.
  assert.deepEqual(health, [`failure ${SECRET_PEER}`])
  const store = (proxy as any)._conversations
  assert.equal(store.get(`claude-code:${session}`)?.pinnedModel, null, 'an empty answer does not make the seller the chat\'s route')
  assert.equal(store.lastAnsweredBy(`claude-code:${session}`), null)
})

/** Records the seller-health successes and failures the proxy counts. */
function sellerHealthCalls(proxy: BuyerProxy): string[] {
  const health: string[] = []
  ;(proxy as any)._recordSellerFailure = (peerId: string, _serviceId: string | null, reason: string) => { health.push(`failure ${peerId} ${reason}`) }
  ;(proxy as any)._recordSellerSuccess = (peerId: string) => { health.push(`success ${peerId}`) }
  return health
}

test('an automatically chosen seller whose stream ends unfinished has it counted against it and is not the chat\'s route', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200)
  streamingSeller(proxy, chatEvent({ role: 'assistant', content: '' }) + chatEvent({ content: 'The first half of' }))
  const health = sellerHealthCalls(proxy)
  const session = '8b2f4d61-3c9e-4a07-b5d8-1e6a9c0f7b32'
  await send(proxy, request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-claude-code-session-id': session }), new FakeResponse('flushed'))
  await telemetry.close()
  assert.deepEqual(health, [`failure ${SECRET_PEER} stream ended unfinished`])
  const chat = (proxy as any)._conversations.get(`claude-code:${session}`)
  assert.ok(chat, 'the chat is tracked')
  assert.equal(chat.pinnedModel, null, 'the cutting seller is not its route')
  const finished = events.find((event) => event.event === 'buyer_request_finished')!.properties
  const attempt = events.find((event) => event.event === 'buyer_seller_attempt')!.properties
  assert.equal(finished['outcome'], 'failed', 'the request is reported as failed')
  assert.equal(finished['failure_reason'], 'seller_dropped_mid_answer')
  assert.equal(finished['output_tokens'], undefined, 'with no token counts')
  assert.equal(attempt['outcome'], 'failed', 'and so is its seller attempt')
  assert.equal(attempt['failure_reason'], 'seller_dropped_mid_answer')
})

test('a seller whose stream the adapter rewrites has its own unfinished stream counted against it', async (t) => {
  // A chat client, an Anthropic seller that sends text and then closes without message_stop: the
  // adapter ends the client's stream, but the seller's own stream never ended.
  const { proxy, telemetry } = await proxyWithTelemetry(t, {}, 200)
  const seller = ((await (proxy as any)._getPeers()) as PeerInfo[])[0]!
  seller.providerServiceApiProtocols = { openai: { services: { 'gpt-5': ['anthropic-messages'] } } } as never
  streamingSeller(proxy, unfinishedAnthropicStream())
  const health = sellerHealthCalls(proxy)
  const res = await send(proxy, request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-antseed-pin-peer': SECRET_PEER }), new FakeResponse('flushed'))
  await telemetry.close()
  assert.equal(res.statusCode, 200)
  assert.deepEqual(health, [`failure ${SECRET_PEER} stream ended unfinished`])
})

test('a client that hangs up mid-answer is not counted against the seller whose stream then ends unfinished', async (t) => {
  const { proxy, telemetry } = await proxyWithTelemetry(t, {}, 200)
  const res = new FakeResponse()
  const text = chatEvent({ role: 'assistant', content: '' }) + chatEvent({ content: 'The first half of' })
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, sent: { requestId: string }, callbacks: RequestStreamCallbacks, options: { signal: AbortSignal }) => {
    const start = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }
    callbacks.onResponseStart!(start, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: Buffer.from(text), done: false })
    // The user presses stop; the seller's stream then ends where it was, without an error.
    queueMicrotask(() => res.emit('close'))
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
    return { ...start, body: Buffer.from(text) }
  }
  const health = sellerHealthCalls(proxy)
  await send(proxy, request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }), res)
  await telemetry.close()
  assert.equal(health.some((entry) => entry.startsWith('failure')), false, `nothing against the seller (${health.join(', ')})`)
})

test('a whole streamed answer is the one before the next turn', async (t) => {
  const answer = chatEvent({ content: 'Here it is.' }) + chatEvent({}, 'stop') + 'data: [DONE]\n\n'
  const { streamedTurn, next, bAttempt } = await streamedTurnBetweenAnswers(t, answer)
  assert.equal(bAttempt['empty_answer'], false)
  assert.equal(streamedTurn['seller_choice'], 'switched')
  assert.equal(next['seller_choice'], 'switched', 'A answers after B did')
})

test('a first turn with a prefilled answer is still a first turn', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200, OK_BODY)
  const headers = { 'x-claude-code-session-id': '9c41e2d7-5b80-4f13-a6e2-0d7b3f9a8c54' }
  await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'list three colors' }, { role: 'assistant', content: '1.' }] }, headers))
  await telemetry.close()
  const [first] = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(first!['turn_bucket'], '1')
  assert.equal(first!['seller_choice'], 'first_turn')
})

test('a conversation through the proxy: turn, kept seller, cache share; nothing added for the seller', async (t) => {
  const usage = { prompt_tokens: 20_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 19_000 } }
  const { proxy, telemetry, events, forwarded } = await proxyWithTelemetry(t, {}, 200, { ...OK_BODY, usage })
  const headers = { 'x-claude-code-session-id': '6f1c2a4e-0d55-4c1b-9a51-2f6e7d9c0b11' }
  await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'first' }] }, headers))
  await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'second' }] }, headers))
  await telemetry.close()
  const [first, second] = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.equal(first!['conversation_key_source'], 'tool_session')
  assert.equal(first!['turn_bucket'], '1')
  assert.equal(first!['seller_choice'], 'first_turn')
  assert.equal(second!['turn_bucket'], '2_5')
  assert.equal(second!['seller_choice'], 'kept_previous')
  assert.equal(second!['input_tokens'], 20_000)
  assert.equal(second!['cached_input_tokens'], 19_000)
  assert.equal(second!['usage_reported'], true)
  const body = JSON.stringify(events)
  assert.equal(body.includes('6f1c2a4e'), false, 'the session key never leaves the process')
  assert.equal(forwarded.every((sent) => !Object.keys(sent).some((name) => name.includes('telemetry'))), true)
})

test('a streamed answer: the cache counts in its first frame are read', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200)
  const start = 'event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 2_000, cache_read_input_tokens: 60_000, output_tokens: 1 } } }) + '\n\n'
  const rest = 'event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }) + '\n\n'
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, req: { requestId: string }, callbacks: {
    onResponseStart: (response: object, metadata: { streaming: boolean }) => void
    onResponseChunk: (chunk: object) => void
  }) => {
    const headers = { 'content-type': 'text/event-stream' }
    callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers, body: Buffer.from(start) }, { streaming: true })
    callbacks.onResponseChunk({ requestId: req.requestId, data: Buffer.from(rest), done: true })
    return { requestId: req.requestId, statusCode: 200, headers, body: Buffer.from(rest) }
  }
  const req = request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  ;(req as unknown as Record<string, unknown>)['url'] = '/v1/messages'
  await send(proxy, req)
  await telemetry.close()
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  assert.equal(props['outcome'], 'success')
  assert.equal(props['input_tokens'], 62_000, 'fresh plus cached input')
  assert.equal(props['cached_input_tokens'], 60_000)
  assert.equal(props['usage_reported'], true)
  assert.equal(props['max_stream_gap_bucket'], '0_1s', 'the stream went out without a pause')
})

test('a streamed answer without a content type is still read as a stream for its reply facts', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200)
  const frames = [
    { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'run', input: {} } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
  ].map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('')
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, req: { requestId: string }, callbacks: {
    onResponseStart: (response: object, metadata: { streaming: boolean }) => void
    onResponseChunk: (chunk: object) => void
  }) => {
    // Some upstreams send no content type; the stream itself says what it is.
    callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: {}, body: Buffer.alloc(0) }, { streaming: true })
    callbacks.onResponseChunk({ requestId: req.requestId, data: Buffer.from(frames), done: true })
    return { requestId: req.requestId, statusCode: 200, headers: {}, body: Buffer.from(frames) }
  }
  const req = request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  ;(req as unknown as Record<string, unknown>)['url'] = '/v1/messages'
  const res = await send(proxy, req)
  await telemetry.close()
  assert.equal(res.headers['content-type'], 'text/event-stream')
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  assert.equal(props['outcome'], 'success')
  assert.equal(props['tool_calls_bucket'], '1')
  assert.equal(props['text_only_reply'], false)
})

test('a request with only a prompt cache key is grouped by it', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200)
  await send(proxy, request({ model: 'gpt-5', prompt_cache_key: 'my-cache-key-123', messages: [] }, { 'user-agent': 'curl/8' }))
  await telemetry.close()
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  assert.equal(props['conversation_key_source'], 'prompt_cache_key')
  assert.equal(props['seller_choice'], 'first_turn')
  assert.equal(JSON.stringify(events).includes('my-cache-key-123'), false)
})

test('why the previous seller was passed over', async (t) => {
  const proxy = new BuyerProxy({ port: 0, dataDir: await tempDir(t), node: { router: { allowsPeerForPolicy: () => true, onResult: () => {} } } as never })
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const verdict = (peerId: string, eligible: boolean, selection: object | undefined) =>
    ({ peer: { peerId }, serviceId: 'gpt-5', offer: {}, eligible, rank: null, reasons: [], ...(selection ? { selection } : {}) })
  const skip = (previous: string | null, verdicts: object[], ordered = [{ peerId: B }, { peerId: A }]) =>
    (proxy as any)._previousSellerSkipped(previous, ordered, verdicts)
  assert.equal(skip(null, []), null)
  assert.equal(skip(A, [verdict(B, true, {})]), 'previous_unavailable')
  assert.equal(skip(A, [verdict(A, false, undefined), verdict(B, true, {})]), 'previous_excluded')
  assert.equal(skip(A, [verdict(A, true, { coolingDown: true }), verdict(B, true, {})]), 'previous_cooling_down')
  assert.equal(skip(A, [verdict(A, true, { failing: true }), verdict(B, true, {})]), 'previous_unhealthy')
  assert.equal(skip(A, [verdict(A, true, {}), verdict(B, true, { routeChainPosition: 1 })]), 'policy_route')
  assert.equal(skip(A, [verdict(A, true, {}), verdict(B, true, {})]), 'other')
  assert.equal(skip(A, [verdict(A, true, {})], [{ peerId: A }]), null, 'it is first: nothing was skipped')
})

test('a gateway buyer sends the same per-request event, tagged gateway', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, { ANTSEED_TELEMETRY_HOST: 'gateway' }, 503)
  await send(proxy, request({ model: 'gpt-5', messages: [] }))
  await send(proxy, request({ model: 'gpt-5', messages: [] }))
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished')
  assert.equal(finished.length, 2, 'one event per request, as on the desktop')
  for (const event of finished) {
    assert.equal(event.properties['outcome'], 'failed')
    assert.equal(event.properties['failure_reason'], 'seller_5xx')
    assert.equal(event.properties['buyer_host'], 'gateway')
    assert.equal(event.properties['$geoip_disable'], true)
  }
})

test('turning telemetry off in the config stops a running buyer', async (t) => {
  const dir = await tempDir(t)
  const configPath = await optedInConfig(dir)
  const { events, sender } = capture()
  const telemetry = new BuyerTelemetry({ configPath, getDistinctId: () => WALLET, env: CONFIGURED, sender })
  assert.equal(telemetry.enabled, true)
  await writeConfiguredTelemetry(configPath, false)
  telemetry.reloadConsent()
  assert.equal(telemetry.enabled, false)
  telemetry.started({ paymentsEnabled: true, verifierEnabled: false, ownsProxyPort: true })
  await telemetry.close()
  assert.equal(events.length, 0)
})

test('turning telemetry on in the config starts a running buyer that began off', async (t) => {
  // The desktop's case: a buyer started before the user opted in, with no env off switch.
  const dir = await tempDir(t)
  const configPath = join(dir, 'config.json')
  await writeConfiguredTelemetry(configPath, false)
  const { events, sender } = capture()
  const telemetry = new BuyerTelemetry({ configPath, getDistinctId: () => WALLET, env: { ...CONFIGURED, ANTSEED_TELEMETRY_HOST: 'desktop' }, sender })
  assert.equal(telemetry.enabled, false)
  await writeConfiguredTelemetry(configPath, true)
  telemetry.reloadConsent()
  assert.equal(telemetry.enabled, true)
  telemetry.started({ paymentsEnabled: true, verifierEnabled: false, ownsProxyPort: true })
  await telemetry.close()
  assert.equal(events.length, 1)
})

test('speed and cost: exact times, output tokens, finish reason and listed-price cost', () => {
  const trace = new RequestTrace(1_000, true)
  trace.noteAttempt(SECRET_PEER)
  trace.noteFirstByte(1_850)
  trace.noteUsage({ inputTokens: 10_000, cachedInputTokens: 8_000, outputTokens: 640, source: 'usage' })
  trace.noteAnswerDetails({ finishReason: 'length', estimatedCostUsd: 0.004321 })
  const props = trace.finish(200, false, 9_400)!
  assert.equal(props['ttft_ms'], 850)
  assert.equal(props['duration_ms'], 8_400)
  assert.equal(props['output_tokens'], 640)
  assert.equal(props['finish_reason'], 'length')
  assert.equal(props['estimated_cost_micro_usd'], 4_321)
  assert.equal(props['client_retry'], false)

  const failed = new RequestTrace(0, true)
  failed.noteAttempt(SECRET_PEER)
  failed.noteUsage({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, source: 'usage' })
  failed.noteAnswerDetails({ finishReason: 'stop', estimatedCostUsd: 0.01 })
  const failedProps = failed.finish(503, false, 2_000)!
  assert.equal('ttft_ms' in failedProps, false, 'no first byte, no ttft')
  assert.equal(failedProps['duration_ms'], 2_000)
  for (const key of ['output_tokens', 'finish_reason', 'estimated_cost_micro_usd']) {
    assert.equal(key in failedProps, false, `${key} only for a successful answer`)
  }

  const retried = new RequestTrace(0, true)
  retried.noteAttempt(SECRET_PEER)
  retried.noteUsage({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, source: 'usage' })
  retried.noteAnswerDetails({ finishReason: 'stop', estimatedCostUsd: 0.01 })
  retried.noteAttempt('2'.repeat(40))
  const retriedProps = retried.finish(200, false, 100)!
  assert.equal('output_tokens' in retriedProps, false, 'a later attempt does not inherit an earlier one')
  assert.equal('finish_reason' in retriedProps, false)

  // Seller A's error reply came first, then seller B answered: B's answer is the first byte.
  const fellBack = new RequestTrace(0, true)
  fellBack.noteAttempt(SECRET_PEER, 0)
  fellBack.noteAnswered(300, 503)
  fellBack.noteFailure({ statusCode: 503, responseBody: Buffer.from('overloaded'), errorMessage: null })
  fellBack.noteAttempt('2'.repeat(40), 320)
  fellBack.noteFirstByte(1_300)
  const fellBackProps = fellBack.finish(200, false, 2_000)!
  assert.equal(fellBackProps['ttft_ms'], 1_300, 'what the caller waited, not the failed seller\'s error reply')
  assert.equal(fellBackProps['seller_ttft_ms'], 980, 'the answering seller\'s own time')
  assert.equal(fellBackProps['failed_attempts_ms'], 320, 'time lost on seller A')
  assert.equal(fellBackProps['rate_limited'], false)
  assert.equal(fellBackProps['routing_version'], 'v1')

  // A 429 (seller busy) is counted; a used-up free allowance (also 429) is not.
  const busy = new RequestTrace(0, true)
  busy.noteAttempt(SECRET_PEER, 0)
  busy.noteAnswered(100, 429)
  busy.noteAttempt(SECRET_PEER, 400)
  busy.noteAnswered(900, 200)
  const busyProps = busy.finish(200, false, 900)!
  assert.equal(busyProps['rate_limited'], true)
  assert.equal(busyProps['failed_attempts_ms'], 400, 'the 429 and the wait before retrying')
  assert.equal(busyProps['seller_ttft_ms'], 500)
  const freeLimit = new RequestTrace(0, true)
  freeLimit.noteAttempt(SECRET_PEER, 0)
  freeLimit.noteAnswered(100, 429, true)
  assert.equal(freeLimit.finish(429, false, 100)!['rate_limited'], false, 'a free-tier limit is not a busy seller')

  // A request that failed on every seller lost all of its time to failed attempts.
  const allFailed = new RequestTrace(0, true)
  allFailed.noteAttempt(SECRET_PEER, 0)
  allFailed.noteAnswered(200, 503)
  allFailed.noteAttempt('2'.repeat(40), 250)
  allFailed.noteAnswered(600, 503)
  const allFailedProps = allFailed.finish(503, false, 600)!
  assert.equal(allFailedProps['failed_attempts_ms'], 600)
  assert.equal('ttft_ms' in allFailedProps, false, 'an error reply is not output')
  assert.equal('seller_ttft_ms' in allFailedProps, false)

  const unpriced = new RequestTrace(0, true)
  unpriced.noteAttempt(SECRET_PEER)
  unpriced.noteUsage({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, source: 'usage' })
  unpriced.noteAnswerDetails({ finishReason: 'stop', estimatedCostUsd: null })
  assert.equal('estimated_cost_micro_usd' in unpriced.finish(200, false, 1)!, false, 'no price, no cost')
})

test('finish reason: read from each protocol, streamed or whole', () => {
  const json = (body: object) => Buffer.from(JSON.stringify(body))
  const sse = (...events: object[]) => Buffer.from(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n')
  assert.equal(finishReasonFromBody('application/json', json({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] })), 'stop')
  assert.equal(finishReasonFromBody('application/json', json({ choices: [{ message: {}, finish_reason: 'tool_calls' }] })), 'tool_call')
  assert.equal(finishReasonFromBody('text/event-stream', sse({ choices: [{ delta: { content: 'x' } }] }, { choices: [{ delta: {}, finish_reason: 'length' }] })), 'length')
  assert.equal(finishReasonFromBody('application/json', json({ type: 'message', content: [], stop_reason: 'end_turn' })), 'stop')
  assert.equal(finishReasonFromBody('text/event-stream', sse({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } })), 'length')
  assert.equal(finishReasonFromBody('text/event-stream', sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' } })), 'tool_call')
  assert.equal(finishReasonFromBody('application/json', json({ object: 'response', status: 'completed', output: [{ type: 'function_call' }] })), 'tool_call')
  assert.equal(finishReasonFromBody('application/json', json({ object: 'response', status: 'incomplete', incomplete_details: { reason: 'content_filter' } })), 'content_filter')
  assert.equal(finishReasonFromBody('text/event-stream', sse({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message' }] } })), 'stop')
  assert.equal(finishReasonFromBody('application/json', json({ choices: [{ finish_reason: 'something_new' }] })), 'other')
  assert.equal(finishReasonFromBody('application/json', Buffer.from('not json')), 'unknown')
  assert.equal(finishReasonFromBody('application/json', json({ data: [] })), 'unknown')
})

test('finish reason: read from a stream longer than 4 MiB, to its end', () => {
  const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`
  const chat = repeatSseFrameBeyondInspectionLimit(frame({ choices: [{ delta: { content: 'x'.repeat(1000) } }] }))
  assert.equal(finishReasonFromBody('text/event-stream', Buffer.from(chat + frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')), 'stop')
  // A >4 MiB Responses stream whose final event fits under the 4 MiB per-event cap reads every field natively.
  const largeOutput = [{ type: 'message', content: [{ type: 'output_text', text: 'y'.repeat(100 * 1024) }] }]
  const responses = (extra: string, last: object) => Buffer.from(
    repeatSseFrameBeyondInspectionLimit(frame({ type: 'response.output_text.delta', delta: 'x'.repeat(1000) }))
    + extra
    + `event: ${(last as { type: string }).type}\n` + frame(last),
  )
  assert.equal(finishReasonFromBody('text/event-stream', responses('', { type: 'response.completed', response: { status: 'completed', output: largeOutput } })), 'stop')
  assert.equal(finishReasonFromBody('text/event-stream', responses('', { type: 'response.incomplete', response: { status: 'incomplete', output: largeOutput, incomplete_details: { reason: 'max_output_tokens' } } })), 'length')
  // When the single final event itself exceeds 4 MiB, its event name and previously streamed tool calls still set the finish reason.
  const hugeOutput = [{ type: 'message', content: [{ type: 'output_text', text: 'y'.repeat(5 * 1024 * 1024) }] }]
  const toolItem = { type: 'function_call', name: 'f', arguments: '{}' }
  assert.equal(finishReasonFromBody('text/event-stream', responses('', { type: 'response.completed', response: { status: 'completed', output: hugeOutput } })), 'stop')
  assert.equal(finishReasonFromBody('text/event-stream', responses(frame({ type: 'response.output_item.added', item: toolItem }), { type: 'response.completed', response: { status: 'completed', output: [...hugeOutput, toolItem] } })), 'tool_call')
  assert.equal(finishReasonFromBody('text/event-stream', responses('', { type: 'response.incomplete', response: { status: 'incomplete', output: hugeOutput, incomplete_details: { reason: 'max_output_tokens' } } })), 'other')
})

test('retry memory: a repeat of a request that did not succeed is a retry; a repeat after success is not', () => {
  const memory = new RetryMemory(60_000)
  assert.equal(memory.seen('a', 0), false, 'first copy')
  memory.finished('a', false, 1_000)
  assert.equal(memory.seen('a', 2_000), true, 'sent again after it failed')
  memory.finished('a', true, 3_000)
  assert.equal(memory.seen('a', 4_000), false, 'sent again after it succeeded: a new request')
  memory.finished('a', false, 5_000)
  assert.equal(memory.seen('a', 70_000), false, 'too long after: a new request')
  assert.equal(memory.seen('b', 70_001), false)
})

test('client retry: the same request after a failure is marked, keeps its turn, and nothing reaches the seller', async (t) => {
  const { proxy, telemetry, events, forwarded } = await proxyWithTelemetry(t, {}, 503)
  const body = { model: 'gpt-5', prompt_cache_key: 'conv-1', messages: [{ role: 'user', content: 'hi' }] }
  await send(proxy, request(body, { 'user-agent': 'curl/8' }))
  await send(proxy, request(body, { 'user-agent': 'curl/8' }))
  // Codex resends a turn with the same content but its keys in another order.
  const reordered = { messages: body.messages, prompt_cache_key: body.prompt_cache_key, model: body.model }
  await send(proxy, request(reordered, { 'user-agent': 'curl/8' }))
  await send(proxy, request({ ...body, messages: [{ role: 'user', content: 'something else' }] }, { 'user-agent': 'curl/8' }))
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.deepEqual(finished.map((props) => props['client_retry']), [false, true, true, false])
  assert.deepEqual(finished.map((props) => props['turn_bucket']), ['1', '1', '1', '2_5'], 'a retry is the same turn')
  assert.equal(Object.keys(forwarded[0]!).some((name) => name.includes('telemetry') || name.includes('retry')), false)
  assert.equal(JSON.stringify(events).includes('conv-1'), false)
})

test('client retry: the same body from another client session is a new request, with its own turns', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 503)
  const body = { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }
  await send(proxy, request(body, { 'session-id': 'session-a' }))
  await send(proxy, request(body, { 'session-id': 'session-b' }))
  await send(proxy, request(body, { 'session-id': 'session-a' }))
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.deepEqual(finished.map((props) => props['client_retry']), [false, false, true])
  assert.deepEqual(finished.map((props) => props['turn_bucket']), ['1', '1', '1'])
  assert.equal(JSON.stringify(events).includes('session-a'), false)
})

test('an error answered straight to the client keeps what its text says, on the attempt and the request', () => {
  const cases = [
    { status: 404, body: '{"error":{"code":"model_not_found"}}', buyerFault: false, reason: 'no_seller_available' },
    { status: 503, body: '{"error":{"message":"down"}}', buyerFault: true, reason: 'local_error' },
    { status: 503, body: '{"error":{"message":"down"}}', buyerFault: false, reason: 'seller_5xx' },
    { status: 400, body: '{"error":{"message":"bad field"}}', buyerFault: false, reason: 'request_rejected' },
  ]
  for (const { status, body, buyerFault, reason } of cases) {
    const trace = new RequestTrace(0, true)
    trace.noteAttempt(SECRET_PEER, 0)
    trace.noteAnswered(10, status, false, { body: Buffer.from(body), buyerFault })
    trace.noteAttemptResult({ done: true, outcome: 'completed' }, status, 20)
    const props = trace.finish(status, false, 30)!
    assert.equal(props['failure_reason'], reason, `request: ${status} ${body}`)
    assert.equal(attemptEventProperties(trace)[0]!['failure_reason'], reason, `attempt: ${status} ${body}`)
    assert.equal(JSON.stringify(props).includes('bad field'), false)
  }
})

test('an earlier seller\'s error text is not the next attempt\'s', () => {
  const trace = new RequestTrace(0, true)
  trace.noteAttempt(SECRET_PEER, 0)
  trace.noteAnswered(5, 503, false, { body: Buffer.from('{"error":{"code":"model_not_found"}}'), buyerFault: true })
  trace.noteAttempt(SECRET_PEER.replace(/.$/, 'b'), 10)
  assert.equal(trace.failureText, '')
  assert.equal(trace.buyerFaultAnswer, false)
})

test('a cut-off video download fails its seller attempt as well as its request', async (t) => {
  const video = Buffer.alloc(1024, 42)
  const headers = { 'content-type': 'video/mp4', 'content-length': String(video.length) }
  for (const { delivered, reason } of [
    { delivered: null, reason: 'seller_dropped_mid_answer' },
    { delivered: 'unrecorded', reason: 'local_error' },
  ]) {
    const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200)
    const peer = (await (proxy as any)._getPeers())[0] as PeerInfo
    peer.providers = ['venice']
    peer.providerPricing = { venice: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } as never
    peer.providerServiceApiProtocols = { venice: { services: { 'video-model': ['venice-video'] } } } as never
    ;(proxy as any)._persistResourceRoutes = async () => {}
    ;(proxy as any)._resourceRoutes.record({ protocol: 'venice-video', resourceId: 'job', sellerPeerId: peer.peerId, provider: 'venice', service: 'video-model' })
    ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, sent: { requestId: string }, callbacks: RequestStreamCallbacks) => {
      const start = { requestId: sent.requestId, statusCode: 200, headers, body: new Uint8Array() }
      callbacks.onResponseStart!(start, { streaming: true })
      await callbacks.onResponseChunk!({ requestId: sent.requestId, data: delivered ? video : video.subarray(0, 100), done: false })
      if (!delivered) throw new Error('seller went away')
      return { ...start, headers: { ...headers, 'x-antseed-video-delivered': delivered } }
    }
    const retrieve = request({ model: 'video-model', queue_id: 'job' }) as Readable & Record<string, unknown>
    retrieve['url'] = '/api/v1/video/retrieve'
    await send(proxy, retrieve)
    await telemetry.close()
    const finished = events.find((event) => event.event === 'buyer_request_finished')!.properties
    const attempt = events.find((event) => event.event === 'buyer_seller_attempt')!.properties
    assert.equal(finished['outcome'], 'failed')
    assert.equal(finished['failure_reason'], reason)
    assert.equal(attempt['outcome'], 'failed')
    assert.equal(attempt['failure_reason'], reason)
  }
})

test('a proxied answer carries its speed, output tokens, finish reason and cost', async (t) => {
  const okBody = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1_000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 600 } } }
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200, okBody)
  await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }))
  await telemetry.close()
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  assert.equal(props['output_tokens'], 500)
  assert.equal(props['finish_reason'], 'stop')
  assert.equal(typeof props['duration_ms'], 'number')
  assert.equal(typeof props['ttft_ms'], 'number')
  // 400 fresh input at $1/M (no cached rate: billed as input) + 600 cached at $1/M + 500 output at $2/M.
  assert.equal(props['estimated_cost_micro_usd'], 2_000)
})

test('after a fallback, time to first byte is the answering seller\'s, not the failed seller\'s error', async (t) => {
  const dir = await tempDir(t)
  const { events, sender } = capture()
  const telemetry = new BuyerTelemetry({ configPath: await optedInConfig(dir), getDistinctId: () => WALLET, env: CONFIGURED, sender })
  const failing = { ...makePeer(), peerId: '1'.repeat(40) } as PeerInfo
  const answering = { ...makePeer(), peerId: '2'.repeat(40) } as PeerInfo
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    telemetry,
    node: {
      router: { allowsPeerForPolicy: () => true, onResult: () => {} },
      sendRequest: async (peer: PeerInfo, req: { requestId: string }) => {
        const fails = peer.peerId === failing.peerId
        // A timer can fire up to a millisecond early by the clock the proxy measures with, so each
        // seller takes a little longer than the 20 ms and 200 ms the assertions below ask for.
        await new Promise((resolve) => setTimeout(resolve, fails ? 30 : 210))
        return fails
          ? { requestId: req.requestId, statusCode: 503, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: { message: 'overloaded' } })) }
          : { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(OK_BODY)) }
      },
    } as never,
  })
  ;(proxy as any)._getPeers = async () => [failing, answering]
  ;(proxy as any)._cachedPeers = [failing, answering]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const res = await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(res.statusCode, 200)
  await telemetry.close()
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  assert.equal(props['seller_id'], answering.peerId)
  assert.equal(props['fell_back'], true)
  assert.ok((props['ttft_ms'] as number) >= 200, `ttft_ms ${props['ttft_ms']} includes the answering seller's time`)
  assert.ok((props['seller_ttft_ms'] as number) >= 200 && (props['seller_ttft_ms'] as number) <= (props['ttft_ms'] as number))
  assert.ok((props['failed_attempts_ms'] as number) >= 20, 'the failed seller\'s time is counted')
  assert.equal(props['routing_version'], 'v1')
  // Both sellers are reported, each with its own result, so the failed one counts against it.
  const attempts = events.filter((event) => event.event === 'buyer_seller_attempt').map((event) => event.properties)
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts.map((attempt) => attempt['request_id']), [props['request_id'], props['request_id']])
  assert.equal(attempts[0]!['seller_id'], failing.peerId)
  assert.equal(attempts[0]!['outcome'], 'failed')
  assert.equal(attempts[0]!['failure_reason'], 'seller_5xx')
  assert.equal(attempts[0]!['http_status'], 503)
  assert.ok((attempts[0]!['duration_ms'] as number) >= 20)
  assert.equal('seller_ttft_ms' in attempts[0]!, false, 'an error reply is not output')
  assert.equal(attempts[1]!['seller_id'], answering.peerId)
  assert.equal(attempts[1]!['outcome'], 'success')
  assert.equal(attempts[1]!['failure_reason'], 'none')
  assert.equal(attempts[1]!['attempt_number'], 2)
  assert.ok((attempts[1]!['seller_ttft_ms'] as number) >= 200)
  assert.equal(attempts[1]!['public_model_id'], 'gpt-5')
})

test('buyer_seller_attempt: one per attempt, capped, and only catalog values', () => {
  const trace = new RequestTrace(0, true)
  trace.model = 'gpt-5'
  for (let index = 0; index < MAX_ATTEMPT_EVENTS + 3; index += 1) {
    trace.noteAttempt(SECRET_PEER, index * 10)
    trace.noteAttemptResult({ done: false, statusCode: 429, responseBody: Buffer.from('busy'), errorMessage: null }, 0, index * 10 + 5)
  }
  // The seller that finally answered, after more attempts than the cap.
  trace.noteAttempt('2'.repeat(40), 500)
  trace.noteAttemptResult({ done: true, outcome: 'completed' }, 200, 520)
  trace.finish(200, false, 600)
  const attempts = attemptEventProperties(trace)
  assert.equal(attempts.length, MAX_ATTEMPT_EVENTS)
  assert.equal(attempts[0]!['failure_reason'], 'rate_limited')
  assert.equal(attempts[0]!['duration_ms'], 5)
  const last = attempts.at(-1)!
  assert.equal(last['seller_id'], '2'.repeat(40), 'the answering attempt is never dropped by the cap')
  assert.equal(last['outcome'], 'success')
  assert.equal(last['attempt_number'], MAX_ATTEMPT_EVENTS + 4, 'under its real position')
  assert.deepEqual(attempts.slice(0, -1).map((attempt) => attempt['attempt_number']), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  for (const attempt of attempts) {
    assert.deepEqual(sanitizeEventProperties(CLI_EVENT_CATALOG, 'buyer_seller_attempt', attempt), attempt, 'nothing dropped by the sanitizer')
  }

  const empty = new RequestTrace(0, true)
  empty.noteAttempt(SECRET_PEER, 0)
  empty.noteAttemptResult({ done: false, statusCode: 200, responseBody: Buffer.from('{}'), errorMessage: null, emptyAnswer: true }, 0, 10)
  empty.noteAttempt('2'.repeat(40), 10)
  empty.noteAttemptResult({ done: true, outcome: 'completed' }, 200, 30)
  empty.finish(200, false, 30)
  const [held, answered] = attemptEventProperties(empty)
  assert.equal(held!['failure_reason'], 'empty_answer')
  assert.equal(held!['empty_answer'], true)
  assert.equal(answered!['outcome'], 'success')
  assert.deepEqual(sanitizeEventProperties(CLI_EVENT_CATALOG, 'buyer_seller_attempt', held!), held)

  const cancelled = new RequestTrace(0, true)
  cancelled.noteAttempt(SECRET_PEER, 0)
  cancelled.noteAttemptResult({ done: true, outcome: 'cancelled' }, 499, 10)
  cancelled.finish(499, true, 10)
  assert.equal(attemptEventProperties(cancelled)[0]!['outcome'], 'cancelled')
  assert.equal(attemptEventProperties(new RequestTrace(0, true)).length, 0, 'no attempt, no event')
})

test('the client stopping a streamed answer midway is cancelled, not success, and sends no token counts', async (t) => {
  const { proxy, telemetry, events } = await proxyWithTelemetry(t, {}, 200)
  const res = new FakeResponse()
  const start = 'event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 2_000, output_tokens: 1 } } }) + '\n\n'
  ;(proxy as any)._node.sendRequestStream = async (_peer: PeerInfo, req: { requestId: string }, callbacks: {
    onResponseStart: (response: object, metadata: { streaming: boolean }) => void
  }, options: { signal: AbortSignal }) => {
    callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(start) }, { streaming: true })
    // The user presses stop: the client hangs up while the answer streams.
    queueMicrotask(() => res.emit('close'))
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
    throw new Error('aborted')
  }
  const req = request({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  ;(req as unknown as Record<string, unknown>)['url'] = '/v1/messages'
  await (proxy as any)._handleRequest(req, res)
  await new Promise((resolve) => setImmediate(resolve))
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished')
  assert.equal(finished.length, 1, 'reported once')
  const props = finished[0]!.properties
  assert.equal(props['outcome'], 'cancelled')
  assert.equal(props['failure_reason'], 'none', 'a stop is not a failure')
  assert.equal(typeof props['ttft_ms'], 'number', 'the first byte had arrived')
  assert.equal('input_tokens' in props, false, 'a stopped answer sends no token counts')
})

test('a rate-limited seller retried in place: rate_limited, and the wait counts as lost time', async (t) => {
  const dir = await tempDir(t)
  const { events, sender } = capture()
  const telemetry = new BuyerTelemetry({ configPath: await optedInConfig(dir), getDistinctId: () => WALLET, env: CONFIGURED, sender })
  const peer = makePeer()
  let calls = 0
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    telemetry,
    node: {
      router: { allowsPeerForPolicy: () => true, onResult: () => {} },
      sendRequest: async (_peer: PeerInfo, req: { requestId: string }) => {
        calls += 1
        return calls === 1
          ? { requestId: req.requestId, statusCode: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' }, body: Buffer.from(JSON.stringify({ error: { message: 'slow down' } })) }
          : { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(OK_BODY)) }
      },
    } as never,
  })
  ;(proxy as any)._getPeers = async () => [peer]
  ;(proxy as any)._cachedPeers = [peer]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  const res = await send(proxy, request({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(res.statusCode, 200)
  assert.equal(calls, 2)
  await telemetry.close()
  const props = events.find((event) => event.event === 'buyer_request_finished')!.properties
  assert.equal(props['outcome'], 'success')
  assert.equal(props['rate_limited'], true)
  assert.equal(props['attempt_count'], '2')
  assert.equal(props['fell_back'], false, 'the same seller')
})

test('image, decision-model and video requests each send buyer_request_finished', async (t) => {
  const dir = await tempDir(t)
  const { events, sender } = capture()
  const telemetry = new BuyerTelemetry({ configPath: await optedInConfig(dir), getDistinctId: () => WALLET, env: CONFIGURED, sender })
  const peer = {
    ...makePeer(),
    providers: ['openai', 'typesafe', 'venice'],
    providerPricing: {
      openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-image-1': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      typesafe: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'decide-1': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      venice: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'video-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'gpt-image-1': ['openai-images'] } },
      typesafe: { services: { 'decide-1': ['typesafe-systemone'] } },
      venice: { services: { 'video-model': ['venice-video'] } },
    },
    // An image edit is only routed to a seller that takes an input image.
    providerServiceCapabilities: { openai: { services: { 'gpt-image-1': { outputs: ['image'], supportedParameters: ['image'] } } } },
  } as unknown as PeerInfo
  const forwarded: string[] = []
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir: dir,
    telemetry,
    node: {
      router: { allowsPeerForPolicy: () => true, onResult: () => {} },
      sendRequest: async (_peer: PeerInfo, req: { requestId: string; path: string; headers: Record<string, string> }) => {
        forwarded.push(Object.keys(req.headers).join(','))
        const body = req.path.includes('/video/') ? { queue_id: 'job-1' } : req.path.includes('systemone') ? { answers: [] } : { data: [{ b64_json: 'aGk=' }] }
        return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) }
      },
      sendRequestStream: async (_peer: PeerInfo, req: { requestId: string }) => (
        { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ status: 'PROCESSING' })) }
      ),
    } as never,
  })
  ;(proxy as any)._getPeers = async () => [peer]
  ;(proxy as any)._cachedPeers = [peer]
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  ;(proxy as any)._persistResourceRoutes = async () => {}
  const at = (path: string, body: object): Readable => {
    const req = request(body, { 'user-agent': 'curl/8' }) as Readable & Record<string, unknown>
    req['url'] = path
    return req
  }
  const calls: Array<[string, object]> = [
    ['/v1/images/generations', { model: 'gpt-image-1', prompt: 'a secret cat' }],
    ['/v1/images/edits', { model: 'gpt-image-1', prompt: 'a secret hat', image: 'aGk=' }],
    ['/v1/systemone', { model: 'decide-1', state: { secret: true }, questions: [] }],
    ['/api/v1/video/queue', { model: 'video-model', prompt: 'a secret dog', duration: '5s' }],
    ['/api/v1/video/retrieve', { model: 'video-model', queue_id: 'job-1' }],
  ]
  for (const [path, body] of calls) {
    const res = await send(proxy, at(path, body))
    assert.equal(res.statusCode, 200, `${path}: ${res.body}`)
  }
  await telemetry.close()
  const finished = events.filter((event) => event.event === 'buyer_request_finished').map((event) => event.properties)
  assert.deepEqual(finished.map((props) => props['protocol']), ['openai-images', 'openai-images', 'typesafe-systemone', 'video', 'video'])
  assert.deepEqual(finished.map((props) => props['video_action'] ?? null), [null, null, null, 'create', 'retrieve'])
  assert.deepEqual(finished.map((props) => props['outcome']), ['success', 'success', 'success', 'success', 'success'])
  for (const props of finished.slice(0, 3)) assert.equal(props['seller_id'], SECRET_PEER)
  for (const props of finished) {
    // Not a chat request: never translated, and its answer is no reply with text or tool calls.
    for (const key of ['translation', 'seller_protocol', 'tool_calls_bucket', 'text_only_reply']) assert.equal(key in props, false, `${String(props['protocol'])}: ${key}`)
  }
  assert.equal(JSON.stringify(events).includes('secret'), false, 'no prompt or state leaves the process')
  assert.equal(forwarded.some((names) => names.includes('telemetry')), false, 'nothing added for the seller')
})

test('buyer_deposit_credited: one per deposit, as a bucket, the tx-hash backfill skipped', async () => {
  const { events, sender } = capture()
  const telemetry = new BuyerTelemetry({ configPath: null, getDistinctId: () => WALLET, env: CONFIGURED, sender, forceEnabled: true })
  telemetry.depositCredited(WALLET, { amountBaseUnits: '4900000' })
  telemetry.depositCredited(WALLET, { amountBaseUnits: '4900000', txHash: '0xabc' })
  telemetry.depositCredited(WALLET, { amountBaseUnits: '25000000', txHash: '0xdef' })
  telemetry.depositCredited(WALLET, { amountBaseUnits: 'not-a-number' })
  await telemetry.close()
  assert.deepEqual(events.map((event) => event.properties['amount_bucket']), ['1_10', 'over_10'])
  assert.equal(JSON.stringify(events).includes('0xabc'), false)
  assert.equal(JSON.stringify(events).includes('4900000'), false)
})

test('gateway funnel: audit actions map to steps; everything else is ignored', () => {
  assert.equal(gatewayStepForAudit('auth.setup_claim'), 'console_claimed')
  assert.equal(gatewayStepForAudit('workspace.create'), 'workspace_created')
  assert.equal(gatewayStepForAudit('key.create'), 'key_created')
  assert.equal(gatewayStepForAudit('invite.create'), 'member_invited')
  assert.equal(gatewayStepForAudit('auth.invite_accept'), 'invite_accepted')
  assert.equal(gatewayStepForAudit('auth.sign_in'), 'signed_in')
  for (const action of ['auth.sign_in_failed', 'key.revoke', 'workspace.update', 'settings.telemetry.update', '']) {
    assert.equal(gatewayStepForAudit(action), null)
  }
})

test('gateway_step: sent from the audit log with only the step, under the gateway wallet', async (t) => {
  const dir = await tempDir(t)
  await writeFile(join(dir, 'identity.key'), '11'.repeat(32))
  const store = new GatewayStore(dir)
  t.after(() => store.close())
  const { events, sender } = capture()
  const logs: string[] = []
  const telemetry = new GatewayTelemetry({
    configPath: await optedInConfig(dir), dataDir: dir, env: CONFIGURED, sender, onLog: (message) => { logs.push(message) },
  })
  store.setAuditObserver((record) => telemetry.observeAudit(record))
  await telemetry.start()
  const actor = { kind: 'member' as const, id: 'mem_secret', label: 'Dana Secret' }
  store.recordAudit({ actor, action: 'workspace.create', target: { kind: 'workspace', id: 'ws_secret', label: 'Secret Team' }, details: { name: 'Secret Team' }, ip: '203.0.113.9' })
  store.recordAudit({ actor, action: 'key.revoke', details: {} })
  store.recordAudit({ actor, action: 'auth.sign_in', details: { method: 'passkey' }, ip: '203.0.113.9' })
  await telemetry.stop()

  assert.deepEqual(events.map((event) => event.properties['step']), ['gateway_started', 'workspace_created', 'signed_in'])
  const wallet = events[0]!.distinct_id
  assert.match(wallet, /^0x[0-9a-f]{40}$/)
  for (const event of events) {
    assert.equal(event.event, 'gateway_step')
    assert.equal(event.distinct_id, wallet)
    assert.equal(event.properties['product'], 'gateway')
    assert.equal(event.properties['$geoip_disable'], true)
  }
  const sent = JSON.stringify(events)
  for (const secret of ['Secret', 'mem_secret', 'ws_secret', '203.0.113.9', 'passkey']) assert.equal(sent.includes(secret), false, secret)
  assert.equal(logs.filter((line) => line.includes('antseed telemetry disable')).length, 1)
  assert.equal(store.listAudit().entries.length, 3, 'the audit log itself is unchanged')
})

test('gateway_step: a step taken with a gateway CLI command is sent, but only once a gateway has run with telemetry on', async (t) => {
  const dir = await tempDir(t)
  await writeFile(join(dir, 'identity.key'), '11'.repeat(32))
  const configPath = await optedInConfig(dir)
  const { events, sender } = capture()
  const cliStep = async (action: string): Promise<void> => {
    const store = new GatewayStore(dir)
    const flush = observeCliGatewayAudit(store, { configPath, dataDir: dir, env: CONFIGURED, sender })
    store.recordAudit({ actor: { kind: 'cli', id: null }, action, target: { kind: 'key', id: 'key_secret', label: 'Secret' } })
    store.close()
    await flush?.()
  }

  // No gateway has started here yet: a command sends nothing.
  await cliStep('key.create')
  assert.deepEqual(events, [])

  const gateway = new GatewayTelemetry({ configPath, dataDir: dir, env: CONFIGURED, sender })
  await gateway.start()
  await gateway.stop()
  events.length = 0

  await cliStep('key.create')
  await cliStep('key.revoke')
  const sent: PostHogEvent[] = [...events]
  assert.deepEqual(sent.map((event) => [event.event, event.properties['step'], event.properties['product']]), [['gateway_step', 'key_created', 'gateway']])
  assert.match(sent[0]!.distinct_id, /^0x[0-9a-f]{40}$/)
  assert.equal(JSON.stringify(sent).includes('Secret'), false)

  // After an opt-out a command sends nothing.
  events.length = 0
  await writeConfiguredTelemetry(configPath, false)
  await cliStep('workspace.create')
  assert.deepEqual(events, [])
})

test('gateway_step: consent is read live, and a failing observer never breaks the audit write', async (t) => {
  const dir = await tempDir(t)
  await writeFile(join(dir, 'identity.key'), '11'.repeat(32))
  const configPath = await optedInConfig(dir)
  const store = new GatewayStore(dir)
  t.after(() => store.close())
  const { events, sender } = capture()
  const telemetry = new GatewayTelemetry({ configPath, dataDir: dir, env: CONFIGURED, sender })
  await telemetry.start()
  await writeConfiguredTelemetry(configPath, false)
  telemetry.observeAudit({ action: 'key.create' })
  await telemetry.stop()
  // The queue re-checks consent before it sends: after an opt-out nothing leaves, queued steps included.
  assert.deepEqual(events, [])

  store.setAuditObserver(() => { throw new Error('boom') })
  const record = store.recordAudit({ actor: { kind: 'cli', id: null }, action: 'key.create' })
  assert.equal(record.action, 'key.create')
  assert.equal(store.listAudit().entries.length, 1)
})

test('buyer_seller_attempt: each way a dispatch finished is recorded as it was', () => {
  const SELLER = '3'.repeat(40)
  const cases: Array<{ result: CompletedPeerDispatch; status: number; firstByte?: boolean; outcome: string; failureReason: string; emptyAnswer: boolean; unfinished?: boolean; answered: boolean }> = [
    { result: { done: true, outcome: 'completed' }, status: 200, outcome: 'success', failureReason: 'none', emptyAnswer: false, answered: true },
    { result: { done: true, outcome: 'empty' }, status: 200, outcome: 'success', failureReason: 'none', emptyAnswer: true, answered: false },
    { result: { done: true, outcome: 'incomplete-client-answer', reason: 'empty' }, status: 200, outcome: 'success', failureReason: 'none', emptyAnswer: true, answered: false },
    { result: { done: true, outcome: 'incomplete-client-answer', reason: 'unfinished' }, status: 200, outcome: 'success', failureReason: 'none', emptyAnswer: false, unfinished: true, answered: false },
    { result: { done: true, outcome: 'seller-interrupted', reason: 'stream-error' }, status: 200, firstByte: true, outcome: 'failed', failureReason: 'seller_dropped_mid_answer', emptyAnswer: false, answered: false },
    { result: { done: true, outcome: 'seller-interrupted', reason: 'missing-end-signal' }, status: 200, outcome: 'failed', failureReason: 'seller_dropped_before_output', emptyAnswer: false, unfinished: true, answered: false },
    { result: { done: true, outcome: 'buyer-interrupted' }, status: 200, outcome: 'failed', failureReason: 'local_error', emptyAnswer: false, answered: false },
    { result: { done: true, outcome: 'cancelled' }, status: 499, outcome: 'cancelled', failureReason: 'none', emptyAnswer: false, answered: false },
  ]
  for (const { result, status, firstByte, outcome, failureReason, emptyAnswer, unfinished = false, answered } of cases) {
    const label = JSON.stringify(result)
    const trace = new RequestTrace(0, true)
    trace.model = 'gpt-5'
    trace.noteAttempt(SELLER, 0)
    if (firstByte) trace.noteFirstByte(5)
    trace.noteAttemptResult(result, status, 10)
    const record = trace.attemptRecords()[0]!.result!
    assert.equal(record.outcome, outcome, label)
    assert.equal(record.failureReason, failureReason, label)
    assert.equal(record.emptyAnswer, emptyAnswer, label)
    assert.equal(record.unfinished === true, unfinished, label)
    assert.equal(trace.answeringSeller('success'), answered ? SELLER : null, label)
    trace.finish(status, false, 20)
    const [attempt] = attemptEventProperties(trace)
    assert.equal(attempt!['outcome'], outcome, label)
    assert.equal(attempt!['failure_reason'], failureReason, label)
    assert.equal(attempt!['empty_answer'], emptyAnswer, label)
    assert.deepEqual(sanitizeEventProperties(CLI_EVENT_CATALOG, 'buyer_seller_attempt', attempt!), attempt, label)
  }

  // A video download marks its interruption on the trace and returns a completed dispatch.
  const video = new RequestTrace(0, true)
  video.noteAttempt(SELLER, 0)
  video.noteFirstByte(5)
  video.interrupted = 'seller'
  video.noteAttemptResult({ done: true, outcome: 'completed' }, 200, 10)
  assert.equal(video.attemptRecords()[0]!.result!.failureReason, 'seller_dropped_mid_answer')
})
