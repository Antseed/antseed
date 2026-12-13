import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { dutyOrder, dutyTurn, turnOffset } from './duty.js'

const A = getAddress('0x' + '1'.repeat(40))
const B = getAddress('0x' + '2'.repeat(40))
const C = getAddress('0x' + '3'.repeat(40))
const window = { start: 1_000, end: 1_000 + 3_600 }

test('the rotation starts at epoch mod A over the sorted roster', () => {
  assert.deepEqual(dutyOrder(0n, [C, A, B]), [A, B, C])
  assert.deepEqual(dutyOrder(1n, [C, A, B]), [B, C, A])
  assert.deepEqual(dutyOrder(5n, [C, A, B]), [C, A, B])
  assert.deepEqual(dutyOrder(7n, []), [])
})

test('the primary acts at once, #2 at 50% and #3 at 75% of the window', () => {
  assert.deepEqual([0, 1, 2, 3].map((i) => turnOffset(window, i)), [0, 1_800, 2_700, 2_700])
  const at = (self: string, now: number) => dutyTurn({ epoch: 0n, roster: [A, B, C], self, window, now }).onDuty
  assert.equal(at(A, 1_000), true)
  assert.equal(at(B, 1_000 + 1_799), false)
  assert.equal(at(B, 1_000 + 1_800), true)
  assert.equal(at(C, 1_000 + 2_699), false)
  assert.equal(at(C, 1_000 + 2_700), true)
  // Every auditor whose turn started may act; outside the window nobody may.
  assert.equal(at(A, 1_000 + 3_000), true)
  assert.equal(at(A, 999), false)
  assert.equal(at(A, 1_000 + 3_600), false)
})

test('an auditor that can no longer act leaves the order, and the turns after it move up', () => {
  const turn = dutyTurn({ epoch: 0n, roster: [A, B, C], self: B, window, now: 1_000, active: (auditor) => auditor !== A })
  assert.equal(turn.position, 0)
  assert.equal(turn.onDuty, true)
})

test('an auditor off the roster is never on duty unless forced', () => {
  const outsider = getAddress('0x' + '4'.repeat(40))
  assert.equal(dutyTurn({ epoch: 0n, roster: [A, B], self: outsider, window, now: 3_000 }).onDuty, false)
  assert.equal(dutyTurn({ epoch: 0n, roster: [A, B], self: outsider, window, now: 3_000, force: true }).onDuty, true)
})

test('the captive window is the whole next epoch under the default clocks (no delay, no grace)', async () => {
  const { captiveWindow } = await import('./duty.js')
  const suiteWith = (delay: number, grace: number) => ({
    registry: {
      epochStartTime: async (epoch: bigint) => 10_000n + epoch * 3_600n,
      claimDelayEpochs: async () => delay,
      graceSeconds: async () => BigInt(grace),
    },
  }) as unknown as Parameters<typeof captiveWindow>[0]
  // Epoch 5 ends at 10_000 + 6 * 3_600; with no delay and no grace it is claimable at once, and the audits that
  // matter (`beforeClaimable` ones) can no longer be sent, but a late hit still records: the window stays open.
  assert.deepEqual(await captiveWindow(suiteWith(0, 0), 5n), { start: 10_000 + 6 * 3_600, end: 10_000 + 7 * 3_600 })
  // A grace inside the next epoch ends the window there.
  assert.deepEqual(await captiveWindow(suiteWith(0, 600), 5n), { start: 10_000 + 6 * 3_600, end: 10_000 + 6 * 3_600 + 600 })
  // A finality past the next epoch is capped at its end.
  assert.deepEqual(await captiveWindow(suiteWith(2, 0), 5n), { start: 10_000 + 6 * 3_600, end: 10_000 + 7 * 3_600 })
})
