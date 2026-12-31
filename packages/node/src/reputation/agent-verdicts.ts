import type { PeerInfo } from '../types/peer.js';
import { isLiveVerificationRead, verificationServiceKey } from './model-reputation.js';
import { getPeerReadOrder, getVerdictOrder, isOrderAtLeastAsNew, latestReadSeq, multiplierSeqOf, serviceSeqOf, setVerdictOrder, type ReadSeq, type VerdictReadOrder } from './read-order.js';
import { VERIFICATION_POINTS_BPS } from './verification-points.js';

/** What is known of the verification verdicts of one agent id: each service with the time of its own last check. */
export type AgentVerdicts = NonNullable<PeerInfo['onChainAgentVerdicts']>[number];

/** Every service name the peer advertises, as verification keys: the services a verdict read of it covers. */
export function advertisedVerificationKeys(p: PeerInfo): string[] {
  const keys = new Set<string>();
  const add = (service: string): void => {
    const key = verificationServiceKey(service);
    if (key.length > 0) keys.add(key);
  };
  for (const announcement of p.metadata?.providers ?? []) {
    for (const service of announcement.services ?? []) add(service);
  }
  for (const entry of Object.values(p.providerPricing ?? {})) {
    // Saved pricing can hold anything.
    for (const service of Object.keys(entry?.services ?? {})) add(service);
  }
  return [...keys].sort();
}

function verdictOf(service: string, diffs: ReadonlySet<string>, sames: ReadonlySet<string>): 'diff' | 'same' | undefined {
  if (diffs.has(service)) return 'diff';
  if (sames.has(service)) return 'same';
  return undefined;
}

/** One verdict read of an agent that checked `services` at `fetchedAt`, and the order it started in. */
export function verdictRead(
  agentId: number,
  fetchedAt: number,
  services: Iterable<string>,
  diff: readonly string[],
  same: readonly string[],
  status: AgentVerdicts['status'],
  seq?: number,
): AgentVerdicts {
  const diffs = new Set(diff);
  const sames = new Set(same);
  return setVerdictOrder({
    agentId,
    fetchedAt,
    services: [...new Set([...services, ...diffs, ...sames])].map((service) => {
      const verdict = verdictOf(service, diffs, sames);
      return { service, fetchedAt, ...(verdict ? { verdict } : {}) };
    }),
    ...(status ? { status: { ...status } } : {}),
  }, seq === undefined ? undefined : { seq });
}

/** What `peer` carries of each agent id (0: none). */
export function verdictReadsOf(peer: PeerInfo): AgentVerdicts[] {
  if (peer.onChainAgentVerdicts) return peer.onChainAgentVerdicts;
  const fetchedAt = peer.onChainVerificationFetchedAt;
  if (fetchedAt === undefined) return [];
  const read = verdictRead(peer.onChainAgentId ?? 0, fetchedAt, peer.onChainVerificationServices ?? advertisedVerificationKeys(peer),
    peer.onChainDiffServices ?? [], peer.onChainSameServices ?? [], peer.onChainVerificationStatus);
  return [setVerdictOrder(read, getPeerReadOrder(peer)?.verdict)];
}

/** What still counts of `known` at `nowMs`: each check, the agent's status and its multiplier, until its own read expires. */
export function liveVerdicts(known: AgentVerdicts, nowMs: number): AgentVerdicts | null {
  const counts = (fetchedAt: number): boolean => isLiveVerificationRead(fetchedAt, nowMs);
  const order = getVerdictOrder(known);
  const services = known.services.filter((check) => counts(check.fetchedAt));
  if (counts(known.fetchedAt)) {
    if (!known.status || known.multiplierFetchedAt === undefined || counts(known.multiplierFetchedAt)) return setVerdictOrder({ ...known, services }, order);
    return setVerdictOrder({ ...known, services, status: { ...known.status, pointsMultiplierBps: null }, multiplierFetchedAt: undefined },
      order && { seq: order.seq, services: order.services });
  }
  if (services.length === 0) return null;
  return setVerdictOrder({ agentId: known.agentId, fetchedAt: Math.max(...services.map((check) => check.fetchedAt)), services },
    order && { seq: latestReadSeq(services.map((check) => serviceSeqOf(order, check.service))), services: order.services });
}

/** `status` without a bonus. An unread multiplier stays unread: an earlier read of it still counts. */
export function atMostNeutral(status: NonNullable<AgentVerdicts['status']>): NonNullable<AgentVerdicts['status']> {
  const { pointsMultiplierBps: multiplier } = status;
  return { ...status, pointsMultiplierBps: multiplier === null ? null : Math.min(multiplier, VERIFICATION_POINTS_BPS) };
}

/** When the multiplier of `read` was read, undefined when it has none. */
function multiplierReadAt(read: AgentVerdicts): number | undefined {
  return typeof read.status?.pointsMultiplierBps === 'number' ? read.multiplierFetchedAt ?? read.fetchedAt : undefined;
}

/** The status of `read` to score by. A bonus from before the last read does not count once that one found a DIFF verdict on the agent. */
export function countingStatus({ status, multiplierFetchedAt }: AgentVerdicts): AgentVerdicts['status'] {
  if (!status || multiplierFetchedAt === undefined || status.diffCount === 0) return status;
  return atMostNeutral(status);
}

/**
 * Two reads of one agent id as one, whichever ended first: the later check of each service counts, and the later status.
 * A read says nothing about a service it did not check, nor about the multiplier when it could not read the policy's
 * rates: the last multiplier read then stays, with the time of its own read. Of two reads that cannot be told apart `read` wins.
 */
export function mergeVerdictReads(known: AgentVerdicts | null | undefined, read: AgentVerdicts, nowMs: number): AgentVerdicts | null {
  const [a, b] = [known ? liveVerdicts(known, nowMs) : null, liveVerdicts(read, nowMs)];
  if (!a || !b) return b ?? a;
  const [aOrder, bOrder] = [getVerdictOrder(a), getVerdictOrder(b)];
  const bIsLater = isOrderAtLeastAsNew(b.fetchedAt, bOrder?.seq, a.fetchedAt, aOrder?.seq);
  const [earlier, later] = bIsLater ? [a, b] : [b, a];
  const order: VerdictReadOrder = { seq: (bIsLater ? bOrder : aOrder)?.seq };

  const services = new Map(a.services.map((check) => [check.service, check]));
  const serviceSeqs = new Map<string, ReadSeq>(a.services.map((check) => [check.service, serviceSeqOf(aOrder, check.service)]));
  for (const check of b.services) {
    const seq = serviceSeqOf(bOrder, check.service);
    const existing = services.get(check.service);
    if (existing && !isOrderAtLeastAsNew(check.fetchedAt, seq, existing.fetchedAt, serviceSeqs.get(check.service))) continue;
    services.set(check.service, check);
    serviceSeqs.set(check.service, seq);
  }
  if ([...serviceSeqs.values()].some((seq) => seq !== order.seq)) order.services = serviceSeqs;

  const merged: AgentVerdicts = { agentId: read.agentId, fetchedAt: later.fetchedAt, services: [...services.values()] };
  const status = later.status ?? earlier.status;
  if (!status) return setVerdictOrder(merged, order);
  const [aReadAt, bReadAt] = [multiplierReadAt(a), multiplierReadAt(b)];
  const source = bReadAt !== undefined
    && (aReadAt === undefined || isOrderAtLeastAsNew(bReadAt, multiplierSeqOf(bOrder), aReadAt, multiplierSeqOf(aOrder))) ? b : a;
  const readAt = multiplierReadAt(source);
  merged.status = { ...status, pointsMultiplierBps: source.status?.pointsMultiplierBps ?? null };
  // Also when both reads have the same time: `countingStatus` must still see that the multiplier is of the earlier one.
  const isOfAnotherRead = source === later ? later.multiplierFetchedAt !== undefined
    : later.status !== undefined || readAt !== later.fetchedAt || earlier.multiplierFetchedAt !== undefined;
  if (readAt !== undefined && isOfAnotherRead) {
    merged.multiplierFetchedAt = readAt;
    order.multiplierSeq = multiplierSeqOf(source === b ? bOrder : aOrder);
  }
  return setVerdictOrder(merged, order);
}
