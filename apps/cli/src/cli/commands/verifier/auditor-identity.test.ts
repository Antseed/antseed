import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FileIdentityStore } from '@antseed/node'
import { encryptKeystoreJsonSync, Wallet } from 'ethers'
import { resolveAuditorAddress, resolveAuditorSigner, signerAddressWithoutUnlock } from './auditor-identity.js'

const AUDITOR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'

async function withKeystore(body: (path: string, wallet: Wallet, dataDir: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-auditor-'))
  const previous = process.env['ANTSEED_KEYSTORE_PASSWORD']
  process.env['ANTSEED_KEYSTORE_PASSWORD'] = 'test-password'
  try {
    const wallet = Wallet.createRandom()
    const path = join(directory, 'keystore.json')
    await writeFile(path, encryptKeystoreJsonSync(
      { address: wallet.address, privateKey: wallet.privateKey },
      'test-password',
      { scrypt: { N: 1024 } },
    ))
    await body(path, new Wallet(wallet.privateKey), directory)
  } finally {
    if (previous === undefined) delete process.env['ANTSEED_KEYSTORE_PASSWORD']
    else process.env['ANTSEED_KEYSTORE_PASSWORD'] = previous
    await rm(directory, { recursive: true, force: true })
  }
}

test('auditor address comes from --auditor, then verifier.auditor, then verifier.keystore', async () => withKeystore(async (keystore, wallet, dataDir) => {
  assert.deepEqual(
    await resolveAuditorAddress({ config: { auditor: AUDITOR }, dataDir, flag: wallet.address.toLowerCase() }),
    { address: wallet.address, source: 'flag' },
  )
  assert.deepEqual(await resolveAuditorAddress({ config: { auditor: AUDITOR.toLowerCase() }, dataDir }), { address: AUDITOR, source: 'config' })
  assert.deepEqual(await resolveAuditorAddress({ config: { keystore }, dataDir }), { address: wallet.address, source: 'keystore' })
  await assert.rejects(resolveAuditorAddress({ config: { auditor: AUDITOR, keystore }, dataDir }), /does not match/)
}))

test('the signer must match verifier.auditor', async () => withKeystore(async (keystore, wallet, dataDir) => {
  const signer = await resolveAuditorSigner({ config: { auditor: wallet.address, keystore }, dataDir })
  assert.equal(signer.address, wallet.address)
  assert.equal(signer.source, 'keystore')
  await assert.rejects(resolveAuditorSigner({ config: { auditor: AUDITOR }, dataDir, keystoreFlag: keystore }), /does not match the keystore signer/)
}))

test('the address submit would sign with is found without unlocking or creating a key', async () => withKeystore(async (keystore, wallet, dataDir) => {
  delete process.env['ANTSEED_KEYSTORE_PASSWORD']
  assert.deepEqual(await signerAddressWithoutUnlock({ config: { keystore }, dataDir }), { address: wallet.address, source: 'keystore' })
  assert.deepEqual(await signerAddressWithoutUnlock({ config: { auditor: AUDITOR }, dataDir, keystoreFlag: keystore }), { address: wallet.address, source: 'flag-keystore' })
  assert.deepEqual(await signerAddressWithoutUnlock({ config: { auditor: AUDITOR.toLowerCase() }, dataDir }), { address: AUDITOR, source: 'data-dir' })

  const unnamed = join(dataDir, 'unnamed.json')
  await writeFile(unnamed, '{}')
  assert.equal(await signerAddressWithoutUnlock({ config: { keystore: unnamed }, dataDir }), null)
  assert.deepEqual(await signerAddressWithoutUnlock({ config: { keystore: unnamed, auditor: AUDITOR }, dataDir }), { address: AUDITOR, source: 'keystore' })

  const before = await readdir(dataDir)
  assert.equal(await signerAddressWithoutUnlock({ config: undefined, dataDir }), null)
  assert.deepEqual(await readdir(dataDir), before, 'no identity is created')
  await new FileIdentityStore(dataDir).save(wallet.privateKey.slice(2))
  assert.deepEqual(await signerAddressWithoutUnlock({ config: undefined, dataDir }), { address: wallet.address, source: 'data-dir' })
}))

test('a key handed over in the environment gives its address without the data dir, and a malformed one gives none', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-injected-'))
  const wallet = Wallet.createRandom()
  const before = process.env['ANTSEED_IDENTITY_HEX']
  try {
    for (const value of [wallet.privateKey, ` ${wallet.privateKey.slice(2)} `]) {
      process.env['ANTSEED_IDENTITY_HEX'] = value
      assert.deepEqual(await signerAddressWithoutUnlock({ config: undefined, dataDir }), { address: wallet.address, source: 'data-dir' })
    }
    for (const value of ['short', 'z'.repeat(64), '0'.repeat(64), wallet.privateKey.slice(0, -2)]) {
      process.env['ANTSEED_IDENTITY_HEX'] = value
      assert.equal(await signerAddressWithoutUnlock({ config: undefined, dataDir }), null, value.slice(0, 5))
    }
    assert.deepEqual(await readdir(dataDir), [], 'no identity is created')
  } finally {
    if (before === undefined) delete process.env['ANTSEED_IDENTITY_HEX']
    else process.env['ANTSEED_IDENTITY_HEX'] = before
    await rm(dataDir, { recursive: true, force: true })
  }
})
