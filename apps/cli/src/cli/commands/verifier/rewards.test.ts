import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Wallet, encryptKeystoreJson, getAddress } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { auditorRewards, claimAuditorRewards } from '../../../verifier/publish/rewards.js'
import { parseEpochList, showRewards } from './rewards.js'
import { sortRoster, v2Roster } from '../../../verifier/run-chain.js'

test('parses epoch lists and ranges into sorted unique epochs', () => {
  assert.deepEqual(parseEpochList('4, 2-3,2'), [2n, 3n, 4n])
  assert.throws(() => parseEpochList('3-1'), /invalid epoch range/)
  assert.throws(() => parseEpochList('x'), /invalid epoch/)
  assert.throws(() => parseEpochList(' , '), /at least one epoch/)
})

test('--keystore signs the claim and enforces verifier.auditor match', async (t) => {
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
  const claimed: bigint[] = []
  const suite = {
    addresses: { kbfAuditsV2: getAddress('0x' + '0a'.repeat(20)), verificationRewards: getAddress('0x' + '0b'.repeat(20)) },
    auditorRegistry: {
      payoutOfAt: async () => address,
    },
    rewards: {
      firstEpoch: async () => 1n,
      isClaimable: async () => true,
      recipientCredits: async () => 2n,
      epochTotalCredits: async () => 10n,
      pendingAuditorReward: async () => ({ reward: 100n, overflowToReserve: 0n }),
      claimed: async () => false,
      simulate: async () => {},
      claimAuditorReward: async (_signer: unknown, epoch: bigint) => {
        claimed.push(epoch)
        return { hash: '0x' + 'ab'.repeat(32) }
      },
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite
  // `verifier.auditor` is the keystore's address: any other signer is refused before claiming.
  const config = { verifier: { auditor: address } } as unknown as AntseedConfig
  const options = { epochs: '1', claim: true, yes: true }
  const { log } = console
  console.log = () => {}
  try {
    await showRewards({ suite, config, dataDir: directory, epochs: [1n], options: { ...options, keystore } })
    assert.deepEqual(claimed, [1n])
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

  // Read-only `showRewards --recipient` succeeds even when the configured keystore does not exist.
  const config = { verifier: { keystore: '/nonexistent/missing-keystore.json' } } as unknown as AntseedConfig
  const { log } = console
  console.log = () => {}
  try {
    await showRewards({ suite, config, dataDir: '/nonexistent', epochs: [3n], options: { epochs: '3', recipient: oldPayout } })
  } finally {
    console.log = log
  }
})

test('v2Roster deduplicates and sorts KBF auditors in ascending address order', async () => {
  const a = getAddress('0x' + '1'.repeat(40))
  const b = getAddress('0x' + '2'.repeat(40))
  const c = getAddress('0x' + '3'.repeat(40))
  assert.deepEqual(sortRoster([c, a, b, a.toLowerCase()]), [a, b, c])
  const suite = {
    auditorRegistry: { auditorsAt: async () => [c, a, b] },
  } as unknown as Parameters<typeof v2Roster>[0]
  assert.deepEqual(await v2Roster(suite, 5n), [a, b, c])
})
