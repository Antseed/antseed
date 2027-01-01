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

test('--recipient shows a payout address\'s rewards, and only its own key claims them', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-payout-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const payout = Wallet.createRandom()
  const auditor = Wallet.createRandom()
  await writeFile(join(directory, 'identity.key'), `${payout.privateKey.slice(2)}\n`, { mode: 0o600 })
  const claims: Array<{ epoch: bigint; signer: string }> = []
  const suite = {
    addresses: { kbfAuditsV2: getAddress('0x' + '0a'.repeat(20)), verificationRewards: getAddress('0x' + '0b'.repeat(20)) },
    auditorRegistry: {
      payoutOfAt: async () => { throw new Error('payoutOfAt should not be called when recipient is explicit') },
    },
    rewards: {
      firstEpoch: async () => 1n,
      isClaimable: async () => true,
      recipientCredits: async (_epoch: bigint, recipient: string) => (recipient === payout.address ? 5n : 0n),
      epochTotalCredits: async () => 10n,
      pendingAuditorReward: async (recipient: string) => (recipient === payout.address ? { reward: 500n, overflowToReserve: 0n } : { reward: 0n, overflowToReserve: 0n }),
      claimed: async () => false,
      simulate: async () => {},
      claimAuditorReward: async (signer: { getAddress(): Promise<string> }, epoch: bigint) => {
        claims.push({ epoch, signer: await signer.getAddress() })
        return { hash: '0x' + 'ab'.repeat(32) }
      },
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite

  const rows = await auditorRewards({ suite, auditor: auditor.address, epochs: [3n], recipient: payout.address })
  assert.deepEqual(rows.map((r) => [r.epoch, r.recipient, r.credits, r.reward]), [[3n, payout.address, 5n, 500n]])
  const [refused] = await claimAuditorRewards({ suite, signer: auditor, rows })
  assert.equal(refused!.status, 'refused')
  assert.match(refused!.reason, new RegExp(`only that wallet can claim it: .*--recipient ${payout.address}`))
  assert.deepEqual(claims, [])

  const { log } = console
  console.log = () => {}
  try {
    // Read-only, it needs no signer: the configured keystore does not exist.
    await showRewards({
      suite, config: { verifier: { keystore: '/nonexistent/missing-keystore.json' } } as unknown as AntseedConfig,
      dataDir: '/nonexistent', epochs: [3n], options: { epochs: '3', recipient: payout.address },
    })
    // The payout wallet claims, though `verifier.auditor` is the auditor.
    await showRewards({
      suite, config: { verifier: { auditor: auditor.address } } as unknown as AntseedConfig,
      dataDir: directory, epochs: [3n], options: { epochs: '3', recipient: payout.address, claim: true, yes: true },
    })
  } finally {
    console.log = log
  }
  assert.deepEqual(claims, [{ epoch: 3n, signer: payout.address }])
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
