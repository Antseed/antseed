/** The real wallet and chain client on a stub RPC: every transaction is mined at once. */
import { Transaction, type JsonRpcProvider, type TransactionReceipt } from 'ethers';
import { vi } from 'vitest';

/** `before` runs ahead of each answer: wait in it to hold a read, or throw to fail it. `legacy`: a chain without a base fee. Returns the transactions sent. */
export function stubWalletRpc(client: { provider: unknown }, before: (method: string, params: any[]) => Promise<void> | void, legacy = false): Transaction[] {
  const provider = client.provider as JsonRpcProvider;
  const block = {
    number: '0x1', hash: '0x' + '11'.repeat(32), parentHash: '0x' + '22'.repeat(32), timestamp: '0x1', nonce: '0x0000000000000000', difficulty: '0x0',
    gasLimit: '0x1c9c380', gasUsed: '0x0', miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: legacy ? null : '0x4c4b40', transactions: [],
  };
  const sent: Transaction[] = [];
  vi.spyOn(provider, 'send').mockImplementation(async (method, params) => {
    await before(method, params as any[]);
    switch (method) {
      case 'eth_getTransactionCount': return '0x7';
      case 'eth_estimateGas': return '0x5208';
      case 'eth_getBlockByNumber': return block;
      case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0xf4240';
      case 'eth_feeHistory': return { reward: [] };
      case 'eth_blockNumber': return '0x1';
      case 'eth_sendRawTransaction': {
        const tx = Transaction.from((params as string[])[0]!);
        sent.push(tx);
        return tx.hash;
      }
      default: throw new Error(`unexpected ${method}`);
    }
  });
  vi.spyOn(provider, 'getTransactionReceipt').mockImplementation(async (hash) => ({ hash, status: 1 }) as unknown as TransactionReceipt);
  return sent;
}
