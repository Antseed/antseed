import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { AUDITOR_ROLE } from '@antseed/node/payments'
import { boundaryWindow, dutyOrder, canActInPaidRole, dutyTurn, readDutyRoster, remainderWindow, turnOffset } from './duty.js'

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
  const length = window.end - window.start
  const moments = [0, 1, ...[length / 2, (length * 3) / 4].flatMap((offset) => [offset - 1, offset, offset + 1]), length - 1]
  for (const epoch of [0n, 1n, 2n, 3n]) {
    for (const t of moments) {
      const onDuty = roster.filter((self) => dutyTurn({ epoch, roster, self, window, now: window.start + t }).onDuty)
      assert.equal(onDuty.length, 1, `epoch ${epoch}, ${t}s in: ${onDuty.join(', ')}`)
      assert.equal(dutyTurn({ epoch, roster, self: onDuty[0]!, window, now: window.start + t }).holder, onDuty[0])
    }
    for (const t of [-1, length]) {
      assert.equal(roster.filter((self) => dutyTurn({ epoch, roster, self, window, now: window.start + t }).onDuty).length, 0)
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

test('the duty roster is the auditors with the KBF role, sorted, and says who can act now', async () => {
  const asked: number[] = []
  const suite = {
    auditorRegistry: {
      auditorsAt: async (_epoch: bigint, role: number) => { asked.push(role); return [C, A, B] },
      canActAt: async (auditor: string) => auditor !== B,
    },
  } as unknown as Parameters<typeof readDutyRoster>[0]
  const { roster, active } = await readDutyRoster(suite, 5n)
  assert.deepEqual([roster, asked], [[A, B, C], [AUDITOR_ROLE.KBF]])
  assert.deepEqual(roster.map(active), [true, false, true])
})

test('an auditor off the roster is never on duty unless forced', () => {
  const outsider = getAddress('0x' + '4'.repeat(40))
  assert.equal(dutyTurn({ epoch: 0n, roster: [A, B], self: outsider, window, now: 3_000 }).onDuty, false)
  assert.equal(dutyTurn({ epoch: 0n, roster: [A, B], self: outsider, window, now: 3_000, force: true }).onDuty, true)
})

test('the remainder duty is open for the whole current epoch', async () => {
  const suite = { registry: { epochStartTime: async (epoch: bigint) => 10_000n + epoch * 3_600n } } as unknown as Parameters<typeof remainderWindow>[0]
  assert.deepEqual(await remainderWindow(suite, 5n), { start: 10_000 + 5 * 3_600, end: 10_000 + 6 * 3_600 })
})

test('with the billing audits configured either paid role can act, and the duty roster is the same as without them', async () => {
  const D = getAddress('0x' + '4'.repeat(40))
  // A holds both roles, B billing alone, C KBF alone; D's billing role is listed but can no longer act.
  const holders = new Map([[AUDITOR_ROLE.KBF, [C, A]], [AUDITOR_ROLE.BILLING, [D, B, A]]])
  const auditorRegistry = {
    auditorsAt: async (_epoch: bigint, role: number) => holders.get(role as 1) ?? [],
    canActAt: async (auditor: string, _epoch: bigint, role: number) => auditor !== D && (holders.get(role as 1) ?? []).includes(auditor),
  }
  const suite = { auditorRegistry, billing: {} } as unknown as Parameters<typeof canActInPaidRole>[0]
  const canAct = (on: typeof suite) => Promise.all([A, B, C, D].map((auditor) => canActInPaidRole(on, auditor, 5n)))
  assert.deepEqual(await canAct(suite), [true, true, true, false])
  assert.deepEqual(await canAct({ auditorRegistry: suite.auditorRegistry }), [true, false, true, false])
  // Two auditors that configured different contracts still agree on whose turn it is.
  assert.deepEqual((await readDutyRoster(suite, 5n)).roster, [A, C])
})

test('the boundary duty is the epoch\'s first 27 minutes, with the turns at 0, 13 and 20 minutes', async () => {
  const suite = { registry: { epochStartTime: async (epoch: bigint) => epoch * 1_000_000n } } as unknown as Parameters<typeof boundaryWindow>[0]
  const boundary = await boundaryWindow(suite, 3n)
  const holder = (minutes: number) => dutyTurn({ epoch: 3n, roster: [A, B, C], self: A, window: boundary, now: 3_000_000 + minutes * 60 }).holder
  assert.deepEqual([0, 12, 13, 19, 20, 26, 27].map(holder), [A, A, B, B, C, C, null])
})
