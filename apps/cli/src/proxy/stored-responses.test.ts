import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ReplyReader } from './derived-affinity.js'
import { sessionDigest, StoredResponses, type ResponseHolder } from './stored-responses.js'

const holder: ResponseHolder = { buyerIdentity: 'team-wallet', keyScope: 'scope-of-key-1' }

function replyOf(id: string): ReplyReader {
  const reply = new ReplyReader()
  reply.readJson({ id, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The answer text.' }] }] })
  return reply
}

function tempFile(t: TestContext): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-stored-responses-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, path: join(dir, 'stored-responses.db') }
}

test('stored responses outlive the buyer, within the same limits, for the same holder only', (t) => {
  const { path } = tempFile(t)
  const session = sessionDigest('chat-1')
  const before = new StoredResponses(path)
  for (let n = 0; n < 10; n += 1) before.record(holder, session, replyOf('resp_shared'), { peerId: `seller-${n}`, provider: 'openai', serviceId: 'example-model' })
  before.close()

  const after = new StoredResponses(path)
  t.after(() => after.close())
  const owners = after.ownersOf(holder, 'resp_shared')
  assert.deepEqual(owners.map(({ peerId }) => peerId), Array.from({ length: 8 }, (_, n) => `seller-${n + 2}`))
  assert.deepEqual(owners[0], { peerId: 'seller-2', provider: 'openai', serviceId: null, session })
  for (const other of [{ ...holder, keyScope: 'scope-of-key-2' }, { ...holder, keyScope: null }, { ...holder, buyerIdentity: null }]) {
    assert.deepEqual(after.ownersOf(other, 'resp_shared'), [])
  }
  // The limit counts what was there before the restart; the oldest go first.
  after.record(holder, null, replyOf('resp_first'), { peerId: 'seller', provider: 'openai', serviceId: null })
  after.record(holder, null, replyOf('resp_shared'), { peerId: 'seller', provider: 'openai', serviceId: null })
  for (let n = 0; n < 9_999; n += 1) after.record(holder, null, replyOf(`resp_${n}`), { peerId: 'seller', provider: 'openai', serviceId: null })
  assert.deepEqual(['resp_first', 'resp_shared', 'resp_0', 'resp_9998'].map((id) => after.ownersOf(holder, id).length > 0), [false, true, true, true])
})

test('the file says nothing of a prompt, an answer, a response id, a key, a wallet or a session', (t) => {
  const { dir, path } = tempFile(t)
  const responses = new StoredResponses(path)
  t.after(() => responses.close())
  responses.record(holder, sessionDigest('jane@example.com'), replyOf('resp_secret'), { peerId: 'seller', provider: 'openai', serviceId: 'example-model' })
  const written = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'latin1')).join('')
  assert.equal(written.includes('seller'), true)
  for (const secret of ['resp_secret', 'jane@', 'team-wallet', 'scope-of-key-1', 'The answer']) assert.equal(written.includes(secret), false, secret)
})

test('a file that can\'t be used costs what it held, not the replies', (t) => {
  const { path } = tempFile(t)
  writeFileSync(path, 'this is no database, and is long enough to be read as a broken one'.repeat(20))
  const logs: string[] = []
  const responses = new StoredResponses(path, (message) => logs.push(message))
  assert.match(logs[0] ?? '', /will not survive a restart/)
  const route = { peerId: 'seller', provider: 'openai', serviceId: null }
  responses.record(holder, null, replyOf('resp_1'), route)
  assert.equal(responses.ownersOf(holder, 'resp_1').length, 1)
  // A reply that ends after the buyer stopped.
  responses.close()
  responses.record(holder, null, replyOf('resp_2'), route)
  assert.deepEqual(responses.ownersOf(holder, 'resp_1'), [])
})
