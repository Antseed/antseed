import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Command } from 'commander'
import { Interface, ZeroHash } from 'ethers'
import { AUDITOR_REGISTRY_ABI, KBF_AUDITS_V2_ABI, VERIFICATION_REGISTRY_ABI, VERIFICATION_REWARDS_ABI } from '@antseed/node/payments'
import { configuredVerifierModels } from '../../../verifier/model-config.js'
import { registerVerifierCommands } from './index.js'

const address = (byte: string) => '0x' + byte.repeat(20)
const CONTRACTS = {
  auditorRegistryAddress: address('a1'), verificationRegistryAddress: address('a2'),
  verificationRewardsAddress: address('a3'), kbfAuditsV2Address: address('a4'),
}
const GATE = address('a5')
const EPOCH_SECONDS = 7 * 24 * 60 * 60

async function listen(t: test.TestContext, handler: RequestListener): Promise<number> {
  const server = createServer(handler)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.closeAllConnections(); server.close() })
  return (server.address() as AddressInfo).port
}

const MODEL = configuredVerifierModels(undefined)[0]!

test('a run whose last auditor-registry read fails stops before it pays anyone, as when the other reports cannot be read', async (t) => {
  const now = Math.floor(Date.now() / 1_000)
  const ifaces: Record<string, Interface> = {
    [CONTRACTS.auditorRegistryAddress]: new Interface(AUDITOR_REGISTRY_ABI),
    [CONTRACTS.verificationRegistryAddress]: new Interface(VERIFICATION_REGISTRY_ABI),
    [CONTRACTS.verificationRewardsAddress]: new Interface(VERIFICATION_REWARDS_ABI),
    [CONTRACTS.kbfAuditsV2Address]: new Interface(KBF_AUDITS_V2_ABI),
  }
  const answers: Record<string, unknown> = {
    emissionsGate: GATE, rewards: CONTRACTS.verificationRewardsAddress, auditorRegistry: CONTRACTS.auditorRegistryAddress,
    requiredRole: 1, moduleSlotPlusOne: 1, currentEpoch: 7, epochDuration: EPOCH_SECONDS, genesis: now - 7 * EPOCH_SECONDS - 3_600,
  }
  // The two wiring checks read the auditor registry first; only the read after them fails, and the chain answers again.
  let registryReads = 0
  const answer = (method: string, params: Array<{ to: string; data: string }>): unknown => {
    if (method === 'eth_chainId') return '0x7a69'
    if (method === 'eth_blockNumber') return '0x64'
    if (method === 'eth_getCode') return '0x'
    if (method === 'eth_getLogs') return []
    if (method === 'eth_getBlockByNumber') {
      return {
        number: '0x64', hash: ZeroHash, parentHash: ZeroHash, timestamp: '0x' + now.toString(16), nonce: '0x0000000000000000', difficulty: '0x0',
        gasLimit: '0x1', gasUsed: '0x0', miner: GATE, extraData: '0x', transactions: [], baseFeePerGas: '0x1',
      }
    }
    if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
    const { to, data } = params[0]!
    const iface = ifaces[to.toLowerCase()]!
    const { name } = iface.parseTransaction({ data })!
    if (name === 'auditorRegistry' && (registryReads += 1) === 3) throw new Error('execution reverted')
    if (!(name in answers)) throw new Error('execution reverted')
    return iface.encodeFunctionResult(name, [answers[name]])
  }
  const rpcPort = await listen(t, (request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const one = ({ id, method, params }: { id: number; method: string; params: never[] }) => {
        try {
          return { jsonrpc: '2.0', id, result: answer(method, params) }
        } catch (error) {
          return { jsonrpc: '2.0', id, error: { code: 3, message: (error as Error).message, data: '0x' } }
        }
      }
      const parsed = JSON.parse(body)
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)))
    })
  })
  let requests = 0
  const buyerPort = await listen(t, (_request, response) => { requests += 1; response.writeHead(500).end() })
  // The chain is read through fetch too; anything else it is asked for counts.
  const realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(url instanceof Request ? url.url : url).port === String(rpcPort)) return realFetch(url, init)
    requests += 1
    throw new Error('no request may be sent')
  })
  t.mock.method(console, 'warn', () => undefined)
  t.mock.method(console, 'log', () => undefined)

  const directory = await mkdtemp(join(tmpdir(), 'antseed-run-opinions-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dataDir = join(directory, 'data')
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'buyer.state.json'), JSON.stringify({
    state: 'connected', pid: process.pid, port: buyerPort,
    discoveredPeers: [{
      peerId: '2'.repeat(40), lastSeen: Date.now(), onChainAgentId: 7, providers: ['example'],
      providerPricing: { example: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { [MODEL]: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } },
    }],
  }))
  const configPath = join(directory, 'config.json')
  await writeFile(configPath, JSON.stringify({
    payments: { crypto: { chainId: 'base-local', rpcUrl: `http://127.0.0.1:${rpcPort}`, ...CONTRACTS } },
    verifier: { auditor: address('b1') },
  }))
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
    .option('-c, --config <path>').option('--data-dir <path>')
  registerVerifierCommands(program)
  await assert.rejects(
    program.parseAsync(['--config', configPath, '--data-dir', dataDir, 'verifier', 'run', MODEL, '--skip-version-check'], { from: 'user' }),
    /could not read other auditors' reports this epoch .*so nothing was audited/,
  )
  assert.equal(registryReads, 3, 'the read that failed is the one after the wiring checks')
  assert.equal(requests, 0, 'nothing was asked of the buyer or anyone else')
})
