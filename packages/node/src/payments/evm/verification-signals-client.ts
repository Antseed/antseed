import { Interface, getAddress, type AbstractProvider } from 'ethers';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';
import { verificationServiceKey } from '../../reputation/model-reputation.js';
import { BILLING_AUDITS_ABI, BILLING_VERDICT } from './verification/billing-audits-client.js';
import { CAPTIVE_BASE_AUDITS_ABI } from './verification/captive-base-audits-client.js';
import { serviceHash } from './verification/common.js';
import { KBF_AUDITS_V2_ABI, KBF_V2_VERDICT } from './verification/kbf-audits-v2-client.js';
import type { VerificationV2Addresses } from './verification/suite.js';
import { TEE_ATTESTATION_AUDITS_ABI } from './verification/tee-attestation-audits-client.js';
import { VERIFICATION_POINTS_POLICY_V2_ABI, VERIFICATION_REGISTRY_ABI } from './verification/verification-registry-client.js';

export interface VerificationServiceQuery {
  agentId: number;
  /** Advertised service names; matched the way the contract hashes them. */
  services: readonly string[];
}

/** Live verdicts of one agent's advertised services, as verification keys. */
export interface ServiceVerdicts {
  /** Services with a live model DIFF. Billing faults never land here. */
  diff: string[];
  same: string[];
  /** Services with a live billing FAULT (a reader that predates it may leave it out). */
  billingFault?: string[];
  /**
   * The agent's whole on-chain status (every service with a live verdict, advertised or not)
   * and the points multiplier the verification policy gives it; absent when unread.
   */
  agent?: VerificationAgentStatus;
}

export interface VerificationAgentStatus {
  sameCount: number;
  diffCount: number;
  /** The seller points multiplier; null when no active policy applies one. */
  pointsMultiplierBps: number | null;
  /** The registry's combined multipliers of every enabled module. */
  multipliers?: { sellerBps: number; buyerBps: number; anyFault: boolean };
  /** The latest confirmed TEE attestation, when live under the current owner. */
  tee?: { level: number; validUntilEpoch: number };
  /** A live captive-base penalty. */
  captive?: { tier: number; sellerCapBps: number; validUntilEpoch: number };
}

/** Reads live verification status for a batch of sellers. */
export interface VerificationSignalsReader {
  readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>>;
}

/** Distinct verification keys per positive agent id. */
function groupQueries(queries: readonly VerificationServiceQuery[]): Map<number, string[]> {
  const agents = new Map<number, string[]>();
  for (const query of queries) {
    if (!Number.isSafeInteger(query.agentId) || query.agentId <= 0) continue;
    const keys = agents.get(query.agentId) ?? [];
    for (const service of query.services) {
      const key = verificationServiceKey(service);
      if (key.length > 0 && !keys.includes(key)) keys.push(key);
    }
    agents.set(query.agentId, keys);
  }
  return agents;
}

function toNumber(value: unknown): number | null {
  return typeof value === 'bigint' || typeof value === 'number' ? Number(value) : null;
}

function first(result: unknown[] | null | undefined): unknown {
  return result && result.length > 0 ? result[0] : undefined;
}

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);
const POLICY_V2_IFACE = new Interface(VERIFICATION_POINTS_POLICY_V2_ABI);
const KBF_V2_IFACE = new Interface(KBF_AUDITS_V2_ABI);
const BILLING_IFACE = new Interface(BILLING_AUDITS_ABI);
const TEE_IFACE = new Interface(TEE_ATTESTATION_AUDITS_ABI);
const CAPTIVE_IFACE = new Interface(CAPTIVE_BASE_AUDITS_ABI);

/** How long `policyActive` is reused; it changes only by an owner transaction. */
export const VERIFICATION_POLICY_ACTIVE_TTL_MS = 60 * 60_000;

/**
 * Reads live verdicts and multipliers from the V2 modules, in one Multicall3 round trip per read.
 *
 *   per service: kbfV2.liveModelVerdict, billing.liveBillingVerdict (both apply expiry on chain)
 *   per agent:   kbfV2.modelStatus, registry.agentMultipliers, tee.isTeeVerified,
 *                tee.latestAttestation, captive.latestPenalty
 *   once:        registry.currentEpoch, and policyV2.policyActive at most once an hour
 *
 * A model DIFF comes only from KBF V2 and a billing FAULT only from the billing module, so a billing
 * fault never reads as a model DIFF. The points multiplier is the registry's seller multiplier
 * while the V2 points policy is active, and null otherwise (the policy then leaves points as they are).
 * An agent with any failed read is left out, so a caller can keep its previous answer instead of clearing a
 * penalty on an RPC hiccup. Throws when the current epoch cannot be read at all.
 */
export class VerificationV2SignalsClient implements VerificationSignalsReader {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;
  private readonly _addresses: Pick<VerificationV2Addresses, 'verificationRegistry' | 'verificationPointsPolicyV2' | 'kbfAuditsV2' | 'billingAudits' | 'teeAttestationAudits' | 'captiveBaseAudits'>;
  private _policyActive: { value: boolean; readAt: number } | undefined;

  constructor(
    provider: AbstractProvider,
    addresses: VerificationV2Addresses,
    private readonly _now: () => number = Date.now,
  ) {
    this._read = createCachedMulticallReader(provider);
    this._addresses = {
      verificationRegistry: getAddress(addresses.verificationRegistry),
      verificationPointsPolicyV2: getAddress(addresses.verificationPointsPolicyV2),
      kbfAuditsV2: getAddress(addresses.kbfAuditsV2),
      billingAudits: getAddress(addresses.billingAudits),
      teeAttestationAudits: getAddress(addresses.teeAttestationAudits),
      captiveBaseAudits: getAddress(addresses.captiveBaseAudits),
    };
  }

  async readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>> {
    const out = new Map<number, ServiceVerdicts & { billingFault: string[] }>();
    const agents = groupQueries(queries);
    if (agents.size === 0) return out;
    const needsPolicy = this._policyActive === undefined || this._now() - this._policyActive.readAt >= VERIFICATION_POLICY_ACTIVE_TTL_MS;
    const a = this._addresses;
    const requests: MulticallRequest[] = [];
    const push = (request: MulticallRequest): number => requests.push(request) - 1;
    const epochIndex = push({ target: a.verificationRegistry, iface: REGISTRY_IFACE, method: 'currentEpoch' });
    const policyIndex = needsPolicy
      ? push({ target: a.verificationPointsPolicyV2, iface: POLICY_V2_IFACE, method: 'policyActive' })
      : -1;
    const serviceCalls: Array<{ agentId: number; key: string; model: number; billing: number }> = [];
    const agentCalls = new Map<number, { model: number; multipliers: number; teeVerified: number; tee: number; captive: number }>();
    for (const [agentId, keys] of agents) {
      const id = BigInt(agentId);
      for (const key of keys) {
        const hash = serviceHash(key);
        serviceCalls.push({
          agentId,
          key,
          model: push({ target: a.kbfAuditsV2, iface: KBF_V2_IFACE, method: 'liveModelVerdict', args: [id, hash] }),
          billing: push({ target: a.billingAudits, iface: BILLING_IFACE, method: 'liveBillingVerdict', args: [id, hash] }),
        });
      }
      agentCalls.set(agentId, {
        model: push({ target: a.kbfAuditsV2, iface: KBF_V2_IFACE, method: 'modelStatus', args: [id] }),
        multipliers: push({ target: a.verificationRegistry, iface: REGISTRY_IFACE, method: 'agentMultipliers', args: [id] }),
        teeVerified: push({ target: a.teeAttestationAudits, iface: TEE_IFACE, method: 'isTeeVerified', args: [id] }),
        tee: push({ target: a.teeAttestationAudits, iface: TEE_IFACE, method: 'latestAttestation', args: [id] }),
        captive: push({ target: a.captiveBaseAudits, iface: CAPTIVE_IFACE, method: 'latestPenalty', args: [id] }),
      });
    }
    const results = await this._read(requests);
    if (needsPolicy) {
      const active = first(results[policyIndex]);
      // A failed read keeps the last good answer.
      if (typeof active === 'boolean') this._policyActive = { value: active, readAt: this._now() };
    }
    const currentEpoch = first(results[epochIndex]);
    if (typeof currentEpoch !== 'bigint') throw new Error('verification registry currentEpoch read failed');

    const failed = new Set<number>();
    for (const [agentId] of agents) out.set(agentId, { diff: [], same: [], billingFault: [] });
    for (const call of serviceCalls) {
      const model = toNumber(first(results[call.model]));
      const billing = toNumber(first(results[call.billing]));
      if (model === null || billing === null) {
        failed.add(call.agentId);
        continue;
      }
      const entry = out.get(call.agentId)!;
      if (model === KBF_V2_VERDICT.DIFF) entry.diff.push(call.key);
      else if (model === KBF_V2_VERDICT.SAME) entry.same.push(call.key);
      if (billing === BILLING_VERDICT.FAULT) entry.billingFault.push(call.key);
    }
    for (const [agentId, indices] of agentCalls) {
      const entry = out.get(agentId)!;
      const model = results[indices.model];
      const multipliers = results[indices.multipliers];
      const teeVerified = first(results[indices.teeVerified]);
      const tee = first(results[indices.tee]) as unknown[] | undefined;
      const captive = first(results[indices.captive]) as unknown[] | undefined;
      const sameCount = toNumber(model?.[0]);
      const diffCount = toNumber(model?.[1]);
      const sellerBps = toNumber(multipliers?.[0]);
      const buyerBps = toNumber(multipliers?.[1]);
      const anyFault = multipliers?.[2];
      if (sameCount === null || diffCount === null || sellerBps === null || buyerBps === null || typeof anyFault !== 'boolean'
        || typeof teeVerified !== 'boolean' || !tee || !captive) {
        failed.add(agentId);
        continue;
      }
      const status: VerificationAgentStatus = {
        sameCount,
        diffCount,
        pointsMultiplierBps: this._policyActive?.value ? sellerBps : null,
        multipliers: { sellerBps, buyerBps, anyFault },
      };
      if (teeVerified) status.tee = { level: Number(tee[1]), validUntilEpoch: Number(tee[3]) };
      const captiveTier = Number(captive[1]);
      const captiveUntil = BigInt(captive[6] as bigint);
      if (captiveTier > 0 && currentEpoch < captiveUntil) {
        status.captive = { tier: captiveTier, sellerCapBps: Number(captive[2]), validUntilEpoch: Number(captiveUntil) };
      }
      entry.agent = status;
    }
    for (const agentId of failed) out.delete(agentId);
    for (const entry of out.values()) {
      entry.diff.sort();
      entry.same.sort();
      entry.billingFault.sort();
    }
    return out;
  }
}
