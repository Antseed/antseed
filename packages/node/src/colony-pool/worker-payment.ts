import type { ResponseUsage } from '@antseed/buyer-core/response-usage';
import type { WorkerPaymentProof, WorkerUsage } from '@antseed/buyer-core/worker-e2e';
import { makeChannelsDomain, SPENDING_AUTH_TYPES } from '@antseed/protocol/signatures';
import { decodeWorkerTail } from '@antseed/protocol/worker-attribution';
import { getAddress, getBytes, keccak256, verifyTypedData } from 'ethers';

/**
 * Payment for a worker's earlier answers, checked before it serves the next
 * request on a channel (docs/protocol/colony-pool.md, "Paid before served").
 *
 * The buyer's request carries its latest SpendingAuth on the channel. The
 * worker checks that the channel's buyer signed it for the trusted Channels
 * contract, that the on-chain reserve covers it, and that the amount it
 * attributes to this worker pays for the worker's earlier answers on that
 * channel at the prices the pool declared. A buyer may be at most
 * MAX_UNPAID_ANSWERS answers behind, the request being admitted included.
 */

/** The buyer's latest SpendingAuth on a request's channel, as the request envelope carries it (`pay`). */
export type WorkerPayment = WorkerPaymentProof;

/** Answers on one channel a worker serves before they are paid, the one being admitted included. */
export const MAX_UNPAID_ANSWERS = 2;

/**
 * Answers on one channel a worker lets be cut off after some of it was sent
 * (cancelled, failed, or the pool connection dropped) within
 * INTERRUPTED_WINDOW_MS. The buyer never pays for such an answer (it can't
 * verify one without its end), so it isn't owed: it counts here instead, so
 * cancelling each answer before it completes gets no more than this many, and
 * an honest buyer whose answers broke off is served again once they age out.
 */
export const MAX_INTERRUPTED_ANSWERS = 2;
export const INTERRUPTED_WINDOW_MS = 30 * 60_000;

/** Per-channel accounts a worker keeps; past this many, the least recently used idle one is dropped. */
export const MAX_TRACKED_CHANNELS = 10_000;

/** Signed payments per channel whose settlement a worker has yet to see, kept to compare with what the pool credits. */
const MAX_CHECKPOINTS = 16;

/**
 * Answers per channel a payment covers before the pool contract credits them,
 * kept one by one so a settlement crediting less owes each again on its own.
 * Past this many the oldest count as covered in one sum, as answers served
 * before a worker remembered the channel do.
 */
const MAX_PROVISIONAL_ANSWERS = 64;

/** The trusted Channels deployment SpendingAuths are signed for. */
export interface ChannelsDomain {
  chainId: number;
  channelsAddress: string;
}

export function isWorkerPayment(value: unknown): value is WorkerPayment {
  if (typeof value !== 'object' || value === null) return false;
  const { cumulativeAmount, metadata, signature } = value as Record<string, unknown>;
  return typeof cumulativeAmount === 'string' && /^\d{1,39}$/.test(cumulativeAmount)
    && typeof metadata === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(metadata)
    && typeof signature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(signature);
}

/**
 * The channel and payment (`pay`) a sealed request's envelope carries, read by
 * the pool's seller before a worker gets the request; null when it carries
 * none (or names no 32-byte channel).
 */
export function envelopePayment(parsed: unknown): { channel: string; pay: WorkerPayment } | null {
  const envelope = (parsed as { antseed_e2e?: { channel?: unknown; pay?: unknown } } | null | undefined)?.antseed_e2e;
  if (!envelope || typeof envelope.channel !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(envelope.channel)) return null;
  return isWorkerPayment(envelope.pay) ? { channel: envelope.channel, pay: envelope.pay } : null;
}

/**
 * The worker a sealed answer names (lowercase): `antseed_e2e.worker` of a
 * buffered answer, or of a streamed answer's first event. null when there is
 * none.
 */
export function sealedResponseWorker(body: Uint8Array): string | null {
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const start = bytes.findIndex((byte) => byte !== 0x20 && byte !== 0x0a && byte !== 0x0d);
  if (start < 0) return null;
  let text: string;
  if (bytes.subarray(start, start + 5).toString('utf-8') === 'data:') {
    const end = bytes.indexOf(0x0a, start);
    text = bytes.subarray(start + 5, end < 0 ? undefined : end).toString('utf-8');
  } else {
    text = bytes.toString('utf-8');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const worker = (parsed as { antseed_e2e?: { worker?: unknown } } | null)?.antseed_e2e?.worker;
  return typeof worker === 'string' && /^0x[0-9a-fA-F]{40}$/.test(worker) ? worker.toLowerCase() : null;
}

/** secp256k1's group order halved: OpenZeppelin's ECDSA, which AntseedChannels recovers with, refuses a larger `s`. */
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Whether AntseedChannels would accept `signature` (65 bytes, r ‖ s ‖ v) as it
 * is: OpenZeppelin's ECDSA.recover takes only `v` 27 or 28 and a low `s`. A
 * payment it would revert on can never settle, so it pays for nothing.
 */
export function isContractSignature(signature: string): boolean {
  const bytes = getBytes(signature);
  if (bytes.length !== 65) return false;
  const v = bytes[64]!;
  const s = BigInt(`0x${Buffer.from(bytes.subarray(32, 64)).toString('hex')}`);
  return (v === 27 || v === 28) && s <= SECP256K1_HALF_ORDER;
}

/**
 * What of `attributed` (signed to a worker at the channel's cumulative amount
 * `cumulative`) the pool contract can still pay that worker, given what it
 * settled on the channel, credited the worker there, and holds for the channel
 * settled but unattributed: AntseedColonyPool pays a worker's attribution from
 * a settlement's new delta first, then from that held value, so attribution
 * beyond what it already credited plus both of those is credit nothing funds.
 * This is the worker's admission rule, and a cautious one: a payment at or
 * below the settled amount can't advance settlement, so it counts only the
 * held value (at it) or nothing beyond what was credited (below it). The
 * pool's operator can still pay either one's tail from the held value with
 * `attributeHeld`, whatever its amount; the worker counts that once the
 * contract credits it. The held value is shared by the channel's workers: one may draw it first, and
 * then `WorkerPaymentLedger.reconcile` owes the rest again. The Mac worker
 * implements the same rule (WorkerPayment.redeemable).
 */
export function redeemableAttribution(
  attributed: bigint,
  cumulative: bigint,
  credit: { settled: bigint; credited: bigint; held?: bigint },
): bigint {
  // At or below the settled amount the payment can't advance settlement: only the held value
  // (a close, top-up or attributeHeld at it) or what was credited (below it) counts.
  const cap = cumulative < credit.settled
    ? credit.credited
    : credit.credited + (cumulative - credit.settled) + (credit.held ?? 0n);
  return attributed < cap ? attributed : cap;
}

/**
 * What `payment` attributes to `worker` on `channel`, once it is `buyer`'s
 * SpendingAuth for that channel and redeemable within `deposit` (the
 * channel's on-chain reserve). Throws otherwise.
 */
export function attributedPayment(
  payment: WorkerPayment,
  opts: { channel: string; buyer: string; worker: string; deposit: bigint; domain: ChannelsDomain },
): bigint {
  const cumulativeAmount = BigInt(payment.cumulativeAmount);
  if (!isContractSignature(payment.signature)) throw new Error('The payment\'s signature is not in the form the Channels contract accepts');
  const signer = verifyTypedData(
    makeChannelsDomain(opts.domain.chainId, getAddress(opts.domain.channelsAddress)),
    SPENDING_AUTH_TYPES,
    { channelId: opts.channel, cumulativeAmount, metadataHash: keccak256(payment.metadata) },
    payment.signature,
  );
  if (signer.toLowerCase() !== opts.buyer.toLowerCase()) throw new Error('The payment is not signed by the channel\'s buyer');
  if (cumulativeAmount > opts.deposit) throw new Error('The payment exceeds the channel\'s reserve');
  const entries = decodeWorkerTail(payment.metadata) ?? [];
  // The contract pays workers out of the settled amount: attribution beyond it is credit nothing funds.
  if (entries.reduce((sum, entry) => sum + entry.cumulativeAmount, 0n) > cumulativeAmount) {
    throw new Error('The payment attributes more to workers than it authorizes');
  }
  const worker = opts.worker.toLowerCase();
  return entries.find((entry) => entry.worker.toLowerCase() === worker)?.cumulativeAmount ?? 0n;
}

/**
 * An answer's token counts as a worker prices them and a buyer attributes and checks them: the
 * sealed usage read as its seller bills it (ResponseSealer.usage, ResponseOpener.usage). Zero when
 * it reported none.
 */
export function usageCounts(usage: ResponseUsage | null): WorkerUsage {
  return {
    inputTokens: BigInt(usage?.inputTokens ?? 0),
    cachedInputTokens: BigInt(usage?.cachedInputTokens ?? 0),
    outputTokens: BigInt(usage?.outputTokens ?? 0),
  };
}

/**
 * A price a worker serves at: some token costs something, by the seller's own
 * rule. At all-zero prices every answer would cost nothing, so no payment
 * could ever be owed.
 */
export { isChargeablePrice } from '../billing/priced-service.js';

/**
 * USDC base units an answer costs at a price, cached input at the cached price: the rule its seller
 * bills by and its buyer attributes by (computeUsageCostUsdc).
 */
export { computeUsageCostUsdc as answerCostUsdc } from '@antseed/buyer-core/pricing';

interface ChannelAccount {
  /**
   * What counts as paid to this worker: the most a buyer-signed payment
   * attributed to it (a lower, older one never lowers it), never less than
   * `credited`.
   */
  paid: bigint;
  /** The most the pool contract credited this worker on the channel: paid for good, whatever payment a request carries. */
  credited: bigint;
  /** The cost of each answer served and not yet covered by `paid`, oldest first. */
  owed: bigint[];
  /** Cost of every answer served before `owed`. */
  settledCost: bigint;
  /**
   * The cost of each answer at the end of `settledCost` that a signed payment
   * covers but the pool contract has yet to credit, oldest first.
   */
  provisional: bigint[];
  /** Requests admitted and still running, an answer waiting on the pool's word that its buyer took it included. */
  running: number;
  /** Its buyer requested a timeout close: it takes no more requests, and is kept until the channel ends. */
  closing: ClosingChannel | null;
  /** Who to read the channel with, to see it end even when no later request comes (null when admitted without them). */
  parties: ChannelParties | null;
  /**
   * Signed payments not yet seen settled: [the channel's cumulative amount,
   * what it attributed to this worker], each attributing more than the last.
   */
  checkpoints: Array<[bigint, bigint]>;
  /** When each recent answer on the channel was cut off after some of it was sent (ms), oldest first. */
  interrupted: number[];
}

/**
 * What a channel is read on-chain with: its buyer and pool seller, and the
 * Channels contract it was verified on (all lowercase; null when the worker
 * had none).
 */
export interface ChannelParties {
  buyer: string;
  seller: string;
  channels: string | null;
}

/**
 * A channel whose buyer requested a timeout close (or that ended), kept until
 * its final credit was checked, and when the close was first seen (ms).
 */
export interface ClosingChannel extends ChannelParties {
  since: number;
}

function normalizedParties(parties: ChannelParties): ChannelParties {
  return { buyer: parties.buyer.toLowerCase(), seller: parties.seller.toLowerCase(), channels: parties.channels?.toLowerCase() ?? null };
}

/** A worker ledger as stored between runs: amounts as decimal strings. */
export interface WorkerLedgerSnapshot {
  channels: Record<string, {
    paid: string;
    credited: string;
    owed: string[];
    settledCost: string;
    provisional: string[];
    checkpoints: Array<[string, string]>;
    interrupted: number[];
    closing: ClosingChannel | null;
    parties?: ChannelParties;
  }>;
}

/** Where a worker keeps its ledger, so a restart never forgets what earlier payments already paid for. */
export interface WorkerLedgerStore {
  load(): WorkerLedgerSnapshot | null;
  save(snapshot: WorkerLedgerSnapshot): void;
}

/**
 * Count what the pool contract credited this worker on a channel (`credited`,
 * the most it ever reported): it is paid for good, so it covers answers
 * still owed even when no payment a request carried covers them, and the
 * answers it covers are never owed again.
 */
function applyCredit(account: ChannelAccount, credited: bigint): void {
  if (credited > account.credited) account.credited = credited;
  if (account.credited > account.paid) account.paid = account.credited;
  // Answers paid for leave `owed`, oldest first, and stay provisional until the pool credits them.
  while (account.owed.length > 0 && account.settledCost + account.owed[0]! <= account.paid) {
    const cost = account.owed.shift()!;
    account.settledCost += cost;
    account.provisional.push(cost);
    if (account.provisional.length > MAX_PROVISIONAL_ANSWERS) account.provisional.shift();
  }
  let final = account.settledCost - account.provisional.reduce((sum, cost) => sum + cost, 0n);
  while (account.provisional.length > 0 && final + account.provisional[0]! <= account.credited) {
    final += account.provisional.shift()!;
  }
}

/**
 * A worker's account of what each channel owes it. `admit` before serving,
 * then `served` with the answer's cost once the pool says its buyer took the
 * whole answer, `interrupted` when it was cut off after some of it was sent
 * (the pool cancelling it before the buyer took its end included), or
 * `released` when none was. With a store, every change is saved, so a
 * restarted worker resumes each channel where it was.
 *
 * Signed attribution is trusted until settlement shows otherwise: the pool
 * contract credits workers from the auth the pool settles, which may not be
 * the one the buyer showed this worker (an older one at the same amount, or
 * one whose attribution the settlement could not yet cover). `reconcile`
 * compares what was signed with what the contract credited once the channel
 * settled past it; what it left unpaid is owed again, for the buyer's later
 * payments and the pool's later settlements to cover.
 */
export class WorkerPaymentLedger {
  private readonly accounts = new Map<string, ChannelAccount>();

  constructor(private readonly store?: WorkerLedgerStore, private readonly now: () => number = Date.now) {
    const snapshot = store?.load();
    if (!snapshot) return;
    for (const [channel, stored] of Object.entries(snapshot.channels)) {
      this.accounts.set(channel, {
        paid: BigInt(stored.paid),
        credited: BigInt(stored.credited),
        owed: stored.owed.map(BigInt),
        settledCost: BigInt(stored.settledCost),
        provisional: stored.provisional.map(BigInt),
        running: 0,
        closing: stored.closing,
        parties: stored.parties ?? null,
        checkpoints: stored.checkpoints.map(([c, w]) => [BigInt(c), BigInt(w)]),
        interrupted: stored.interrupted,
      });
    }
  }

  /**
   * Admit a request on `channel` whose payment, at the channel's cumulative
   * amount `cumulative`, attributes `attributed` to this worker, where the pool
   * contract has credited this worker `credited`; throws when too many of its
   * answers are unpaid, or were cut off recently. What the contract credited
   * counts however old the request's payment is: the buyer signs before the
   * pool picks a worker, so a request can carry an older payment than the one
   * the pool has since settled. `parties` are kept to read the channel with
   * (openChannels).
   */
  admit(channel: string, attributed: bigint, cumulative = 0n, credited = 0n, parties?: ChannelParties): void {
    const key = channel.toLowerCase();
    let account = this.accounts.get(key);
    if (account) {
      // Most recently used last, so eviction takes the stalest.
      this.accounts.delete(key);
    } else {
      if (this.accounts.size >= MAX_TRACKED_CHANNELS && !this.evictOne()) {
        throw new Error('This worker is serving too many channels at once to take another');
      }
      // A channel this worker no longer remembers: what its payment already attributes, or the
      // contract credited, paid for answers served before, never for new ones.
      const covered = attributed > credited ? attributed : credited;
      account = {
        paid: covered, credited, owed: [], settledCost: covered, provisional: [], running: 0, closing: null, parties: null, checkpoints: [], interrupted: [],
      };
    }
    this.accounts.set(key, account);
    if (parties) account.parties = normalizedParties(parties);
    if (account.closing) throw new Error('This channel\'s buyer requested its close; it takes no more requests');
    if (attributed > account.paid) {
      account.paid = attributed;
      account.checkpoints.push([cumulative, attributed]);
      if (account.checkpoints.length > MAX_CHECKPOINTS) account.checkpoints.shift();
    }
    applyCredit(account, credited);
    if (account.owed.length + account.running + 1 > MAX_UNPAID_ANSWERS) {
      this.save();
      throw new Error(`Payment for this worker's earlier answers on this channel has not arrived (${account.owed.length} unpaid); retry once it is signed`);
    }
    const since = this.now() - INTERRUPTED_WINDOW_MS;
    account.interrupted = account.interrupted.filter((at) => at > since);
    if (account.interrupted.length >= MAX_INTERRUPTED_ANSWERS) {
      this.save();
      const retryInS = Math.ceil((account.interrupted[0]! - since) / 1000);
      throw new Error(`${account.interrupted.length} of this worker's answers on this channel were cut off recently; retry in ${retryInS}s`);
    }
    // Saved first: a failed write must not leave a slot taken by a request that never runs (`running` is not stored).
    this.save();
    account.running++;
  }

  /** The admitted request on `channel` delivered its buyer an answer costing `cost`. One costing nothing is owed nothing. */
  served(channel: string, cost: bigint): void {
    const account = this.accounts.get(channel.toLowerCase());
    if (!account) return;
    account.running = Math.max(0, account.running - 1);
    if (cost > 0n) account.owed.push(cost);
    this.save();
  }

  /** The admitted request on `channel` was cut off after some of its answer was sent: not owed, but counted (MAX_INTERRUPTED_ANSWERS). */
  interrupted(channel: string): void {
    const account = this.accounts.get(channel.toLowerCase());
    if (!account) return;
    account.running = Math.max(0, account.running - 1);
    account.interrupted.push(this.now());
    if (account.interrupted.length > MAX_INTERRUPTED_ANSWERS) account.interrupted.shift();
    this.save();
  }

  /**
   * `channel`'s buyer (`buyer`, with the pool's `seller`) requested a timeout
   * close, or the channel ended: it takes no more requests, but its account
   * stays (never evicted, and saved) until `forget`, once the channel ended and
   * its final credit was checked against what was signed. Returns whether this
   * worker has an account there.
   */
  closing(channel: string, close: { buyer: string; seller: string; channels: string | null }): boolean {
    const account = this.accounts.get(channel.toLowerCase());
    if (!account) return false;
    if (!account.closing) {
      account.closing = { ...normalizedParties(close), since: this.now() };
      this.save();
    }
    return true;
  }

  /** The channels kept until their close finishes (`closing`), oldest first. */
  closingChannels(): Array<{ channel: string } & ClosingChannel> {
    const closing: Array<{ channel: string } & ClosingChannel> = [];
    for (const [channel, account] of this.accounts) if (account.closing) closing.push({ channel, ...account.closing });
    return closing.sort((a, b) => a.since - b.since);
  }

  /**
   * The channels not (yet) seen closing whose buyers signed this worker more
   * than the pool contract was seen crediting it, with their parties: a
   * channel can end after its last request, so a worker reads these too, to
   * check their final credit (see `closing`) when no further request comes.
   */
  openChannels(): Array<{ channel: string } & ChannelParties> {
    const open: Array<{ channel: string } & ChannelParties> = [];
    for (const [channel, account] of this.accounts) {
      if (!account.closing && account.parties && account.paid > account.credited) open.push({ channel, ...account.parties });
    }
    return open;
  }

  /** The most a buyer-signed payment on `channel` attributed to this worker (0 when none). */
  trusted(channel: string): bigint {
    return this.accounts.get(channel.toLowerCase())?.paid ?? 0n;
  }

  /**
   * Forget `channel`: it ended on-chain, so it never gets another request to
   * replay a payment on. Returns the most a buyer-signed payment there
   * attributed to this worker (0 when none).
   */
  forget(channel: string): bigint {
    const key = channel.toLowerCase();
    const account = this.accounts.get(key);
    if (!account) return 0n;
    this.accounts.delete(key);
    this.save();
    return account.paid;
  }

  /** The admitted request on `channel` ended without an answer to pay for. */
  released(channel: string): void {
    const account = this.accounts.get(channel.toLowerCase());
    if (account) account.running = Math.max(0, account.running - 1);
  }

  /**
   * Compare what the buyer signed to this worker on `channel` with what the
   * pool contract can still pay it there, now that the channel settled up to
   * `settled`, credited this worker `credited` and holds `held` of it
   * unattributed. Each payment counts only as far as the contract can still pay
   * it (redeemableAttribution): what it credited, plus what the payment adds
   * beyond the settlement and the held value. That holds for payments the
   * channel has yet to settle too: the held value is shared, so another
   * worker's tail can draw it first. Answers no payment covers any more are
   * owed again, so the buyer gets no further work until a later payment, or a
   * later settlement, pays for them. That is no misconduct: the pool may have
   * settled an older auth at the same amount, and the contract pays what a
   * settlement could not cover from the next one. Returns whether any was short.
   */
  reconcile(channel: string, settled: bigint, credited: bigint, held = 0n): boolean {
    const account = this.accounts.get(channel.toLowerCase());
    if (!account) return false;
    if (credited > account.credited) account.credited = credited;
    const credit = { settled, credited: account.credited, held };
    const short = account.checkpoints.some(([cumulative, attributed]) =>
      redeemableAttribution(attributed, cumulative, credit) < attributed);
    // A payment at exactly the settled amount (a tail at the reserve ceiling, where the buyer
    // can't advance) is paid from the held value at the channel's close or top-up, or by the
    // operator's attributeHeld, so it is kept until a settlement moves past it.
    account.checkpoints = account.checkpoints.filter(([cumulative]) => cumulative >= settled);
    if (short) {
      let redeemable = account.credited;
      for (const [cumulative, attributed] of account.checkpoints) {
        const counted = redeemableAttribution(attributed, cumulative, credit);
        if (counted > redeemable) redeemable = counted;
      }
      if (redeemable < account.paid) {
        account.paid = redeemable;
        // Answers counted paid beyond it are owed again, each on its own, ahead of the rest,
        // so they take as many unpaid slots as they did before a payment covered them.
        while (account.settledCost > redeemable && account.provisional.length > 0) {
          const cost = account.provisional.pop()!;
          account.settledCost -= cost;
          account.owed.unshift(cost);
        }
        // Covered answers whose boundaries it no longer has (served before it remembered the channel).
        if (account.settledCost > redeemable) {
          account.owed.unshift(account.settledCost - redeemable);
          account.settledCost = redeemable;
        }
      }
    }
    applyCredit(account, account.credited);
    this.save();
    return short;
  }

  /**
   * Drop the least recently used account with nothing running and no close
   * pending (`closing`). A buyer's last
   * answer on a channel stays owed until a payment the worker never sees, so
   * an idle account may still list it; dropping it forgives at most the
   * answers a channel may run ahead, as a fresh channel would get anyway, and
   * a forgotten channel's payment never pays for new answers (see admit).
   */
  private evictOne(): boolean {
    for (const [key, account] of this.accounts) {
      if (account.running === 0 && !account.closing) {
        this.accounts.delete(key);
        return true;
      }
    }
    return false;
  }

  private save(): void {
    if (!this.store) return;
    const channels: WorkerLedgerSnapshot['channels'] = {};
    for (const [key, account] of this.accounts) {
      channels[key] = {
        paid: account.paid.toString(),
        credited: account.credited.toString(),
        owed: account.owed.map(String),
        settledCost: account.settledCost.toString(),
        provisional: account.provisional.map(String),
        checkpoints: account.checkpoints.map(([c, w]) => [c.toString(), w.toString()]),
        interrupted: account.interrupted,
        closing: account.closing,
        ...(account.parties ? { parties: account.parties } : {}),
      };
    }
    this.store.save({ channels });
  }
}
