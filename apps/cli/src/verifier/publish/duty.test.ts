import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { dutyOrder, dutyTurn, turnOffset, type DutyWindow } from './duty.js'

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
  // A turn belongs to one auditor: once the next one opens, the earlier holder stops. Outside the window nobody acts.
  assert.equal(at(A, 1_000 + 1_800), false)
  assert.equal(at(B, 1_000 + 2_700), false)
  assert.equal(at(A, 1_000 + 3_000), false)
  assert.equal(at(A, 999), false)
  assert.equal(at(A, 1_000 + 3_600), false)
})

test('exactly one auditor is on duty at every moment of the window, handovers included', () => {
  const D = getAddress('0x' + '4'.repeat(40))
  const roster = [A, B, C, D]
  const boundary = { start: 1_000, end: 1_000 + 27 * 60, turns: [0, 13 * 60, 20 * 60] }
  for (const w of [window, boundary] as DutyWindow[]) {
    const length = w.end - w.start
    const turns = w.turns ?? [0, length / 2, (length * 3) / 4]
    const moments = [0, 1, ...turns.flatMap((offset) => [offset - 1, offset, offset + 1]), length - 1].filter((t) => t >= 0 && t < length)
    for (const epoch of [0n, 1n, 2n, 3n]) {
      for (const t of moments) {
        const onDuty = roster.filter((self) => dutyTurn({ epoch, roster, self, window: w, now: w.start + t }).onDuty)
        assert.equal(onDuty.length, 1, `epoch ${epoch}, ${t}s in: ${onDuty.join(', ')}`)
        const turn = dutyTurn({ epoch, roster, self: onDuty[0]!, window: w, now: w.start + t })
        assert.equal(turn.holder, onDuty[0])
      }
      for (const t of [-1, length]) {
        assert.equal(roster.filter((self) => dutyTurn({ epoch, roster, self, window: w, now: w.start + t }).onDuty).length, 0)
      }
    }
  }
  // Two auditors: the second keeps its turn from 50% to the end.
  const two = (self: string, now: number) => dutyTurn({ epoch: 0n, roster: [A, B], self, window, now }).onDuty
  assert.deepEqual([two(A, 1_000 + 3_000), two(B, 1_000 + 3_000)], [false, true])
  // The fourth auditor never holds a turn: the third keeps it from 75% to the end.
  assert.equal(dutyTurn({ epoch: 0n, roster, self: D, window, now: 1_000 + 3_599 }).onDuty, false)
})

test('an auditor that can no longer act leaves the order, and the turns after it move up', () => {
  const turn = dutyTurn({ epoch: 0n, roster: [A, B, C], self: B, window, now: 1_000, active: (auditor) => auditor !== A })
  assert.equal(turn.position, 0)
  assert.equal(turn.onDuty, true)
})

test('the roster joins the KBF-only and the billing-only auditors: rosterAt needs every bit of its mask', async () => {
  const { readPaidRoster, readDutyRoster } = await import('./duty.js')
  const { AUDITOR_ROLE } = await import('@antseed/node/payments')
  const roles = new Map([[C, AUDITOR_ROLE.KBF], [A, AUDITOR_ROLE.BILLING], [B, AUDITOR_ROLE.KBF | AUDITOR_ROLE.BILLING]])
  const asked: number[] = []
  const suite = {
    auditorRegistry: {
      // As the contract: an auditor is listed only when it holds every bit of the mask.
      rosterAt: async (_epoch: bigint, mask: number) => {
        asked.push(mask)
        return [...roles].filter(([, held]) => (held & mask) === mask).map(([auditor]) => auditor)
      },
      canActAt: async (auditor: string, _epoch: bigint, role: number) => ((roles.get(auditor) ?? 0) & role) === role,
    },
  } as unknown as Parameters<typeof readPaidRoster>[0]
  assert.deepEqual(await readPaidRoster(suite, 5n), [A, B, C])
  assert.deepEqual(asked.sort(), [AUDITOR_ROLE.KBF, AUDITOR_ROLE.BILLING].sort())
  const { roster, active } = await readDutyRoster(suite, 5n)
  assert.deepEqual(roster, [A, B, C])
  assert.deepEqual(roster.map(active), [true, true, true])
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
