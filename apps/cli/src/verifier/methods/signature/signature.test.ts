import assert from 'node:assert/strict'
import { test } from 'node:test'
import { labAccessFrom } from './lab-access.js'
import { classifySignature, judgeSignature, labSignature, readLabAnswer, signatureLabOf, type LabAnswer } from './signature.js'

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
  assert.equal(labAccessFrom(upstreams, 'anthropic', { KEY: 'from-env' })?.apiKey, 'from-env')
  assert.equal(labAccessFrom(upstreams, 'anthropic', {})?.apiKey, 'inline')
  assert.equal(labAccessFrom({ a: { ...upstreams.a, baseUrl: 'https://relay.example.com' } }, 'anthropic', {}), null)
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
  assert.equal(signatureLabOf('google/gemini-4-neon'), null)
})
