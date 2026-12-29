import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Wallet } from 'ethers';
import { DepositRelayer } from '../src/payments/deposit-relayer.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { makeUsdcDomain, buildReceiveAuthorization } from '../src/payments/evm/signatures.js';
import type { SweepRequestPayload, TransferRequestPayload } from '../src/types/protocol.js';
import type { SweepMux } from '../src/p2p/sweep-mux.js';
import type { SweepProfitEstimate } from '../src/payments/evm/deposit-relay-client.js';
import type { PeerId } from '../src/types/peer.js';

const RELAY = '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const CHAIN_ID = 31337;
const FEE = 50_000n;

const buyer = new Wallet('0x' + 'a1'.repeat(32));
const sellerIdentity = identityFromPrivateKeyHex('b2'.repeat(32));

const PEER = 'peer-buyer-1' as PeerId;

function makeMux() {
  return { sendSweepReceipt: vi.fn() } as unknown as SweepMux & { sendSweepReceipt: ReturnType<typeof vi.fn> };
}

/** A profitable estimate from a wallet holding the gas to send it; `overrides` change single fields. */
function makeEstimate(overrides?: Partial<SweepProfitEstimate>): SweepProfitEstimate {
  return {
    gasEstimate: 200_000n,
    gasPriceWei: 6_000_000n,
    ethPriceUsdE8: 165_266_541_925n,
    estGasCostUsdc: 5_000n,
    fee: FEE,
    profitUsdc: FEE - 5_000n,
    maxFeePerGasWei: 100_000_000n,
    // 260,000 gas at 11 Mwei, against 0.001 ETH.
    upfrontGasCostWei: 2_860_000_000_000n,
    balanceWei: 1_000_000_000_000_000n,
    ...overrides,
  };
}

async function makeValidPayload(overrides?: Partial<SweepRequestPayload>): Promise<SweepRequestPayload> {
  const now = Math.floor(Date.now() / 1000);
  const validAfter = now - 60;
  const validBefore = now + 3600;
  const { message, signature } = await buildReceiveAuthorization(buyer, makeUsdcDomain(CHAIN_ID, USDC), {
    to: RELAY,
    value: 5_000_000n,
    validAfter: BigInt(validAfter),
    validBefore: BigInt(validBefore),
  });
  return {
    version: 1,
    evmChainId: CHAIN_ID,
    relayAddress: RELAY,
    from: buyer.address,
    amount: '5000000',
    validAfter,
    validBefore,
    nonce: message.nonce,
    sig3009: signature,
    ...overrides,
  };
}

function makeRelayer(config?: Partial<ConstructorParameters<typeof DepositRelayer>[1]>) {
  const relayer = new DepositRelayer(sellerIdentity, {
    rpcUrl: 'http://127.0.0.1:1',
    relayAddress: RELAY,
    usdcAddress: USDC,
    evmChainId: CHAIN_ID,
    ...config,
  });
  const estimateSpy = vi.spyOn(relayer.client, 'estimateSweepProfit').mockResolvedValue(makeEstimate());
  const sweepSpy = vi.spyOn(relayer.client, 'sweep').mockResolvedValue('0x' + '77'.repeat(32));
  return { relayer, estimateSpy, sweepSpy };
}

describe('DepositRelayer', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies, simulates, submits, and reports receipts for a valid request', async () => {
    const { relayer, sweepSpy } = makeRelayer();
    const mux = makeMux();
    const payload = await makeValidPayload();

    const result = await relayer.handleSweepRequest(PEER, payload, mux);

    expect(result).toBe('submitted');
    expect(sweepSpy).toHaveBeenCalledTimes(1);
    const statuses = mux.sendSweepReceipt.mock.calls.map((c) => c[0].status);
    expect(statuses).toEqual(['submitted', 'confirmed']);
    expect(mux.sendSweepReceipt.mock.calls[1][0].txHash).toBe('0x' + '77'.repeat(32));
    expect(mux.sendSweepReceipt.mock.calls[1][0].authNonce).toBe(payload.nonce);
    // Speed-ups of the sweep stop at the gas price where it would stop paying for itself.
    expect(sweepSpy.mock.calls[0][2]).toEqual({ maxFeePerGasWei: 100_000_000n });
  });

  it('drops requests for a different relay address without submitting', async () => {
    const { relayer, sweepSpy } = makeRelayer();
    const mux = makeMux();
    const payload = await makeValidPayload({ relayAddress: '0x' + '99'.repeat(20) });

    expect(await relayer.handleSweepRequest(PEER, payload, mux)).toBe('dropped');
    expect(sweepSpy).not.toHaveBeenCalled();
    expect(mux.sendSweepReceipt).not.toHaveBeenCalled();
  });

  it('drops requests for a different chain', async () => {
    const { relayer, sweepSpy } = makeRelayer();
    const payload = await makeValidPayload({ evmChainId: 8453 });
    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('dropped');
    expect(sweepSpy).not.toHaveBeenCalled();
  });

  it('rejects tampered payloads (3009 signature mismatch)', async () => {
    const { relayer, sweepSpy } = makeRelayer();
    const mux = makeMux();
    const payload = await makeValidPayload();
    // Signed for 5 USDC; a tampered amount must fail signature recovery.
    payload.amount = '6000000';

    expect(await relayer.handleSweepRequest(PEER, payload, mux)).toBe('rejected');
    expect(sweepSpy).not.toHaveBeenCalled();
    expect(mux.sendSweepReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected', reason: 'invalid signature' }),
    );
  });

  it('rejects expired authorization windows', async () => {
    const { relayer } = makeRelayer();
    const mux = makeMux();
    const now = Math.floor(Date.now() / 1000);
    const payload = await makeValidPayload({ validBefore: now + 5 }); // inside safety margin

    expect(await relayer.handleSweepRequest(PEER, payload, mux)).toBe('rejected');
    expect(mux.sendSweepReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected', reason: expect.stringContaining('window') }),
    );
  });

  it('drops replayed nonces', async () => {
    const { relayer, sweepSpy } = makeRelayer();
    const payload = await makeValidPayload();

    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('submitted');
    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('dropped');
    expect(sweepSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects when profit is below the configured minimum', async () => {
    const { relayer, sweepSpy } = makeRelayer({ minProfitBaseUnits: FEE }); // requires zero gas cost
    const mux = makeMux();

    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), mux)).toBe('rejected');
    expect(sweepSpy).not.toHaveBeenCalled();
    expect(mux.sendSweepReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected', reason: 'unprofitable for relayer' }),
    );
  });

  it('rejects unprofitable sweeps with the default zero minimum', async () => {
    const { relayer, estimateSpy, sweepSpy } = makeRelayer();
    estimateSpy.mockResolvedValue(makeEstimate({
      estGasCostUsdc: 80_000n,
      profitUsdc: FEE - 80_000n, // negative
      maxFeePerGasWei: 0n,
    }));

    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), makeMux())).toBe('rejected');
    expect(sweepSpy).not.toHaveBeenCalled();
  });

  it('accepts unprofitable sweeps when minProfit is negative (local testing)', async () => {
    const { relayer, estimateSpy, sweepSpy } = makeRelayer({ minProfitBaseUnits: -100_000_000n });
    estimateSpy.mockResolvedValue(makeEstimate({
      estGasCostUsdc: 4_100_150n, // anvil-scale gas cost
      profitUsdc: FEE - 4_100_150n,
      maxFeePerGasWei: 0n,
    }));

    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), makeMux())).toBe('submitted');
    expect(sweepSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects when simulation fails', async () => {
    const { relayer, estimateSpy, sweepSpy } = makeRelayer();
    estimateSpy.mockRejectedValue(new Error('execution reverted'));
    const mux = makeMux();

    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), mux)).toBe('rejected');
    expect(sweepSpy).not.toHaveBeenCalled();
    expect(mux.sendSweepReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected', reason: 'simulation failed' }),
    );
  });

  it('allows a nonce to be retried after transient simulation failure', async () => {
    const { relayer, estimateSpy, sweepSpy } = makeRelayer();
    const payload = await makeValidPayload();

    estimateSpy.mockRejectedValueOnce(new Error('rpc timeout'));

    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('rejected');
    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('submitted');
    expect(sweepSpy).toHaveBeenCalledTimes(1);
  });

  it('allows a nonce to be retried when the sweep is temporarily unprofitable', async () => {
    const { relayer, estimateSpy, sweepSpy } = makeRelayer();
    const payload = await makeValidPayload();

    estimateSpy.mockResolvedValueOnce(makeEstimate({
      estGasCostUsdc: 80_000n,
      profitUsdc: FEE - 80_000n,
      maxFeePerGasWei: 0n,
    }));

    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('rejected');
    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('submitted');
    expect(sweepSpy).toHaveBeenCalledTimes(1);
  });

  it('declines before accepting when the wallet cannot pay the gas to send the sweep', async () => {
    const onFailure = vi.fn();
    const { relayer, estimateSpy, sweepSpy } = makeRelayer({ onFailure });
    // 2.5 µETH against 2.86 µETH reserved at send: the wallets seen accepting sweeps on Base and then failing.
    estimateSpy.mockResolvedValue(makeEstimate({ balanceWei: 2_500_000_000_000n }));
    const mux = makeMux();
    const payload = await makeValidPayload();

    expect(await relayer.handleSweepRequest(PEER, payload, mux)).toBe('rejected');
    expect(sweepSpy).not.toHaveBeenCalled();
    expect(mux.sendSweepReceipt.mock.calls.map((c) => [c[0].status, c[0].reason])).toEqual([['rejected', 'insufficient gas balance']]);
    expect(onFailure).toHaveBeenCalledWith({
      buyerPeerId: PEER,
      buyer: buyer.address,
      reason: 'insufficient-gas',
      detail: 'the relayer wallet holds 0.0000025 ETH and sending the sweep needs 0.00000286 ETH',
    });

    // Once refueled, the same request can be relayed.
    estimateSpy.mockResolvedValue(makeEstimate());
    expect(await relayer.handleSweepRequest(PEER, payload, makeMux())).toBe('submitted');
  });

  it('reports a failed send to the operator', async () => {
    const onFailure = vi.fn();
    const { relayer, sweepSpy } = makeRelayer({ onFailure });
    sweepSpy.mockRejectedValue(new Error('insufficient funds for intrinsic transaction cost'));

    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), makeMux())).toBe('rejected');
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'submission-failed',
      detail: expect.stringContaining('insufficient funds'),
    }));
  });

  it('reports rejected when the submission loses the race', async () => {
    const { relayer, sweepSpy } = makeRelayer();
    sweepSpy.mockRejectedValue(new Error('authorization is used or canceled'));
    const mux = makeMux();

    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), mux)).toBe('rejected');
    const statuses = mux.sendSweepReceipt.mock.calls.map((c) => c[0].status);
    expect(statuses).toEqual(['submitted', 'rejected']);
  });

  it('rate-limits per peer', async () => {
    const { relayer, sweepSpy } = makeRelayer({ maxPerPeerPerMinute: 2 });

    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), makeMux())).toBe('submitted');
    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), makeMux())).toBe('submitted');
    expect(await relayer.handleSweepRequest(PEER, await makeValidPayload(), makeMux())).toBe('dropped');
    expect(sweepSpy).toHaveBeenCalledTimes(2);

    // A different peer is unaffected.
    expect(await relayer.handleSweepRequest('peer-buyer-2' as PeerId, await makeValidPayload(), makeMux())).toBe('submitted');
  });

  describe('relayed transfers', () => {
    const PAYER = '0x' + '33'.repeat(20);
    const TRANSFER_TX = '0x' + '66'.repeat(32);

    function makeTransferPayload(overrides?: Partial<TransferRequestPayload>): TransferRequestPayload {
      const now = Math.floor(Date.now() / 1000);
      return {
        version: 1,
        evmChainId: CHAIN_ID,
        token: USDC,
        from: PAYER,
        to: buyer.address,
        value: '5000000',
        validAfter: now - 5,
        validBefore: now + 300,
        nonce: '0x' + '44'.repeat(32),
        signature: '0x' + '55'.repeat(65),
        ...overrides,
      };
    }

    function makeTransferRelayer() {
      const made = makeRelayer();
      const estimateTransferSpy = vi.spyOn(made.relayer.usdcClient, 'estimateTransfer').mockResolvedValue(60_000n);
      const transferSpy = vi.spyOn(made.relayer.usdcClient, 'transfer').mockResolvedValue(TRANSFER_TX);
      const gasSpy = vi.spyOn(made.relayer.client, 'estimateGasAgainstFee').mockResolvedValue(makeEstimate({ gasEstimate: 60_000n }));
      return { ...made, estimateTransferSpy, transferSpy, gasSpy };
    }

    it('submits the payer\'s transfer exactly as signed, and reports it', async () => {
      const { relayer, transferSpy, gasSpy, sweepSpy } = makeTransferRelayer();
      const mux = makeMux();
      const payload = makeTransferPayload();

      expect(await relayer.handleTransferRequest(PEER, payload, mux)).toBe('submitted');
      expect(mux.sendSweepReceipt.mock.calls.map((c) => c[0])).toEqual([
        { version: 1, authNonce: payload.nonce, status: 'submitted' },
        { version: 1, authNonce: payload.nonce, status: 'confirmed', txHash: TRANSFER_TX },
      ]);
      expect(transferSpy.mock.calls[0][1]).toEqual({
        from: PAYER,
        to: buyer.address,
        value: 5_000_000n,
        validAfter: BigInt(payload.validAfter),
        validBefore: BigInt(payload.validBefore),
        nonce: payload.nonce,
        signature: payload.signature,
      });
      // Priced on the transfer's own gas, against one relay fee; no sweep is sent.
      expect(gasSpy.mock.calls[0][1]).toBe(60_000n);
      expect(sweepSpy).not.toHaveBeenCalled();
    });

    it('drops a transfer for another chain or token without answering', async () => {
      const { relayer, transferSpy } = makeTransferRelayer();
      for (const overrides of [{ evmChainId: 1 }, { token: '0x' + '99'.repeat(20) }]) {
        const mux = makeMux();
        expect(await relayer.handleTransferRequest(PEER, makeTransferPayload(overrides), mux)).toBe('dropped');
        expect(mux.sendSweepReceipt).not.toHaveBeenCalled();
      }
      expect(transferSpy).not.toHaveBeenCalled();
    });

    it('refuses a window that is closed or expiring, a transfer USDC would refuse, and one it cannot pay for', async () => {
      const now = Math.floor(Date.now() / 1000);
      const cases: Array<[Partial<TransferRequestPayload>, (r: ReturnType<typeof makeTransferRelayer>) => void]> = [
        [{ validBefore: now + 10 }, () => {}],
        [{ validAfter: now + 60, validBefore: now + 300 }, () => {}],
        [{}, (r) => r.estimateTransferSpy.mockRejectedValue(new Error('FiatTokenV2: invalid signature'))],
        [{}, (r) => r.gasSpy.mockResolvedValue(makeEstimate({ profitUsdc: -1n }))],
        [{}, (r) => r.gasSpy.mockResolvedValue(makeEstimate({ balanceWei: 0n }))],
      ];
      for (const [overrides, setup] of cases) {
        const made = makeTransferRelayer();
        setup(made);
        const mux = makeMux();
        expect(await made.relayer.handleTransferRequest(PEER, makeTransferPayload(overrides), mux)).toBe('rejected');
        expect(mux.sendSweepReceipt.mock.calls.map((c) => c[0].status)).toEqual(['rejected']);
        expect(made.transferSpy).not.toHaveBeenCalled();
      }
    });

    it('keeps the sweep slots free while transfers wait to mine', async () => {
      const { relayer, transferSpy, sweepSpy } = makeTransferRelayer();
      let mined: () => void = () => {};
      const mining = new Promise<void>((resolve) => { mined = resolve; });
      transferSpy.mockImplementation(async () => { await mining; return TRANSFER_TX; });
      const mux = makeMux();
      // Both transfer slots are taken by transfers still mining.
      const waiting = [1, 2].map((n) => relayer.handleTransferRequest(PEER, makeTransferPayload({ nonce: '0x' + String(n).repeat(64) }), mux));
      await vi.waitFor(() => expect(transferSpy).toHaveBeenCalledTimes(2));
      expect(await relayer.handleTransferRequest(PEER, makeTransferPayload({ nonce: '0x' + '3'.repeat(64) }), mux)).toBe('dropped');
      // A sweep still gets its own slot.
      expect(await relayer.handleSweepRequest(('d'.repeat(40)) as PeerId, await makeValidPayload(), mux)).toBe('submitted');
      expect(sweepSpy).toHaveBeenCalledTimes(1);
      mined();
      expect(await Promise.all(waiting)).toEqual(['submitted', 'submitted']);
    });

    it('takes the same payment once, and again after a refusal', async () => {
      const { relayer, transferSpy, estimateTransferSpy } = makeTransferRelayer();
      estimateTransferSpy.mockRejectedValueOnce(new Error('rpc down'));
      expect(await relayer.handleTransferRequest(PEER, makeTransferPayload(), makeMux())).toBe('rejected');
      expect(await relayer.handleTransferRequest(PEER, makeTransferPayload(), makeMux())).toBe('submitted');
      expect(await relayer.handleTransferRequest(PEER, makeTransferPayload(), makeMux())).toBe('dropped');
      expect(transferSpy).toHaveBeenCalledTimes(1);
    });

    it('reports a transfer that failed after it was accepted, and tells its operator', async () => {
      const onFailure = vi.fn();
      const made = makeRelayer({ onFailure });
      vi.spyOn(made.relayer.usdcClient, 'estimateTransfer').mockResolvedValue(60_000n);
      vi.spyOn(made.relayer.client, 'estimateGasAgainstFee').mockResolvedValue(makeEstimate());
      vi.spyOn(made.relayer.usdcClient, 'transfer').mockRejectedValue(new Error('replacement underpriced'));
      const mux = makeMux();

      expect(await made.relayer.handleTransferRequest(PEER, makeTransferPayload(), mux)).toBe('rejected');
      expect(mux.sendSweepReceipt.mock.calls.map((c) => c[0].status)).toEqual(['submitted', 'rejected']);
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ buyer: buyer.address, reason: 'submission-failed' }));
    });
  });
});
