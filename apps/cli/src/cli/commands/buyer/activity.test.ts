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
/** A seller that is a contract, with its channels on a contract of its own. */
const FACADE = `0x${'f1'.repeat(20)}`
const OWN_CHANNELS = `0x${'c2'.repeat(20)}`
/** Another, whose own contract cannot be read. */
const BROKEN_FACADE = `0x${'f2'.repeat(20)}`
const BROKEN_CHANNELS = `0x${'c3'.repeat(20)}`
const PROBE = new Interface(['function channelsAddress() view returns (address)', 'function registry() view returns (address)', 'function channels() view returns (address)'])
/** Each run has deposits of its own: the channels contract found for them is remembered. */
let runs = 0
const id = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`
interface OnChain { status: number; deposit?: bigint; settled?: bigint; closeRequestedAt?: bigint; elsewhere?: true; unreadable?: true }

async function listen(context: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => { server.close(); server.closeAllConnections() })
  return (server.address() as AddressInfo).port
}

/** Runs `antseed buyer activity` against a buyer listing `rows` and an RPC that knows `chain` (null: it is down). */
async function activity(context: TestContext, rows: Array<Record<string, unknown>>, chain: Record<string, OnChain> | null, args: string[] = [], channelsContractAddress?: string, failedProbes = 0): Promise<string> {
  const buyerPort = await listen(context, createServer((req, res) => {
    const body = req.url?.startsWith('/_antseed/channels') ? { channels: rows } : { totals: null }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }))
  const answer = (method: string, params: Array<{ to?: string; data?: string }>): string | null => {
    if (method === 'eth_chainId' || method === 'net_version') return '0x7a69'
    if (method === 'eth_getCode') return '0x01'
    const data = params[0]?.data
    if (data?.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) {
      const results = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]].map((call) => answer('eth_call', [{ to: call.target as string, data: call.callData as string }]))
      return MULTICALL.encodeFunctionResult('aggregate3', [results.map((result) => [result !== null, result ?? '0x'])])
    }
    if (data === PROBE.encodeFunctionData('channelsAddress') && params[0]?.to?.toLowerCase() === FACADE) return PROBE.encodeFunctionResult('channelsAddress', [OWN_CHANNELS])
    if (data === PROBE.encodeFunctionData('channelsAddress') && params[0]?.to?.toLowerCase() === BROKEN_FACADE) return PROBE.encodeFunctionResult('channelsAddress', [BROKEN_CHANNELS])
    if (data === PROBE.encodeFunctionData('registry')) return PROBE.encodeFunctionResult('registry', [SELLER])
    if (data === PROBE.encodeFunctionData('channels')) return PROBE.encodeFunctionResult('channels', [channelsContractAddress ? OWN_CHANNELS : BUYER])
    // A facade names the channels contract but keeps no channels itself.
    if (params[0]?.to?.toLowerCase() === FACADE) return null
    if (method !== 'eth_call' || !data?.startsWith(CHANNELS.getFunction('channels')!.selector)) return null
    const known = chain![CHANNELS.decodeFunctionData('channels', data)[0] as string]
    const state = known && (!known.elsewhere || params[0]?.to?.toLowerCase() === OWN_CHANNELS) ? known : { status: 0 }
    return CHANNELS.encodeFunctionResult('channels', [BUYER, SELLER, state.deposit ?? 1_000_000n, state.settled ?? 0n, id(0), 0n, 0n, state.closeRequestedAt ?? 0n, state.status])
  }
  const rpcPort = await listen(context, createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      if (!chain) { res.writeHead(503).end(); return }
      const sent = Buffer.concat(chunks).toString()
      if (sent.includes(PROBE.encodeFunctionData('registry')) && failedProbes-- > 0) { res.writeHead(503).end(); return }
      if (sent.toLowerCase().includes(BROKEN_CHANNELS.slice(2))) { res.writeHead(503).end(); return }
      if (Object.keys(chain).some((channelId) => chain[channelId]!.unreadable && sent.includes(channelId.slice(2)))) { res.writeHead(503).end(); return }
      const body = JSON.parse(sent) as unknown
      const one = (call: { id: number; method: string; params: Array<{ data?: string }> }) => {
        const result = answer(call.method, call.params)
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
  writeFileSync(configPath, JSON.stringify({ buyer: { proxyPort: buyerPort }, payments: { crypto: { chainId: 'base-local', rpcUrl: `http://127.0.0.1:${rpcPort}`, fallbackRpcUrls: [`http://127.0.0.1:${rpcPort}/fallback`], channelsContractAddress, depositsContractAddress: `0x${String(++runs).padStart(40, 'd')}` } } }))
  const log = context.mock.method(console, 'log', () => {})
  const program = new Command().option('--data-dir <path>', '', dir).option('--config <path>', '', configPath)
  registerBuyerActivityCommand(program.command('buyer'))
  await program.parseAsync(['buyer', 'activity', ...args], { from: 'user' })
  // eslint-disable-next-line no-control-regex
  return log.mock.calls.map((call) => call.arguments.join(' ')).join('\n').replace(/\u001b\[\d+m/g, '')
}

const row = (n: number, status: string, cumulativeSigned = '0') => ({ channelId: id(n), peerId: `${n % 10}`.repeat(40), seller: SELLER, buyer: BUYER, status, cumulativeSigned, reservedAt: n })

test('buyer activity lists a channel the buyer retired while the chain holds it open (#1463)', async (context) => {
  const output = await activity(context, [row(1, 'active', '10000'), row(2, 'ghost', '1000000'), row(3, 'settled'), row(4, 'ghost'), row(5, 'ghost')], {
    [id(1)]: { status: 1 },
    [id(2)]: { status: 1, settled: 250_000n },
    [id(3)]: { status: 1, closeRequestedAt: 1_700_000_000n },
    [id(4)]: { status: 2 },
    // 5: the seller never opened it.
  })
  assert.match(output, /Active channels +\$2\.75 locked/)
  assert.match(output, /\$1\.00 locked \(\$0\.01 signed, not settled\)/)
  assert.match(output, /closing +\$1\.00 locked/)
  // Signed away in full, not settled: the seller may still claim it.
  assert.match(output, /\$0\.75 locked \(\$0\.75 signed, not settled\)/)
  // Not the settled channel, nor the one the seller never opened.
  assert.deepEqual(output.match(/0x0{60}\d{4}/g), [id(3), id(1), id(2)])
  assert.doesNotMatch(output, /could not be checked/)
  // `channels close` refuses the ones the buyer retired, and the close of 3 is requested already.
  assert.deepEqual(output.match(/0x\S+(?=  \(only `request-close` closes this one\))/g), [id(2)])
})

test('buyer activity points to the withdrawal, not to another close request, once a close is requested', async (context) => {
  const now = BigInt(Math.floor(Date.now() / 1000))
  const output = await activity(context, [row(1, 'ghost'), row(2, 'ghost'), row(3, 'active')], {
    [id(1)]: { status: 1, closeRequestedAt: now - 901n },
    [id(2)]: { status: 1, closeRequestedAt: now - 300n },
    [id(3)]: { status: 1, closeRequestedAt: now - 901n },
  })
  assert.deepEqual(output.match(/0x\S+  \(.*\)/g)?.sort(), [
    `${id(1)}  (close requested, \`withdraw\` it now)`,
    `${id(2)}  (close requested, \`withdraw\` it in about 10 minutes)`,
    `${id(3)}  (close requested, \`withdraw\` it now)`,
  ])
})

test('buyer activity says when channels could not be checked, and keeps the buyer\'s own list', async (context) => {
  const output = await activity(context, [row(1, 'active', '10000'), row(2, 'ghost', '1000000')], null)
  assert.match(output, /2 channels could not be checked on-chain/)
  assert.match(output, /locked amount unavailable/)
})

test('buyer activity finds a held reserve behind a long history', async (context) => {
  const history = Array.from({ length: 2_000 }, (_, index) => row(index + 10, 'settled'))
  const chain = Object.fromEntries(history.map((entry) => [entry.channelId, { status: 2 }]))
  const output = await activity(context, [...history, row(1, 'ghost')], { ...chain, [id(1)]: { status: 1 } }, ['--json'])
  const report = JSON.parse(output) as { channels: Array<{ channelId: string; status: string }>; uncheckedChannels: number }
  assert.deepEqual([report.channels.map((channel) => [channel.channelId, channel.status]), report.uncheckedChannels], [[[id(1), 'active']], 0])
})

test('buyer activity leaves out a retired channel on a seller\'s own contract, which cannot return its funds', async (context) => {
  const output = await activity(context, [{ ...row(1, 'active'), seller: FACADE }, { ...row(2, 'ghost'), seller: FACADE }], {
    [id(1)]: { status: 1, elsewhere: true },
    [id(2)]: { status: 1, elsewhere: true },
  })
  assert.match(output, /Active channels\n/)
  assert.deepEqual(output.match(/0x0{60}\d{4}/g), [id(1)])
  assert.match(output, /\(only `close` closes this one\)/)
  assert.doesNotMatch(output, /request-close/)
  assert.doesNotMatch(output, /could not be checked/)
})

test('buyer activity keeps what it read when one part of a long history fails', async (context) => {
  const history = Array.from({ length: 80 }, (_, index) => row(index + 10, 'settled'))
  const output = await activity(context, [...history, row(1, 'ghost')], { [id(10)]: { status: 2, unreadable: true }, [id(1)]: { status: 1 } })
  assert.match(output, /80 channels could not be checked on-chain/)
  assert.deepEqual(output.match(/0x0{60}\d{4}/g), [id(1)])
})

test('buyer activity reads the channels behind a facade configured as the channels contract, though the first endpoint fails the lookup', async (context) => {
  const output = await activity(context, [row(1, 'active'), row(2, 'ghost')], { [id(1)]: { status: 1, elsewhere: true }, [id(2)]: { status: 1, elsewhere: true } }, [], FACADE, 1)
  assert.match(output, /Active channels +\$2\.00 locked/)
  assert.doesNotMatch(output, /could not be checked/)
})

test('buyer activity keeps a working seller\'s answer when a retired seller\'s own contract cannot be read', async (context) => {
  const output = await activity(context, [{ ...row(1, 'active'), seller: FACADE }, { ...row(2, 'ghost'), seller: BROKEN_FACADE }], { [id(1)]: { status: 2, elsewhere: true } })
  assert.match(output, /No active channels/)
  assert.doesNotMatch(output, /could not be checked/)
})

test('buyer activity does not count what only a seller\'s own contract holds as locked', async (context) => {
  const rows = [row(1, 'active'), { ...row(2, 'active', '1000000'), seller: FACADE }]
  const chain: Record<string, OnChain> = { [id(1)]: { status: 1, deposit: 500_000n }, [id(2)]: { status: 1, elsewhere: true } }
  const output = await activity(context, rows, chain)
  assert.match(output, /Active channels +\$0\.50 locked\n/)
  assert.match(output, /active +\$1\.00 on the seller's own contract, not in your deposits\n.*\(only `close` closes this one\)/)
  const report = JSON.parse(await activity(context, rows, chain, ['--json'])) as { channels: Array<Record<string, unknown>> }
  assert.deepEqual(report.channels.map((channel) => [channel['channelId'], channel['onChainReserveBaseUnits'], channel['inDeposits']]), [[id(1), '500000', true], [id(2), '1000000', false]])
})
