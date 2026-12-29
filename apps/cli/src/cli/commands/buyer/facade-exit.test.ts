import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { loadOrCreateIdentity } from '@antseed/node'
import { Command } from 'commander'
import { Interface, Transaction } from 'ethers'
import { registerBuyerActivityCommand } from './activity.js'
import { registerBuyerChannelsCommand } from './channels.js'

/** A seller's facade, which names the channels contract and has no buyer method. */
const FACADE = `0x${'f1'.repeat(20)}`
/** The registry has moved on from this channels contract, so the deposits contract takes no release from it. */
const OTHER = `0x${'c1'.repeat(20)}`
const UNDERLYING = `0x${'c2'.repeat(20)}`
const REGISTRY = `0x${'e1'.repeat(20)}`
const DEPOSITS = `0x${'d1'.repeat(20)}`
/** One of the first deployments: no registry, it names the channels contract itself. */
const OLD_DEPOSITS = `0x${'d0'.repeat(20)}`
const ID = `0x${'e7'.repeat(32)}`
const HASH = `0x${'00'.repeat(32)}`
const ABI = new Interface([
  'function channelsAddress() view returns (address)',
  'function registry() view returns (address)',
  'function channelsContract() view returns (address)',
  'function channels() view returns (address)',
  'function channels(bytes32) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
  'function getOperator(address) view returns (address)',
  'function requestClose(bytes32)',
  'function withdraw(bytes32)',
])

const CHANNELS = ABI.getFunction('channels(bytes32)')!.selector

async function listen(context: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => { server.close(); server.closeAllConnections() })
  return (server.address() as AddressInfo).port
}

for (const [configured, deposits, where] of [
  [FACADE, DEPOSITS, 'behind the configured facade'],
  [OTHER, DEPOSITS, 'on the contract that replaced the configured one'],
  [UNDERLYING, OLD_DEPOSITS, 'beside a deposits contract without a registry'],
] as const) test(`a retired channel ${where} is listed, closed and withdrawn there`, async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-facade-exit-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const buyer = (await loadOrCreateIdentity(dir)).wallet.address
  const channel = { closeRequestedAt: 0n, status: 1 }
  const sent: Array<[string | undefined, string | undefined]> = []

  const call = ({ to, data }: { to: string; data: string }): string | null => {
    const method = ABI.parseTransaction({ data })?.name
    const target = to.toLowerCase()
    if (target === FACADE && method === 'channelsAddress') return ABI.encodeFunctionResult(method, [UNDERLYING])
    if (target === REGISTRY && data === ABI.encodeFunctionData('channels()')) return ABI.encodeFunctionResult('channels()', [UNDERLYING])
    if (target === DEPOSITS && method === 'registry') return ABI.encodeFunctionResult(method, [REGISTRY])
    if (target === OLD_DEPOSITS && method === 'channelsContract') return ABI.encodeFunctionResult(method, [UNDERLYING])
    if (target === deposits && method === 'getOperator') return ABI.encodeFunctionResult(method, [buyer])
    // The replaced contract holds a channel with this id too; an exit there would revert.
    if (target === OTHER && data.startsWith(CHANNELS)) return ABI.encodeFunctionResult(CHANNELS, [buyer, FACADE, 9_000_000n, 0n, HASH, 0n, 0n, 0n, 1])
    if (target === UNDERLYING && data.startsWith(CHANNELS)) return ABI.encodeFunctionResult(CHANNELS, [buyer, FACADE, 1_000_000n, 0n, HASH, 0n, 0n, channel.closeRequestedAt, channel.status])
    return null
  }
  const send = (raw: string): string => {
    const tx = Transaction.from(raw)
    const method = ABI.parseTransaction({ data: tx.data })?.name
    sent.push([tx.to?.toLowerCase(), method])
    // The chain carries out what reaches the real contract; the grace period is over at once.
    if (tx.to?.toLowerCase() === UNDERLYING && method === 'requestClose') channel.closeRequestedAt = BigInt(Math.floor(Date.now() / 1000) - 901)
    if (tx.to?.toLowerCase() === UNDERLYING && method === 'withdraw') channel.status = 3
    return tx.hash!
  }
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'eth_chainId': return '0x7a69'
      case 'eth_getCode': return '0x'
      case 'eth_call': return call(params[0] as { to: string; data: string })
      case 'eth_blockNumber': return '0x1'
      case 'eth_getTransactionCount': return `0x${sent.length.toString(16)}`
      case 'eth_estimateGas': return '0x5208'
      case 'eth_getBlockByNumber': return {
        hash: HASH, parentHash: HASH, number: '0x1', timestamp: '0x1', nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: DEPOSITS, extraData: '0x', baseFeePerGas: '0x1', transactions: [],
      }
      case 'eth_sendRawTransaction': return send(params[0] as string)
      case 'eth_getTransactionReceipt': return {
        transactionHash: params[0], transactionIndex: '0x0', blockHash: HASH, blockNumber: '0x1', from: buyer, to: UNDERLYING, contractAddress: null,
        cumulativeGasUsed: '0x5208', gasUsed: '0x5208', effectiveGasPrice: '0x1', logs: [], logsBloom: `0x${'00'.repeat(256)}`, status: '0x1', type: '0x0',
      }
      default: return null
    }
  }
  const rpcPort = await listen(context, createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      const one = ({ id, method, params }: { id: number; method: string; params: unknown[] }) => {
        const result = answer(method, params)
        return { jsonrpc: '2.0', id, ...(result === null ? { error: { code: 3, message: 'execution reverted', data: '0x' } } : { result }) }
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as unknown
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body as never)))
    })
  }))
  const row = { channelId: ID, peerId: '1'.repeat(40), seller: FACADE, buyer, status: 'ghost', cumulativeSigned: '0', reservedAt: 1 }
  const buyerPort = await listen(context, createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url?.startsWith('/_antseed/channels') ? { channels: [row] } : { totals: null }))
  }))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ buyer: { proxyPort: buyerPort }, payments: { crypto: {
    chainId: 'base-local', rpcUrl: `http://127.0.0.1:${rpcPort}`, channelsContractAddress: configured, depositsContractAddress: deposits,
  } } }))
  // Retail prices come from the internet; no test does.
  const realFetch = globalThis.fetch
  context.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => (
    String(input instanceof Request ? input.url : input).startsWith('http://127.0.0.1:') ? realFetch(input, init) : Promise.reject(new Error('offline'))))
  context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`process.exit(${code})`) })
  const log = context.mock.method(console, 'log', () => {})
  const run = async (...args: string[]): Promise<Record<string, unknown>> => {
    const program = new Command().option('--data-dir <path>', '', dir).option('--config <path>', '', configPath)
    const buyerCmd = program.command('buyer')
    registerBuyerActivityCommand(buyerCmd)
    registerBuyerChannelsCommand(buyerCmd)
    await program.parseAsync(['buyer', ...args, '--json'], { from: 'user' })
    return JSON.parse(String(log.mock.calls.at(-1)!.arguments[0])) as Record<string, unknown>
  }
  const listed = async () => ((await run('activity'))['channels'] as Array<{ channelId: string; status: string }>).map(({ channelId, status }) => [channelId, status])

  assert.deepEqual(await listed(), [[ID, 'active']])
  await run('channels', 'request-close', ID)
  assert.deepEqual(await listed(), [[ID, 'closing']])
  await run('channels', 'withdraw', ID)
  assert.deepEqual(sent, [[UNDERLYING, 'requestClose'], [UNDERLYING, 'withdraw']])
  assert.deepEqual(await listed(), [])
})

test('exits ignore a rotating configured channels contract and fail closed when deposits names none', async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-rotating-exit-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const buyer = (await loadOrCreateIdentity(dir)).wallet.address
  const rotating = `0x${'f2'.repeat(20)}`
  const unconfiguredDeposits = `0x${'d2'.repeat(20)}`
  const secondId = `0x${'e8'.repeat(32)}`
  let rotatingIndex = 0
  const channels = new Map<string, { closeRequestedAt: bigint; status: number }>([
    [ID, { closeRequestedAt: 0n, status: 1 }],
    [secondId, { closeRequestedAt: BigInt(Math.floor(Date.now() / 1000) - 901), status: 1 }],
  ])
  const sent: Array<[string | undefined, string | undefined]> = []

  const call = ({ to, data }: { to: string; data: string }): string | null => {
    const method = ABI.parseTransaction({ data })?.name
    const target = to.toLowerCase()
    if (target === rotating && method === 'channelsAddress') {
      rotatingIndex += 1
      return ABI.encodeFunctionResult(method, [`0x${rotatingIndex.toString(16).padStart(40, '0')}`])
    }
    if (target === REGISTRY && data === ABI.encodeFunctionData('channels()')) return ABI.encodeFunctionResult('channels()', [UNDERLYING])
    if (target === DEPOSITS && method === 'registry') return ABI.encodeFunctionResult(method, [REGISTRY])
    if (target === DEPOSITS && method === 'getOperator') return ABI.encodeFunctionResult(method, [buyer])
    if (target === UNDERLYING && data.startsWith(CHANNELS)) {
      const [channelId] = ABI.decodeFunctionData('channels(bytes32)', data) as unknown as [string]
      const record = channels.get(channelId.toLowerCase()) ?? { closeRequestedAt: 0n, status: 0 }
      return ABI.encodeFunctionResult(CHANNELS, [buyer, rotating, 1_000_000n, 0n, HASH, 0n, 0n, record.closeRequestedAt, record.status])
    }
    return null
  }
  const send = (raw: string): string => {
    const tx = Transaction.from(raw)
    const parsed = ABI.parseTransaction({ data: tx.data })
    const target = tx.to?.toLowerCase()
    sent.push([target, parsed?.name])
    if (target === UNDERLYING && parsed?.args[0]) {
      const entry = channels.get(String(parsed.args[0]).toLowerCase())
      if (entry && parsed.name === 'requestClose') entry.closeRequestedAt = BigInt(Math.floor(Date.now() / 1000) - 901)
      if (entry && parsed.name === 'withdraw') entry.status = 3
    }
    return tx.hash!
  }
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'eth_chainId': return '0x7a69'
      case 'eth_getCode': return '0x'
      case 'eth_call': return call(params[0] as { to: string; data: string })
      case 'eth_blockNumber': return '0x1'
      case 'eth_getTransactionCount': return `0x${sent.length.toString(16)}`
      case 'eth_estimateGas': return '0x5208'
      case 'eth_getBlockByNumber': return {
        hash: HASH, parentHash: HASH, number: '0x1', timestamp: '0x1', nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: DEPOSITS, extraData: '0x', baseFeePerGas: '0x1', transactions: [],
      }
      case 'eth_sendRawTransaction': return send(params[0] as string)
      case 'eth_getTransactionReceipt': return {
        transactionHash: params[0], transactionIndex: '0x0', blockHash: HASH, blockNumber: '0x1', from: buyer, to: UNDERLYING, contractAddress: null,
        cumulativeGasUsed: '0x5208', gasUsed: '0x5208', effectiveGasPrice: '0x1', logs: [], logsBloom: `0x${'00'.repeat(256)}`, status: '0x1', type: '0x0',
      }
      default: return null
    }
  }
  const rpcPort = await listen(context, createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      const one = ({ id, method, params }: { id: number; method: string; params: unknown[] }) => {
        const result = answer(method, params)
        return { jsonrpc: '2.0', id, ...(result === null ? { error: { code: 3, message: 'execution reverted', data: '0x' } } : { result }) }
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as unknown
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body as never)))
    })
  }))

  context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`process.exit(${code})`) })
  context.mock.method(console, 'log', () => {})
  context.mock.method(process.stderr, 'write', () => true)

  const runWith = async (depositsAddress: string, args: string[]): Promise<void> => {
    const configPath = join(dir, `config-${depositsAddress.slice(2, 6)}.json`)
    writeFileSync(configPath, JSON.stringify({
      payments: { crypto: { chainId: 'base-local', rpcUrl: `http://127.0.0.1:${rpcPort}`, channelsContractAddress: rotating, depositsContractAddress: depositsAddress } },
    }))
    const program = new Command().option('--data-dir <path>', '', dir).option('--config <path>', '', configPath)
    registerBuyerChannelsCommand(program.command('buyer'))
    await program.parseAsync(['buyer', 'channels', ...args, '--json'], { from: 'user' })
  }

  await runWith(DEPOSITS, ['request-close', ID])
  await runWith(DEPOSITS, ['withdraw', ID])
  assert.deepEqual(sent, [[UNDERLYING, 'requestClose'], [UNDERLYING, 'withdraw']])

  for (const step of ['request-close', 'withdraw'] as const) {
    await assert.rejects(runWith(unconfiguredDeposits, [step, secondId]), /process\.exit\(1\)/)
  }
  assert.equal(sent.length, 2)
})
