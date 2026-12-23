import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Command } from 'commander'
import type { Ora } from 'ora'
import type { DepositWatchEvent } from '../../../proxy/deposit-watcher.js'
import { samePathsHint } from '../types.js'
import { createWebCheckoutServer, renderEvent } from './deposit.js'

test('the pay page deposits into the contract of the selected config, not the data directory config', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-deposit-'))
  const configDir = await mkdtemp(join(tmpdir(), 'antseed-deposit-config-'))
  const envBefore = process.env['ANTSEED_BASE_RPC_URL']
  t.after(async () => {
    if (envBefore === undefined) delete process.env['ANTSEED_BASE_RPC_URL']; else process.env['ANTSEED_BASE_RPC_URL'] = envBefore
    await rm(dataDir, { recursive: true, force: true })
    await rm(configDir, { recursive: true, force: true })
  })
  const selected = `0x${'11'.repeat(20)}`
  const configWith = (depositsContractAddress: string, rpcUrl: string) => JSON.stringify({ payments: { crypto: { chainId: 'base-mainnet', depositsContractAddress, rpcUrl } } })
  const configPath = join(configDir, 'selected.json')
  await writeFile(configPath, configWith(selected, 'https://rpc.example.com/key-selected'))
  await writeFile(join(dataDir, 'config.json'), configWith(`0x${'22'.repeat(20)}`, 'https://rpc.example.com/key-data-dir'))
  process.env['ANTSEED_BASE_RPC_URL'] = 'https://rpc.example.com/key-environment'

  const server = await createWebCheckoutServer({ dataDir, configPath }, () => {})
  t.after(() => server.close())
  const response = await server.inject({ method: 'GET', url: '/api/config' })
  assert.equal(response.json<{ depositsContractAddress: string }>().depositsContractAddress.toLowerCase(), selected)
  assert.doesNotMatch(response.body, /key-/)
})

test('a follow-up command is told to repeat the paths this one was given', () => {
  const hint = (...args: string[]) => {
    const program = new Command().option('--config <path>').option('--data-dir <path>')
    const buyer = program.command('buyer').action(() => {})
    program.parse(['buyer', ...args], { from: 'user' })
    return samePathsHint(buyer)
  }
  assert.equal(hint(), '')
  assert.equal(hint('--config', 'team.json'), ' Use the same --config as for this command.')
  assert.equal(hint('--config', 'team.json', '--data-dir', 'team'), ' Use the same --config and --data-dir as for this command.')
})

test('a refusal the watcher finds is said once before USDC arrives, and small amounts name the first-deposit minimum', () => {
  const said: string[] = []
  const spinner = { text: '', warn: (text: string) => { said.push(text) }, start: (text: string) => { spinner.text = text } }
  const ctx = { unsupported: false, initialTotal: 0n, minFirstDeposit: 2_000_000n, pathsHint: ' Use the same --config.' }
  const render = (event: Partial<DepositWatchEvent>) => renderEvent(spinner as unknown as Ora, { seq: 1, at: 1, phase: 'deferred', ...event }, ctx)
  const refusal = { reason: 'unsupported-wallet', error: 'Add it yourself.' } as const

  render(refusal)
  render(refusal)
  assert.equal(said.length, 1)
  assert.match(said[0]!, /Add it yourself\./)
  assert.equal(ctx.unsupported, true)

  render({ ...refusal, amountBaseUnits: '1500000' })
  assert.match(said[1]!, /holds 1\.5 USDC\. A first deposit is at least 2\.0 USDC/)
  assert.match(said[1]!, /--onchain <usdc>`\. Use the same --config\.$/)
  render({ ...refusal, amountBaseUnits: '2000000' })
  ctx.initialTotal = 1n
  render({ ...refusal, amountBaseUnits: '500000' })
  assert.doesNotMatch(said.slice(2).join(), /at least/)

  // The wallet works again.
  render({})
  assert.equal(ctx.unsupported, false)
  assert.match(spinner.text, /^Waiting for USDC/)
})
