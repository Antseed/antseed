import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Command } from 'commander'
import { Interface } from 'ethers'
import { registerBuyerActivityCommand } from './activity.js'

const CHANNELS = new Interface(['function channels(bytes32) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)'])
const MULTICALL = new Interface(['function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])'])
const BUYER = `0x${'b1'.repeat(20)}`
const SELLER = `0x${'51'.repeat(20)}`
const id = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`
interface OnChain { status: number; settled?: bigint; closeRequestedAt?: bigint }

async function listen(context: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => { server.close(); server.closeAllConnections() })
  return (server.address() as AddressInfo).port
}

/** Runs `antseed buyer activity` against a buyer listing `rows` and a chain where each channel in `chain` has a $1 deposit. */
async function activity(context: TestContext, rows: Array<Record<string, unknown>>, chain: Record<string, OnChain>, args: string[] = []): Promise<string> {
  const buyerPort = await listen(context, createServer((req, res) => {
    const body = req.url?.startsWith('/_antseed/channels') ? { channels: rows } : { totals: null }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }))
  const answer = (method: string, data = ''): string | null => {
    if (method === 'eth_chainId') return '0x7a69'
    if (method === 'eth_getCode') return '0x01'
    if (data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) {
      const results = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]].map((call) => answer('eth_call', call.callData as string))
      return MULTICALL.encodeFunctionResult('aggregate3', [results.map((result) => [result !== null, result ?? '0x'])])
    }
    if (!data.startsWith(CHANNELS.getFunction('channels')!.selector)) return null
    const state = chain[CHANNELS.decodeFunctionData('channels', data)[0] as string] ?? { status: 0 }
    return CHANNELS.encodeFunctionResult('channels', [BUYER, SELLER, state.status === 0 ? 0n : 1_000_000n, state.settled ?? 0n, id(0), 0n, 0n, state.closeRequestedAt ?? 0n, state.status])
  }
  const rpcPort = await listen(context, createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as unknown
      const one = (call: { id: number; method: string; params: Array<{ data?: string }> }) => {
        const result = answer(call.method, call.params[0]?.data)
        return { jsonrpc: '2.0', id: call.id, ...(result === null ? { error: { code: 3, message: 'execution reverted', data: '0x' } } : { result }) }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body as never)))
    })
  }))
  // Retail prices come from the internet; no test does.
  const realFetch = globalThis.fetch
  context.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => (
    String(input instanceof Request ? input.url : input).startsWith('http://127.0.0.1:') ? realFetch(input, init) : Promise.reject(new Error('offline'))))
  const dir = mkdtempSync(join(tmpdir(), 'antseed-activity-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ buyer: { proxyPort: buyerPort }, payments: { crypto: { chainId: 'base-local', rpcUrl: `http://127.0.0.1:${rpcPort}`, fallbackRpcUrls: [] } } }))
  const log = context.mock.method(console, 'log', () => {})
  const program = new Command().option('--data-dir <path>', '', dir).option('--config <path>', '', configPath)
  registerBuyerActivityCommand(program.command('buyer'))
  await program.parseAsync(['buyer', 'activity', ...args], { from: 'user' })
  // eslint-disable-next-line no-control-regex
  return log.mock.calls.map((call) => call.arguments.join(' ')).join('\n').replace(/\u001b\[\d+m/g, '')
}

const row = (n: number, status: string, cumulativeSigned = '0') => ({ channelId: id(n), peerId: `${n % 10}`.repeat(40), seller: SELLER, buyer: BUYER, status, cumulativeSigned, reservedAt: n })

test('buyer activity lists a channel the buyer retired while the chain holds its reserve (#1463)', async (context) => {
  const output = await activity(context, [row(1, 'active', '10000'), row(2, 'ghost', '500000'), row(3, 'settled'), row(4, 'ghost'), row(5, 'ghost'), row(6, 'timeout')], {
    [id(1)]: { status: 1 },
    [id(2)]: { status: 1, settled: 250_000n },
    [id(3)]: { status: 1, closeRequestedAt: 1_700_000_000n },
    [id(4)]: { status: 2 },
    // 5: the seller never opened it.
    [id(6)]: { status: 1, settled: 1_000_000n },
  })
  assert.match(output, /Active channels +\$2\.49 locked/)
  assert.match(output, new RegExp(`closing +\\$1\\.00 locked\n +${id(3)}`))
  assert.match(output, new RegExp(`active +\\$0\\.50 locked\n +${id(2)}`))
  // Not the closed one, the one never opened, or the one settled in full.
  assert.deepEqual(output.match(/0x0{60}\d{4}/g), [id(3), id(1), id(2)])
  assert.doesNotMatch(output, /no on-chain record/)
})

test('buyer activity finds a held reserve behind a long history', async (context) => {
  const history = Array.from({ length: 500 }, (_, index) => row(index + 10, 'settled'))
  const chain = Object.fromEntries(history.map((entry) => [entry.channelId, { status: 2 }]))
  const report = JSON.parse(await activity(context, [...history, row(1, 'ghost')], { ...chain, [id(1)]: { status: 1 } }, ['--json'])) as { channels: Array<Record<string, unknown>> }
  assert.deepEqual(report.channels.map((channel) => [channel['channelId'], channel['status'], channel['lockedBaseUnits']]), [[id(1), 'active', '1000000']])
})
