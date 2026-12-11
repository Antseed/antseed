import type { BalanceData, PaymentConfig } from './types';

const BASE = '';

// Read bearer token from URL param (injected by the desktop app when opening the portal)
// Cached after first read — URL doesn't change during the session.
let _cachedToken: string | null | undefined;
function getBearerToken(): string | null {
  if (_cachedToken !== undefined) return _cachedToken;
  _cachedToken = new URLSearchParams(window.location.search).get('token');
  return _cachedToken;
}

async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const token = getBearerToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(`${BASE}${url}`, {
    headers,
    ...options,
  });
  if (!res.ok) {
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent('antseed:session-expired'));
    }
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export async function getBalance(): Promise<BalanceData> {
  return fetchJson('/api/balance');
}

export async function getConfig(): Promise<PaymentConfig> {
  return fetchJson('/api/config');
}

export interface RpcHealthResponse {
  ok: boolean;
  blockNumber: number;
  latencyMs: number;
}

export async function getRpcHealth(): Promise<RpcHealthResponse> {
  return fetchJson('/api/rpc-health');
}

/** Raw channel row from the buyer proxy's local ChannelStore — no on-chain enrichment. */
export interface RawChannel {
  channelId: string;
  peerId: string;
  seller: string;
  buyer: string;
  reserveCeiling: string | null;
  cumulativeSigned: string;
  deadline: number;
  reservedAt: number;
  status: string;
  requestCount: number;
  tokensDelivered: string;
}

/** Client-side enriched channel — `deposit`/`settled`/`status` are from on-chain reads. */
export interface ChannelData {
  channelId: string;
  seller: string;
  deposit: string;
  settled: string;
  reservedAt: number;
  deadline: number;
  closeRequestedAt: number;
  status: number;
}

export interface OperatorData {
  operator: string;
  nonce: number;
}

export async function getChannels(): Promise<{ channels: RawChannel[] }> {
  return fetchJson('/api/channels');
}

export async function getOperatorInfo(): Promise<OperatorData> {
  return fetchJson('/api/operator');
}

export async function signOperatorAuth(operator: string): Promise<{ ok: boolean; signature: string; nonce: number; buyer: string }> {
  return fetchJson('/api/operator/sign', {
    method: 'POST',
    body: JSON.stringify({ operator }),
  });
}

export interface EmissionsEpochInfo {
  currentEpoch: number;
  epochDuration: number;
  currentRate: string;
  epochEmission: string;
  genesis: number;
  halvingInterval: number;
}

export interface EmissionsEpochParams {
  sellerSharePct: number;
  buyerSharePct: number;
  reserveSharePct: number;
  teamSharePct: number;
  maxSellerSharePct: number;
  maxBuyerSharePct: number;
  initialized: boolean;
}

export interface EmissionsPendingRow {
  epoch: number;
  protocol: 'legacy' | 'recognized';
  epochEmission: string;
  params: EmissionsEpochParams | null;
  seller: { amount: string; userPoints: string; totalPoints: string; claimed: boolean };
  buyer:  { amount: string; userPoints: string; totalPoints: string; claimed: boolean };
  isCurrent: boolean;
}

export interface EmissionsPendingResponse {
  currentEpoch: number;
  rows: EmissionsPendingRow[];
}

export interface EmissionsShares extends EmissionsEpochParams {}

export async function getEmissionsInfo(): Promise<EmissionsEpochInfo> {
  return fetchJson('/api/emissions');
}

export async function getEmissionsPending(address: string, epochs = 10): Promise<EmissionsPendingResponse> {
  const params = new URLSearchParams({ address, epochs: String(epochs) });
  return fetchJson(`/api/emissions/pending?${params.toString()}`);
}

export async function getEmissionsShares(): Promise<EmissionsShares> {
  return fetchJson('/api/emissions/shares');
}

export async function getTransfersEnabled(): Promise<{ enabled: boolean; configured: boolean }> {
  return fetchJson('/api/emissions/transfers-enabled');
}

/** Tell the host app a pay action completed — it refocuses and refreshes. */
export async function notifyPaymentCompleted(): Promise<void> {
  await fetchJson('/api/pay/completed', { method: 'POST' });
}

export interface BuyerUsageChannelPoint {
  reservedAt: number;
  updatedAt: number;
  requestCount: number;
  inputTokens: string;
  outputTokens: string;
}

export interface BuyerUsageTotals {
  totalRequests: number;
  totalInputTokens: string;
  totalOutputTokens: string;
  totalSettlements: number;
  uniqueSellers: number;
  activeChannels: number;
  channels: BuyerUsageChannelPoint[];
}

/**
 * Personal buyer usage, sourced from the buyer's local channel store via
 * the payments server.
 */
export async function getBuyerUsage(): Promise<BuyerUsageTotals> {
  return fetchJson('/api/buyer-usage');
}

/** Old claim links hand off to the shared dashboard through their trusted host. */
export async function openRewardsDashboard(): Promise<void> {
  await fetchJson('/api/pay/open-rewards', { method: 'POST' });
}

export interface FreeTierDelegationEntry {
  staker: string;
  buyer: string;
  expiresAt: number;
  signature: string;
}

export interface FreeTierDelegationsInfo {
  ok: boolean;
  buyer: string;
  chainId: number;
  defaultDays: number;
  domain: { name: string; version: string; chainId: number };
  types: Record<string, Array<{ name: string; type: string }>>;
  delegations: FreeTierDelegationEntry[];
}

export async function getFreeTierDelegations(): Promise<FreeTierDelegationsInfo> {
  return fetchJson('/api/free-tier/delegations');
}

export async function saveFreeTierDelegation(delegation: { staker: string; expiresAt: number; signature: string }): Promise<{ ok: boolean }> {
  return fetchJson('/api/free-tier/delegations', {
    method: 'POST',
    body: JSON.stringify(delegation),
  });
}

/**
 * One epoch of one emissions contract (`source`, a 0x address): the colony pool keeps ANTS weights,
 * pulls and claims per pair (epoch N of one emissions contract has nothing to do with epoch N of
 * another). The Mac app sends every epoch list of `ColonyState.claim` (`antsEpochs`,
 * `workerAntsEpochs`, `unpulledEpochs`) as an array of these, `[{ "source": "0x…", "epoch": 3 }]`
 * (ColonyPayAPI.swift `colonyState`, which documents the same shape).
 */
export interface ColonyEpoch {
  source: string;
  epoch: number;
}

/**
 * What the Mac app found at its pool address: a recognized AntseedColonyPool (`verified`), a contract
 * it doesn't recognize (`unverified`), no contract at all (`noContract`), or not known yet (`unknown`).
 * The page links and claims only against a `verified` pool.
 */
export type ColonyPoolCode = 'verified' | 'unverified' | 'noContract' | 'unknown';

/** Antseed Colony (the Mac app): its pool, its worker key, the wallet its earnings go to, and what a wallet can claim. */
export interface ColonyState {
  pool: string | null;
  poolCode: ColonyPoolCode;
  worker: string;
  payout: string | null;
  /**
   * The wallet `claim` is for: the payout (the Mac's key while none is linked), or the wallet the page
   * asked about (`getColony({ account })`), such as an earlier payout wallet with credits of its own.
   */
  account: string;
  /**
   * What `account` can claim, as the Mac app read it: USDC (6 decimals) and ANTS (18), base units. For a
   * wallet other than the payout, only what the pool owes it itself (`workerAntsEpochs` is empty).
   */
  claim: {
    usdc: string;
    ants: string;
    /** Finished epochs with ANTS owed to the payout wallet, each with its emissions contract: claimAnts(source, epochs). */
    antsEpochs: ColonyEpoch[];
    /**
     * Finished epochs the pool earned ANTS for but hasn't pulled from emissions yet, each with the
     * emissions contract it is pulled from: the registry's current one (`emissions`) or one it has
     * since replaced.
     */
    unpulledEpochs: ColonyEpoch[];
    /** The registry's current emissions contract, when the Mac app read it. */
    emissions: string;
    /**
     * Epochs whose ANTS stayed with the Mac's key when it linked (outside what the link moves), each
     * with its emissions contract: claimAntsFor(worker, source, epochs) sends them to the payout. Counted in `ants`.
     */
    workerAntsEpochs: ColonyEpoch[];
    /** Whether the pool can send ANTS yet; false while ANTS transfers are closed (the ANTS stay owed in the pool). */
    antsTransferable: boolean;
    /** ANTS the pool owes the payout wallet outright rather than by epoch (its operator fee, or an epoch nobody earned in); claimOwedAnts sends them. Counted in `ants`. */
    outrightAnts: string;
    /** The block every read of this answer was made at: ANTS are claimed only from a read at or after the pull's block. */
    block: number;
    /** Why the ANTS could not be read, when the USDC could: the USDC can be claimed alone; the ANTS fields are empty and must not be claimed from. */
    antsError: string | null;
  } | null;
  /** False when the Mac app could not read the pool for this answer: `claim` is then its last read, to show but not to claim from. */
  claimFresh: boolean;
}

/** A worker's signed setPayout authorization (AntseedColonyPool.setPayout). */
export interface ColonyPayoutAuthorization {
  chainId: number;
  pool: string;
  worker: string;
  payout: string;
  deadline: number;
  signature: string;
}

/**
 * What Antseed Colony says now; with `minBlock`, read at that block or later (after a transaction
 * confirmed there); with `account`, with what the pool owes that wallet rather than the payout.
 */
export async function getColony({ minBlock, account }: { minBlock?: bigint; account?: string } = {}): Promise<ColonyState> {
  if (minBlock === undefined && account === undefined) return fetchJson('/api/colony');
  const body = { ...(minBlock !== undefined && { minBlock: Number(minBlock) }), ...(account !== undefined && { account }) };
  return fetchJson('/api/colony', { method: 'POST', body: JSON.stringify(body) });
}

/** Asks the Mac app to sign a link of its earnings to `payout` (the connected wallet). */
export async function signColonyLink(payout: string): Promise<ColonyPayoutAuthorization> {
  return fetchJson('/api/colony/link', { method: 'POST', body: JSON.stringify({ payout }) });
}
