import { computeCostUsdc } from '@antseed/buyer-core/pricing';
import { encodeWorkerTail } from '@antseed/protocol/worker-attribution';
import { hexlify, keccak256, Wallet } from 'ethers';
import { describe, expect, it } from 'vitest';
import { signTestWorkerPayment } from './apple-attestation-testing.js';
import {
  answerCostUsdc,
  attributedPayment,
  isChargeablePrice,
  isContractSignature,
  MAX_TRACKED_CHANNELS,
  MAX_UNPAID_ANSWERS,
  INTERRUPTED_WINDOW_MS,
  MAX_INTERRUPTED_ANSWERS,
  redeemableAttribution,
  usageCounts,
  WorkerPaymentLedger,
  type WorkerLedgerSnapshot,
  type WorkerLedgerStore,
  type WorkerPayment,
} from './worker-payment.js';

const buyer = Wallet.createRandom();
const worker = '0x1000000000000000000000000000000000000001';
const other = '0x2000000000000000000000000000000000000002';
const channel = `0x${'ab'.repeat(32)}`;
const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
/** The Channels contract a closing channel was verified on, as a checksummed address. */
const CHANNELS = '0xAbC0000000000000000000000000000000000003';

/** A SpendingAuth on `channel` attributing `amounts` to workers, signed by `signer` for `signedDomain`. */
async function payment(
  cumulativeAmount: bigint,
  amounts: Array<[string, bigint]>,
  signer: Wallet = buyer,
  signedDomain = domain,
): Promise<WorkerPayment> {
  // An eight-word ABI head, then the attribution tail.
  const metadata = hexlify(new Uint8Array([...new Uint8Array(256), ...Buffer.from(encodeWorkerTail(amounts.map(([w, a]) => ({ worker: w, cumulativeAmount: a }))).slice(2), 'hex')]));
  const signature = await signer.signTypedData(
    { name: 'AntseedChannels', version: '1', chainId: signedDomain.chainId, verifyingContract: signedDomain.channelsAddress },
    { SpendingAuth: [{ name: 'channelId', type: 'bytes32' }, { name: 'cumulativeAmount', type: 'uint256' }, { name: 'metadataHash', type: 'bytes32' }] },
    { channelId: channel, cumulativeAmount, metadataHash: keccak256(metadata) },
  );
  return { cumulativeAmount: cumulativeAmount.toString(), metadata, signature };
}

const check = { channel, buyer: buyer.address, worker, deposit: 1_000_000n, domain };

describe('worker payments', () => {
  it('reads what a buyer-signed SpendingAuth attributes to this worker', async () => {
    const paid = await payment(50_000n, [[worker, 30_000n], [other, 20_000n]]);
    expect(attributedPayment(paid, check)).toBe(30_000n);
    // Attributed only to others: nothing for this worker.
    expect(attributedPayment(await payment(20_000n, [[other, 20_000n]]), check)).toBe(0n);
  });

  it('refuses a payment the channel\'s buyer did not sign, one for another Channels contract, and one beyond the reserve', async () => {
    await expect(payment(50_000n, [[worker, 50_000n]], Wallet.createRandom()).then((p) => attributedPayment(p, check))).rejects.toThrow(/not signed by the channel's buyer/);
    const elsewhere = await payment(50_000n, [[worker, 50_000n]], buyer, { ...domain, channelsAddress: other });
    expect(() => attributedPayment(elsewhere, check)).toThrow(/not signed by the channel's buyer/);
    expect(() => attributedPayment(elsewhere, { ...check, domain: { ...domain, chainId: 1 } })).toThrow();
    const tooMuch = await payment(2_000_000n, [[worker, 2_000_000n]]);
    expect(() => attributedPayment(tooMuch, check)).toThrow(/exceeds the channel's reserve/);
  });

  it('refuses attribution the payment does not fund: on a zero authorization, one oversized entry, or entries that add up past it', async () => {
    const sign = (amount: bigint, cumulativeAmount: bigint, others: Array<{ worker: string; cumulativeAmount: bigint }> = []) =>
      signTestWorkerPayment({ signer: buyer, channel, worker, amount, domain, cumulativeAmount, others });
    const onZero = await sign(9_000n, 0n);
    const oversized = await sign(1_000_000n, 1n);
    const pastIt = await sign(30_000n, 50_000n, [{ worker: other, cumulativeAmount: 30_000n }]);
    expect(() => attributedPayment(onZero, check)).toThrow(/attributes more to workers than it authorizes/);
    expect(() => attributedPayment(oversized, check)).toThrow(/attributes more/);
    expect(() => attributedPayment(pastIt, check)).toThrow(/attributes more/);
    // Exactly what it authorizes is fine.
    expect(attributedPayment(await sign(30_000n, 50_000n, [{ worker: other, cumulativeAmount: 20_000n }]), check)).toBe(30_000n);
  });

  it('refuses a signature the Channels contract would revert on: a raw recovery byte, or a high s', async () => {
    const paid = await payment(50_000n, [[worker, 30_000n]]);
    expect(isContractSignature(paid.signature)).toBe(true);
    const bytes = Buffer.from(paid.signature.slice(2), 'hex');
    // The same signature with v as 0 or 1: ecrecover-style tools accept it, OpenZeppelin's ECDSA does not.
    const raw = Buffer.from(bytes);
    raw[64] = bytes[64]! - 27;
    expect(() => attributedPayment({ ...paid, signature: `0x${raw.toString('hex')}` }, check)).toThrow(/form the Channels contract accepts/);
    // Its malleated twin (n - s, the other v) recovers the same signer, yet OpenZeppelin refuses it.
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const high = Buffer.from(bytes);
    high.set(Buffer.from((n - BigInt(`0x${bytes.subarray(32, 64).toString('hex')}`)).toString(16).padStart(64, '0'), 'hex'), 32);
    high[64] = bytes[64] === 27 ? 28 : 27;
    expect(isContractSignature(`0x${high.toString('hex')}`)).toBe(false);
    expect(() => attributedPayment({ ...paid, signature: `0x${high.toString('hex')}` }, check)).toThrow();
  });

  it('counts attribution only as far as the pool contract can still pay it: credited, the unsettled advance, and what it holds', () => {
    // Prepaid headroom settled unattributed (1000 held); a one-unit advance redeems the worker's 18 from it.
    expect(redeemableAttribution(18n, 1_001n, { settled: 1_000n, credited: 0n, held: 1_000n })).toBe(18n);
    // Nothing held: only the advance.
    expect(redeemableAttribution(18n, 1_001n, { settled: 1_000n, credited: 0n, held: 0n })).toBe(1n);
    expect(redeemableAttribution(18n, 1_001n, { settled: 1_000n, credited: 0n })).toBe(1n);
    // Already credited, or within the unsettled part: all of it.
    expect(redeemableAttribution(18n, 1_000n, { settled: 1_000n, credited: 18n, held: 0n })).toBe(18n);
    expect(redeemableAttribution(18n, 40n, { settled: 0n, credited: 0n })).toBe(18n);
  });

  it('serves only pools whose prices charge something', () => {
    expect(isChargeablePrice({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 })).toBe(false);
    expect(isChargeablePrice({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 })).toBe(false);
    expect(isChargeablePrice(undefined)).toBe(false);
    expect(isChargeablePrice({ inputUsdPerMillion: 0, outputUsdPerMillion: 0.6 })).toBe(true);
  });

  it('owes nothing for answers whose price rounds to zero, so an honest buyer is never locked out', () => {
    const ledger = new WorkerPaymentLedger();
    // Many such answers, and the buyer's payment never grows: none is owed.
    for (let i = 0; i < MAX_UNPAID_ANSWERS * 3; i++) {
      ledger.admit(channel, 0n);
      ledger.served(channel, 0n);
    }
    // A priced answer after them is owed as usual.
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    expect(() => ledger.admit(channel, 0n)).toThrow(/unpaid/);
  });

  it('prices an answer exactly as the buyer does', () => {
    const price = { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, cachedInputUsdPerMillion: 0.075 };
    const usage = usageCounts({ inputTokens: 1234, freshInputTokens: 1034, cachedInputTokens: 200, outputTokens: 567 });
    expect(usage).toEqual({ inputTokens: 1234n, cachedInputTokens: 200n, outputTokens: 567n });
    expect(answerCostUsdc(usage, price)).toBe(computeCostUsdc(1034, 567, price, 200));
    expect(usageCounts(null)).toEqual({ inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n });
  });

  it('lets a buyer that never pays run only MAX_UNPAID_ANSWERS answers ahead on a channel', () => {
    const ledger = new WorkerPaymentLedger();
    for (let i = 0; i < MAX_UNPAID_ANSWERS; i++) {
      ledger.admit(channel, 0n);
      ledger.served(channel, 9_000n);
    }
    // Fresh bindings without a payment get no more work.
    expect(() => ledger.admit(channel, 0n)).toThrow(/has not arrived \(2 unpaid\)/);
    // Paying for the first answer frees one slot, not more.
    ledger.admit(channel, 9_000n);
    ledger.served(channel, 9_000n);
    expect(() => ledger.admit(channel, 9_000n)).toThrow(/unpaid/);
    // Paying for them all clears the account.
    ledger.admit(channel, 27_000n);
    // Other channels are accounted apart.
    ledger.admit(`0x${'cd'.repeat(32)}`, 0n);
  });

  it('counts requests still running, so concurrent requests cannot run past the limit', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n);
    ledger.admit(channel, 0n);
    expect(() => ledger.admit(channel, 0n)).toThrow(/unpaid/);
    // An answer that never reached the buyer is not owed.
    ledger.released(channel);
    ledger.admit(channel, 0n);
  });

  it('takes no slot for a request whose ledger save failed', () => {
    let failing = true;
    const store: WorkerLedgerStore = { load: () => null, save: () => { if (failing) throw new Error('disk full'); } };
    const ledger = new WorkerPaymentLedger(store);
    for (let i = 0; i < MAX_UNPAID_ANSWERS; i++) expect(() => ledger.admit(channel, 0n)).toThrow(/disk full/);
    // The store recovers: both slots are still free.
    failing = false;
    for (let i = 0; i < MAX_UNPAID_ANSWERS; i++) ledger.admit(channel, 0n);
    expect(() => ledger.admit(channel, 0n)).toThrow(/unpaid/);
  });

  it('keeps the highest payment seen: an older, lower one replayed by the pool never undoes it', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 18_000n);
    ledger.served(channel, 9_000n);
    // A replayed payment of 0 still counts the 18,000 already signed: one answer is unpaid.
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    expect(() => ledger.admit(channel, 0n)).toThrow(/unpaid/);
  });

  it('resumes from its store, so a restart never lets an old payment pay for new answers', () => {
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = { load: () => saved && structuredClone(saved), save: (snapshot) => { saved = structuredClone(snapshot); } };
    const ledger = new WorkerPaymentLedger(store);
    // Paid 900,000 for 100 answers of 9,000.
    for (let i = 0; i < 100; i++) {
      ledger.admit(channel, BigInt(i) * 9_000n, BigInt(i) * 9_000n);
      ledger.served(channel, 9_000n);
    }
    ledger.admit(channel, 900_000n, 900_000n);
    ledger.served(channel, 9_000n);
    const restarted = new WorkerPaymentLedger(store);
    // The same proof again: the answer just served is still owed, so one more and no further.
    restarted.admit(channel, 900_000n, 900_000n);
    restarted.served(channel, 9_000n);
    expect(() => restarted.admit(channel, 900_000n, 900_000n)).toThrow(/2 unpaid/);
  });

  it('counts what a forgotten channel\'s payment already attributes as paying for earlier answers', () => {
    const ledger = new WorkerPaymentLedger();
    // First seen with 900,000 attributed: none of it pays for new answers.
    ledger.admit(channel, 900_000n, 900_000n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 900_000n, 900_000n);
    ledger.served(channel, 9_000n);
    expect(() => ledger.admit(channel, 900_000n, 900_000n)).toThrow(/unpaid/);
    // Paying for them both does.
    ledger.admit(channel, 918_000n, 918_000n);
  });

  it('owes again what a settlement left uncredited, until a later payment covers it', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 9_000n, 10_000n);
    // Not settled that far yet, and what did settle is held for its tail: it can still pay in full.
    expect(ledger.reconcile(channel, 5_000n, 0n, 5_000n)).toBe(false);
    // Settled past it and credited in full: done with that payment.
    expect(ledger.reconcile(channel, 10_000n, 9_000n)).toBe(false);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 18_000n, 20_000n);
    ledger.served(channel, 9_000n);
    // Settled past it with an auth that credits this worker nothing more: those 9,000 are owed again.
    expect(ledger.reconcile(channel, 20_000n, 9_000n)).toBe(true);
    expect(() => ledger.admit(channel, 9_000n, 20_000n)).toThrow(/2 unpaid/);
    // The buyer is not refused: a payment that covers both answers is served.
    ledger.admit(channel, 27_000n, 40_000n);
  });

  it('counts what the pool holds for the channel unattributed when it reconciles', () => {
    const ledgerFor = (): WorkerPaymentLedger => {
      const ledger = new WorkerPaymentLedger();
      ledger.admit(channel, 0n);
      ledger.served(channel, 9_000n);
      ledger.admit(channel, 9_000n, 10_000n);
      ledger.served(channel, 9_000n);
      // A newer auth, one unit past the next settlement, attributes both answers.
      ledger.admit(channel, 18_000n, 10_001n);
      ledger.served(channel, 9_000n);
      return ledger;
    };
    // The worker admits each request at what its payment can still redeem, read with the settlement.
    const admitRedeemable = (ledger: WorkerPaymentLedger, held: bigint) =>
      ledger.admit(channel, redeemableAttribution(18_000n, 10_001n, { settled: 10_000n, credited: 0n, held }), 10_001n);
    // The pool settled the first auth crediting nothing but holds its 20,000 unattributed: nothing is short, and the newer auth pays both.
    const held = ledgerFor();
    expect(held.reconcile(channel, 10_000n, 0n, 20_000n)).toBe(false);
    admitRedeemable(held, 20_000n);
    // Holding nothing, the newer auth redeems only its one-unit advance: the answers are owed again.
    const none = ledgerFor();
    expect(none.reconcile(channel, 10_000n, 0n, 0n)).toBe(true);
    expect(() => admitRedeemable(none, 0n)).toThrow(/unpaid/);
  });

  it('counts a payment at the reserve ceiling, at the settled amount, as paid from what the pool holds until close', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n, 1_000n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n, 1_000n);
    ledger.served(channel, 9_000n);
    // The channel settled at its ceiling, unattributed: the buyer can't advance, so it attributes both answers at the same amount.
    ledger.admit(channel, 18_000n, 1_000n);
    ledger.served(channel, 9_000n);
    // The pool holds what that settlement left unattributed and pays the tail from it at close: not short.
    expect(ledger.reconcile(channel, 1_000n, 0n, 20_000n)).toBe(false);
    expect(redeemableAttribution(18_000n, 1_000n, { settled: 1_000n, credited: 0n, held: 1_000n })).toBe(1_000n);
    expect(redeemableAttribution(18_000n, 1_000n, { settled: 1_000n, credited: 0n, held: 20_000n })).toBe(18_000n);
    // Holding less than it names: short, and the rest is owed again.
    expect(ledger.reconcile(channel, 1_000n, 0n, 9_000n)).toBe(true);
    expect(() => ledger.admit(channel, redeemableAttribution(18_000n, 1_000n, { settled: 1_000n, credited: 0n, held: 9_000n }), 1_000n)).toThrow(/unpaid/);
  });

  it('owes again what a payment ahead of the settlement can no longer redeem once another worker draws the held value', () => {
    // WorkerPaymentTests.swift runs the same sequence.
    const ledger = new WorkerPaymentLedger();
    // The pool settled 100,000 and holds all of it unattributed; this worker was credited nothing.
    ledger.admit(channel, 0n, 100_000n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n, 100_000n);
    ledger.served(channel, 9_000n);
    // A payment 10 ahead attributes 18,000 to this worker: the held value funds it, so both answers are paid.
    const signed = { settled: 100_000n, credited: 0n, held: 100_000n };
    expect(ledger.reconcile(channel, signed.settled, signed.credited, signed.held)).toBe(false);
    ledger.admit(channel, redeemableAttribution(18_000n, 100_010n, signed), 100_010n);
    ledger.served(channel, 9_000n);
    // The pool settles 1 more for another worker's tail, which draws all the held value: that payment
    // can now redeem only 9, though it is still ahead of the settlement.
    const drawn = { settled: 100_001n, credited: 0n, held: 0n };
    expect(ledger.reconcile(channel, drawn.settled, drawn.credited, drawn.held)).toBe(true);
    // Both earlier answers are owed again, each on its own: with the third, three are unpaid and no fourth runs.
    expect(() => ledger.admit(channel, redeemableAttribution(18_000n, 100_010n, drawn), 100_010n)).toThrow(/3 unpaid/);
    // A payment that covers all three serves again.
    ledger.admit(channel, 27_000n, 127_001n);
  });

  it('computes redeemable credit from the same vectors as the Mac worker', () => {
    // [attributed, cumulative, settled, credited, held, redeemable]: WorkerPaymentTests.swift has the same table.
    const vectors: Array<[bigint, bigint, bigint, bigint, bigint, bigint]> = [
      [18000n, 10001n, 10000n, 0n, 20000n, 18000n],
      [18000n, 10001n, 10000n, 0n, 0n, 1n],
      [18000n, 1000n, 1000n, 0n, 9000n, 9000n],
      [18000n, 900n, 1000n, 5000n, 20000n, 5000n],
      [18000n, 1100n, 1000n, 5000n, 2000n, 7100n],
      [3000n, 2000n, 1000n, 1000n, 0n, 2000n],
      [18000n, 100010n, 100001n, 0n, 0n, 9n],
    ];
    for (const [attributed, cumulative, settled, credited, held, redeemable] of vectors) {
      expect(redeemableAttribution(attributed, cumulative, { settled, credited, held })).toBe(redeemable);
    }
  });

  it('counts a payment the channel already settled past only as far as the pool credited it', () => {
    // Nothing can submit it any more, so neither the held value nor its amount pays more.
    expect(redeemableAttribution(18_000n, 900n, { settled: 1_000n, credited: 5_000n, held: 20_000n })).toBe(5_000n);
    // Ahead of the settlement: its advance and the held value both pay it.
    expect(redeemableAttribution(18_000n, 1_100n, { settled: 1_000n, credited: 5_000n, held: 2_000n })).toBe(7_100n);
  });

  it('keeps an older same-amount settlement from refusing a buyer whose newer auth attributes more', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n, 100_000n);
    ledger.served(channel, 10_000n);
    // The buyer re-signs the same cumulative amount, now attributing 10,000 to this worker.
    ledger.admit(channel, 10_000n, 100_000n);
    ledger.served(channel, 10_000n);
    // The pool had already snapshotted the older auth, and settles it: nothing credited.
    expect(ledger.reconcile(channel, 100_000n, 0n)).toBe(true);
    // Both answers are owed again, so no third runs on that payment...
    expect(() => ledger.admit(channel, 0n, 100_000n)).toThrow(/2 unpaid/);
    // ...but a newer payment, which a later settlement can still fund, pays for them.
    ledger.admit(channel, 20_000n, 120_000n);
    ledger.served(channel, 10_000n);
    // That settlement catches the worker up: nothing short, nothing owed again.
    expect(ledger.reconcile(channel, 120_000n, 20_000n)).toBe(false);
    ledger.admit(channel, 30_000n, 130_000n);
  });

  it('serves only a few cut-off answers per channel, and serves again once they age out', () => {
    let now = 1_000_000;
    const ledger = new WorkerPaymentLedger(undefined, () => now);
    for (let i = 0; i < MAX_INTERRUPTED_ANSWERS; i++) {
      ledger.admit(channel, 0n);
      ledger.interrupted(channel);
    }
    // Not owed, so they hold no unpaid answer, but no third is cut off on credit.
    expect(() => ledger.admit(channel, 0n)).toThrow(/cut off recently; retry in 1800s/);
    now += INTERRUPTED_WINDOW_MS - 1;
    expect(() => ledger.admit(channel, 0n)).toThrow(/retry in 1s/);
    now += 1;
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    // A paid answer still counts as unpaid until a payment covers it.
    ledger.admit(channel, 0n);
  });

  it('keeps cut-off answers across a restart', () => {
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = { load: () => saved && structuredClone(saved), save: (snapshot) => { saved = structuredClone(snapshot); } };
    const now = () => 5_000_000;
    const ledger = new WorkerPaymentLedger(store, now);
    for (let i = 0; i < MAX_INTERRUPTED_ANSWERS; i++) {
      ledger.admit(channel, 0n);
      ledger.interrupted(channel);
    }
    expect(() => new WorkerPaymentLedger(store, now).admit(channel, 0n)).toThrow(/cut off recently/);
  });

  it('never queues an answer that costs nothing, even behind an unpaid one', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n);
    ledger.served(channel, 0n);
    // One answer unpaid, so one more may run.
    ledger.admit(channel, 0n);
  });

  it('owes again each answer whose provisional credit a settlement reverses, from the same vectors as the Mac worker', () => {
    // [answer costs, each paid by the next request's auth; what the settlement past them credited; answers owed again]:
    // WorkerPaymentTests.swift has the same table.
    const vectors: Array<[bigint[], bigint, number]> = [
      [[9_000n, 9_000n], 0n, 2],
      [[9_000n, 9_000n], 8_999n, 2],
      [[9_000n, 9_000n], 9_000n, 1],
      [[9_000n, 9_000n], 9_001n, 1],
      [[9_000n, 9_000n], 18_000n, 0],
      [[5_000n, 7_000n, 9_000n], 0n, 3],
      [[5_000n, 7_000n, 9_000n], 5_000n, 2],
      [[5_000n, 7_000n, 9_000n], 12_000n, 1],
    ];
    for (const [costs, credited, reopened] of vectors) {
      const ledger = new WorkerPaymentLedger();
      let paid = 0n;
      for (const cost of costs) {
        ledger.admit(channel, paid, 1_000n + paid);
        ledger.served(channel, cost);
        paid += cost;
      }
      ledger.admit(channel, paid, 1_000n + paid);
      ledger.released(channel);
      // Settled past every payment, crediting this worker `credited`.
      expect(ledger.reconcile(channel, 2_000n + paid, credited)).toBe(credited < paid);
      let admitted = 0;
      try {
        while (admitted <= MAX_UNPAID_ANSWERS) {
          ledger.admit(channel, credited, 2_000n + paid);
          admitted++;
        }
      } catch {
        // every slot is taken
      }
      expect(admitted).toBe(Math.max(0, MAX_UNPAID_ANSWERS - reopened));
    }
  });

  it('counts what the pool contract credited even when the request carries an older payment or none, from the same vectors as the Mac worker', () => {
    // [answer costs, each served unpaid; what the pool credited from a newer auth; what the request's older
    // payment, which the channel settled past, attributes (0: none; it counts only as far as the pool
    // credited); requests admitted after]: WorkerPaymentTests.swift has the same table.
    const vectors: Array<[bigint[], bigint, bigint, number]> = [
      [[9_000n, 9_000n], 0n, 0n, 0],
      [[9_000n, 9_000n], 0n, 9_000n, 0],
      [[9_000n, 9_000n], 8_999n, 0n, 0],
      [[9_000n, 9_000n], 9_000n, 0n, 1],
      [[9_000n, 9_000n], 17_999n, 9_000n, 1],
      [[9_000n, 9_000n], 18_000n, 0n, 2],
      [[9_000n, 9_000n], 18_000n, 9_000n, 2],
      [[5_000n, 7_000n], 11_999n, 5_000n, 1],
      [[5_000n, 7_000n], 12_000n, 5_000n, 2],
    ];
    for (const viaAdmit of [false, true]) {
      for (const [costs, credited, stale, admittedAfter] of vectors) {
        const ledger = new WorkerPaymentLedger();
        for (const cost of costs) {
          ledger.admit(channel, 0n);
          ledger.served(channel, cost);
        }
        const settled = 100_000n;
        // The worker reads the pool's credit before admitting (reconcile), and admission counts it too.
        if (!viaAdmit) ledger.reconcile(channel, settled, credited);
        const counted = redeemableAttribution(stale, stale === 0n ? 0n : 1_000n, { settled, credited });
        let admitted = 0;
        try {
          while (admitted <= MAX_UNPAID_ANSWERS) {
            ledger.admit(channel, counted, stale === 0n ? 0n : 1_000n, credited);
            admitted++;
          }
        } catch {
          // every slot is taken
        }
        expect(admitted, `${costs} credited ${credited} stale ${stale}`).toBe(admittedAfter);
      }
    }
  });

  it('never lets what the contract credited a forgotten channel pay for new answers', () => {
    const ledger = new WorkerPaymentLedger();
    // The channel's account is new: what was credited paid for answers served before it.
    ledger.admit(channel, 0n, 0n, 18_000n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n, 0n, 18_000n);
    ledger.served(channel, 9_000n);
    expect(() => ledger.admit(channel, 0n, 0n, 18_000n)).toThrow(/has not arrived \(2 unpaid\)/);
    // Credit for those two pays for them.
    ledger.reconcile(channel, 100_000n, 36_000n);
    ledger.admit(channel, 0n, 0n, 36_000n);
  });

  it('keeps what the contract credited as a floor when a later read is lower or a payment is short', () => {
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = snapshot; } };
    const ledger = new WorkerPaymentLedger(store);
    for (let i = 0; i < 2; i++) {
      ledger.admit(channel, 0n);
      ledger.served(channel, 9_000n);
    }
    ledger.reconcile(channel, 100_000n, 18_000n);
    expect(saved!.channels[channel]!.credited).toBe('18000');
    // A stale read (another RPC behind) and a settlement short of a signed payment never undo it.
    const restarted = new WorkerPaymentLedger(store);
    restarted.reconcile(channel, 100_000n, 0n);
    restarted.admit(channel, 0n);
    restarted.served(channel, 9_000n);
    restarted.admit(channel, 0n);
    restarted.served(channel, 9_000n);
    expect(() => restarted.admit(channel, 0n)).toThrow(/has not arrived \(2 unpaid\)/);
    expect(restarted.trusted(channel)).toBe(18_000n);
  });

  it('reverses provisional credit for two answers paid by one auth into two unpaid answers, leaving no slot', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n, 1_000n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n, 1_000n);
    ledger.served(channel, 9_000n);
    // One auth pays both; the request it came with delivers nothing.
    ledger.admit(channel, 18_000n, 19_000n);
    ledger.released(channel);
    // The pool settles past it without crediting this worker: both answers are owed again, not one.
    expect(ledger.reconcile(channel, 19_000n, 0n)).toBe(true);
    expect(() => ledger.admit(channel, 0n, 19_000n)).toThrow(/2 unpaid/);
  });

  it('never reopens answers the pool contract already credited', () => {
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = { load: () => saved && structuredClone(saved), save: (snapshot) => { saved = structuredClone(snapshot); } };
    const ledger = new WorkerPaymentLedger(store);
    ledger.admit(channel, 0n, 1_000n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 9_000n, 10_000n);
    ledger.served(channel, 9_000n);
    // The first answer is credited on-chain: final.
    expect(ledger.reconcile(channel, 10_000n, 9_000n)).toBe(false);
    ledger.admit(channel, 18_000n, 19_000n);
    ledger.released(channel);
    expect(saved!.channels[channel]!.provisional).toEqual(['9000']);
    // A later settlement credits nothing more: only the second answer is owed again, so one slot is left.
    const restarted = new WorkerPaymentLedger(store);
    expect(restarted.reconcile(channel, 19_000n, 9_000n)).toBe(true);
    restarted.admit(channel, 9_000n, 19_000n);
    expect(() => restarted.admit(channel, 9_000n, 19_000n)).toThrow(/unpaid/);
  });

  it('lists open channels with signed payment the pool has yet to credit, with their parties, across a restart', () => {
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = JSON.parse(JSON.stringify(snapshot)) as WorkerLedgerSnapshot; } };
    const ledger = new WorkerPaymentLedger(store);
    const parties = { buyer: buyer.address, seller: other, channels: CHANNELS };
    const channelAt = (i: number) => `0x${i.toString(16).padStart(64, '0')}`;
    // Paid 9000, nothing credited yet: listed.
    ledger.admit(channelAt(1), 9_000n, 10_000n, 0n, parties);
    ledger.released(channelAt(1));
    // Fully credited: nothing left to check.
    ledger.admit(channelAt(2), 9_000n, 10_000n, 9_000n, parties);
    ledger.released(channelAt(2));
    // No parties to read it with.
    ledger.admit(channelAt(3), 9_000n, 10_000n);
    ledger.released(channelAt(3));
    // Closing: watched as closing instead.
    ledger.admit(channelAt(4), 9_000n, 10_000n, 0n, parties);
    ledger.released(channelAt(4));
    ledger.closing(channelAt(4), parties);
    const listed = [{ channel: channelAt(1), buyer: buyer.address.toLowerCase(), seller: other, channels: CHANNELS.toLowerCase() }];
    expect(ledger.openChannels()).toEqual(listed);
    expect(new WorkerPaymentLedger(store).openChannels()).toEqual(listed);
    // Credited in full later: no longer listed.
    ledger.reconcile(channelAt(1), 10_000n, 9_000n);
    expect(ledger.openChannels()).toEqual([]);
  });

  it('keeps a closing channel\'s account, refusing it, until it is forgotten', () => {
    const ledger = new WorkerPaymentLedger();
    const channelAt = (i: number) => `0x${i.toString(16).padStart(64, '0')}`;
    ledger.admit(channelAt(0), 9_000n);
    ledger.served(channelAt(0), 9_000n);
    expect(ledger.closing(channelAt(0), { buyer: buyer.address, seller: other, channels: CHANNELS })).toBe(true);
    expect(() => ledger.admit(channelAt(0), 9_000n)).toThrow(/requested its close/);
    // Never evicted for room while its close is pending.
    for (let i = 1; i <= MAX_TRACKED_CHANNELS; i++) {
      ledger.admit(channelAt(i), 0n);
      ledger.released(channelAt(i));
    }
    expect(ledger.trusted(channelAt(0))).toBe(9_000n);
    expect(ledger.forget(channelAt(0))).toBe(9_000n);
    // A channel it has no account on has nothing to keep.
    expect(ledger.closing(channelAt(MAX_TRACKED_CHANNELS + 1), { buyer: buyer.address, seller: other, channels: CHANNELS })).toBe(false);
  });

  it('keeps a closing channel\'s account and its signed baseline across a restart', () => {
    let saved: WorkerLedgerSnapshot | null = null;
    let saving = true;
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { if (saving) saved = JSON.parse(JSON.stringify(snapshot)) as WorkerLedgerSnapshot; } };
    let now = 5_000;
    const ledger = new WorkerPaymentLedger(store, () => now);
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 9_000n, 10_000n);
    ledger.released(channel);
    ledger.closing(channel, { buyer: buyer.address, seller: other, channels: CHANNELS });
    now = 9_000;
    // Seen again later: still the first time it was seen.
    ledger.closing(channel, { buyer: buyer.address, seller: other, channels: CHANNELS });
    const restarted = new WorkerPaymentLedger(store, () => now);
    expect(restarted.closingChannels()).toEqual([{ channel, buyer: buyer.address.toLowerCase(), seller: other, channels: CHANNELS.toLowerCase(), since: 5_000 }]);
    expect(() => restarted.admit(channel, 9_000n)).toThrow(/requested its close/);
    expect(restarted.trusted(channel)).toBe(9_000n);
    // Never evicted for room after the restart either (not saving each of these keeps it quick).
    saving = false;
    const channelAt = (i: number) => `0x${(i + 1).toString(16).padStart(64, '0')}`;
    for (let i = 0; i < MAX_TRACKED_CHANNELS - 1; i++) {
      restarted.admit(channelAt(i), 0n);
      restarted.released(channelAt(i));
    }
    restarted.admit(channelAt(MAX_TRACKED_CHANNELS), 0n);
    expect(restarted.trusted(channel)).toBe(9_000n);
    saving = true;
    expect(restarted.forget(channel)).toBe(9_000n);
    expect(new WorkerPaymentLedger(store).closingChannels()).toEqual([]);
  });

  it('forgets a closed channel, freeing its place for new ones', () => {
    const ledger = new WorkerPaymentLedger();
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 9_000n);
    ledger.served(channel, 9_000n);
    // Returns what its buyer signed to this worker, for a check against what the pool finally credited.
    expect(ledger.forget(channel)).toBe(9_000n);
    expect(ledger.forget(channel)).toBe(0n);
    // Forgotten: nothing owed on it any more (a closed channel gets no more work anyway).
    ledger.admit(channel, 0n);
    ledger.served(channel, 9_000n);
    ledger.admit(channel, 0n);
  });

  it('makes room past its channel limit by forgetting an idle channel, even one whose last answer is owed', () => {
    const ledger = new WorkerPaymentLedger();
    const channelAt = (i: number) => `0x${i.toString(16).padStart(64, '0')}`;
    // Each channel's last answer is paid by an auth this worker never sees: it stays owed.
    for (let i = 0; i < MAX_TRACKED_CHANNELS; i++) {
      ledger.admit(channelAt(i), 0n);
      ledger.served(channelAt(i), 9_000n);
    }
    // One more channel still gets served.
    ledger.admit(channelAt(MAX_TRACKED_CHANNELS), 0n);
    // The least recently used went: its owed answer is forgiven, as a fresh channel's would be.
    ledger.admit(channelAt(0), 0n);
    ledger.served(channelAt(0), 9_000n);
    ledger.admit(channelAt(0), 0n);
  });
});
