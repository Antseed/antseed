import { Interface, getAddress, type AbstractProvider } from 'ethers';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';
import { KBF_AUDITS_ABI, VERIFICATION_RESULTS_ABI, VERIFIER_VERDICT, serviceHash } from './verifier-client.js';
import { verificationServiceKey } from '../../reputation/model-reputation.js';
import { verificationPointsMultiplierBps, type VerificationPointsRates } from '../../reputation/verification-points.js';
import { BILLING_AUDITS_ABI, BILLING_VERDICT } from './verification/billing-audits-client.js';
import { CAPTIVE_BASE_AUDITS_ABI } from './verification/captive-base-audits-client.js';
import { KBF_AUDITS_V2_ABI, KBF_V2_VERDICT } from './verification/kbf-audits-v2-client.js';
import type { VerificationV2Addresses } from './verification/suite.js';
import { TEE_ATTESTATION_AUDITS_ABI } from './verification/tee-attestation-audits-client.js';
import { VERIFICATION_POINTS_POLICY_V2_ABI, VERIFICATION_REGISTRY_ABI } from './verification/verification-registry-client.js';

/**
 * Reads which advertised services of a batch of sellers have a live DIFF
 * verdict on `AntseedVerificationResults`, the verification results layer,
 * whatever verification method (audit) recorded it. Two Multicall3 round
 * trips per read, plus one on the first read when the results address has to
 * be discovered from the KBF audits contract (`kbf.results()`, cached):
 *
 *   round 1: results.emissionsGate (first read only; it is immutable), and per
 *            (agentId, service) results.serviceStatus
 *   round 2: emissionsGate.currentEpoch
 *
 * `serviceStatus` holds only recorded results. KBF records a DIFF once
 * `requiredReports[DIFF]` (2 on Base) distinct approved auditors report it in
 * the same epoch and report round; a DIFF still waiting for its second auditor
 * stays in the KBF contract's report counts and leaves `serviceStatus` at the
 * previous result, so it never cuts reputation here.
 *
 * A recorded verdict is live exactly as the contract counts it:
 * `currentEpoch < verdict.validUntilEpoch`, the expiry the recording audit
 * chose. SAME, UNDETERMINED, NONE and expired verdicts are not DIFF.
 */

export interface VerificationServiceQuery {
  agentId: number;
  /** Advertised service names; matched the way the contract hashes them. */
  services: readonly string[];
}

const VERDICT_DIFF = BigInt(VERIFIER_VERDICT.DIFF);
const VERDICT_SAME = BigInt(VERIFIER_VERDICT.SAME);

/** Live verdicts of one agent's advertised services, as verification keys. */
export interface ServiceVerdicts {
  /** Services with a live model DIFF. Billing faults never land here. */
  diff: string[];
  same: string[];
  /** Services with a live billing FAULT (V2 only; empty on M003, and a reader that predates it may leave it out). */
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
  /** V2 only: the registry's combined multipliers of every enabled module. */
  multipliers?: { sellerBps: number; buyerBps: number; anyFault: boolean };
  /** V2 only: the latest confirmed TEE attestation, when live under the current owner. */
  tee?: { level: number; validUntilEpoch: number };
  /** V2 only: a live captive-base penalty. */
  captive?: { tier: number; sellerCapBps: number; validUntilEpoch: number };
}

/** Reads live verification status for a batch of sellers (M003 results layer or the V2 modules). */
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

/** How long the policy's rates are reused; they change only by an owner transaction. */
export const VERIFICATION_RATES_TTL_MS = 60 * 60_000;

const RESULTS_IFACE = new Interface(VERIFICATION_RESULTS_ABI);
const KBF_IFACE = new Interface(KBF_AUDITS_ABI);
const GATE_IFACE = new Interface(['function currentEpoch() view returns (uint256)']);
const POLICY_IFACE = new Interface(['function bonusBps() view returns (uint256)', 'function penaltyBps() view returns (uint256)']);

function first(result: unknown[] | null | undefined): unknown {
  return result && result.length > 0 ? result[0] : undefined;
}

export class VerificationSignalsClient implements VerificationSignalsReader {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;
  private _emissionsGate: string | undefined;
  private _resultsAddress: string | undefined;
  private readonly _policyAddress: string | undefined;
  private _rates: { value: VerificationPointsRates; readAt: number } | undefined;

  /**
   * @param _verificationAddress The KBF audits contract (`verificationContractAddress`).
   * @param resultsAddress The results layer; read from `kbf.results()` on first use when absent.
   * @param policyAddress The verification points policy; without it no multiplier is read.
   */
  constructor(
    provider: AbstractProvider,
    private readonly _verificationAddress: string,
    resultsAddress?: string,
    policyAddress?: string,
    private readonly _now: () => number = Date.now,
  ) {
    this._read = createCachedMulticallReader(provider);
    if (resultsAddress) this._resultsAddress = getAddress(resultsAddress);
    if (policyAddress) this._policyAddress = getAddress(policyAddress);
  }

  /** The results layer address, discovered once from the KBF contract when not configured. */
  private async _results(): Promise<string> {
    if (this._resultsAddress) return this._resultsAddress;
    const [result] = await this._read([{ target: this._verificationAddress, iface: KBF_IFACE, method: 'results' }]);
    const address = first(result);
    if (typeof address !== 'string') throw new Error('verification results() read failed');
    this._resultsAddress = getAddress(address);
    return this._resultsAddress;
  }

  /**
   * Live DIFF services per agent id, as verification keys (trimmed,
   * lowercased service names). An agent is missing from the result when any
   * of its reads failed, so a caller can keep its previous answer instead of
   * clearing a penalty on an RPC hiccup. Throws when the current epoch
   * cannot be read at all.
   */
  async readDiffServices(queries: readonly VerificationServiceQuery[]): Promise<Map<number, string[]>> {
    const verdicts = await this.readServiceVerdicts(queries);
    return new Map([...verdicts].map(([agentId, entry]) => [agentId, entry.diff]));
  }

  /**
   * Live DIFF and SAME services per agent id, from the same reads as
   * `readDiffServices`. The same failure rules apply.
   */
  async readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>> {
    const out = new Map<number, ServiceVerdicts>();
    const agents = groupQueries(queries);
    if (agents.size === 0) return out;

    const target = await this._results();
    const requests: MulticallRequest[] = [];
    const needsGate = this._emissionsGate === undefined;
    if (needsGate) requests.push({ target, iface: RESULTS_IFACE, method: 'emissionsGate' });
    const statusCalls: Array<{ agentId: number; key: string; index: number }> = [];
    const agentCalls = new Map<number, number>();
    for (const [agentId, keys] of agents) {
      for (const key of keys) {
        statusCalls.push({ agentId, key, index: requests.length });
        requests.push({ target, iface: RESULTS_IFACE, method: 'serviceStatus', args: [BigInt(agentId), serviceHash(key)] });
      }
      agentCalls.set(agentId, requests.length);
      requests.push({ target, iface: RESULTS_IFACE, method: 'agentStatus', args: [BigInt(agentId)] });
    }
    // The policy's rates ride along at most once an hour.
    const needsRates = this._policyAddress !== undefined
      && (this._rates === undefined || this._now() - this._rates.readAt >= VERIFICATION_RATES_TTL_MS);
    const ratesIndex = requests.length;
    if (needsRates) {
      requests.push({ target: this._policyAddress!, iface: POLICY_IFACE, method: 'bonusBps' });
      requests.push({ target: this._policyAddress!, iface: POLICY_IFACE, method: 'penaltyBps' });
    }
    const results = await this._read(requests);
    if (needsRates) {
      const bonus = first(results[ratesIndex]);
      const penalty = first(results[ratesIndex + 1]);
      // A failed read keeps the last good rates.
      if (typeof bonus === 'bigint' && typeof penalty === 'bigint') {
        this._rates = { value: { bonusBps: bonus, penaltyBps: penalty }, readAt: this._now() };
      }
    }
    if (needsGate) {
      const gate = first(results[0]);
      if (typeof gate !== 'string') throw new Error('verification emissionsGate read failed');
      this._emissionsGate = getAddress(gate);
    }
    const [epochResult] = await this._read([{ target: this._emissionsGate!, iface: GATE_IFACE, method: 'currentEpoch' }]);
    const currentEpoch = first(epochResult);
    if (typeof currentEpoch !== 'bigint') throw new Error('emissions gate currentEpoch read failed');

    const failed = new Set<number>();
    for (const [agentId] of agents) out.set(agentId, { diff: [], same: [], billingFault: [] });
    for (const call of statusCalls) {
      const status = first(results[call.index]) as { verdict?: unknown; validUntilEpoch?: unknown; [index: number]: unknown } | undefined;
      if (!status) {
        failed.add(call.agentId);
        continue;
      }
      const verdict = status.verdict ?? status[1];
      const validUntil = status.validUntilEpoch ?? status[5];
      if (typeof verdict !== 'bigint' || typeof validUntil !== 'bigint') {
        failed.add(call.agentId);
        continue;
      }
      if (currentEpoch >= validUntil) continue;
      if (verdict === VERDICT_DIFF) out.get(call.agentId)!.diff.push(call.key);
      else if (verdict === VERDICT_SAME) out.get(call.agentId)!.same.push(call.key);
    }
    for (const [agentId, index] of agentCalls) {
      const entry = out.get(agentId);
      const status = first(results[index]) as { verifiedCount?: unknown; diffCount?: unknown; [index: number]: unknown } | undefined;
      const sameCount = status?.verifiedCount ?? status?.[0];
      const diffCount = status?.diffCount ?? status?.[1];
      if (!entry) continue;
      // Without the agent's status the result is partial: drop the agent, so the caller keeps
      // its last good answer (penalty included) instead of clearing it.
      if ((typeof sameCount !== 'bigint' && typeof sameCount !== 'number') || (typeof diffCount !== 'bigint' && typeof diffCount !== 'number')) {
        failed.add(agentId);
        continue;
      }
      const same = Number(sameCount);
      const diff = Number(diffCount);
      entry.agent = {
        sameCount: same,
        diffCount: diff,
        pointsMultiplierBps: this._rates ? verificationPointsMultiplierBps(same, diff, this._rates.value) : null,
      };
    }
    for (const agentId of failed) out.delete(agentId);
    for (const entry of out.values()) {
      entry.diff.sort();
      entry.same.sort();
    }
    return out;
  }
}

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);
const POLICY_V2_IFACE = new Interface(VERIFICATION_POINTS_POLICY_V2_ABI);
const KBF_V2_IFACE = new Interface(KBF_AUDITS_V2_ABI);
const BILLING_IFACE = new Interface(BILLING_AUDITS_ABI);
const TEE_IFACE = new Interface(TEE_ATTESTATION_AUDITS_ABI);
const CAPTIVE_IFACE = new Interface(CAPTIVE_BASE_AUDITS_ABI);

/** How long `policyActive` is reused; it changes only by an owner transaction. */
export const VERIFICATION_POLICY_ACTIVE_TTL_MS = VERIFICATION_RATES_TTL_MS;

/**
 * The V2 reader: the same answers from the V2 modules, in one Multicall3 round trip per read.
 *
 *   per service: kbfV2.liveModelVerdict, billing.liveBillingVerdict (both apply expiry on chain)
 *   per agent:   kbfV2.modelStatus, registry.agentMultipliers, tee.isTeeVerified,
 *                tee.latestAttestation, captive.latestPenalty
 *   once:        registry.currentEpoch, and policyV2.policyActive at most once an hour
 *
 * A model DIFF comes only from KBF V2 and a billing FAULT only from the billing module, so a billing
 * fault never reads as a model DIFF. The points multiplier is the registry's seller multiplier
 * while the V2 points policy is active, and null otherwise (the policy then leaves points as they are).
 * An agent with any failed read is left out, as on the M003 path.
 */
export class VerificationV2SignalsClient implements VerificationSignalsReader {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;
  private readonly _addresses: Pick<VerificationV2Addresses, 'verificationRegistry' | 'verificationPointsPolicyV2' | 'kbfAuditsV2' | 'billingAudits' | 'teeAttestationAudits' | 'captiveBaseAudits'>;
  private _policyActive: { value: boolean; readAt: number } | undefined;

  constructor(
    provider: AbstractProvider,
    addresses: VerificationV2Addresses,
    private readonly _now: () => number = Date.now,
    private readonly _preCutoverFallback?: VerificationSignalsReader,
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
    if (this._preCutoverFallback && !needsPolicy && !this._policyActive!.value) {
      return this._preCutoverFallback.readServiceVerdicts(queries);
    }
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
    if (this._preCutoverFallback && this._policyActive?.value === false) {
      return this._preCutoverFallback.readServiceVerdicts(queries);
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
