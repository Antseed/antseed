/**
 * Read side for everything that is a list or a history: pools and their
 * per-epoch figures, a wallet's position history, per-epoch usage. It is
 * served by the Antscan indexer (`payments.crypto.explorerApiUrl`), never
 * reconstructed from RPC log scans. Every method returns plain JSON-shaped
 * data; amounts stay as decimal strings.
 */

import { fetchDisplaySnapshot, type DisplaySnapshot } from './display-snapshot.js';
import type { StakeEligibility } from './stake-eligibility.js';
import { fetchRewardPositions, type RewardPositions } from './position-feed.js';

const FETCH_TIMEOUT_MS = 8_000;
const READ_BUDGET_MS = 18_000;
const RETRY_DELAY_MS = 750;
const CACHE_TTL_MS = 15_000;
/** Verdicts change at most once per audit round; one read covers every provider. */
export const VERIFICATIONS_TTL_MS = 3 * 60_000;
const VERIFICATIONS_RETRY_MS = 60_000;
/** Antscan re-reads eligibility every 5 minutes; a failed read (an Antscan without the endpoint) is retried after a minute. */
const ELIGIBILITY_TTL_MS = 60_000;

export interface IndexedStakingEpoch {
  snapshotBlock?: number;
  lastBlockNumber?: number;
  complete?: boolean;
  epoch: number;
  totalPowerWeight: string;
  totalActiveStake: string;
  totalSellerPoints: string;
  totalWeightedPoolPoints: string;
  totalBuyerPoints: string;
  volumeUsdc: string;
  requests: string;
  stakerBudget: string;
}

export interface IndexedPool {
  participationComplete?: boolean;
  agentId: number;
  seller: string | null;
  sellerName: string | null;
  registered: boolean;
  openPositions: number;
  totalPositions: number;
  securityShareBps: string;
  activeStake: string;
  pendingStake: string;
  /** Pool stake and power next epoch, read on-chain at the pool's last snapshot; null when the explorer has none (or predates the fields). */
  nextActiveStake: string | null;
  nextWeight: string | null;
  weight: string;
  powerShareBps: number;
  lastWeight: string;
  usagePoints: string;
  weightedUsagePoints: string;
  lastUsagePoints: string;
  volumeUsdc: string;
  lastVolumeUsdc: string;
  volumeAvailable?: boolean;
  lastVolumeAvailable?: boolean;
  lastEmission: string;
  lastEmissionSettled: boolean;
  /** Preserve absent/invalid historical inputs instead of treating them as a real zero. */
  historicalYield?: { power: string; reward: string; settled: boolean } | null;
  stakers?: number | null;
  lastRewardPer1kPower: string | null;
  projectedEmission: string;
  projectedRewardPer1kPower: string | null;
}

export interface IndexedPools {
  currentEpoch: number;
  network: { current: IndexedStakingEpoch | null; last: IndexedStakingEpoch | null };
  pools: IndexedPool[];
}

export interface IndexedPoolEpoch {
  epoch: number;
  weight: string;
  activeStake: string;
  usagePoints: string;
  weightedUsagePoints: string;
  volumeUsdc: string;
  requests: string;
  settledEmission: string;
  settled: boolean;
}

export interface IndexedPoolDetail {
  activeStake?: string | null;
  pool: (IndexedPool & { firstStakeAt: number | null }) | null;
  epochs: IndexedPoolEpoch[];
  openPositions: number | null;
  stakers: number | null;
  /** Stake in open positions waiting for their activation epoch; null when the explorer predates the field. */
  pendingStake: string | null;
  /** Pool stake and power next epoch, read on-chain at the pool's last snapshot; null when the explorer has none (or predates the fields). */
  nextActiveStake: string | null;
  nextWeight: string | null;
}

export interface IndexedPosition {
  lastBlockNumber?: number;
  id: number;
  owner: string;
  agentId: number;
  amount: string;
  weightAmount: string;
  stakeStartEpoch: number;
  stakeEndEpoch: number;
  closedAtEpoch: number;
  closedBy: 'split' | 'merge' | 'move' | 'withdraw' | null;
  replacementIds: number[];
  sourceId: number | null;
  restaked: boolean;
  maxLocked: boolean;
  withdrawn: boolean;
  returnedAmount: string;
  slashedAmount: string;
  createdAt: number;
  closedAt: number | null;
  /** Live power this epoch as read by the explorer; null when the explorer could not read it or predates the field. */
  power?: string | null;
  nextPower?: string | null;
}

export interface IndexedSellerEpoch { seller: string; epoch: number; agentId: number | null; volumeUsdc: string; points: string; weightedPoints: string; requests: string; }
export interface IndexedBuyerEpoch { buyer: string; epoch: number; volumeUsdc: string; points: string; weightedPoints: string; requests: string; }
export interface IndexedParticipant { address: string; currentEpoch: number; seller: IndexedSellerEpoch[]; buyer: IndexedBuyerEpoch[]; }
/** Network settlement volume per epoch from the explorer's epoch metrics (covers legacy epochs too). */
export interface IndexedEpochMetric { epoch: number; volumeUsdc: string; requests: string; }

export interface IndexedVerificationService { service: string; serviceHash: string; verdict: string; }
export interface IndexedVerificationProvider {
  agentId: number;
  sameCount: number;
  diffCount: number;
  services: IndexedVerificationService[];
  /** V2 fields, present when Antscan indexes the V2 modules. */
  billing?: { faultCount: number; services: IndexedVerificationService[] };
  tee?: { level: 'NODE' | 'FULL_STACK'; validUntilEpoch: number | null };
  captive?: { tier: number; sellerCapBps: number; validUntilEpoch: number | null };
  multipliers?: { sellerBps: number; buyerBps: number; anyFault: boolean };
}
/** Every provider's model-verification verdicts, keyed by agent id; `baseUrl` is the explorer they link to. */
export interface IndexedVerifications { baseUrl: string; providers: Map<number, IndexedVerificationProvider>; }

/** Whether the pools contract accepts stake for each agent, as Antscan last read it (`readAt`, ms). */
export interface IndexedStakeEligibility { readAt: number; agents: Map<number, StakeEligibility>; }

export interface Indexer {
  verifications?(): Promise<IndexedVerifications>;
  stakeEligibility?(): Promise<IndexedStakeEligibility>;
  rewardPositions?(owner: string, outstanding?: boolean): Promise<RewardPositions>;
  displaySnapshot?(epoch: number): Promise<DisplaySnapshot>;
  invalidate?(): void;
  readonly baseUrl: string;
  pools(): Promise<IndexedPools>;
  pool(agentId: number, epochs?: number): Promise<IndexedPoolDetail>;
  positions(owner: string, includeClosed?: boolean): Promise<IndexedPosition[]>;
  stakingEpochs(limit?: number): Promise<IndexedStakingEpoch[]>;
  /** Settled volume per seller (lowercase address) for the last `epochs` epochs, newest first. */
  sellerEpochs(epochs?: number): Promise<Map<string, IndexedSellerEpoch[]>>;
  participant(address: string, epochs?: number): Promise<IndexedParticipant>;
  epochMetrics(): Promise<IndexedEpochMetric[]>;
}

export class IndexerError extends Error {
  constructor(message: string, readonly url: string, readonly status?: number) {
    super(message);
    this.name = 'IndexerError';
  }
}

const num = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const str = (value: unknown): string => (value === null || value === undefined ? '0' : String(value));
const lower = (value: unknown): string | null => (typeof value === 'string' && value ? value.toLowerCase() : null);
/** `convert(value)`, or null when the field is absent. */
const optional = <T>(value: unknown, convert: (value: unknown) => T): T | null => (value === null || value === undefined ? null : convert(value));
/** A non-negative integer string, or null for anything else (absent field, error marker, older explorer). */
const decimalOrNull = (value: unknown): string | null => (/^\d+$/.test(String(value ?? '')) ? String(value) : null);
/** A non-negative safe integer count, or null. */
const countOrNull = (value: unknown): number | null => (value != null && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null);
const CLOSE_REASONS = ['split', 'merge', 'move', 'withdraw'] as const;

function toStakingEpoch(row: Record<string, unknown> | null): IndexedStakingEpoch | null {
  if (!row) return null;
  return {
    snapshotBlock: row['snapshotBlock'] == null ? undefined : num(row['snapshotBlock']),
    lastBlockNumber: row['lastBlockNumber'] == null ? undefined : num(row['lastBlockNumber']),
    complete: ['epoch', 'totalActiveStake', 'totalPowerWeight', 'stakerBudget', 'totalWeightedPoolPoints'].every(key => /^\d+$/.test(String(row[key] ?? ''))),
    epoch: num(row['epoch']),
    totalPowerWeight: str(row['totalPowerWeight']),
    totalActiveStake: str(row['totalActiveStake']),
    totalSellerPoints: str(row['totalSellerPoints']),
    totalWeightedPoolPoints: str(row['totalWeightedPoolPoints']),
    totalBuyerPoints: str(row['totalBuyerPoints']),
    volumeUsdc: str(row['volumeUsdc']),
    requests: str(row['requests']),
    stakerBudget: str(row['stakerBudget']),
  };
}

function toPool(row: Record<string, unknown>): IndexedPool & { firstStakeAt: number | null } {
  return {
    participationComplete: ['openPositions', 'totalPositions'].every(key => row[key] != null && Number.isSafeInteger(Number(row[key])) && Number(row[key]) >= 0),
    agentId: num(row['agentId']),
    seller: lower(row['seller']),
    sellerName: typeof row['sellerName'] === 'string' ? row['sellerName'] : null,
    registered: row['registered'] === true,
    openPositions: num(row['openPositions']),
    totalPositions: num(row['totalPositions']),
    securityShareBps: str(row['securityShareBps']),
    activeStake: str(row['activeStake']),
    pendingStake: str(row['pendingStake']),
    nextActiveStake: decimalOrNull(row['nextActiveStake']),
    nextWeight: decimalOrNull(row['nextWeight']),
    weight: str(row['weight']),
    powerShareBps: num(row['powerShareBps']),
    lastWeight: str(row['lastWeight']),
    usagePoints: str(row['usagePoints']),
    weightedUsagePoints: str(row['weightedUsagePoints']),
    lastUsagePoints: str(row['lastUsagePoints']),
    volumeUsdc: str(row['volumeUsdc']),
    lastVolumeUsdc: str(row['lastVolumeUsdc']),
    volumeAvailable: row['volumeUsdc'] != null,
    lastVolumeAvailable: row['lastVolumeUsdc'] != null,
    lastEmission: str(row['lastEmission']),
    lastEmissionSettled: row['lastEmissionSettled'] === true,
    historicalYield: /^\d+$/.test(String(row['lastWeight'] ?? '')) && /^\d+$/.test(String(row['lastEmission'] ?? '')) && typeof row['lastEmissionSettled'] === 'boolean'
      ? { power: String(row['lastWeight']), reward: String(row['lastEmission']), settled: row['lastEmissionSettled'] } : null,
    stakers: countOrNull(row['stakers']),
    lastRewardPer1kPower: optional(row['lastRewardPer1kPower'], str),
    projectedEmission: str(row['projectedEmission']),
    projectedRewardPer1kPower: optional(row['projectedRewardPer1kPower'], str),
    firstStakeAt: optional(row['firstStakeAt'], num),
  };
}

function toPosition(row: Record<string, unknown>): IndexedPosition {
  const closedBy = CLOSE_REASONS.find((reason) => reason === row['closedBy']) ?? null;
  return {
    lastBlockNumber: row['lastBlockNumber'] == null ? undefined : num(row['lastBlockNumber']),
    id: num(row['id']),
    owner: lower(row['owner']) ?? '',
    agentId: num(row['agentId']),
    amount: str(row['amount']),
    weightAmount: str(row['weightAmount']),
    stakeStartEpoch: num(row['stakeStartEpoch']),
    stakeEndEpoch: num(row['stakeEndEpoch']),
    closedAtEpoch: num(row['closedAtEpoch']),
    closedBy,
    replacementIds: Array.isArray(row['replacementIds']) ? (row['replacementIds'] as unknown[]).map(num) : [],
    sourceId: optional(row['sourceId'], num),
    restaked: row['restaked'] === true,
    maxLocked: row['maxLocked'] === true,
    withdrawn: row['withdrawn'] === true,
    returnedAmount: str(row['returnedAmount']),
    slashedAmount: str(row['slashedAmount']),
    createdAt: num(row['createdAt']),
    closedAt: optional(row['closedAt'], num),
    power: decimalOrNull(row['power']),
    nextPower: decimalOrNull(row['nextPower']),
  };
}

const toSellerEpoch = (row: Record<string, unknown>): IndexedSellerEpoch => ({
  seller: lower(row['seller']) ?? '',
  epoch: num(row['epoch']),
  agentId: optional(row['agentId'], num),
  volumeUsdc: str(row['volumeUsdc']),
  points: str(row['points']),
  weightedPoints: str(row['weightedPoints']),
  requests: str(row['requests']),
});
const toBuyerEpoch = (row: Record<string, unknown>): IndexedBuyerEpoch => ({
  buyer: lower(row['buyer']) ?? '',
  epoch: num(row['epoch']),
  volumeUsdc: str(row['volumeUsdc']),
  points: str(row['points']),
  weightedPoints: str(row['weightedPoints']),
  requests: str(row['requests']),
});

/**
 * Parse `/api/verifications/verdicts` (`{ providers }`) or the full `/api/views/verifications`
 * (`{ verifications: { providers } }`); providers without a valid agent id are skipped.
 */
export function parseVerifications(raw: unknown, baseUrl: string): IndexedVerifications {
  const body = raw as { providers?: unknown; verifications?: { providers?: unknown } } | null;
  const view = body && Array.isArray(body.providers) ? body : body?.verifications;
  if (!view || !Array.isArray(view.providers)) throw new SyntaxError('Explorer verifications response has no providers.');
  const providers = new Map<number, IndexedVerificationProvider>();
  for (const row of view.providers as Array<Record<string, unknown>>) {
    if (!row || !/^\d+$/.test(String(row['agentId'] ?? ''))) continue;
    const agentId = Number(row['agentId']);
    if (!Number.isSafeInteger(agentId) || agentId === 0) continue;
    const services = (Array.isArray(row['services']) ? row['services'] as Array<Record<string, unknown>> : [])
      .filter(service => service && typeof service['service'] === 'string' && /^0x[0-9a-fA-F]{64}$/.test(String(service['serviceHash'] ?? '')))
      .map(service => ({ service: service['service'] as string, serviceHash: (service['serviceHash'] as string).toLowerCase(), verdict: String(service['verdict'] ?? '').toUpperCase() }));
    const count = (value: unknown, verdict: string) => countOrNull(value) ?? services.filter(service => service.verdict === verdict).length;
    const provider: IndexedVerificationProvider = { agentId, sameCount: count(row['verifiedCount'], 'SAME'), diffCount: count(row['diffCount'], 'DIFF'), services };
    Object.assign(provider, parseV2Fields(row));
    providers.set(agentId, provider);
  }
  return { baseUrl, providers };
}

function parseServices(value: unknown): IndexedVerificationService[] {
  return (Array.isArray(value) ? value as Array<Record<string, unknown>> : [])
    .filter(service => service && typeof service['service'] === 'string' && /^0x[0-9a-fA-F]{64}$/.test(String(service['serviceHash'] ?? '')))
    .map(service => ({ service: service['service'] as string, serviceHash: (service['serviceHash'] as string).toLowerCase(), verdict: String(service['verdict'] ?? '').toUpperCase() }));
}

const bpsOrNull = (value: unknown): number | null => {
  const n = countOrNull(value);
  return n !== null && n <= 65_535 ? n : null;
};
const epochOrNull = (value: unknown): number | null => countOrNull(value);
const TEE_LEVELS: Record<string, 'NODE' | 'FULL_STACK'> = { '1': 'NODE', NODE: 'NODE', '2': 'FULL_STACK', FULL_STACK: 'FULL_STACK' };

/**
 * The optional V2 fields of an Antscan provider row (`billing`, `tee`, `captive`, `multipliers`).
 * A field that is absent or malformed is left out, never guessed.
 */
export function parseV2Fields(row: Record<string, unknown>): Partial<Pick<IndexedVerificationProvider, 'billing' | 'tee' | 'captive' | 'multipliers'>> {
  const out: Partial<Pick<IndexedVerificationProvider, 'billing' | 'tee' | 'captive' | 'multipliers'>> = {};
  const billing = row['billing'] as Record<string, unknown> | undefined;
  if (billing && typeof billing === 'object') {
    const services = parseServices(billing['services']);
    const faultCount = countOrNull(billing['faultCount']) ?? services.filter(service => service.verdict === 'FAULT').length;
    out.billing = { faultCount, services };
  }
  const tee = row['tee'] as Record<string, unknown> | undefined;
  const level = tee && typeof tee === 'object' ? TEE_LEVELS[String(tee['level'] ?? '').toUpperCase()] : undefined;
  if (level) out.tee = { level, validUntilEpoch: epochOrNull(tee!['validUntilEpoch']) };
  const captive = row['captive'] as Record<string, unknown> | undefined;
  if (captive && typeof captive === 'object') {
    const tier = countOrNull(captive['tier']);
    const cap = bpsOrNull(captive['sellerCapBps']);
    if (tier !== null && tier > 0 && cap !== null) out.captive = { tier, sellerCapBps: cap, validUntilEpoch: epochOrNull(captive['validUntilEpoch']) };
  }
  const multipliers = row['multipliers'] as Record<string, unknown> | undefined;
  if (multipliers && typeof multipliers === 'object') {
    const sellerBps = bpsOrNull(multipliers['sellerBps']);
    const buyerBps = bpsOrNull(multipliers['buyerBps']);
    if (sellerBps !== null && buyerBps !== null) out.multipliers = { sellerBps, buyerBps, anyFault: multipliers['anyFault'] === true };
  }
  return out;
}

function parseStakeEligibility(raw: { readAt?: unknown; agents?: unknown }): IndexedStakeEligibility {
  if (!Array.isArray(raw.agents)) throw new SyntaxError('Explorer stake eligibility response has no agents.');
  const agents = new Map<number, StakeEligibility>();
  for (const row of raw.agents as Array<Record<string, unknown>>) {
    const agentId = num(row['agentId']);
    if (!Number.isSafeInteger(agentId) || agentId <= 0 || typeof row['stakeable'] !== 'boolean') continue;
    agents.set(agentId, { owner: lower(row['owner']), stakeable: row['stakeable'] });
  }
  return { readAt: num(raw.readAt), agents };
}

export class AntscanIndexer implements Indexer {
  readonly baseUrl: string;
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(baseUrl: string, private readonly fetchImpl: typeof fetch = fetch, private readonly ttlMs = CACHE_TTL_MS) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  /** Kept apart from `cache` so a wallet refresh does not re-read every provider's verdicts. */
  private verificationsCache: { at: number; value: Promise<IndexedVerifications> } | null = null;
  /** Kept apart from `cache` too: eligibility is display-only, and transactions check the chain. */
  private eligibilityCache: { at: number; value: Promise<IndexedStakeEligibility> } | null = null;

  invalidate(): void { this.cache.clear(); this.pending.clear(); }

  verifications(): Promise<IndexedVerifications> {
    const hit = this.verificationsCache;
    if (hit && Date.now() - hit.at < VERIFICATIONS_TTL_MS) return hit.value;
    const value = this.readVerdicts().then(raw => parseVerifications(raw, this.baseUrl));
    const entry = { at: Date.now(), value };
    this.verificationsCache = entry;
    // A failed read is retried after a minute, not on every pools refresh.
    value.catch(() => { if (this.verificationsCache === entry) entry.at = Date.now() - VERIFICATIONS_TTL_MS + VERIFICATIONS_RETRY_MS; });
    return value;
  }

  /** The compact verdicts (tens of KB); the full verification view (megabytes) only where Antscan predates them. */
  private async readVerdicts(): Promise<unknown> {
    try {
      return await this.read<unknown>(`${this.baseUrl}/api/verifications/verdicts`);
    } catch (error) {
      if (!(error instanceof IndexerError) || error.status !== 404) throw error;
      return this.read<unknown>(`${this.baseUrl}/api/views/verifications`);
    }
  }

  displaySnapshot(epoch: number): Promise<DisplaySnapshot> {
    const key = `display:${epoch}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value as Promise<DisplaySnapshot>;
    const value = fetchDisplaySnapshot(this.baseUrl, this.fetchImpl, epoch);
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => { if (this.cache.get(key)?.value === value) this.cache.delete(key); });
    return value;
  }

  private get<T>(path: string, cache = true): Promise<T> {
    const running = this.pending.get(path);
    if (cache && running) return running as Promise<T>;
    const hit = this.cache.get(path);
    if (cache && hit && Date.now() - hit.at < this.ttlMs) return hit.value as Promise<T>;
    const url = `${this.baseUrl}${path}`;
    const value = this.read<T>(url);
    if (cache) {
      this.pending.set(path, value);
      value.then(() => {
        if (this.pending.get(path) !== value) return;
        this.pending.delete(path);
        this.cache.set(path, { at: Date.now(), value });
      }, () => {
        if (this.pending.get(path) === value) this.pending.delete(path);
      });
    }
    return value;
  }

  private async read<T>(url: string): Promise<T> {
    const deadline = Date.now() + READ_BUDGET_MS;
    for (let attempt = 0; ; attempt++) {
      let retryAfter: string | null = null;
      let failure: IndexerError;
      try {
        const response = await this.fetchImpl(url, {
          signal: AbortSignal.timeout(Math.min(FETCH_TIMEOUT_MS, Math.max(1, deadline - Date.now()))),
          headers: { accept: 'application/json' },
        });
        if (response.ok) return await response.json() as T;
        retryAfter = response.headers.get('retry-after');
        await response.body?.cancel();
        failure = new IndexerError(`Explorer responded with HTTP ${response.status}`, url, response.status);
        if (response.status !== 408 && response.status !== 429 && response.status < 500) throw failure;
      } catch (error) {
        if (error instanceof IndexerError || error instanceof SyntaxError) throw error;
        failure = new IndexerError(`Explorer unreachable: ${(error as Error).message}`, url);
      }
      const requestedDelay = retryAfter === null ? 0 : /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - Date.now();
      const delay = Math.max(RETRY_DELAY_MS, Number.isFinite(requestedDelay) ? requestedDelay : 0);
      if (attempt >= 1 || delay + FETCH_TIMEOUT_MS > deadline - Date.now()) throw failure;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  async pools(): Promise<IndexedPools> {
    const raw = await this.get<{ currentEpoch: unknown; network: { current: Record<string, unknown> | null; last: Record<string, unknown> | null }; pools: Record<string, unknown>[] }>('/api/staking/pools');
    return {
      currentEpoch: num(raw.currentEpoch),
      network: { current: toStakingEpoch(raw.network?.current ?? null), last: toStakingEpoch(raw.network?.last ?? null) },
      pools: (raw.pools ?? []).map(toPool),
    };
  }

  async pool(agentId: number, epochs = 8): Promise<IndexedPoolDetail> {
    const raw = await this.get<{ pool: Record<string, unknown> | null; epochs: Record<string, unknown>[]; openPositions: unknown; stakers: unknown; pendingStake?: unknown; nextActiveStake?: unknown; nextWeight?: unknown; activeStake?: unknown }>(`/api/staking/pools/${agentId}?epochs=${epochs}`);
    return {
      pool: raw.pool ? toPool(raw.pool) : null,
      epochs: (raw.epochs ?? []).filter(row => row['volumeUsdc'] != null).map((row) => ({
        epoch: num(row['epoch']), weight: str(row['weight']), activeStake: str(row['activeStake']), usagePoints: str(row['usagePoints']), weightedUsagePoints: str(row['weightedUsagePoints']),
        volumeUsdc: str(row['volumeUsdc']), requests: str(row['requests']), settledEmission: str(row['settledEmission']), settled: row['settled'] === true,
      })),
      openPositions: countOrNull(raw.openPositions),
      stakers: countOrNull(raw.stakers),
      pendingStake: decimalOrNull(raw.pendingStake),
      nextActiveStake: decimalOrNull(raw.nextActiveStake),
      nextWeight: decimalOrNull(raw.nextWeight),
      activeStake: decimalOrNull(raw.activeStake),
    };
  }

  async positions(owner: string, includeClosed = true): Promise<IndexedPosition[]> {
    const raw = await this.get<{ positions: Record<string, unknown>[] }>(`/api/staking/positions?owner=${owner.toLowerCase()}${includeClosed ? '&includeClosed=1' : ''}`);
    return (raw.positions ?? []).map(toPosition);
  }

  rewardPositions(owner: string, outstanding = false): Promise<RewardPositions> {
    const key = `rewards:${owner.toLowerCase()}:${outstanding}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value as Promise<RewardPositions>;
    const value = (async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await fetchRewardPositions(owner, outstanding, path => this.get(path, false)); }
        catch (error) {
          if (!(error instanceof IndexerError && error.status === 409 && attempt === 0)) throw error;
        }
      }
    })();
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => { if (this.cache.get(key)?.value === value) this.cache.delete(key); });
    return value;
  }

  async stakingEpochs(limit = 8): Promise<IndexedStakingEpoch[]> {
    const raw = await this.get<Record<string, unknown>[]>(`/api/staking/epochs?limit=${limit}`);
    return (raw ?? []).map((row) => toStakingEpoch(row)!);
  }

  stakeEligibility(): Promise<IndexedStakeEligibility> {
    const hit = this.eligibilityCache;
    if (hit && Date.now() - hit.at < ELIGIBILITY_TTL_MS) return hit.value;
    const value = this.read<{ readAt?: unknown; agents?: unknown }>(`${this.baseUrl}/api/staking/eligibility`).then(parseStakeEligibility);
    const entry = { at: Date.now(), value };
    this.eligibilityCache = entry;
    value.catch(() => { if (this.eligibilityCache === entry) entry.at = Date.now(); });
    return value;
  }

  async sellerEpochs(epochs = 3): Promise<Map<string, IndexedSellerEpoch[]>> {
    const raw = await this.get<{ rows: Record<string, unknown>[] }>(`/api/staking/seller-epochs?epochs=${epochs}`);
    const bySeller = new Map<string, IndexedSellerEpoch[]>();
    for (const row of (raw.rows ?? []).map(toSellerEpoch)) bySeller.set(row.seller, [...(bySeller.get(row.seller) ?? []), row]);
    return bySeller;
  }

  async participant(address: string, epochs = 8): Promise<IndexedParticipant> {
    const raw = await this.get<{ address: unknown; currentEpoch: unknown; seller: Record<string, unknown>[]; buyer: Record<string, unknown>[] }>(`/api/staking/participants/${address.toLowerCase()}?epochs=${epochs}`);
    return { address: address.toLowerCase(), currentEpoch: num(raw.currentEpoch), seller: (raw.seller ?? []).map(toSellerEpoch), buyer: (raw.buyer ?? []).map(toBuyerEpoch) };
  }

  async epochMetrics(): Promise<IndexedEpochMetric[]> {
    const raw = await this.get<Record<string, unknown>[]>('/api/epochs');
    return (raw ?? []).map((row) => ({ epoch: num(row['epoch']), volumeUsdc: str(row['volumeUsdc']), requests: str(row['requests']) }));
  }
}

/** The indexer for a chain config; null when no explorer is configured (`explorerApiUrl: ''`). */
export function createIndexer(baseUrl: string | undefined, fetchImpl: typeof fetch = fetch): Indexer | null {
  return baseUrl ? new AntscanIndexer(baseUrl, fetchImpl) : null;
}
