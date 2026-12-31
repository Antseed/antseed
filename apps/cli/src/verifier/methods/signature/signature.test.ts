import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withSignatureDiagnostic } from '../../audit-artifacts.js'
import { inactiveChecks } from '../../audit-checks.js'
import { labAccessFrom, metadataToken } from './lab-access.js'
import { classifySignature, judgeSignature, labSignature, readLabAnswer, replayRequest, replayToLab, replaySignature, signatureRequest, signatureLabOf, type LabAnswer } from './signature.js'

const bytes = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))
const answer = (verdict: LabAnswer['verdict']): LabAnswer => ({ status: null, verdict, detail: null })

test('reads a Claude signature from each shape and drops a relay tag and our own tag', () => {
  assert.equal(labSignature('anthropic', bytes({ content: [{ type: 'thinking', thinking: '', signature: 'AbC=' }] })), 'AbC=')
  assert.equal(labSignature('anthropic', bytes('data: {"delta":{"type":"signature_delta","signature":"Ab"}}\ndata: {"delta":{"type":"signature_delta","signature":"C="}}\n')), 'AbC=')
  assert.equal(labSignature('anthropic', bytes({ choices: [{ message: { reasoning_details: [{ type: 'reasoning.text', signature: 'AbC.eyJ4IjoxfQ==' }] } }] })), 'AbC')
  assert.equal(labSignature('anthropic', bytes({ content: [{ type: 'thinking', signature: 'antseed.reasoning.v1:m#1' }] })), null)
  assert.equal(labSignature('anthropic', bytes({ content: [{ type: 'text', text: 'hi' }] })), null)
  assert.equal(labSignature('openai', bytes({ output: [{ type: 'reasoning', encrypted_content: 'gAAAAx' }] })), 'gAAAAx')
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
  assert.equal(labAccessFrom({ upstreams: { a: { ...upstreams.a, baseUrl: 'https://relay.example.com' } } }, 'anthropic', {}), null)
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
