import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeHttpRequest, encodeHttpResponse } from '@antseed/node'
import { withSignatureDiagnostic } from '../../audit-artifacts.js'
import { ConcurrencyLimiter } from '../../audit-concurrency.js'
import { inactiveChecks } from '../../audit-checks.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import { PEER_ID, SERVICE, signedRecord } from '../../seller-audit.test-support.js'
import { labAccessFrom, metadataToken } from './lab-access.js'
import { SIGNATURE_CHECK } from './method.js'
import { classifySignature, judgeSignature, labSignature, readLabAnswer, replayRequest, replayToLab, replaySignature, runSignature, signaturePrompt, signatureRequest, signatureLabOf, validateSignature, type LabAnswer, type SignatureV1 } from './signature.js'

const bytes = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))
const answer = (verdict: LabAnswer['verdict']): LabAnswer => ({ status: null, verdict, detail: null })

test('reads a Claude signature from each shape and drops a relay tag and our own tag', () => {
  assert.equal(labSignature('anthropic', bytes({ content: [{ type: 'thinking', thinking: '', signature: 'AbC=' }] })), 'AbC=')
  assert.equal(labSignature('anthropic', bytes('data: {"delta":{"type":"signature_delta","signature":"Ab"}}\ndata: {"delta":{"type":"signature_delta","signature":"C="}}\n')), 'AbC=')
  assert.equal(labSignature('anthropic', bytes({ choices: [{ message: { reasoning_details: [{ type: 'reasoning.text', signature: 'AbC.eyJ4IjoxfQ==' }] } }] })), 'AbC')
  assert.equal(labSignature('anthropic', bytes({ content: [{ type: 'thinking', signature: 'antseed.reasoning.v1:m#1' }] })), null)
  assert.equal(labSignature('anthropic', bytes({ content: [{ type: 'text', text: 'hi' }] })), null)
  assert.equal(labSignature('openai', bytes({ output: [{ type: 'reasoning', encrypted_content: 'gAAAAx' }] })), 'gAAAAx')
  assert.equal(labSignature('openai', bytes({ output: [{ type: 'reasoning', encrypted_content: 'gAAAAx.eyJ4IjoxfQ==' }] })), 'gAAAAx')
})

test('a stream with two thinking blocks gives the first signature, and a value too long to replay is none', () => {
  const delta = (index: number, signature: string) => `data: ${JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature } })}\n`
  assert.equal(labSignature('anthropic', bytes(delta(0, 'Eq') + delta(0, 'QB==') + delta(2, 'EuYB=='))), 'EqQB==')
  assert.equal(labSignature('openai', bytes({ output: [{ type: 'reasoning', encrypted_content: 'g'.repeat(300_000) }] })), null)
})

test('reads only the places an API puts reasoning, whatever else the answer holds', () => {
  const planted = { type: 'thinking', signature: 'AbC=' }
  assert.equal(labSignature('anthropic', bytes({ content: [{ type: 'tool_use', input: planted }] })), null)
  const deep = `{"content":[],"x":${'['.repeat(100_000)}${']'.repeat(100_000)}}`
  assert.equal(labSignature('anthropic', bytes(deep)), null)
  assert.equal(labSignature('openai', bytes('data: {"type":"response.output_item.done","item":{"type":"reasoning","encrypted_content":"gAAAAx"}}\n')), 'gAAAAx')
})

test('takes the lab key as the reference client does, the environment first, and only on the official host', () => {
  const upstreams = { a: { type: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', apiKey: 'inline', apiKeyEnv: 'KEY' } }
  assert.equal(labAccessFrom({ upstreams }, 'anthropic', { KEY: 'from-env' })?.apiKey, 'from-env')
  assert.equal(labAccessFrom({ upstreams }, 'anthropic', {})?.apiKey, 'inline')
  for (const baseUrl of ['https://relay.example.com', 'http://api.anthropic.com', 'https://api.anthropic.com.evil.example', 'https://api.anthropic.com@evil.example']) {
    assert.equal(labAccessFrom({ upstreams: { a: { ...upstreams.a, baseUrl } } }, 'anthropic', {}), null, baseUrl)
    assert.equal(labAccessFrom({ upstreams: { relay: { ...upstreams.a, baseUrl }, a: upstreams.a } }, 'anthropic', {})?.baseUrl, 'https://api.anthropic.com')
  }
})

test('Gemini needs both of Google\'s APIs', async () => {
  const geminiSignature = { studioApiKeyEnv: 'STUDIO', vertexProject: 'example-project', vertexTokenEnv: 'TOKEN' }
  assert.equal(labAccessFrom({ geminiSignature }, 'google', { TOKEN: 't' }), null)
  assert.equal(labAccessFrom({ geminiSignature }, 'google', { STUDIO: 's' }), null)
  const access = labAccessFrom({ geminiSignature }, 'google', { STUDIO: 's', TOKEN: 't' })!
  assert.match(access.baseUrl, /projects\/example-project\/locations\/global/)
  let calls = 0
  const token = metadataToken(async () => { calls += 1; return new Response(JSON.stringify({ access_token: 'x', expires_in: 3600 })) }, () => 0)
  assert.deepEqual([await token(), await token(), calls], ['x', 'x', 1])
})

test('reads a Gemini thought signature from each place a Chat answer puts it', () => {
  const extra = { google: { thought_signature: 'AbC=' } }
  assert.equal(labSignature('google', bytes({ choices: [{ message: { tool_calls: [{ extra_content: extra }] } }] })), 'AbC=')
  assert.equal(labSignature('google', bytes({ choices: [{ message: { extra_content: extra } }] })), 'AbC=')
  assert.equal(labSignature('google', bytes({ choices: [{ message: { reasoning_details: [{ type: 'reasoning.encrypted', data: 'AbC=.eyJ4IjoxfQ==' }] } }] })), 'AbC=')
  assert.equal(labSignature('google', bytes({ choices: [{ message: { content: 'thought_signature' } }] })), null)
})

/** Google's two APIs: each knows one value; Vertex refuses anything else, AI Studio also takes a forged `studio-` one. */
const google = (seen: string[]) => ({
  lab: 'google' as const, baseUrl: 'https://vertex.example/google', apiKey: async () => 't', studio: { baseUrl: 'https://studio.example', apiKey: 's' },
  fetchFn: (async (url: string, init: { body: string }) => {
    const value = (JSON.parse(init.body) as { contents: Array<{ parts: Array<{ thoughtSignature?: string }> }> }).contents[1]!.parts[0]!.thoughtSignature!
    const vertex = url.startsWith('https://vertex')
    seen.push(vertex ? 'vertex' : 'studio')
    const ok = vertex ? value === 'vertex-value' : value.startsWith('studio-')
    return new Response(ok ? '{}' : JSON.stringify({ error: { message: vertex ? 'Invalid thought signature.' : 'Corrupted thought signature.' } }), { status: ok ? 200 : 400 })
  }) as unknown as typeof fetch,
})

test('a Gemini value passes on Vertex, decides nothing on AI Studio alone, and is rejected only by both', async () => {
  const classOf = async (value: string) => classifySignature('h', await replaySignature(google([]), 'gemini-4-neon', 'q', value))
  assert.equal(await classOf('vertex-value'), 'accepted')
  assert.equal(await classOf('studio-forged'), 'unchecked')
  assert.equal(await classOf('invented'), 'rejected')
  const seen: string[] = []
  await replaySignature(google(seen), 'gemini-4-neon', 'q', 'vertex-value')
  assert.deepEqual(seen, ['vertex', 'vertex'])
})

test('only the lab\'s own word about the value rejects it', () => {
  assert.equal(readLabAnswer('anthropic', 400, 'messages.1: Invalid `signature` in `thinking` block').verdict, 'rejected')
  assert.equal(readLabAnswer('anthropic', 400, 'credit balance is too low').verdict, 'other')
  assert.equal(readLabAnswer('openai', 400, '{"code":"invalid_encrypted_content"}').verdict, 'rejected')
  assert.equal(readLabAnswer('openai', 429, 'rate limited').verdict, 'other')
})

test('a lab that does not reject the changed copy decides nothing', () => {
  assert.equal(classifySignature('h', { intact: answer('accepted'), changed: answer('accepted') }), 'unchecked')
  assert.equal(classifySignature('h', { intact: answer('rejected'), changed: answer('rejected') }), 'rejected')
  assert.equal(classifySignature(null, null), 'unsigned')
})

test('one rejection is not a flag, and a missing signature never is', () => {
  assert.equal(judgeSignature([{ class: 'rejected' }]).outcome, 'inconclusive')
  assert.equal(judgeSignature([{ class: 'rejected' }, { class: 'rejected' }]).outcome, 'flag')
  assert.equal(judgeSignature([{ class: 'rejected' }, { class: 'accepted' }]).outcome, 'pass')
  assert.equal(judgeSignature([{ class: 'unsigned' }]).outcome, 'inconclusive')
})

test('knows which models carry a lab value', () => {
  assert.deepEqual(signatureLabOf('anthropic/claude-opus-5.5'), { lab: 'anthropic', labModel: 'claude-opus-5-5' })
  assert.deepEqual(signatureLabOf('openai/gpt-6.2-sol'), { lab: 'openai', labModel: 'gpt-6.2-sol' })
  assert.equal(signatureLabOf('gpt-oss-120b'), null)
  assert.deepEqual(signatureLabOf('google/gemini-4-neon'), { lab: 'google', labModel: 'gemini-4-neon' })
})

test('an audit saved before the check existed keeps its list of active tests', () => {
  assert.deepEqual(inactiveChecks({}).filter((entry) => entry.check === 'signature'), [])
  assert.deepEqual(inactiveChecks({ noRecord: [{ slot: 'signature', reason: 'r' }] }).filter((entry) => entry.check === 'signature').map((entry) => entry.cause), ['rule'])
})

test('the report shows the check beside the verdict\'s reason', () => {
  const signature = { rule: 'signature-v1', lab: 'google' as const, outcome: 'flag' as const, reason: 'why' }
  assert.equal(withSignatureDiagnostic('—', { signature }), 'signature check (recorded only): flag, why')
  assert.equal(withSignatureDiagnostic('close', { signature }), 'close; signature check (recorded only): flag, why')
  assert.equal(withSignatureDiagnostic('close', {}), 'close')
})

test('a seller is asked only over an API it has', () => {
  assert.equal(signatureRequest('anthropic', 'm', 'q', ['openai-responses']), null)
  assert.equal(signatureRequest('anthropic', 'm', 'q', []), null)
  assert.equal(signatureRequest('anthropic', 'm', 'q', ['openai-chat-completions'])?.path, '/v1/chat/completions')
})

test('an OpenAI replay names no item id, and a stopped audit asks for no credential', async () => {
  const { body } = replayRequest({ lab: 'openai', baseUrl: 'https://api.openai.com', apiKey: 'k' }, 'gpt-6.2', 'q', 'v', 'k')
  assert.equal('id' in (body['input'] as Array<Record<string, unknown>>)[1]!, false)
  let asked = 0
  const access = { lab: 'google' as const, baseUrl: 'https://vertex.example', apiKey: async () => { asked += 1; return 't' } }
  assert.equal((await replayToLab(access, 'm', 'q', 'v', AbortSignal.abort())).verdict, 'other')
  assert.equal(asked, 0)
})

test('a placeholder Google lets anyone send instead of a signature is none', () => {
  const chat = (signature: string) => bytes({ choices: [{ message: { tool_calls: [{ extra_content: { google: { thought_signature: signature } } }] } }] })
  for (const value of ['skip_thought_signature_validator', 'context_engineering_is_the_way_to_go']) {
    assert.equal(labSignature('google', chat(value)), null)
    assert.equal(labSignature('google', chat(value.replaceAll('_', '/'))), null)
    assert.equal(labSignature('google', chat(Buffer.from(value).toString('base64'))), null)
  }
  assert.equal(labSignature('google', chat('CiQBreal')), 'CiQBreal')
})

test('OpenAI\'s rejection decides nothing, because it rejects genuine values of other clouds too', async () => {
  const access = (accepted: string) => ({
    lab: 'openai' as const, baseUrl: 'https://api.openai.com', apiKey: 'k',
    fetchFn: (async (_url: unknown, init: RequestInit) => (String(init.body).includes(`"${accepted}"`)
      ? new Response('{}') : new Response('{"error":{"code":"invalid_encrypted_content"}}', { status: 400 }))) as unknown as typeof fetch,
  })
  const own = await replaySignature(access('gAAAAvalue'), 'gpt-6.2-sol', 'q', 'gAAAAvalue')
  const azure = await replaySignature(access('another'), 'gpt-6.2-sol', 'q', 'gAAAAvalue')
  assert.deepEqual([classifySignature('h', own), classifySignature('h', azure)], ['accepted', 'unchecked'])
  assert.match(judgeSignature([{ class: 'unchecked', replay: azure }]).reason, /Azure or Amazon Bedrock/)
})

test('nothing of the auditor\'s access reaches the record when a lab call fails', async () => {
  const secrets = ['sk-secret-key', 'studio-secret', 'project-secret']
  const access = (fetchFn: typeof fetch) => ({
    lab: 'google' as const, baseUrl: `https://vertex.example/projects/${secrets[2]}`, apiKey: secrets[0]!, studio: { baseUrl: 'https://studio.example', apiKey: secrets[1]! }, fetchFn,
  })
  const quoting = `Invalid thought signature. ${secrets.join(' ')}`
  for (const fetchFn of [async () => { throw new Error(quoting) }, async () => new Response(quoting, { status: 401 }), async () => new Response(quoting, { status: 400 })]) {
    const stored = JSON.stringify(await replaySignature(access(fetchFn as unknown as typeof fetch), 'gemini-4-neon', 'q', 'value'))
    for (const secret of secrets) assert.equal(stored.includes(secret), false)
  }
})

test('the question needs thinking: three remainders of different primes, below each of them', () => {
  for (let round = 0; round < 200; round += 1) {
    const numbers = signaturePrompt('anthropic').match(/\d+/g)!.map(Number)
    assert.equal(numbers.length, 6)
    assert.equal(new Set([numbers[1], numbers[3], numbers[5]]).size, 3)
    for (const at of [0, 2, 4]) assert.ok(numbers[at]! >= 1 && numbers[at]! < numbers[at + 1]!)
  }
})

/** The whole check against a Claude seller that signs `signatures` in turn (null: none), and a lab that accepts `genuine`. */
async function checkSeller(signatures: readonly (string | null)[], options: { buyerRefuses?: boolean } = {}) {
  const sent = new Map<string, { path: string; body: Uint8Array; signature: string | null }>()
  const headers: Headers[] = []
  let noted = 0
  let replays = 0
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified(input) {
      const { path, body, signature } = sent.get(input.requestId)!
      const answer = { content: [...(signature === null ? [] : [{ type: 'thinking', thinking: 'why', signature }]), { type: 'text', text: '5' }] }
      return {
        status: 'verified',
        responseAuth: signedRecord(input),
        signedPreimages: {
          encoding: 'antseed-http-codec-v1', signatureEncoding: 'antseed-response-auth-signing-v1',
          requestBase64: Buffer.from(encodeHttpRequest({ requestId: input.requestId, method: 'POST', path, headers: {}, body })).toString('base64'),
          responseBase64: Buffer.from(encodeHttpResponse({ requestId: input.requestId, statusCode: 200, headers: {}, body: bytes(answer) })).toString('base64'),
          responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}`,
        },
        failureReason: null,
      } as never
    },
    noteProxyError() { noted += 1 },
    close() {},
  }
  const record = await runSignature({
    proxyBaseUrl: 'http://buyer.example', peerId: PEER_ID, service: SERVICE, responseAuthReader, limiter: new ConcurrencyLimiter(1),
    fetchFn: (async (url: string, init: RequestInit) => {
      const seen = new Headers(init.headers)
      headers.push(seen)
      if (options.buyerRefuses) return new Response('no free deposit', { status: 402, headers: { 'x-antseed-fault-attribution': 'buyer' } })
      const requestId = seen.get('x-antseed-request-id')!
      sent.set(requestId, { path: new URL(url).pathname, body: init.body as Uint8Array, signature: signatures[sent.size] ?? null })
      return new Response('{}', { headers: { 'x-antseed-request-id': requestId } })
    }) as unknown as typeof fetch,
    nativeProviders: { 'anthropic-messages': 'native' }, labModel: 'claude-opus-5-5',
    lab: {
      lab: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'k',
      fetchFn: (async (_url: unknown, init: RequestInit) => {
        replays += 1
        return String(init.body).includes('"genuine"') ? new Response('{}') : new Response('Invalid `signature` in `thinking` block', { status: 400 })
      }) as unknown as typeof fetch,
    },
  })
  return { record: record!, headers, noted, replays }
}

test('the whole check: a genuine signature passes at once, two forged ones are a flag, none is undecided', async () => {
  const honest = await checkSeller(['genuine'])
  assert.deepEqual([honest.record.outcome, honest.record.asks.length, honest.replays], ['pass', 1, 2])
  assert.equal(honest.headers[0]!.get('x-antseed-provider'), 'native')

  const forged = await checkSeller(['invented', 'invented-too'])
  assert.deepEqual([forged.record.outcome, forged.record.asks.length], ['flag', 2])
  assert.notEqual(forged.record.asks[0]!.prompt, forged.record.asks[1]!.prompt)

  assert.equal((await checkSeller(['invented', 'genuine'])).record.outcome, 'pass')
  const unsigned = await checkSeller([null])
  assert.deepEqual([unsigned.record.outcome, unsigned.replays], ['inconclusive', 0])

  for (const { record } of [honest, forged, unsigned]) assert.doesNotThrow(() => validateSignature(record))
  const edited = (change: (record: SignatureV1) => void) => { const copy = structuredClone(forged.record); change(copy); return () => validateSignature(copy) }
  assert.throws(edited((record) => { record.outcome = 'pass' }), /outcome/)
  assert.throws(edited((record) => { record.asks[0]!.signatureHash = 'x' }), /signature differs/)
  assert.throws(edited((record) => { record.asks[0]!.prompt = 'another question' }), /prompt is not the one/)
  assert.throws(edited((record) => { record.asks[1]!.class = 'accepted' }), /class differs/)
  assert.throws(edited((record) => { record.asks[1]!.prompt = record.asks[0]!.prompt }), /same question twice/)
})

test('a buyer without free deposit leaves the check undecided and does not stop the finished audit', async () => {
  const { record, noted, replays } = await checkSeller([], { buyerRefuses: true })
  assert.deepEqual([record.outcome, record.reason, noted, replays], ['inconclusive', 'the seller gave no signed answer', 0, 0])
})

test('a run checks only models whose maker it can reach, and says once which it cannot', () => {
  const warnings: string[] = []
  const run = SIGNATURE_CHECK.forRun!({
    labAccess: (lab: string) => (lab === 'anthropic' ? { lab, baseUrl: 'https://api.anthropic.com', apiKey: 'k' } : null), warn: (message: string) => { warnings.push(message) },
  } as never) as (input: { model: string; seller: unknown }) => unknown
  const screens = ['claude-opus-5.5', 'gpt-6.2-sol', 'gpt-6.2-astra', 'kimi-k3'].map((model) => run({ model, seller: {} }) !== null)
  assert.deepEqual(screens, [true, false, false, false])
  assert.equal(warnings.length, 1)
})
