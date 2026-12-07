import assert from 'node:assert/strict'
import test from 'node:test'
import { WarmTurnMemory, type ClaimableReply } from './warm-turn-memory.js'

/** A reply that stays open, or closes when told to. */
function openReply(): ClaimableReply & { close(): void } {
  const listeners: Array<() => void> = []
  return {
    closed: false,
    once: (_event, listener) => listeners.push(listener),
    close() {
      ;(this as { closed: boolean }).closed = true
      for (const listener of listeners.splice(0)) listener()
    },
  }
}

const seller = 'a'.repeat(40)
const record = (memory: WarmTurnMemory, conversationId: string, identity?: string, peerId = seller): void =>
  memory.claimTurn(identity, conversationId, openReply()).recordAnswer(peerId)

test('the last-answer memory keeps at most 10,000 chats and skips very long keys', () => {
  const memory = new WarmTurnMemory(() => 0)
  for (let i = 0; i <= 10_000; i += 1) record(memory, `vpr:chat-${i}`)
  assert.equal(memory.size, 10_000)
  assert.equal(memory.lookup(undefined, 'vpr:chat-0'), null)
  assert.equal(memory.lookup(undefined, 'vpr:chat-10000'), seller)
  record(memory, `vpr:${'x'.repeat(1_025)}`)
  assert.equal(memory.lookup(undefined, `vpr:${'x'.repeat(1_025)}`), null)
})

test('the last-answer memory forgets an answer five minutes old and prunes it on the next write', () => {
  let now = 0
  const memory = new WarmTurnMemory(() => now)
  record(memory, 'vpr:old')
  now += 5 * 60_000
  assert.equal(memory.lookup(undefined, 'vpr:old'), null)
  record(memory, 'vpr:new')
  assert.equal(memory.size, 1)
})

test('forgetting a chat for one identity keeps other identities and the turn that changed it', () => {
  const memory = new WarmTurnMemory(() => 0)
  record(memory, 'vpr:chat', 'team-a')
  record(memory, 'vpr:chat', 'team-b')
  const olderB = memory.claimTurn('team-b', 'vpr:chat', openReply())
  const olderA = memory.claimTurn('team-a', 'vpr:chat', openReply())
  const pinning = memory.claimTurn('team-b', 'vpr:chat', openReply())
  memory.forgetForIdentity('team-b', 'vpr:chat', pinning)
  assert.equal(memory.lookup('team-a', 'vpr:chat'), seller)
  assert.equal(memory.lookup('team-b', 'vpr:chat'), null)
  olderB.recordAnswer('b'.repeat(40))
  assert.equal(memory.lookup('team-b', 'vpr:chat'), null)
  pinning.recordAnswer('c'.repeat(40))
  assert.equal(memory.lookup('team-b', 'vpr:chat'), 'c'.repeat(40))
  olderA.recordAnswer('d'.repeat(40))
  assert.equal(memory.lookup('team-a', 'vpr:chat'), 'd'.repeat(40))
})

test('forgetting a chat revokes every open claim on it, and a closed reply gets a claim that writes nothing', () => {
  const memory = new WarmTurnMemory(() => 0)
  const reply = openReply()
  const open = memory.claimTurn('team-a', 'vpr:chat', reply)
  memory.forgetConversation('vpr:chat')
  open.recordAnswer(seller)
  assert.equal(memory.lookup('team-a', 'vpr:chat'), null)
  reply.close()
  memory.claimTurn('team-a', 'vpr:chat', reply).recordAnswer(seller)
  assert.equal(memory.lookup('team-a', 'vpr:chat'), null)
})
