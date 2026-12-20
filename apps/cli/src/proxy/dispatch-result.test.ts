import assert from 'node:assert/strict'
import test from 'node:test'
import { completedBufferedDispatch, completedStreamDispatch } from './dispatch-result.js'

test('a stream dispatch is judged on the seller first, then on what the client got', () => {
  // The seller's verdict comes first, whatever either side's stream amounted to.
  assert.deepEqual(completedStreamDispatch('error', { seller: 'answered', client: 'answered' }), { done: true, outcome: 'seller-interrupted', reason: 'stream-error' })
  assert.deepEqual(completedStreamDispatch('unfinished', { seller: 'unfinished', client: 'answered' }), { done: true, outcome: 'seller-interrupted', reason: 'missing-end-signal' })
  assert.deepEqual(completedStreamDispatch('empty', { seller: 'empty', client: 'empty' }), { done: true, outcome: 'empty' })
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

test('a buffered dispatch follows accepted job, stream error, cancelled, empty answer, and incomplete client precedence', () => {
  assert.deepEqual(completedBufferedDispatch({ acceptedJob: true, streamError: true, cancelled: true, recognizedEmptyAnswer: true, incompleteClientEmpty: true }), { done: true, outcome: 'accepted-job' })
  assert.deepEqual(completedBufferedDispatch({ acceptedJob: false, streamError: true, cancelled: true, recognizedEmptyAnswer: true, incompleteClientEmpty: true }), { done: true, outcome: 'seller-interrupted', reason: 'stream-error' })
  assert.deepEqual(completedBufferedDispatch({ acceptedJob: false, streamError: false, cancelled: true, recognizedEmptyAnswer: true, incompleteClientEmpty: true }), { done: true, outcome: 'cancelled' })
  assert.deepEqual(completedBufferedDispatch({ acceptedJob: false, streamError: false, cancelled: false, recognizedEmptyAnswer: true, incompleteClientEmpty: true }), { done: true, outcome: 'empty' })
  assert.deepEqual(completedBufferedDispatch({ acceptedJob: false, streamError: false, cancelled: false, recognizedEmptyAnswer: false, incompleteClientEmpty: true }), { done: true, outcome: 'incomplete-client-answer', reason: 'empty' })
  assert.deepEqual(completedBufferedDispatch({ acceptedJob: false, streamError: false, cancelled: false, recognizedEmptyAnswer: false, incompleteClientEmpty: false }), { done: true, outcome: 'completed' })
})
