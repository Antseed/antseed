import assert from 'node:assert/strict'
import test from 'node:test'
import { DepositGate, type BuyerDeposit } from './deposit-gate.js'

const RESERVE = 1_000_000n

function gate(deposit: (BuyerDeposit & { openChannels: Set<string> }) | Error, onSleep: () => void, isOver = async () => false) {
  const said: string[] = []
  return {
    said,
    gate: new DepositGate({
      reserveUsdc: RESERVE, say: (line) => said.push(line), isOver, sleepFn: async () => onSleep(),
      deposit: async () => { if (deposit instanceof Error) throw deposit; return deposit },
      openChannels: async () => (deposit instanceof Error ? new Set() : deposit.openChannels),
    }),
  }
}

test('a seller without a payment channel waits until its reserve is free, and one with a channel does not', async () => {
  const deposit = { availableUsdc: 120_000n, lockedUsdc: 14_000_000n, openChannels: new Set(['bb']) }
  let checks = 0
  const { gate: open, said } = gate(deposit, () => { if ((checks += 1) === 3) deposit.availableUsdc = RESERVE })
  assert.equal(await open.run('BB', async () => 'asked'), 'asked')
  assert.deepEqual(said, [])
  assert.equal(await open.run('aa', async () => 'asked'), 'asked')
  assert.equal(checks, 3)
  assert.equal(said.length, 2, 'said once, not at every check')
  assert.match(said[0]!, /\$0\.12 of the buyer deposit is free and \$14\.00 is locked in payment channels\. \$1\.00 must be free/)
  assert.match(said[1]!, /go on/)
})

test('a pause is told with what is missing, looked after at every check, and over only once the deposit was read again', async () => {
  const deposit = { availableUsdc: 0n, lockedUsdc: 0n, openChannels: new Set<string>() }
  const told: Array<string | null> = []
  let looks = 0
  let checks = 0
  const pausing = (read: () => Promise<BuyerDeposit>) => new DepositGate({
    reserveUsdc: RESERVE, say: () => undefined, isOver: async () => false, sleepFn: async () => { checks += 1 },
    deposit: read, openChannels: async () => new Set(), onPause: async (missing) => { told.push(missing) }, whilePaused: () => { looks += 1 },
  })
  await pausing(async () => ({ ...deposit, availableUsdc: checks < 2 ? 0n : RESERVE })).run('aa', async () => undefined)
  assert.equal(looks, 2)
  assert.match(told[0]!, /must be free/)
  assert.deepEqual(told.slice(1), [null])
  checks = 0
  told.length = 0
  await pausing(async () => { if (checks > 0) throw new Error('rpc'); return deposit }).run('aa', async () => undefined)
  assert.equal(told.length, 1, 'a chain that cannot be read proves no deposit')
})

test('audits that start together do not count on the same free money', async () => {
  const deposit = { availableUsdc: RESERVE, lockedUsdc: 0n, openChannels: new Set<string>() }
  let finishFirst!: () => void
  const first = new Promise<void>((resolve) => { finishFirst = resolve })
  const order: string[] = []
  const { gate: open, said } = gate(deposit, () => {
    order.push('wait')
    // The first one's channel is open now, and more money came in.
    deposit.openChannels.add('aa')
  })
  const audits = [open.run('aa', async () => { order.push('aa'); await first }), open.run('cc', async () => { order.push('cc'); finishFirst() })]
  await Promise.all(audits)
  assert.deepEqual(order, ['aa', 'wait', 'cc'])
  assert.match(said[0]!, /\$2\.00 must be free \(\$1\.00 for each new channel, 1 of them being opened now\)/)
})

test('a run that is over starts nothing more, and a chain that can\'t be read stops nothing', async () => {
  const empty = { availableUsdc: 0n, lockedUsdc: 0n, openChannels: new Set<string>() }
  assert.equal(await gate(empty, () => assert.fail('no wait'), async () => true).gate.run('aa', async () => 'asked'), null)
  assert.equal(await gate(new Error('rpc'), () => assert.fail('no wait')).gate.run('aa', async () => 'asked'), 'asked')
})
