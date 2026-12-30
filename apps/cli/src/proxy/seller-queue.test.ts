import assert from 'node:assert/strict'
import test from 'node:test'
import { SellerQueue } from './seller-queue.js'

test('untried sellers come in ranked order, and a waiting one only when they do not go first', () => {
  const queue = new SellerQueue(['a', 'b', 'c'], () => true)
  const first = queue.take(true, () => {})!
  assert.deepEqual(first, { selected: 'a', index: 0, tries: 0, notBefore: 0 })
  queue.retryLater(first, 1, 100)
  assert.equal(queue.take(true, () => {})?.selected, 'b')
  assert.deepEqual(queue.take(false, () => {}), { selected: 'a', index: 0, tries: 1, notBefore: 100 })
  assert.equal(queue.take(false, () => {})?.selected, 'c', 'with no retry left the next untried seller is taken')
  assert.equal(queue.take(false, () => {}), undefined)
})

test('the retry due first is taken first, and the better rank among equals', () => {
  const queue = new SellerQueue(['a', 'b', 'c'], () => true)
  const [a, b, c] = [queue.take(true, () => {})!, queue.take(true, () => {})!, queue.take(true, () => {})!]
  queue.retryLater(c, 1, 50)
  queue.retryLater(b, 1, 50)
  queue.retryLater(a, 1, 200)
  assert.deepEqual([0, 1, 2].map(() => queue.take(false, () => {})?.selected), ['b', 'c', 'a'])
})

test('a last resort is taken after every other retry, and after untried sellers when they go first', () => {
  const queue = new SellerQueue(['a', 'b', 'c'], () => true)
  assert.equal(queue.hasRetry(), false)
  queue.retryLast(queue.take(true, () => {})!, 2)
  assert.equal(queue.hasRetry(), true)
  queue.retryLater(queue.take(true, () => {})!, 1, 5_000)
  assert.deepEqual([true, true, true].map((untriedFirst) => queue.take(untriedFirst, () => {})?.selected), ['c', 'b', 'a'])
  assert.equal(queue.take(true, () => {}), undefined)
})

test('a seller that can no longer serve is passed over, waiting or not, and reported once', () => {
  let unfunded = false
  const queue = new SellerQueue(['paid-1', 'paid-2', 'free'], ({ selected }) => !unfunded || selected === 'free')
  queue.retryLater(queue.take(true, () => {})!, 1, 0)
  assert.equal(queue.hasRemaining(), true)
  assert.equal(queue.hasUntried(({ selected }) => selected === 'paid-2'), true)
  assert.equal(queue.hasUntried(({ selected }) => selected === 'paid-1'), false, 'it waits for its retry')
  unfunded = true
  assert.equal(queue.hasUntried(({ selected }) => selected === 'paid-2'), false)
  assert.equal(queue.hasUntried(() => true), true)
  assert.equal(queue.nextRetry(), undefined)
  assert.equal(queue.hasRetry(), false)
  assert.equal(queue.nextUntried()?.selected, 'free')
  const passedOver: string[] = []
  assert.equal(queue.take(false, (seller) => passedOver.push(seller))?.selected, 'free')
  assert.equal(queue.take(false, (seller) => passedOver.push(seller)), undefined)
  assert.deepEqual(passedOver, ['paid-2'])
  assert.equal(queue.hasRemaining(), false, 'the busy seller still waits, but can no longer serve')
  unfunded = false
  assert.equal(queue.hasRemaining(), true)
})
