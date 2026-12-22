import assert from 'node:assert/strict'
import test from 'node:test'
import { meteringRetentionLine } from './metering-retention.js'

test('meteringRetentionLine claims the retention period only when nothing failed', () => {
  assert.match(meteringRetentionLine(30, null), /kept 30 day\(s\)/)
  for (const reason of ['metering-store', 'channel-store', 'channel-history', 'prune'] as const) {
    assert.doesNotMatch(meteringRetentionLine(30, { reason, error: 'x' }), /kept 30 day/)
  }
})

test('meteringRetentionLine names the store or pass that failed', () => {
  assert.match(meteringRetentionLine(30, { reason: 'metering-store', error: 'x' }), /metering store could not be opened/)
  assert.match(meteringRetentionLine(30, { reason: 'channel-store', error: 'x' }), /payment channel store could not be opened/)
  assert.match(meteringRetentionLine(30, { reason: 'prune', error: 'database or disk\nis full' }), /could not delete.*\(database or disk is full\)/)
})
