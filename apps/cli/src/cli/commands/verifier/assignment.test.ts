import assert from 'node:assert/strict'
import test from 'node:test'
import type { AuditEpochWindow } from '../../../verifier/audit-epoch.js'
import { shiftEpochWindow } from './assignment.js'

const current: AuditEpochWindow = { epoch: '29', startedAt: 10_000, endsAt: 11_000, source: 'onchain' }

test('an epoch window shifts by whole epochs of the current length, forwards and back', () => {
  assert.deepEqual(shiftEpochWindow(current, 30n), { epoch: '30', startedAt: 11_000, endsAt: 12_000, source: 'onchain' })
  assert.deepEqual(shiftEpochWindow(current, 28n), { epoch: '28', startedAt: 9_000, endsAt: 10_000, source: 'onchain' })
  assert.deepEqual(shiftEpochWindow(current, 29n), current)
})
