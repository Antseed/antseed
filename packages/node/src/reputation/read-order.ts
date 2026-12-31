import type { PeerInfo } from '../types/peer.js';
import type { AgentVerdicts } from './agent-verdicts.js';
import { MAX_CLOCK_AHEAD_MS } from './model-reputation.js';

/**
 * In which order the reads behind a seller's signals started. The clock can be set back between two reads, so their
 * times only say how old they are. The order is a number that counts up in this process: HYDRATED_READ_ORDER for what
 * an earlier process saved, undefined when it is not known. It is kept beside the objects and never saved or sent.
 */
export type ReadSeq = number | undefined;

/** The order of what was loaded from a saved state: before every read of this process. */
export const HYDRATED_READ_ORDER = 0;

let lastSeq = HYDRATED_READ_ORDER;

/** The order of a read that starts now. */
export function nextReadSeq(): number {
  lastSeq += 1;
  return lastSeq;
}

/** Whether read B counts over read A: the one that started later does, or B when it is the same read. */
export function isOrderAtLeastAsNew(atB: number, seqB: ReadSeq, atA: number, seqA: ReadSeq): boolean {
  if ((seqB === HYDRATED_READ_ORDER) !== (seqA === HYDRATED_READ_ORDER)) return seqA === HYDRATED_READ_ORDER;
  // Two reads of an earlier process, or one of unknown order: only their times tell.
  if (!seqB || !seqA) return atB >= atA;
  return seqB >= seqA;
}

/**
 * Whether something found out at `at` replaces what is known from `knownAt`. A time further ahead of the clock than
 * MAX_CLOCK_AHEAD_MS is a clock error: it does not count, also when nothing is known yet, and holds nothing back.
 */
export function replacesKnownRead(at: number | null | undefined, seq: ReadSeq, knownAt: number | null | undefined, knownSeq: ReadSeq, nowMs: number): boolean {
  const latest = nowMs + MAX_CLOCK_AHEAD_MS;
  if (typeof at !== 'number' || !Number.isFinite(at) || at > latest) return false;
  if (typeof knownAt !== 'number') return true;
  // A saved read that is ahead of the clock still does not count over one of this process.
  if (seq === HYDRATED_READ_ORDER && knownSeq !== HYDRATED_READ_ORDER) return false;
  return isOrderAtLeastAsNew(at, seq, knownAt, knownSeq) || (knownAt > latest && !(seq && knownSeq));
}

/** The order of the last of several reads, undefined when that of one is not known. */
export function latestReadSeq(seqs: readonly ReadSeq[]): ReadSeq {
  return seqs.reduce((a, b) => a === undefined || b === undefined ? undefined : Math.max(a, b), HYDRATED_READ_ORDER);
}

/** The order of a verdict read, of the read its multiplier is from, and of the last check of each service, where they differ. */
export type VerdictReadOrder = { seq?: ReadSeq; multiplierSeq?: ReadSeq; services?: ReadonlyMap<string, ReadSeq> };

/** The order of the proof checks of a seller: `byKey` for each proof that is known to come from another check. */
export type ProofReadOrder = { defaultSeq?: ReadSeq; byKey?: ReadonlyMap<string, ReadSeq> };

/** The order of each part of a seller. `verdict` is that of the flat verification fields: each entry of `onChainAgentVerdicts` has its own. */
export type PeerReadOrder = { chainStats?: ReadSeq; wash?: ReadSeq; verdict?: VerdictReadOrder; proofs?: ProofReadOrder };

export function serviceSeqOf(order: VerdictReadOrder | undefined, service: string): ReadSeq {
  return order?.services?.has(service) ? order.services.get(service) : order?.seq;
}

export function multiplierSeqOf(order: VerdictReadOrder | undefined): ReadSeq {
  return order && 'multiplierSeq' in order ? order.multiplierSeq : order?.seq;
}

export function proofSeqOf(order: ProofReadOrder | undefined, key: string): ReadSeq {
  return order?.byKey?.has(key) ? order.byKey.get(key) : order?.defaultSeq;
}

// An order is replaced, never changed, so that a copy of a peer can share it.
const peerOrders = new WeakMap<PeerInfo, Readonly<PeerReadOrder>>();
const verdictOrders = new WeakMap<AgentVerdicts, Readonly<VerdictReadOrder>>();

export function getPeerReadOrder(peer: PeerInfo): Readonly<PeerReadOrder> | undefined {
  return peerOrders.get(peer);
}

/** Note the order of the parts in `order`; that of the others stays. */
export function setPeerReadOrder(peer: PeerInfo, order: PeerReadOrder): void {
  peerOrders.set(peer, { ...peerOrders.get(peer), ...order });
}

/** Give `to`, made from `from`, the order of its reads. */
export function copyPeerReadOrder(from: PeerInfo, to: PeerInfo): void {
  const order = peerOrders.get(from);
  if (order) peerOrders.set(to, order);
}

export function getVerdictOrder(read: AgentVerdicts): Readonly<VerdictReadOrder> | undefined {
  return verdictOrders.get(read);
}

/** Note the order of `read`, and return it. */
export function setVerdictOrder(read: AgentVerdicts, order: VerdictReadOrder | undefined): AgentVerdicts {
  if (order) verdictOrders.set(read, order);
  return read;
}
