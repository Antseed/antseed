import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { AbiCoder, keccak256, Signature, Wallet } from 'ethers';
import { appendWorkerTail, type WorkerAttribution } from '@antseed/protocol/worker-attribution';
import { SellerPaymentManager, type SellerPaymentConfig } from '../src/payments/seller-payment-manager.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import { signSpendingAuth, signReserveAuth, makeChannelsDomain } from '../src/payments/evm/signatures.js';
import { attributedPayment, envelopePayment, sealedResponseWorker } from '../src/colony-pool/worker-payment.js';

// A buyer must not be able to show a worker one attribution and have the pool
// settle another (docs/protocol/colony-pool.md, "Paid before served").

const CHAIN_ID = 31337;
const CONTRACT_ADDR = '0x' + 'dd'.repeat(20);
const WORKER_A = '0x1000000000000000000000000000000000000001';
const WORKER_B = '0x3000000000000000000000000000000000000003';
const SYBIL = '0x5000000000000000000000000000000000000005';
const domain = makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR);

function ident(): Identity {
  const pk = randomBytes(32);
  const wallet = new Wallet('0x' + bytesToHex(pk));
  return { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey: pk, wallet };
}

const head = (requests: bigint) => AbiCoder.defaultAbiCoder().encode(
  ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256',
    'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount,uint256 cumulativeOutputImages,uint256 cumulativeVideoGenerations,uint256 cumulativeVideoSeconds)[]'],
  [4n, 100n * requests, 50n * requests, requests, 0n, 0n, 0n, []],
);

describe('seller payment manager: worker attribution', () => {
  let dir: string;
  let store: ChannelStore;
  let buyer: Identity;
  let spm: SellerPaymentManager;
  let mux: PaymentMux;
  const channelId = '0x' + '2a'.repeat(32);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'worker-tail-'));
    store = new ChannelStore(dir);
    buyer = ident();
    const cfg: SellerPaymentConfig = { rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: dir };
    mux = { sendSpendingAuth() {}, sendAuthAck() {}, sendPaymentRequired() {}, sendNeedAuth() {}, onSpendingAuth() {}, onAuthAck() {}, onPaymentRequired() {}, onNeedAuth() {}, handleFrame: vi.fn() } as unknown as PaymentMux;
    spm = new SellerPaymentManager(ident(), cfg, store, () => mux);
    vi.spyOn(spm.channelsClient, 'reserve').mockResolvedValue('0xr');
    vi.spyOn(spm.channelsClient, 'settle').mockResolvedValue('0xs');
    vi.spyOn(spm.channelsClient, 'close').mockResolvedValue('0xc');
    vi.spyOn(spm.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(8_500n);

    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const reserveSig = await signReserveAuth(buyer.wallet, domain, { channelId, maxAmount: 10_000_000n, deadline: BigInt(deadline) });
    const base = head(0n);
    expect(await spm.handleSpendingAuth(buyer.peerId, {
      channelId, cumulativeAmount: '0', metadataHash: keccak256(base), metadata: base,
      spendingAuthSig: reserveSig, reserveSalt: '0x' + '01'.repeat(32), reserveMaxAmount: '10000000', reserveDeadline: deadline,
    }, mux)).toBe('reserved');
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const signAt = async (cum: bigint, workers: WorkerAttribution[], requests = 1n) => {
    const metadata = appendWorkerTail(head(requests), workers);
    const metadataHash = keccak256(metadata);
    const spendingAuthSig = await signSpendingAuth(buyer.wallet, domain, { channelId, cumulativeAmount: cum, metadataHash });
    return { channelId, cumulativeAmount: cum.toString(), metadataHash, metadata, spendingAuthSig };
  };
  const pay = (auth: Awaited<ReturnType<typeof signAt>>) => ({ cumulativeAmount: auth.cumulativeAmount, metadata: auth.metadata, signature: auth.spendingAuthSig });

  it('settles the payment a worker was shown, never a same-amount auth that credits someone else', async () => {
    spm.recordWorkerAnswer(channelId, WORKER_A);
    spm.recordWorkerAnswer(channelId, WORKER_B); // another worker of the pool, which the buyer would rather pay
    const C = 200_000n;
    const shown = await signAt(C, [{ worker: WORKER_A, cumulativeAmount: C }]);
    const redirected = await signAt(C, [{ worker: WORKER_B, cumulativeAmount: C }]);

    // The worker trusts what the payment in its request attributes to it.
    expect(attributedPayment(pay(shown), { channel: channelId, buyer: buyer.wallet.address, worker: WORKER_A, deposit: 10_000_000n, domain: { chainId: CHAIN_ID, channelsAddress: CONTRACT_ADDR } })).toBe(C);
    // The seller admits the request only once it holds that payment...
    expect(await spm.admitWorkerPayment(buyer.peerId, channelId, pay(shown), mux)).toBeNull();
    // ...and refuses a later auth that moves the worker's credit elsewhere.
    expect(await spm.handleSpendingAuth(buyer.peerId, redirected, mux)).toBe('rejected');
    expect(store.getChannel(channelId)!.latestMetadata).toBe(shown.metadata);
    await spm.settleSession(buyer.peerId);
    expect(spm.channelsClient.close).toHaveBeenCalledWith(expect.anything(), channelId, C, shown.metadata, shown.spendingAuthSig);
  });

  it('refuses a request whose payment the seller\'s latest auth does not cover', async () => {
    spm.recordWorkerAnswer(channelId, WORKER_A);
    spm.recordWorkerAnswer(channelId, WORKER_B);
    const C = 200_000n;
    // The redirected auth reaches the seller first, then a request shows the worker the other one.
    const redirected = await signAt(C, [{ worker: WORKER_B, cumulativeAmount: C }]);
    expect(await spm.handleSpendingAuth(buyer.peerId, redirected, mux)).toBe('accepted');
    const shown = await signAt(C, [{ worker: WORKER_A, cumulativeAmount: C }]);
    expect(await spm.admitWorkerPayment(buyer.peerId, channelId, pay(shown), mux)).toMatch(/credits a worker more/);
    // An older payment the latest auth already covers is fine (a request sent before the newest auth).
    const older = await signAt(C - 1n, [{ worker: WORKER_B, cumulativeAmount: C - 1n }]);
    expect(await spm.admitWorkerPayment(buyer.peerId, channelId, pay(older), mux)).toBeNull();
  });

  it('takes a payment ahead of the seller\'s latest auth as the buyer\'s SpendingAuth', async () => {
    spm.recordWorkerAnswer(channelId, WORKER_A);
    const ahead = await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 300_000n }]);
    expect(await spm.admitWorkerPayment(buyer.peerId, channelId, pay(ahead), mux)).toBeNull();
    expect(spm.getAcceptedCumulative(channelId)).toBe(300_000n);
    expect(store.getChannel(channelId)!.latestMetadata).toBe(ahead.metadata);
  });

  it('refuses a higher auth that lowers a worker\'s credit, credits a worker that served nothing, or over-attributes', async () => {
    spm.recordWorkerAnswer(channelId, WORKER_A);
    expect(await spm.handleSpendingAuth(buyer.peerId, await signAt(200_000n, [{ worker: WORKER_A, cumulativeAmount: 200_000n }]), mux)).toBe('accepted');
    // Higher, but workerA drops to 100,000.
    expect(await spm.handleSpendingAuth(buyer.peerId, await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 100_000n }], 2n), mux)).toBe('rejected');
    // Higher, keeps workerA, but credits an address no request on the channel went to.
    expect(await spm.handleSpendingAuth(buyer.peerId, await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 200_000n }, { worker: SYBIL, cumulativeAmount: 100_000n }], 2n), mux)).toBe('rejected');
    // Attribution beyond what it signs: the contract would pay the first worker and short the rest.
    spm.recordWorkerAnswer(channelId, WORKER_B);
    expect(await spm.handleSpendingAuth(buyer.peerId, await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 200_000n }, { worker: WORKER_B, cumulativeAmount: 200_000n }], 2n), mux)).toBe('rejected');
    // Rejected auths leave the buyer behind on what it owes: the seller serves no more until it signs a conforming one.
    expect(spm.getAcceptedCumulative(channelId)).toBe(200_000n);
    const conforming = await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 250_000n }, { worker: WORKER_B, cumulativeAmount: 50_000n }], 2n);
    expect(await spm.handleSpendingAuth(buyer.peerId, conforming, mux)).toBe('accepted');
    expect(spm.getAcceptedCumulative(channelId)).toBe(300_000n);
  });

  const restart = () => {
    const restarted = new SellerPaymentManager(ident(), { rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: dir }, store, () => mux);
    vi.spyOn(restarted.channelsClient, 'getSession').mockRejectedValue(new Error('no chain in this test'));
    return restarted;
  };

  it('after a restart, keeps the workers that served the channel and refuses crediting one that did not', async () => {
    spm.recordWorkerAnswer(channelId, WORKER_A);
    spm.recordWorkerAnswer(channelId, WORKER_B);
    const credited = await signAt(200_000n, [{ worker: WORKER_A, cumulativeAmount: 200_000n }]);
    expect(await spm.handleSpendingAuth(buyer.peerId, credited, mux)).toBe('accepted');
    const restarted = restart();
    // Lowering workerA is refused: the floor is the auth it kept on disk.
    expect(await restarted.handleSpendingAuth(buyer.peerId, await signAt(300_000n, [{ worker: WORKER_B, cumulativeAmount: 300_000n }], 2n), mux)).toBe('rejected');
    // An address that served nothing on the channel is still refused, as before the restart.
    const sybil = await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 200_000n }, { worker: SYBIL, cumulativeAmount: 100_000n }], 2n);
    expect(await restarted.handleSpendingAuth(buyer.peerId, sybil, mux)).toBe('rejected');
    // workerB served before the restart: crediting it is accepted.
    const both = await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 200_000n }, { worker: WORKER_B, cumulativeAmount: 100_000n }], 2n);
    expect(await restarted.handleSpendingAuth(buyer.peerId, both, mux)).toBe('accepted');
  });

  it('after a restart with no recorded workers, honours the credits held but names a new worker only once it serves', async () => {
    spm.recordWorkerAnswer(channelId, WORKER_A);
    const credited = await signAt(200_000n, [{ worker: WORKER_A, cumulativeAmount: 200_000n }]);
    expect(await spm.handleSpendingAuth(buyer.peerId, credited, mux)).toBe('accepted');
    // A channel stored by a seller that did not record its workers.
    (store as unknown as { _db: { exec(sql: string): void } })._db.exec('DELETE FROM payment_channel_workers');
    const restarted = restart();
    // The credit the kept auth holds still counts.
    expect(await restarted.handleSpendingAuth(buyer.peerId, await signAt(250_000n, [{ worker: WORKER_A, cumulativeAmount: 250_000n }], 2n), mux)).toBe('accepted');
    // A new recipient is refused...
    const withB = await signAt(300_000n, [{ worker: WORKER_A, cumulativeAmount: 250_000n }, { worker: WORKER_B, cumulativeAmount: 50_000n }], 3n);
    expect(await restarted.handleSpendingAuth(buyer.peerId, withB, mux)).toBe('rejected');
    // ...until it serves the channel.
    restarted.recordWorkerAnswer(channelId, WORKER_B);
    expect(await restarted.handleSpendingAuth(buyer.peerId, withB, mux)).toBe('accepted');
    expect(store.getChannelWorkers(channelId)).toEqual([WORKER_B]);
  });

  it('recovers a channel it holds no auth for only when its tail credits workers recorded serving it', async () => {
    const seller = ident();
    const recovering = new SellerPaymentManager(seller, { rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: dir }, store, () => mux);
    const lost = '0x' + '3b'.repeat(32);
    vi.spyOn(recovering.channelsClient, 'getSession').mockResolvedValue({
      buyer: buyer.wallet.address, seller: seller.wallet.address, deposit: 1_000_000n, settled: 0n,
      metadataHash: '0x' + '00'.repeat(32), deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
      settledAt: 0n, closeRequestedAt: 0n, status: 1,
    });
    const signOn = async (worker: string) => {
      const metadata = appendWorkerTail(head(1n), [{ worker, cumulativeAmount: 100_000n }]);
      const metadataHash = keccak256(metadata);
      const spendingAuthSig = await signSpendingAuth(buyer.wallet, domain, { channelId: lost, cumulativeAmount: 100_000n, metadataHash });
      return { channelId: lost, cumulativeAmount: '100000', metadataHash, metadata, spendingAuthSig };
    };
    // Nothing records the credited worker serving the channel: not recovered.
    expect(await recovering.handleSpendingAuth(buyer.peerId, await signOn(SYBIL), mux)).toBe('rejected');
    // A worker recorded serving it before the seller lost the channel: recovered.
    store.addChannelWorker(lost, WORKER_A.toLowerCase());
    expect(await recovering.handleSpendingAuth(buyer.peerId, await signOn(WORKER_A), mux)).toBe('accepted');
  });

  it('refuses a signature the Channels contract would revert on', async () => {
    const auth = await signAt(100_000n, []);
    const sig = Signature.from(auth.spendingAuthSig);
    const lowV = sig.r + sig.s.slice(2) + (sig.v - 27).toString(16).padStart(2, '0');
    expect(await spm.handleSpendingAuth(buyer.peerId, { ...auth, spendingAuthSig: lowV }, mux)).toBe('rejected');
    expect(await spm.handleSpendingAuth(buyer.peerId, auth, mux)).toBe('accepted');
  });

  it('reads the payment a request envelope carries and the worker a sealed answer names', () => {
    const p = { cumulativeAmount: '5', metadata: '0x', signature: '0x' + '11'.repeat(65) };
    expect(envelopePayment({ antseed_e2e: { channel: channelId, pay: p } })).toEqual({ channel: channelId, pay: p });
    expect(envelopePayment({ antseed_e2e: { channel: '0x12', pay: p } })).toBeNull();
    expect(envelopePayment({ antseed_e2e: { channel: channelId } })).toBeNull();
    const enc = (text: string) => new TextEncoder().encode(text);
    expect(sealedResponseWorker(enc(JSON.stringify({ antseed_e2e: { v: 3, worker: WORKER_A, salt: 's', ct: 'c' } })))).toBe(WORKER_A);
    expect(sealedResponseWorker(enc(`data: ${JSON.stringify({ antseed_e2e: { seq: 0, ct: 'c', worker: WORKER_B, salt: 's' } })}\n\ndata: {"antseed_e2e":{"seq":1}}\n\n`))).toBe(WORKER_B);
    expect(sealedResponseWorker(enc('{"choices":[]}'))).toBeNull();
  });
});
