import assert from 'node:assert/strict'
import test from 'node:test'
import { completedStreamDispatch, dispatchInterruption } from './dispatch-result.js'

test('a stream dispatch is judged on the seller first, then on what the client got', () => {
  // The seller's verdict comes first, whatever either side's stream amounted to.
  assert.deepEqual(completedStreamDispatch('error', { seller: 'answered', client: 'answered' }), { done: true, outcome: 'seller-interrupted', reason: 'stream-error' })
  assert.deepEqual(completedStreamDispatch('unfinished', { seller: 'unfinished', client: 'answered' }), { done: true, outcome: 'seller-interrupted', reason: 'missing-end-signal' })
  assert.deepEqual(completedStreamDispatch('empty', { seller: 'empty', client: 'empty' }), { done: true, outcome: 'empty' })
  assert.deepEqual(completedStreamDispatch('other', { seller: 'no_events', client: 'no_events', openingOnly: true }), { done: true, outcome: 'seller-interrupted', reason: 'missing-end-signal' })
  // Not checked further: not a completion, or not a stream that started well.
  assert.deepEqual(completedStreamDispatch('other', null), { done: true, outcome: 'completed' })
  // What the client got: nothing, or no end signal.
  assert.deepEqual(completedStreamDispatch('other', { seller: 'answered', client: 'empty' }), { done: true, outcome: 'incomplete-client-answer', reason: 'empty' })
  assert.deepEqual(completedStreamDispatch('other', { seller: 'answered', client: 'no_events' }), { done: true, outcome: 'incomplete-client-answer', reason: 'empty' })
  assert.deepEqual(completedStreamDispatch('other', { seller: 'answered', client: 'unfinished' }), { done: true, outcome: 'incomplete-client-answer', reason: 'unfinished' })
  // A seller stream left unfinished by a client that went away: an adapter ended the client's, so the seller's counts too.
  assert.deepEqual(completedStreamDispatch('other', { seller: 'unfinished', client: 'answered' }), { done: true, outcome: 'incomplete-client-answer', reason: 'unfinished' })
  assert.deepEqual(completedStreamDispatch('other', { seller: 'answered', client: 'answered' }), { done: true, outcome: 'completed' })
})

test('an interrupted stream is the seller\'s, unless it ended on a request-caused upstream error', () => {
  const interrupted = { done: true, outcome: 'seller-interrupted', reason: 'stream-error' } as const
  assert.equal(dispatchInterruption(interrupted), 'seller')
  assert.equal(dispatchInterruption({ ...interrupted, streamFailurePolicy: { retry: 'pool', attribution: 'seller', rateLimited: false } }), 'seller')
  assert.equal(dispatchInterruption({ ...interrupted, streamFailurePolicy: { retry: 'forward', attribution: 'seller', rateLimited: true } }), 'seller')
  // An error of unknown cause may still be the seller's.
  assert.equal(dispatchInterruption({ ...interrupted, streamFailurePolicy: { retry: 'compare', attribution: 'compare', rateLimited: false } }), 'seller')
  // A request-caused error is no seller's fault: never labelled as the seller's interruption.
  assert.equal(dispatchInterruption({ ...interrupted, streamFailurePolicy: { retry: 'compare', attribution: 'neutral', rateLimited: false } }), 'request')
  assert.equal(dispatchInterruption({ ...interrupted, streamFailurePolicy: { retry: 'forward', attribution: 'neutral', rateLimited: false } }), 'request')
  assert.equal(dispatchInterruption({ done: true, outcome: 'buyer-interrupted' }), 'buyer')
  assert.equal(dispatchInterruption({ done: true, outcome: 'cancelled' }), 'cancelled')
  assert.equal(dispatchInterruption({ done: true, outcome: 'completed' }), null)
})
