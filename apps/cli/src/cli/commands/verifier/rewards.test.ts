import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Wallet, encryptKeystoreJson, getAddress } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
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
    rewards: { firstEpoch: async () => 100n },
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
