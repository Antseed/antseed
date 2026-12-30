import type { PeerInfo } from '../types/peer.js';
import { isLiveVerificationRead, verificationServiceKey } from './model-reputation.js';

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
    for (const service of Object.keys(entry.services ?? {})) add(service);
  }
  return [...keys].sort();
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
    services: [...new Set([...services, ...diffs, ...sames])].map((service) => ({
      service,
      fetchedAt,
      ...(diffs.has(service) ? { verdict: 'diff' as const } : sames.has(service) ? { verdict: 'same' as const } : {}),
    })),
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

/** What still counts of `known` at `nowMs`: each check, and the agent's status, until its own read expires. Leaves out what is dated after `latest`. */
export function liveVerdicts(known: AgentVerdicts, nowMs: number, latest = Infinity): AgentVerdicts | null {
  const counts = (fetchedAt: number): boolean => fetchedAt <= latest && isLiveVerificationRead(fetchedAt, nowMs);
  const services = known.services.filter((check) => counts(check.fetchedAt));
  if (counts(known.fetchedAt)) return { ...known, services };
  if (services.length === 0) return null;
  return { agentId: known.agentId, fetchedAt: Math.max(...services.map((check) => check.fetchedAt)), services };
}

/**
 * Two reads of one agent id as one, whichever ended first: the later check of each service counts, and the later status.
 * A read says nothing about a service it did not check. Reads with the same time are the same read; `read` wins then.
 */
export function mergeVerdictReads(known: AgentVerdicts | null | undefined, read: AgentVerdicts, nowMs: number): AgentVerdicts | null {
  const [a, b] = [known ? liveVerdicts(known, nowMs) : null, liveVerdicts(read, nowMs)];
  if (!a || !b) return b ?? a;
  const [earlier, later] = b.fetchedAt >= a.fetchedAt ? [a, b] : [b, a];
  const services = new Map(earlier.services.map((check) => [check.service, check]));
  for (const check of later.services) {
    if (check.fetchedAt >= (services.get(check.service)?.fetchedAt ?? 0)) services.set(check.service, check);
  }
  const status = later.status ?? earlier.status;
  return { agentId: read.agentId, fetchedAt: later.fetchedAt, services: [...services.values()], ...(status ? { status } : {}) };
}
