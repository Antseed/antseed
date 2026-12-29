import { describe, it, expect, vi } from 'vitest';
import { Interface, JsonRpcProvider, makeError, NonceManager, Wallet, type AbstractSigner, type InterfaceAbi, type TransactionReceipt, type TransactionRequest, type TransactionResponse } from 'ethers';
import { BaseEvmClient, ReceiptWaitTimeoutError, type BaseEvmClientOptions } from '../src/payments/evm/base-evm-client.js';
import { FreeUsageClient } from '../src/payments/evm/free-usage-client.js';
import { stubWalletRpc } from './helpers/stub-wallet-rpc.js';

class TestEvmClient extends BaseEvmClient {
  constructor(options?: BaseEvmClientOptions) {
    super('http://127.0.0.1:1', '0x' + 'aa'.repeat(20), undefined, undefined, options);
    vi.spyOn(this.provider, 'getTransactionReceipt')
      .mockImplementation(async (hash) => ({ hash, status: 1 }) as unknown as TransactionReceipt);
  }
  async waitFor(
    tx: Pick<TransactionResponse, 'hash' | 'from' | 'nonce'>,
    speedUp?: () => Promise<Pick<TransactionResponse, 'hash'> | null>,
  ): Promise<TransactionReceipt> {
    return this._waitForReceipt(tx, speedUp);
  }
  async exec(signer: AbstractSigner, abi: InterfaceAbi, method: string, ...args: unknown[]): Promise<string> {
    return this._execWrite(signer, abi, method, ...args);
  }
}

function signerSendingTo(
  sent: TransactionRequest[],
  address: string,
  estimateGas: () => Promise<bigint> = async () => 21_000n,
): AbstractSigner {
  const signer = {
    provider: undefined,
    getAddress: async () => address,
    connect() { return signer; },
    estimateGas,
    sendTransaction: async (tx: TransactionRequest): Promise<TransactionResponse> => {
      sent.push(tx);
      return { hash: '0x01', nonce: tx.nonce, from: address, wait: async () => ({ hash: '0x01' }) } as unknown as TransactionResponse;
    },
  };
  return signer as unknown as AbstractSigner;
}

const ABI = [
  'function transfer(address to, uint256 amount) external returns (bool)',
] as const;

describe('BaseEvmClient._execWrite', () => {
  it('applies a 30% buffer over estimateGas before sending the tx', async () => {
    const client = new TestEvmClient();

    // Stub the nonce read so we never touch the network.
    vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(42);

    const captured: TransactionRequest[] = [];
    const fakeSigner = {
      provider: client.provider,
      getAddress: async () => '0x' + 'bb'.repeat(20),
      connect() { return fakeSigner; },
      estimateGas: async (_tx: TransactionRequest) => 100_000n,
      sendTransaction: async (tx: TransactionRequest): Promise<TransactionResponse> => {
        captured.push(tx);
        return {
          hash: '0xdeadbeef',
          wait: async () => ({ hash: '0xdeadbeef' }),
        } as unknown as TransactionResponse;
      },
    } as unknown as AbstractSigner;

    const hash = await client.exec(
      fakeSigner,
      ABI as unknown as InterfaceAbi,
      'transfer',
      '0x' + '01'.repeat(20),
      100n,
    );

    expect(hash).toBe('0xdeadbeef');
    expect(captured.length).toBe(1);
    const sent = captured[0]!;
    // 100,000 * 130 / 100 = 130,000
    expect(sent.gasLimit).toBe(130_000n);
    expect(sent.nonce).toBe(42);
    expect(typeof sent.data).toBe('string');
    expect(sent.to?.toString().toLowerCase()).toBe('0x' + 'aa'.repeat(20));
  });

  it('reuses the nonce of a tx whose estimateGas reverted', async () => {
    const client = new TestEvmClient();
    vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(7);

    const fakeSigner = {
      provider: client.provider,
      getAddress: async () => '0x' + 'cc'.repeat(20),
      connect() { return fakeSigner; },
      estimateGas: async () => { throw new Error('execution reverted: not allowed'); },
      sendTransaction: async () => { throw new Error('should not be reached'); },
    } as unknown as AbstractSigner;

    await expect(
      client.exec(fakeSigner, ABI as unknown as InterfaceAbi, 'transfer', '0x' + '02'.repeat(20), 1n),
    ).rejects.toThrow(/execution reverted/);

    // The reverted tx never used nonce 7, so the next send gets it instead of leaving a gap.
    const sent: TransactionRequest[] = [];
    await client.exec(signerSendingTo(sent, '0x' + 'cc'.repeat(20)), ABI as unknown as InterfaceAbi, 'transfer', '0x' + '02'.repeat(20), 1n);
    expect(sent[0]!.nonce).toBe(7);
  });

  it('gives two clients signing with the same wallet different nonces', async () => {
    const channels = new TestEvmClient();
    const freeUsage = new TestEvmClient();
    vi.spyOn(channels.provider, 'getTransactionCount').mockResolvedValue(10);
    vi.spyOn(freeUsage.provider, 'getTransactionCount').mockResolvedValue(10);
    const sent: TransactionRequest[] = [];
    const signer = signerSendingTo(sent, '0x' + 'dd'.repeat(20));

    await Promise.all([
      channels.exec(signer, ABI as unknown as InterfaceAbi, 'transfer', '0x' + '03'.repeat(20), 1n),
      freeUsage.exec(signer, ABI as unknown as InterfaceAbi, 'transfer', '0x' + '04'.repeat(20), 1n),
    ]);

    expect(sent.map(tx => tx.nonce).sort()).toEqual([10, 11]);
  });

  it('does not reuse a nonce after another client\'s send fails', async () => {
    const channels = new TestEvmClient();
    const freeUsage = new TestEvmClient();
    const sent: TransactionRequest[] = [];
    // The pending count may lag behind txs already sent, as on a load-balanced RPC.
    vi.spyOn(channels.provider, 'getTransactionCount').mockResolvedValue(10);
    vi.spyOn(freeUsage.provider, 'getTransactionCount').mockResolvedValue(10);
    const address = '0x' + 'ee'.repeat(20);
    let finishChannelEstimate!: () => void;
    const slowEstimate = () => new Promise<bigint>(resolve => { finishChannelEstimate = () => resolve(21_000n); });
    const send = (client: TestEvmClient, signer: AbstractSigner) =>
      client.exec(signer, ABI as unknown as InterfaceAbi, 'transfer', '0x' + '06'.repeat(20), 1n);

    const channel = send(channels, signerSendingTo(sent, address, slowEstimate));
    const failing = send(freeUsage, signerSendingTo(sent, address, async () => { throw new Error('execution reverted'); }));
    const next = send(freeUsage, signerSendingTo(sent, address));
    await vi.waitFor(() => expect(finishChannelEstimate).toBeTypeOf('function'));
    finishChannelEstimate();

    await expect(failing).rejects.toThrow(/execution reverted/);
    await Promise.all([channel, next]);
    expect(sent.map(tx => tx.nonce)).toEqual([10, 11]);
  });
});

describe('BaseEvmClient nonce cursor', () => {
  it('trusts the pending count again once the cursor is stale, so dropped txs leave no gap', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const client = new TestEvmClient();
      const sent: TransactionRequest[] = [];
      const address = '0x' + '12'.repeat(20);
      const send = () => client.exec(signerSendingTo(sent, address), ABI as unknown as InterfaceAbi, 'transfer', '0x' + '07'.repeat(20), 1n);
      // The first txs are sent but then dropped: the pending count never moves past 20.
      vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(20);
      await send();
      await send();
      now += 61_000;
      await send();
      expect(sent.map((t) => t.nonce)).toEqual([20, 21, 20]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('BaseEvmClient speed-ups', () => {
  it('stops speeding up a dropped tx once its nonce went to a newer one', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      const provider = client.provider as JsonRpcProvider;
      vi.spyOn(provider, 'getBlock').mockResolvedValue({ baseFeePerGas: 5_000_000n } as never);
      vi.spyOn(provider, '_perform').mockImplementation(async (req) => {
        if (req.method === 'getPriorityFee') return '0xf4240';
        throw new Error(`unexpected ${req.method}`);
      });
      vi.spyOn(provider, 'send').mockRejectedValue(new Error('no fee history'));
      // Nothing ever mines, and the pending count never counts the sent txs.
      vi.spyOn(provider, 'getTransactionCount').mockResolvedValue(20);
      vi.mocked(provider.getTransactionReceipt).mockResolvedValue(null);
      const sent: TransactionRequest[] = [];
      const address = '0x' + '13'.repeat(20);
      const transfer = (amount: bigint) =>
        client.exec(signerSendingTo(sent, address), ABI as unknown as InterfaceAbi, 'transfer', '0x' + '08'.repeat(20), amount).catch(() => undefined);
      const iface = new Interface(ABI as unknown as InterfaceAbi);
      const amounts = () => sent.map((tx) => (iface.decodeFunctionData('transfer', tx.data as string)[1] as bigint));

      void transfer(1n);
      await vi.advanceTimersByTimeAsync(65_000);
      // A was sent and sped up twice, all on nonce 20, with rising tips.
      expect(amounts()).toEqual([1n, 1n, 1n]);
      expect(sent.map((tx) => tx.nonce)).toEqual([20, 20, 20]);
      expect(BigInt(sent[2]!.maxPriorityFeePerGas!)).toBeGreaterThan(BigInt(sent[1]!.maxPriorityFeePerGas!));

      // The cursor is stale, so B gets nonce 20; A must not replace it.
      void transfer(2n);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(amounts().slice(3).every((amount) => amount === 2n)).toBe(true);
      expect(sent.slice(3).map((tx) => tx.nonce).every((nonce) => nonce === 20)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BaseEvmClient speed-ups within a fee limit', () => {
  it('stops speeding up once a replacement would exceed the max fee per gas allowed', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      const provider = client.provider as JsonRpcProvider;
      vi.spyOn(provider, 'getBlock').mockResolvedValue({ baseFeePerGas: 5_000_000n } as never);
      vi.spyOn(provider, '_perform').mockResolvedValue('0xf4240'); // 0.001 gwei tip
      vi.spyOn(provider, 'send').mockRejectedValue(new Error('no fee history'));
      vi.spyOn(provider, 'getTransactionCount').mockResolvedValue(40);
      vi.mocked(provider.getTransactionReceipt).mockResolvedValue(null);
      const sent: TransactionRequest[] = [];
      // First send: max fee 0.011 gwei. One speed-up fits under 0.016 gwei; the next would not.
      void (client as unknown as { _execWriteWithin: (...args: unknown[]) => Promise<string> })
        ._execWriteWithin(signerSendingTo(sent, '0x' + '15'.repeat(20)), 16_000_000n, ABI as unknown as InterfaceAbi, 'transfer', '0x' + '0a'.repeat(20), 1n)
        .catch(() => undefined);
      await vi.advanceTimersByTimeAsync(130_000);
      expect(sent).toHaveLength(2);
      expect(BigInt(sent[1]!.maxFeePerGas!)).toBeLessThanOrEqual(16_000_000n);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BaseEvmClient speed-ups with nonce-managing signers', () => {
  it('never re-sends through a NonceManager, which would send the replacement on a new nonce', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      const provider = client.provider as JsonRpcProvider;
      vi.spyOn(provider, 'getBlock').mockResolvedValue({ baseFeePerGas: 5_000_000n } as never);
      vi.spyOn(provider, '_perform').mockResolvedValue('0xf4240');
      vi.spyOn(provider, 'send').mockRejectedValue(new Error('no fee history'));
      vi.spyOn(provider, 'getTransactionCount').mockResolvedValue(30);
      vi.mocked(provider.getTransactionReceipt).mockResolvedValue(null);
      const sent: TransactionRequest[] = [];
      class ManagedSigner extends NonceManager {
        override async getAddress() { return '0x' + '14'.repeat(20); }
        override connect() { return this; }
        override async estimateGas() { return 21_000n; }
        override async sendTransaction(tx: TransactionRequest): Promise<TransactionResponse> {
          // Like NonceManager: the signer's own nonce replaces the one asked for.
          sent.push({ ...tx, nonce: 77 });
          return { hash: '0x02', nonce: 77, from: '0x' + '14'.repeat(20) } as unknown as TransactionResponse;
        }
      }
      const signer = new ManagedSigner(signerSendingTo([], '0x' + '14'.repeat(20)));
      void client.exec(signer, ABI as unknown as InterfaceAbi, 'transfer', '0x' + '09'.repeat(20), 1n).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(130_000);
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BaseEvmClient._waitForReceipt', () => {
  const tx = { hash: '0xabc', from: '0x' + 'ff'.repeat(20), nonce: 3 };
  const receipt = (status: number) => ({ hash: tx.hash, status }) as unknown as TransactionReceipt;

  it('keeps polling through RPC timeouts instead of failing the wait', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      vi.mocked(client.provider.getTransactionReceipt)
        .mockRejectedValueOnce(makeError('request timeout', 'TIMEOUT'))
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(receipt(1));

      const waiting = client.waitFor(tx);
      await vi.advanceTimersByTimeAsync(4_000);

      await expect(waiting).resolves.toMatchObject({ hash: tx.hash, status: 1 });
      expect(client.provider.getTransactionReceipt).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws CALL_EXCEPTION when the tx reverted', async () => {
    const client = new TestEvmClient();
    vi.mocked(client.provider.getTransactionReceipt).mockResolvedValue(receipt(0));

    await expect(client.waitFor(tx)).rejects.toMatchObject({ code: 'CALL_EXCEPTION' });
  });

  it('sends a stuck tx again with higher fees, and returns whichever version mines', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(tx.nonce);
      vi.mocked(client.provider.getTransactionReceipt).mockImplementation(async (hash) =>
        hash === '0xfaster' ? ({ hash, status: 1 }) as unknown as TransactionReceipt : null);
      const speedUp = vi.fn(async () => ({ hash: '0xfaster' }));

      const waiting = client.waitFor(tx, speedUp);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(speedUp).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_000);

      await expect(waiting).resolves.toMatchObject({ hash: '0xfaster' });
      expect(speedUp).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Nonce checks run every 10 s from 8 s, and 4 s after one that finds the nonce used.
  it.each<[string, string[], number]>([
    ['confirms on a second used check 4 s after the first', ['used', 'used'], 12_000],
    ['repeats a confirming check whose read fails on the next poll', ['used', 'timeout', 'used'], 14_000],
    ['starts over after a check that finds the nonce unused', ['used', 'unused', 'used', 'used'], 22_000],
  ])('throws when another tx used the nonce: %s', async (_name, reads, dropAt) => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      vi.mocked(client.provider.getTransactionReceipt).mockResolvedValue(null);
      const readNonce = vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(tx.nonce + 1);
      for (const read of reads) {
        if (read === 'timeout') readNonce.mockRejectedValueOnce(makeError('request timeout', 'TIMEOUT'));
        else readNonce.mockResolvedValueOnce(read === 'used' ? tx.nonce + 1 : tx.nonce);
      }

      let outcome: unknown = 'pending';
      void client.waitFor(tx).then((r) => { outcome = r; }, (error: unknown) => { outcome = error; });
      await vi.advanceTimersByTimeAsync(dropAt - 1);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/dropped or replaced/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not call a mined tx dropped when one RPC node has its nonce and another not yet its receipt', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      // A load-balanced RPC: the nonce read reaches a node with the new block, the receipt reads
      // reach one that lags until just before the confirming check, 4 s after the first.
      const readReceipt = vi.mocked(client.provider.getTransactionReceipt);
      readReceipt.mockResolvedValue(null);
      const readNonce = vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(tx.nonce + 1);

      const settled = client.waitFor(tx).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(8_000); // The first nonce check, on poll 5.
      expect(readNonce).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(3_900);
      readReceipt.mockResolvedValue(receipt(1));
      await vi.advanceTimersByTimeAsync(100);
      expect(await settled).toMatchObject({ hash: tx.hash, status: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends no fee bump while a used nonce waits for its confirming check, and returns the receipt that comes', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      const startedAt = Date.now();
      // The nonce shows used from the check on poll 15 (28 s); the speed-up is due on poll 16 (30 s);
      // the receipt is readable from poll 17 (32 s).
      vi.mocked(client.provider.getTransactionReceipt).mockImplementation(async () =>
        Date.now() - startedAt < 32_000 ? null : receipt(1));
      vi.spyOn(client.provider, 'getTransactionCount').mockImplementation(async () =>
        Date.now() - startedAt < 28_000 ? tx.nonce : tx.nonce + 1);
      const speedUp = vi.fn(async () => ({ hash: '0xfaster' }));

      const settled = client.waitFor(tx, speedUp).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(34_000);

      expect(await settled).toMatchObject({ hash: tx.hash, status: 1 });
      expect(speedUp).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends the held fee bump once a later nonce check finds the nonce unused', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      const startedAt = Date.now();
      vi.mocked(client.provider.getTransactionReceipt).mockResolvedValue(null);
      // Used at the check on poll 15 (28 s) only: a node ahead of the others, then not.
      vi.spyOn(client.provider, 'getTransactionCount').mockImplementation(async () => {
        const at = Date.now() - startedAt;
        return at >= 28_000 && at < 30_000 ? tx.nonce + 1 : tx.nonce;
      });
      const speedUp = vi.fn(async () => ({ hash: '0xfaster' }));

      void client.waitFor(tx, speedUp).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(speedUp).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000); // The confirming check on poll 17 (32 s) finds it unused.
      expect(speedUp).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['returns it', 1, { hash: tx.hash, status: 1 }],
    ['throws CALL_EXCEPTION when it reverted', 0, { code: 'CALL_EXCEPTION' }],
  ])('settles on a receipt only the nonce check finds, with no fee bump or timeout: %s', async (_name, status, expected) => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient({ receiptWaitLimitMs: 34_000 });
      const startedAt = Date.now();
      let mined = false;
      vi.mocked(client.provider.getTransactionReceipt).mockImplementation(async () => mined ? receipt(status) : null);
      // Used from the check on poll 15 (28 s), which holds the speed-up due at 30 s. The receipt
      // shows only after the nonce read on poll 17 (32 s), the last poll before the limit.
      vi.spyOn(client.provider, 'getTransactionCount').mockImplementation(async () => {
        const at = Date.now() - startedAt;
        mined = at >= 32_000;
        return at >= 28_000 ? tx.nonce + 1 : tx.nonce;
      });
      const speedUp = vi.fn(async () => null);

      const settled = client.waitFor(tx, speedUp).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(36_000);

      expect(await settled).toMatchObject(expected);
      expect(speedUp).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('with a receipt wait limit, gives up on a tx still pending and names every version sent', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient({ receiptWaitLimitMs: 60_000 });
      vi.mocked(client.provider.getTransactionReceipt).mockResolvedValue(null);
      vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(tx.nonce);
      const speedUp = vi.fn(async () => ({ hash: '0xfaster' }));

      const waiting = client.waitFor(tx, speedUp);
      const settled = waiting.then(() => null, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(58_000);
      await vi.advanceTimersByTimeAsync(4_000);
      const error = await settled;

      expect(error).toBeInstanceOf(ReceiptWaitTimeoutError);
      expect(error).toMatchObject({ code: 'TIMEOUT', hashes: [tx.hash, '0xfaster'] });
      expect((error as Error).message).toMatch(/0xfaster was sent but not mined within 6\d s/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('without a limit keeps waiting for a pending tx, as payments must', async () => {
    vi.useFakeTimers();
    try {
      const client = new TestEvmClient();
      vi.mocked(client.provider.getTransactionReceipt).mockResolvedValue(null);
      vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(tx.nonce);
      let settled = false;
      const waiting = client.waitFor(tx).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(settled).toBe(false);

      vi.mocked(client.provider.getTransactionReceipt).mockResolvedValue(receipt(1));
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(waiting).resolves.toMatchObject({ status: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BaseEvmClient writes with a check before they are sent', () => {
  /** ethers answers the same read from its cache for 250 ms, which would hide a repeated one. */
  const pastReadCache = () => new Promise<void>((resolve) => setTimeout(resolve, 300));
  const setup = (key: string, beforeSend: () => void) => {
    const client = new FreeUsageClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: '0x' + 'aa'.repeat(20), evmChainId: 31337, beforeSend });
    const wallet = new Wallet('0x' + key.repeat(32)).connect(client.provider);
    const open = (signer: AbstractSigner) => client.open(signer, '0x' + '01'.repeat(20), '0x' + '02'.repeat(32), 1n, '0x');
    return { client, wallet, open };
  };

  it.each([
    ['a wallet on a chain with a base fee', false, false],
    ['a wallet on a chain without one', false, true],
    ['a nonce manager on a chain with a base fee', true, false],
    ['a nonce manager on a chain without one', true, true],
  ])('reads nothing between the check and the broadcast: %s', async (_what, managed, legacy) => {
    const calls: string[] = [];
    const { client, wallet, open } = setup(managed ? (legacy ? 'a1' : 'a2') : (legacy ? 'a3' : 'a4'), () => { calls.push('check'); });
    const sent = stubWalletRpc(client, async (method) => {
      calls.push(method);
      if (method === 'eth_getTransactionCount' || method === 'eth_gasPrice') await pastReadCache();
    }, legacy);
    const signer = managed ? new NonceManager(wallet) : wallet;
    for (let i = 0; i < 2; i += 1) {
      calls.length = 0;
      await open(signer);
      // The block number is read along with the broadcast, for the answer.
      const afterCheck = calls.slice(calls.lastIndexOf('check') + 1).filter((method) => method !== 'eth_blockNumber');
      expect(afterCheck).toEqual(['eth_sendRawTransaction']);
    }
    expect(sent.map((tx) => tx.nonce)).toEqual([7, 8]);
    expect(sent.map((tx) => tx.type)).toEqual(legacy ? [0, 0] : [2, 2]);
  });

  it('gives the wallet on at once when the check fails for the writes still waiting for it', async () => {
    let over = false;
    const { client, wallet, open } = setup('a5', () => { if (over) throw new Error('over'); });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const lateReads: string[] = [];
    const sent = stubWalletRpc(client, async (method) => {
      if (over && method === 'eth_getTransactionCount') lateReads.push(method);
      if (method === 'eth_estimateGas') await held;
    });
    const writes = Array.from({ length: 6 }, () => open(wallet).catch((err: Error) => err.message));
    await pastReadCache();
    over = true;
    release();
    expect(await Promise.all(writes)).toEqual(Array(6).fill('over'));
    expect(lateReads).toEqual([]);
    expect(sent).toEqual([]);
  });
});
