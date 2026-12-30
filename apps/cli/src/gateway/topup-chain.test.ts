import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AbiCoder, Interface, zeroPadValue, type AbstractProvider } from 'ethers'
import { usdcTopupChain, type TopupPaymentOnChain } from './topup-chain.js'

const USDC = '0x' + '0c'.repeat(20)
const OTHER_TOKEN = '0x' + '0d'.repeat(20)
const PAYER = '0x' + '33'.repeat(20)
const WALLET = '0x' + 'aa'.repeat(20)
const ELSEWHERE = '0x' + 'ee'.repeat(20)
const NONCE = '0x' + '44'.repeat(32)
const TX = '0x' + '77'.repeat(32)

const events = new Interface([
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])

interface FakeLog { address: string; topics: string[]; data: string; index: number; transactionHash: string }

function log(address: string, name: string, args: unknown[], index: number): FakeLog {
  const encoded = events.encodeEventLog(name, args)
  return { address, topics: encoded.topics, data: encoded.data, index, transactionHash: TX }
}

const used = (index: number) => log(USDC, 'AuthorizationUsed', [PAYER, NONCE], index)
const transfer = (index: number, to = WALLET, value = 5_000_000n, token = USDC) => log(token, 'Transfer', [PAYER, to, value], index)

const payment: TopupPaymentOnChain = { payer: PAYER, payTo: WALLET, value: 5_000_000n, nonce: NONCE, validBefore: 2_000, fromBlock: 90 }

/** A provider for one block: the nonce's state there, the logs, and the receipt of TX (null: not served). */
function provider(options: { used: boolean; timestamp?: number; logs?: FakeLog[]; receiptLogs?: FakeLog[] | null }) {
  const blockTags: unknown[] = []
  const ranges: Array<{ fromBlock: unknown; toBlock: unknown }> = []
  const fake = {
    getBlockNumber: async () => 100,
    getBlock: async () => ({ number: 100, timestamp: options.timestamp ?? 1_000 }),
    call: async (tx: { blockTag?: unknown }) => {
      blockTags.push(tx.blockTag)
      return AbiCoder.defaultAbiCoder().encode(['bool'], [options.used])
    },
    getLogs: async (filter: { topics: string[]; fromBlock: unknown; toBlock: unknown }) => {
      ranges.push({ fromBlock: filter.fromBlock, toBlock: filter.toBlock })
      return (options.logs ?? []).filter((entry) => entry.topics[0] === filter.topics[0]
        && entry.topics[1] === zeroPadValue(PAYER, 32) && entry.topics[2] === NONCE)
    },
    getTransactionReceipt: async () => (options.receiptLogs === null ? null : { status: 1, logs: options.receiptLogs ?? [] }),
    resolveName: async (name: string) => name,
  }
  return { chain: usdcTopupChain(fake as unknown as AbstractProvider, USDC), blockTags, ranges }
}

test('a used authorization pays only through the transfer USDC made with it', async () => {
  const paid = provider({ used: true, logs: [used(3)], receiptLogs: [transfer(1, ELSEWHERE), used(3), transfer(4)] })
  assert.deepEqual(await paid.chain.outcome(payment), { state: 'paid', transaction: TX })
  assert.deepEqual(paid.ranges[0], { fromBlock: 90, toBlock: 100 })

  // The matching transfer exists, but not as the one this authorization made.
  for (const receiptLogs of [
    [transfer(1), used(3), transfer(4, ELSEWHERE)],
    [used(3), transfer(4, WALLET, 4_000_000n)],
    [used(3), transfer(4, WALLET, 5_000_000n, OTHER_TOKEN), transfer(5)],
    [used(3)],
  ]) {
    const other = provider({ used: true, logs: [used(3)], receiptLogs })
    assert.deepEqual(await other.chain.outcome(payment), { state: 'not-paid', reason: 'used-otherwise' })
  }
})

test('a cancelled authorization never pays; a used one whose logs are not served yet is unknown', async () => {
  const cancelled = provider({ used: true, logs: [log(USDC, 'AuthorizationCanceled', [PAYER, NONCE], 2)] })
  assert.deepEqual(await cancelled.chain.outcome(payment), { state: 'not-paid', reason: 'cancelled' })
  assert.deepEqual(await provider({ used: true }).chain.outcome(payment), { state: 'unknown' })
  assert.deepEqual(await provider({ used: true, logs: [used(3)], receiptLogs: null }).chain.outcome(payment), { state: 'unknown' })
})

test('an unused authorization is expired only at a block past its validBefore, read at that block', async () => {
  const open = provider({ used: false, timestamp: 1_999 })
  assert.deepEqual(await open.chain.outcome(payment), { state: 'open' })
  assert.deepEqual(open.blockTags, [100])
  assert.deepEqual(await provider({ used: false, timestamp: 2_000 }).chain.outcome(payment), { state: 'expired' })
})
