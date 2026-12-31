import type { PeerInfo } from '../types/peer.js';
import { VERDICT_FIELDS } from './evidence-fields.js';
import { isLiveVerificationRead, verificationServiceKey } from './model-reputation.js';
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

/** One verdict read of an agent that checked `services` at `fetchedAt`. */
export function verdictRead(
  agentId: number,
  fetchedAt: number,
  services: Iterable<string>,
  diff: readonly string[],
  same: readonly string[],
  status: AgentVerdicts['status'],
): AgentVerdicts {
  const diffs = new Set(diff);
  const sames = new Set(same);
  return {
    agentId,
    fetchedAt,
    services: [...new Set([...services, ...diffs, ...sames])].map((service) => {
      const verdict = verdictOf(service, diffs, sames);
      return { service, fetchedAt, ...(verdict ? { verdict } : {}) };
    }),
    ...(status ? { status: { ...status } } : {}),
  };
}

/** What `peer` carries of each agent id (0: none). */
export function verdictReadsOf(peer: PeerInfo): AgentVerdicts[] {
  if (peer.onChainAgentVerdicts) return peer.onChainAgentVerdicts;
  const fetchedAt = peer.onChainVerificationFetchedAt;
  if (fetchedAt === undefined) return [];
  return [verdictRead(peer.onChainAgentId ?? 0, fetchedAt, peer.onChainVerificationServices ?? advertisedVerificationKeys(peer),
    peer.onChainDiffServices ?? [], peer.onChainSameServices ?? [], peer.onChainVerificationStatus)];
}

/** What still counts of `known` at `nowMs`: each check, the agent's status and its multiplier, until its own read expires. */
export function liveVerdicts(known: AgentVerdicts, nowMs: number): AgentVerdicts | null {
  const counts = (fetchedAt: number): boolean => isLiveVerificationRead(fetchedAt, nowMs);
  const services = known.services.filter((check) => counts(check.fetchedAt));
  if (counts(known.fetchedAt)) {
    if (!known.status || known.multiplierFetchedAt === undefined || counts(known.multiplierFetchedAt)) return { ...known, services };
    return { ...known, services, status: { ...known.status, pointsMultiplierBps: null }, multiplierFetchedAt: undefined };
  }
  if (services.length === 0) return null;
  return { agentId: known.agentId, fetchedAt: Math.max(...services.map((check) => check.fetchedAt)), services };
}

/** `status` without a bonus. An unread multiplier stays unread: an earlier read of it still counts. */
function atMostNeutral(status: NonNullable<AgentVerdicts['status']>): NonNullable<AgentVerdicts['status']> {
  const { pointsMultiplierBps: multiplier } = status;
  return { ...status, pointsMultiplierBps: multiplier === null ? null : Math.min(multiplier, VERIFICATION_POINTS_BPS) };
}

/** The status of `read` to score by. A bonus from before the last read does not count once that one found a DIFF verdict on the agent. */
export function countingStatus({ status, multiplierFetchedAt }: AgentVerdicts): AgentVerdicts['status'] {
  if (!status || multiplierFetchedAt === undefined || status.diffCount === 0) return status;
  return atMostNeutral(status);
}

/** When the multiplier of `read` was read, -Infinity when it has none. */
function multiplierReadAt(read: AgentVerdicts): number {
  return typeof read.status?.pointsMultiplierBps === 'number' ? read.multiplierFetchedAt ?? read.fetchedAt : -Infinity;
}

/**
 * Two reads of one agent id as one, whichever ended first: the later check of each service counts, and the later status.
 * A read says nothing about a service it did not check, nor about the multiplier when it could not read the policy's
 * rates: the last multiplier read then stays, with the time of its own read. Reads with the same time are the same read; `read` wins then.
 */
export function mergeVerdictReads(known: AgentVerdicts | null | undefined, read: AgentVerdicts, nowMs: number): AgentVerdicts | null {
  const [a, b] = [known ? liveVerdicts(known, nowMs) : null, liveVerdicts(read, nowMs)];
  if (!a || !b) return b ?? a;
  const [earlier, later] = b.fetchedAt >= a.fetchedAt ? [a, b] : [b, a];
  const services = new Map(earlier.services.map((check) => [check.service, check]));
  for (const check of later.services) {
    if (check.fetchedAt >= (services.get(check.service)?.fetchedAt ?? 0)) services.set(check.service, check);
  }
  const merged: AgentVerdicts = { agentId: read.agentId, fetchedAt: later.fetchedAt, services: [...services.values()] };
  const status = later.status ?? earlier.status;
  if (!status) return merged;
  const source = multiplierReadAt(later) >= multiplierReadAt(earlier) ? later : earlier;
  const readAt = multiplierReadAt(source);
  merged.status = { ...status, pointsMultiplierBps: source.status?.pointsMultiplierBps ?? null };
  if (Number.isFinite(readAt) && readAt !== later.fetchedAt) merged.multiplierFetchedAt = readAt;
  return merged;
}

const multiplierOf = (status: PeerInfo['onChainVerificationStatus']): number => status?.pointsMultiplierBps ?? VERIFICATION_POINTS_BPS;

/** The status can count a DIFF verdict on a service the seller did not list. */
const isPenaltyStatus = (status: AgentVerdicts['status']): boolean => multiplierOf(status) < VERIFICATION_POINTS_BPS || (status?.diffCount ?? 0) > 0;

const isPenalty = (read: AgentVerdicts): boolean => read.services.some((check) => check.verdict === 'diff') || isPenaltyStatus(read.status);

/** What stays of `read` once the seller uses another agent id: what was checked and when, without SAME verdicts or a bonus. */
function withoutBonus(read: AgentVerdicts, now: number): AgentVerdicts | null {
  const live = liveVerdicts(read, now);
  if (!live) return null;
  const { status } = live;
  return { ...live, services: live.services.map((check) => check.verdict === 'same' ? { service: check.service, fetchedAt: check.fetchedAt } : check),
    ...(status ? { status: atMostNeutral(status) } : {}) };
}

/**
 * Set the verification fields of `peer` from what is known of each agent id. Verdicts belong to an agent id, and a
 * seller can change its agent id and the services it lists at will: everything known of its current agent counts, and
 * the DIFF penalties of an earlier one, each until its own read expires. A clean read of an earlier one is kept too, so
 * that a late report of an older read cannot bring back a penalty it cleared.
 */
export function applyVerdictReads(peer: PeerInfo, reads: readonly AgentVerdicts[], now: number): void {
  for (const field of VERDICT_FIELDS) delete peer[field];
  const agentId = peer.onChainAgentId ?? 0;
  const current = reads.find((read) => read.agentId === agentId);
  const own = current ? liveVerdicts(current, now) : null;
  const earlier = reads.flatMap((read) => (read.agentId === agentId ? null : withoutBonus(read, now)) ?? []);
  if (own || earlier.length > 0) peer.onChainAgentVerdicts = [...(own ? [own] : []), ...earlier];
  const live = [...(own ? [own] : []), ...earlier.filter(isPenalty)];
  if (live.length === 0) return;
  // All of them apply: every DIFF verdict and the strictest multiplier.
  const diffs = live.flatMap((read) => read.services.filter((check) => check.verdict === 'diff'));
  const diffServices = [...new Set(diffs.map((check) => check.service))];
  const penalties = [...diffs.map((check) => check.fetchedAt), ...live.filter((read) => isPenaltyStatus(read.status))
    .map((read) => multiplierOf(read.status) < VERIFICATION_POINTS_BPS ? read.multiplierFetchedAt ?? read.fetchedAt : read.fetchedAt)];
  const status = live.map(countingStatus).reduce((strictest, next) => multiplierOf(next) < multiplierOf(strictest) ? next : strictest);
  // A reader that knows only this one time must not end a penalty early.
  peer.onChainVerificationFetchedAt = penalties.length > 0 ? Math.max(...penalties) : live[0]!.fetchedAt;
  peer.onChainDiffServices = diffServices;
  peer.onChainSameServices = own?.services.flatMap((check) => check.verdict === 'same' && !diffServices.includes(check.service) ? [check.service] : []) ?? [];
  if (status) peer.onChainVerificationStatus = status;
}

/**
 * The agent id that got the verdict `peer` shows on each service: its own one when that has the verdict, else the earlier
 * one with the latest. A service is left out when no agent id is known for its verdict.
 */
export function verdictAgentIds(peer: PeerInfo): Record<string, number> {
  const reads = verdictReadsOf(peer).filter((read) => read.agentId > 0);
  const agentOf = (service: string, verdict: 'diff' | 'same'): Array<[string, number]> => {
    const sources = reads.flatMap((read) => read.services.filter((check) => check.service === service && check.verdict === verdict)
      .map((check) => ({ agentId: read.agentId, fetchedAt: check.fetchedAt })));
    const source = sources.find(({ agentId }) => agentId === peer.onChainAgentId) ?? sources.sort((a, b) => b.fetchedAt - a.fetchedAt)[0];
    return source ? [[service, source.agentId]] : [];
  };
  return Object.fromEntries([
    ...(peer.onChainSameServices ?? []).flatMap((service) => agentOf(service, 'same')),
    ...(peer.onChainDiffServices ?? []).flatMap((service) => agentOf(service, 'diff')),
  ]);
}
