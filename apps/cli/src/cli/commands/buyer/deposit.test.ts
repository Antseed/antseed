import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../../../config/loader.js'
import { createWebCheckoutServer } from './deposit.js'

test('the pay page deposits into the contract of the selected config, not the data directory config', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-deposit-'))
  const configDir = await mkdtemp(join(tmpdir(), 'antseed-deposit-config-'))
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configDir, { recursive: true, force: true })
  })
  const selected = `0x${'11'.repeat(20)}`
  const other = `0x${'22'.repeat(20)}`
  const configWith = (depositsContractAddress: string) => JSON.stringify({ payments: { crypto: { chainId: 'base-mainnet', depositsContractAddress } } })
  const configPath = join(configDir, 'selected.json')
  await writeFile(configPath, configWith(selected))
  await writeFile(join(dataDir, 'config.json'), configWith(other))

  const server = await createWebCheckoutServer(await loadConfig(configPath), { dataDir, configPath }, () => {})
  t.after(() => server.close())
  const body = (await server.inject({ method: 'GET', url: '/api/config' })).body.toLowerCase()
  assert.ok(body.includes(selected), body)
  assert.ok(!body.includes(other), body)
})
