import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Wallet, encryptKeystoreJson, getAddress } from 'ethers'
import { AUDITOR_ROLE, type VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { auditorRewards, claimAuditorRewards, settleRewardsRemainder } from '../../../verifier/publish/rewards.js'
import { parseEpochList, showRewards } from './rewards.js'

test('parses epoch lists and ranges into sorted unique epochs', () => {
  assert.deepEqual(parseEpochList('4, 2-3,2'), [2n, 3n, 4n])
  assert.throws(() => parseEpochList('3-1'), /invalid epoch range/)
  assert.throws(() => parseEpochList('x'), /invalid epoch/)
  assert.throws(() => parseEpochList(' , '), /at least one epoch/)
})

test('--keystore signs the settlement, and an unreadable latest block is an error', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-rewards-'))
  const password = process.env['ANTSEED_KEYSTORE_PASSWORD']
  t.after(async () => {
    if (password === undefined) delete process.env['ANTSEED_KEYSTORE_PASSWORD']
    else process.env['ANTSEED_KEYSTORE_PASSWORD'] = password
    await rm(directory, { recursive: true, force: true })
  })
  process.env['ANTSEED_KEYSTORE_PASSWORD'] = 'test'
  const { address, privateKey } = Wallet.createRandom()
  const keystore = join(directory, 'auditor.json')
  await writeFile(keystore, await encryptKeystoreJson({ address, privateKey }, 'test', { scrypt: { N: 2, r: 1, p: 1 } }))
  const suite = {
    addresses: { kbfAuditsV2: getAddress('0x' + '0a'.repeat(20)), verificationRewards: getAddress('0x' + '0b'.repeat(20)) },
    provider: { getBlock: async () => null },
    registry: {
      currentEpoch: async () => 101n,
      epochStartTime: async () => 1_000n,
      epochDuration: async () => 86_400n,
    },
    auditorRegistry: {
      auditorsAt: async (_epoch: bigint, role: number) => (role === AUDITOR_ROLE.KBF ? [address] : []),
      canActAt: async () => true,
      payoutOfAt: async () => address,
    },
    rewards: {
      firstEpoch: async () => 100n,
      epochRemainderSettled: async () => false,
      isClaimable: async () => true,
      pendingEpochRemainder: async () => 10n,
    },
  } as unknown as VerificationV2Suite
  // `verifier.auditor` is the keystore's address: any other signer is refused before the block is read.
  const config = { verifier: { auditor: address } } as unknown as AntseedConfig
  const options = { epochs: '1', settle: true }
  const { log } = console
  console.log = () => {}
  try {
    await assert.rejects(showRewards({ suite, config, dataDir: directory, epochs: [1n], options: { ...options, keystore } }), /could not read the latest block/)
    await assert.rejects(showRewards({ suite, config, dataDir: directory, epochs: [1n], options }), /does not match the data-dir identity/)
  } finally {
    console.log = log
  }
})

test('--recipient reads and claims credits for a prior payout address without consulting auditorRegistry', async () => {
  const signer = Wallet.createRandom()
  const oldPayout = getAddress('0x' + '7'.repeat(40))
  const claimedFor: Array<{ epoch: bigint; recipient: string }> = []
  const suite = {
    addresses: { kbfAuditsV2: getAddress('0x' + '0a'.repeat(20)), verificationRewards: getAddress('0x' + '0b'.repeat(20)) },
    auditorRegistry: {
      payoutOfAt: async () => { throw new Error('payoutOfAt should not be called when recipient is explicit') },
    },
    rewards: {
      firstEpoch: async () => 1n,
      isClaimable: async () => true,
      recipientCredits: async (_epoch: bigint, recipient: string) => (recipient === oldPayout ? 5n : 0n),
      epochTotalCredits: async () => 10n,
      pendingAuditorReward: async (recipient: string) => (recipient === oldPayout ? { reward: 500n, overflowToReserve: 0n } : { reward: 0n, overflowToReserve: 0n }),
      claimed: async () => false,
      simulate: async () => {},
      claimAuditorRewardFor: async (_signer: unknown, epoch: bigint, recipient: string) => {
        claimedFor.push({ epoch, recipient })
        return { hash: '0x' + 'ab'.repeat(32) }
      },
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite

  const rows = await auditorRewards({ suite, auditor: signer.address, epochs: [3n], recipient: oldPayout })
  assert.deepEqual(rows.map((r) => [r.epoch, r.recipient, r.credits, r.reward]), [[3n, oldPayout, 5n, 500n]])
  const outcomes = await claimAuditorRewards({ suite, signer, rows })
  assert.deepEqual(outcomes.map((o) => o.status), ['sent'])
  assert.deepEqual(claimedFor, [{ epoch: 3n, recipient: oldPayout }])
})

test('settleRewardsRemainder re-reads fresh chain time before broadcast and skips if the turn expired', async () => {
  const a = getAddress('0x' + '1'.repeat(40))
  const b = getAddress('0x' + '2'.repeat(40))
  const signer = { getAddress: async () => a } as never
  // Epoch 10 has duration 100s starting at t=1000. Roster [a, b] => epoch 10 mod 2 = 0 => a's turn is [1000, 1050).
  const timestamps = [1_049, 1_055]
  let calls = 0
  const suite = {
    provider: { getBlock: async () => ({ timestamp: timestamps.shift() ?? 1_055 }) },
    registry: {
      currentEpoch: async () => 10n,
      epochStartTime: async () => 1_000n,
      epochDuration: async () => 100n,
    },
    auditorRegistry: {
      auditorsAt: async () => [a, b],
      canActAt: async () => true,
      payoutOfAt: async (addr: string) => addr,
    },
    rewards: {
      epochRemainderSettled: async () => false,
      isClaimable: async () => true,
      pendingEpochRemainder: async () => 100n,
      simulate: async () => { calls += 1 },
      settleEpochRemainder: async () => { calls += 1; return { hash: '0x1' } },
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite

  const result = await settleRewardsRemainder({ suite, signer, epoch: 9n })
  assert.equal(result.status, 'not-on-duty')
  assert.equal(calls, 0, 'never simulated or broadcast after the duty turn elapsed')
})
