import assert from 'node:assert/strict'
import test from 'node:test'
import { completedStreamDispatch } from './dispatch-result.js'

test('a stream dispatch is judged on the seller first, then on what the client got', () => {
  // The seller's verdict comes first, whatever either side's stream amounted to.
  assert.deepEqual(completedStreamDispatch('error', 'answered', 'answered'), { done: true, outcome: 'seller-interrupted', reason: 'stream-error' })
  assert.deepEqual(completedStreamDispatch('unfinished', 'unfinished', 'answered'), { done: true, outcome: 'seller-interrupted', reason: 'missing-end-signal' })
  assert.deepEqual(completedStreamDispatch('empty', 'empty', 'empty'), { done: true, outcome: 'empty' })
  // Not checked further: not a completion, or not a stream that started well.
  assert.deepEqual(completedStreamDispatch('other', null, null), { done: true, outcome: 'completed' })
  // What the client got: nothing, or no end signal.
  assert.deepEqual(completedStreamDispatch('other', 'answered', 'empty'), { done: true, outcome: 'incomplete-client-answer', reason: 'empty' })
  assert.deepEqual(completedStreamDispatch('other', 'answered', 'no_events'), { done: true, outcome: 'incomplete-client-answer', reason: 'empty' })
  assert.deepEqual(completedStreamDispatch('other', 'answered', 'unfinished'), { done: true, outcome: 'incomplete-client-answer', reason: 'unfinished' })
  // A seller stream left unfinished by a client that went away: an adapter ended the client's, so the seller's counts too.
  assert.deepEqual(completedStreamDispatch('other', 'unfinished', 'answered'), { done: true, outcome: 'incomplete-client-answer', reason: 'unfinished' })
  assert.deepEqual(completedStreamDispatch('other', 'answered', 'answered'), { done: true, outcome: 'completed' })
})
