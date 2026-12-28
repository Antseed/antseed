import assert from 'node:assert/strict'
import test from 'node:test'
import { JsonRpcProvider, Transaction, Wallet, type BaseWallet, type TransactionLike } from 'ethers'
import { publicKeyFromTransactions } from './chain-keys.js'

const CHAIN_ID = 31_337

/** An RPC that knows these transactions, read through the real ethers provider. */
function rpc(transactions: Transaction[]): JsonRpcProvider & { asked: string[] } {
  const provider = new JsonRpcProvider('http://127.0.0.1:1', CHAIN_ID, { staticNetwork: true })
  const asked: string[] = []
  provider.send = async (method, params) => {
    assert.equal(method, 'eth_getTransactionByHash')
    const [hash] = params as [string]
    asked.push(hash)
    const found = transactions.find((transaction) => transaction.hash === hash)
    if (!found) return null
    const { r, s, yParity, v } = found.signature!
    const hex = (value: bigint | number | null) => (value === null ? undefined : `0x${value.toString(16)}`)
    return {
      hash, type: hex(found.type), from: found.from, to: found.to, nonce: hex(found.nonce), gas: hex(found.gasLimit), value: hex(found.value),
      input: found.data, chainId: hex(found.chainId), blockHash: `0x${'11'.repeat(32)}`, blockNumber: '0x1', transactionIndex: '0x0',
      gasPrice: hex(found.gasPrice ?? found.maxFeePerGas), maxFeePerGas: hex(found.maxFeePerGas), maxPriorityFeePerGas: hex(found.maxPriorityFeePerGas),
      r, s, v: hex(found.type === 0 ? BigInt(v) + BigInt(CHAIN_ID) * 2n + 8n : yParity), ...(found.type === 0 ? {} : { yParity: hex(yParity), accessList: [] }),
    }
  }
  return Object.assign(provider, { asked })
}

async function sent(from: BaseWallet, nonce: number, fees: TransactionLike = { type: 2, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }): Promise<Transaction> {
  return Transaction.from(await from.signTransaction({
    chainId: CHAIN_ID, to: `0x${'ab'.repeat(20)}`, nonce, gasLimit: 100_000n, data: '0x1234', value: 0n, ...fees,
  }))
}

const events = (transactions: Transaction[]) => transactions.map(({ hash }) => ({ transactionHash: hash! }))

test('the public key comes from a transaction the auditor sent itself', async (t) => {
  const auditor = Wallet.createRandom()
  const other = Wallet.createRandom()
  for (const fees of [undefined, { type: 0, gasPrice: 10n }]) {
    const own = await sent(auditor, 0, fees)
    const relayed = await sent(other, 0, fees)
    const provider = rpc([own, relayed])
    t.after(() => provider.destroy())
    assert.equal(await publicKeyFromTransactions(provider, auditor.address, events([own, relayed])), auditor.signingKey.compressedPublicKey)
    assert.equal(await publicKeyFromTransactions(provider, auditor.address, events([relayed])), null)
  }
})

test('an auditor that never sends its own transactions costs a limited number of reads', async (t) => {
  const other = Wallet.createRandom()
  const relayed = await Promise.all(Array.from({ length: 30 }, (_, nonce) => sent(other, nonce)))
  const provider = rpc(relayed)
  t.after(() => provider.destroy())
  // One transaction has several events.
  assert.equal(await publicKeyFromTransactions(provider, Wallet.createRandom().address, events(relayed.flatMap((one) => [one, one]))), null)
  assert.deepEqual(provider.asked, relayed.slice(-20).reverse().map(({ hash }) => hash))
})
