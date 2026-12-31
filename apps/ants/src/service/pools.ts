import { closedPositionIds } from './positions.js';
import { capProjector, measurePoolPower, type EpochPool } from './pool-cap.js';
import { poolYield } from './yield.js';
import { Interface, ZeroAddress } from 'ethers';
import { multicallRead, type MulticallRequest, type SellerPoolPosition } from '@antseed/node/payments';
import type { AntsContext, ResolvedStack } from './context.js';
import type { PoolsView, PoolView, PoolEpochPoint, EpochVolume, SellerProfile, PoolYield } from '../api-types.js';
import { toJson } from './json.js';
import { explorerSellers, type ExplorerSellers } from './explorer.js';
import { mergePools, sortPools } from './pool-merge.js';
import { IndexerError, type Indexer, type IndexedPoolEpoch, type IndexedPools, type IndexedVerifications } from './indexer.js';
import { displayStakeEligibility } from './stake-eligibility.js';
import { displayData, type DisplayData } from './display-snapshot.js';
import { liveWalletPositions } from './indexed-wallet.js';
import type { LivePositions } from './position-feed.js';
import { IndexerSyncingError } from '../read-state.js';
import { attachVerification, claimVerificationRatesRead, verificationPolicyAddress, loadVerifications, verificationRates, VERIFICATION_POLICY_IFACE } from './pool-verification.js';

const VOLUME_EPOCHS = 9;
/** Epochs of per-pool history returned by the single-pool endpoint for charts. */
export const HISTORY_EPOCHS = 16;

async function safe<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try { return await read(); } catch { return fallback; }
}

function bps(part: bigint, whole: bigint): number {
  return whole === 0n ? 0 : Number(part * 10_000n / whole);
}

function per1k(reward: bigint, power: bigint): string | null {
  return power === 0n ? null : (reward * 1_000n * 10n ** 18n / power).toString();
}

const POOLS_IFACE = new Interface([
  'function minStakeEpochs() view returns (uint256)',
  'function MAX_STAKE_EPOCHS() view returns (uint256)',
  'function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) view returns (uint256)',
  'function poolWeightAtEpoch(uint256 agentId, uint256 epoch) view returns (uint256)',
  'function totalPowerWeightAtEpoch(uint256 epoch) view returns (uint256)',
  'function currentPoolSecurityShareBps(uint256 agentId) returns (uint256)',
  'function stakerAgentActiveStake(address staker, uint256 agentId) view returns (uint256)',
  'function positionWeightAtEpoch(uint256 positionId, uint256 epoch) view returns (uint256)',
]);
const ACCOUNTING_IFACE = new Interface([
  'function agentEpochUsage(uint256 epoch, uint256 agentId) view returns (tuple(uint256 points, uint256 weightedPoints))',
  'function totalWeightedPoolPointsByEpoch(uint256 epoch) view returns (uint256)',
  'function sellerPointsByEpoch(uint256 epoch, address seller) view returns (uint256)',
  'function totalSellerPointsByEpoch(uint256 epoch) view returns (uint256)',
]);
const REWARDS_IFACE = new Interface([
  'function poolEpochEmissions(uint256 epoch, uint256 agentId) view returns (bool, uint256)',
  'function stakerEpochBudget(uint256 epoch) view returns (uint256)',
]);
/** Collects multicall requests and hands back typed readers once the batch has run. */
class Batch {
  private readonly requests: MulticallRequest[] = [];
  private results: Array<unknown[] | null> = [];
  add(target: string | null | undefined, iface: Interface, method: string, args: unknown[]): () => unknown[] | null {
    if (!target || target === ZeroAddress) return () => null;
    const index = this.requests.length;
    this.requests.push({ target, iface, method, args });
    return () => this.results[index] ?? null;
  }
  async run(ctx: AntsContext): Promise<void> {
    this.results = await multicallRead(ctx.requirePools().provider, this.requests);
  }
}

/** Adds the hourly verification-policy rate reads to `batch` when they are due; call the result after it runs. */
function addVerificationRateReads(ctx: AntsContext, batch: Batch): () => void {
  const store = claimVerificationRatesRead(ctx);
  if (!store) return () => {};
  const address = verificationPolicyAddress(ctx);
  const bonus = batch.add(address, VERIFICATION_POLICY_IFACE, 'bonusBps', []);
  const penalty = batch.add(address, VERIFICATION_POLICY_IFACE, 'penaltyBps', []);
  return () => store(bonus(), penalty());
}

/** Seller verification on each view, from the Antscan read started with the view and the cached policy rates. */
async function addVerification(ctx: AntsContext, views: PoolView[], verifications: Promise<IndexedVerifications | null>): Promise<void> {
  attachVerification(views, await verifications, verificationRates(ctx));
}

const big = (read: () => unknown[] | null, index = 0): bigint => {
  const value = read()?.[index];
  return typeof value === 'bigint' ? value : 0n;
};

interface PowerCapShares { last: number; current: number; next: number; }

const NO_CAP: PowerCapShares = { last: 10_000, current: 10_000, next: 10_000 };
const CAP_IFACE = new Interface(['function maxPoolShareBps(uint256 epoch) view returns (uint256)']);

/** Null when the policy does not answer as a pool power cap. */
async function powerCapShares(ctx: AntsContext, policy: string, epoch: number): Promise<PowerCapShares | null> {
  const batch = new Batch();
  const reads = [Math.max(0, epoch - 1), epoch, epoch + 1].map(at => batch.add(policy, CAP_IFACE, 'maxPoolShareBps', [at]));
  await batch.run(ctx);
  const [last, current, next] = reads.map(read => read()?.[0]);
  if (typeof last !== 'bigint' || typeof current !== 'bigint' || typeof next !== 'bigint') return null;
  return { last: Number(last), current: Number(current), next: Number(next) };
}

interface PoolContext {
  display: DisplayData;
  totalActiveStake: bigint;
  stack: ResolvedStack;
  epochs: number[];
  totalPowerWeight: bigint;
  stakerBudget: bigint;
  totalWeightedPoolPoints: bigint;
  /**
   * Whether added stake's effect on a pool's reward can be projected: pool reward weight is raw
   * pool power, or the pool power cap. Under an unknown policy yields omit the staker budget.
   */
  projectable: boolean;
  /** The pool power cap's share in the previous, current and next epoch; absent without a readable cap. */
  cap: PowerCapShares;
  /** Where this epoch's network totals came from; live yields only pair them with pool inputs from the same source. */
  networkSource: PoolInputSource;
  /** Previous epoch's staker budget and weighted pool points, for estimating unsettled pool emissions. */
  lastStakerBudget: bigint;
  lastTotalWeightedPoolPoints: bigint;
  explorer: ExplorerSellers;
  /** Your open positions per agent. */
  own: Map<number, OwnPool>;
  /** Antscan has not caught up with your latest transaction; `own` is empty until it does. */
  walletSyncing: boolean;
}

/** The source of current-epoch pool or network figures. */
type PoolInputSource = 'snapshot' | 'indexer' | 'chain';

/** Ids, stake counting this epoch, stake still pending activation, and live power of your positions in one pool. */
export interface OwnPool { positionIds: number[]; power: bigint; stake: bigint; pending: bigint; }

function totalPending(own: Map<number, OwnPool>): bigint {
  return [...own.values()].reduce((sum, entry) => sum + entry.pending, 0n);
}

/** The wallet's live positions from Antscan; `walletSyncing` while Antscan has not caught up with its last transaction. */
async function walletLivePositions(ctx: AntsContext, epoch: number): Promise<{ live?: LivePositions; walletSyncing: boolean }> {
  if (ctx.address === ZeroAddress || !ctx.indexer()) return { walletSyncing: false };
  try {
    return { live: await liveWalletPositions(ctx, epoch), walletSyncing: false };
  } catch (error) {
    if (!(error instanceof IndexerSyncingError)) throw error;
    return { walletSyncing: true };
  }
}

async function poolContext(ctx: AntsContext, indexed?: IndexedPools): Promise<PoolContext> {
  const stack = await ctx.stack();
  const pools = ctx.requirePools();
  const poolRewards = ctx.poolRewards();
  const accounting = ctx.usageAccounting();
  const epoch = stack.currentEpoch;
  // Display inputs, the wallet's live positions and seller profiles come from separate Antscan reads.
  const [display, { live, walletSyncing }, explorer] = await Promise.all([
    displayData(ctx, stack),
    walletLivePositions(ctx, epoch),
    explorerSellers(ctx.chain.explorerApiUrl),
  ]);
  const snapshotCurrent = display.snapshot?.epochs.find(row => row.epoch === epoch);
  const current = snapshotCurrent ?? (display.source.error ? null : indexed?.currentEpoch === epoch && indexed.network.current?.epoch === epoch && indexed.network.current.complete !== false ? indexed.network.current : null);
  const networkSource: PoolInputSource = snapshotCurrent ? 'snapshot' : current ? 'indexer' : 'chain';
  const last = display.snapshot?.epochs.find(row => row.epoch === epoch - 1) ?? (display.source.error ? null : indexed?.currentEpoch === epoch && indexed.network.last?.epoch === epoch - 1 && indexed.network.last.complete !== false ? indexed.network.last : null);
  const epochs = Array.from({ length: VOLUME_EPOCHS }, (_, index) => epoch - index).filter((value) => value >= 0);
  const [totalPowerWeight, stakerBudget, totalWeightedPoolPoints, lastStakerBudget, lastTotalWeightedPoolPoints, own, poolWeightPolicy] = await Promise.all([
    current ? Promise.resolve(BigInt(current.totalPowerWeight)) : safe(() => pools.totalPowerWeightAtEpoch(epoch), 0n),
    current ? Promise.resolve(BigInt(current.stakerBudget)) : poolRewards ? safe(() => poolRewards.stakerEpochBudget(epoch), 0n) : Promise.resolve(0n),
    current ? Promise.resolve(BigInt(current.totalWeightedPoolPoints)) : accounting ? safe(() => accounting.totalWeightedPoolPointsByEpoch(epoch), 0n) : Promise.resolve(0n),
    last ? Promise.resolve(BigInt(last.stakerBudget)) : !ctx.indexer()?.displaySnapshot && poolRewards && epoch > 0 ? safe(() => poolRewards.stakerEpochBudget(epoch - 1), 0n) : Promise.resolve(0n),
    last ? Promise.resolve(BigInt(last.totalWeightedPoolPoints)) : !ctx.indexer()?.displaySnapshot && accounting && epoch > 0 ? safe(() => accounting.totalWeightedPoolPointsByEpoch(epoch - 1), 0n) : Promise.resolve(0n),
    (async () => {
      if (ctx.address === ZeroAddress || live || walletSyncing) return [];
      const [open, closed] = await Promise.all([pools.allStakerPositionIds(ctx.address), closedPositionIds(ctx)]);
      return pools.positionsBatch([...new Set([...open, ...closed.ids])]);
    })(),
    accounting ? safe(() => accounting.poolWeightPolicy(), null) : Promise.resolve(null),
  ]);
  // A moved/split source keeps its power until its effective epoch, so it still counts as open here.
  const openRows = own.filter((position) => position.owner.toLowerCase() === ctx.address.toLowerCase() && !position.withdrawn && (position.closedAtEpoch === 0 || position.closedAtEpoch > epoch));
  const [totalActiveStake, ownSummary, cap] = await Promise.all([
    current ? Promise.resolve(BigInt(current.totalActiveStake)) : safe(() => pools.totalActiveStakeAtEpoch(epoch), 0n),
    live ? Promise.resolve(ownPoolsFromLive(live)) : ownPools(ctx, openRows, epoch),
    poolWeightPolicy && poolWeightPolicy !== ZeroAddress ? safe(() => powerCapShares(ctx, poolWeightPolicy, epoch), null) : Promise.resolve(null),
  ]);
  const projectable = poolWeightPolicy === ZeroAddress || cap !== null;
  return { stack, display, totalActiveStake, epochs, totalPowerWeight, stakerBudget, totalWeightedPoolPoints, networkSource, projectable, cap: cap ?? NO_CAP, lastStakerBudget, lastTotalWeightedPoolPoints, explorer, own: ownSummary, walletSyncing };
}

function ownPoolsFromLive(live: LivePositions): Map<number, OwnPool> {
  return new Map(live.summary.map(row => [row.agentId, { positionIds: row.positionIds, power: BigInt(row.power), stake: BigInt(row.activeStake), pending: BigInt(row.pendingStake) }]));
}

export async function ownPools(ctx: AntsContext, rows: SellerPoolPosition[], epoch: number): Promise<Map<number, OwnPool>> {
  const power = new Map<number, bigint>();
  if (rows.length > 0) {
    const poolsAddress = ctx.requirePools().contractAddress;
    const batch = new Batch();
    const reads = rows.map((position) => batch.add(poolsAddress, POOLS_IFACE, 'positionWeightAtEpoch', [position.id, epoch]));
    await batch.run(ctx);
    rows.forEach((position, index) => power.set(position.id, big(reads[index]!)));
  }
  const own = new Map<number, OwnPool>();
  for (const position of rows) {
    const entry = own.get(position.agentId) ?? { positionIds: [], power: 0n, stake: 0n, pending: 0n };
    entry.positionIds.push(position.id);
    entry.power += power.get(position.id) ?? 0n;
    if (position.stakeStartEpoch <= epoch) entry.stake += position.amount;
    else if (position.closedAtEpoch === 0) entry.pending += position.amount;
    own.set(position.agentId, entry);
  }
  return own;
}

async function describePools(ctx: AntsContext, agents: Array<[number, string | null]>, context: PoolContext): Promise<PoolView[]> {
  const poolsAddress = ctx.requirePools().contractAddress;
  const epoch = context.stack.currentEpoch;
  const first = new Batch();
  const firstReads = agents.map(([agentId]) => ({
    weight: first.add(poolsAddress, POOLS_IFACE, 'poolWeightAtEpoch', [agentId, epoch]),
  }));
  const [eligibility] = await Promise.all([displayStakeEligibility(ctx, agents.map(([agentId]) => agentId)), first.run(ctx)]);
  const resolved = agents.map(([agentId], index) => {
    const read = firstReads[index]!;
    const registration = eligibility.get(agentId)!;
    const stakeable = registration.stakeable;
    const seller = stakeable ? registration.owner : context.explorer.byAgent.get(agentId) ?? null;
    const weight = big(read.weight);
    const mine = context.own.get(agentId);
    return { agentId, stakeable, seller, weight, mine, full: weight !== 0n || stakeable || mine !== undefined };
  });

  const none = () => null;
  const readHistory = !ctx.indexer()?.displaySnapshot && epoch > 0;
  const batch = new Batch();
  const reads = resolved.map(({ agentId, full }) => ({
    activeStake: full ? batch.add(poolsAddress, POOLS_IFACE, 'poolActiveStakeAtEpoch', [agentId, epoch]) : none,
    lastWeight: full && readHistory ? batch.add(poolsAddress, POOLS_IFACE, 'poolWeightAtEpoch', [agentId, epoch - 1]) : none,
    security: full ? batch.add(poolsAddress, POOLS_IFACE, 'currentPoolSecurityShareBps', [agentId]) : none,
    usage: full ? batch.add(ctx.chain.usageAccountingAddress, ACCOUNTING_IFACE, 'agentEpochUsage', [epoch, agentId]) : none,
    lastUsage: full && readHistory ? batch.add(ctx.chain.usageAccountingAddress, ACCOUNTING_IFACE, 'agentEpochUsage', [epoch - 1, agentId]) : none,
    lastEmission: full && readHistory ? batch.add(ctx.chain.sellerPoolsRewardsAddress, REWARDS_IFACE, 'poolEpochEmissions', [epoch - 1, agentId]) : none,
  }));
  await batch.run(ctx);

  return resolved.map(({ agentId, stakeable, seller, weight, mine }, index) => {
    const read = reads[index]!;
    const lastWeight = big(read.lastWeight);
    const usage = read.usage()?.[0] as unknown as [bigint, bigint] | undefined;
    const points = usage?.[0] ?? 0n;
    const weightedPoints = usage?.[1] ?? 0n;
    const lastUsage = read.lastUsage()?.[0] as unknown as [bigint, bigint] | undefined;
    const lastPoints = lastUsage?.[0] ?? 0n;
    const lastWeightedPoints = lastUsage?.[1] ?? 0n;
    const emission = read.lastEmission();
    const settled = emission?.[0] === true;
    // Until a claim settles the pool's epoch, estimate its emission from last
    // epoch's weighted usage share of the staker budget (same math the contract applies).
    const emissionAmount = settled
      ? (emission?.[1] as bigint)
      : context.lastTotalWeightedPoolPoints > 0n ? context.lastStakerBudget * lastWeightedPoints / context.lastTotalWeightedPoolPoints : 0n;
    const yourPower = mine?.power ?? 0n;
    const projected = context.totalWeightedPoolPoints > 0n && weightedPoints > 0n
      ? context.stakerBudget * weightedPoints / context.totalWeightedPoolPoints
      : 0n;
    const profile: SellerProfile | null = seller ? context.explorer.byAddress.get(seller.toLowerCase()) ?? null : null;
    return {
      agentId,
      seller,
      profile,
      hasPool: weight !== 0n,
      stakeable,
      activeStake: big(read.activeStake).toString(),
      weight: weight.toString(),
      powerShareBps: bps(weight, context.totalPowerWeight),
      securityShareBps: Number(big(read.security)),
      volumes: [],
      volumeStatus: 'unavailable' as const,
      usagePoints: points.toString(),
      weightedUsagePoints: weightedPoints.toString(),
      lastEpochUsagePoints: lastPoints.toString(),
      lastEpochEmission: emissionAmount > 0n ? emissionAmount.toString() : null,
      lastEpochEmissionSettled: settled,
      lastEpochRewardPer1kPower: emissionAmount > 0n ? per1k(emissionAmount, lastWeight) : null,
      projectedRewardPer1kPower: projected > 0n ? per1k(projected, weight) : null,
      yourStake: (mine?.stake ?? 0n).toString(),
      yourPendingStake: (mine?.pending ?? 0n).toString(),
      yourPower: yourPower.toString(),
      yourPoolShareBps: bps(yourPower, weight),
      yourPositionIds: mine?.positionIds ?? [],
    };
  });
}

/**
 * Pool comparison. Statistics for every pool come from the indexer; the
 * chain is read only for this wallet's own positions. Without an indexer
 * (or while it is down) only the pools this wallet stakes in are listed,
 * described live, and `source` says so.
 */
/**
 * Start the Antscan reads the pools view needs later, so they run alongside `/api/staking/pools`;
 * the later calls join these requests. Failures surface (or fall back) at those later calls.
 */
function warmPoolReads(indexer: Indexer): void {
  const reads: Array<Promise<unknown> | undefined> = [indexer.stakeEligibility?.(), indexer.sellerEpochs(VOLUME_EPOCHS), indexer.epochMetrics()];
  for (const read of reads) read?.catch(() => {});
}

export async function poolsView(ctx: AntsContext): Promise<PoolsView> {
  const indexer = ctx.indexer();
  let indexerError: string | null = null;
  // Start public data immediately; do not put it behind wallet/reward RPC work. The later reads
  // of these paths join the requests started here.
  const verifications = loadVerifications(ctx);
  if (indexer) warmPoolReads(indexer);
  const indexed = indexer ? await indexer.pools().catch(error => {
    if (error instanceof IndexerError) { indexerError = error.message; return null; }
    throw error;
  }) : null;
  const context = await poolContext(ctx, indexed ?? undefined);
  const epochs = context.epochs;
  const base = {
    currentEpoch: context.stack.currentEpoch,
    firstRewardedEpoch: context.stack.effectiveEpoch,
    stakerBudget: context.stakerBudget.toString(),
    explorer: ctx.chain.explorerApiUrl ?? null,
  };
  if (indexer && indexed) {
    try {
      const [sellerEpochs, metrics] = await Promise.all([indexer.sellerEpochs(VOLUME_EPOCHS), indexer.epochMetrics()]);
      const views = mergePools({ indexed, explorer: context.explorer, sellerEpochs, epochs, own: context.own });
      await verifyStakeability(ctx, views);
      for (const view of views) setVolumeStatus(view, indexed.currentEpoch, context.stack.currentEpoch);
      await enrichYields(ctx, context, views, indexed);
      await capViews(ctx, context, views);
      await addVerification(ctx, views, verifications);
      const totalPower = context.totalPowerWeight;
      return toJson({
        ...base,
        totalActiveStake: context.totalActiveStake.toString(),
        totalPowerWeight: totalPower.toString(),
        networkVolumes: metrics.filter(row => epochs.includes(row.epoch)).map((row): EpochVolume => ({ epoch: row.epoch, usdc: row.volumeUsdc })),
        ...ownPowerSummary(context, views),
        yourPendingStake: totalPending(context.own).toString(),
        walletSyncing: context.walletSyncing,
        source: 'indexer',
        sourceError: context.display.source.error ?? null,
        displaySource: context.display.source,
        pools: sortPools(views),
      });
    } catch (error) {
      if (!(error instanceof IndexerError)) throw error;
      return chainOnlyPools(ctx, context, base, error.message, verifications);
    }
  }
  return chainOnlyPools(ctx, context, base, indexerError, verifications);
}

async function chainOnlyPools(
  ctx: AntsContext,
  context: PoolContext,
  base: Pick<PoolsView, 'currentEpoch' | 'firstRewardedEpoch' | 'stakerBudget' | 'explorer'>,
  sourceError: string | null,
  verifications: Promise<IndexedVerifications | null>,
): Promise<PoolsView> {
  const agents: Array<[number, string | null]> = [...context.own.keys()].map((agentId) => [agentId, null]);
  const views = sortPools(await describePools(ctx, agents, context));
  await enrichYields(ctx, context, views);
  await capViews(ctx, context, views);
  await addVerification(ctx, views, verifications);
  const totalActiveStake = context.totalActiveStake;
  return toJson({
    ...base,
    totalActiveStake: totalActiveStake.toString(),
    totalPowerWeight: context.totalPowerWeight.toString(),
    networkVolumes: [],
    ...ownPowerSummary(context, views),
    yourPendingStake: totalPending(context.own).toString(),
    walletSyncing: context.walletSyncing,
    source: 'chain',
    sourceError,
    displaySource: context.display.source,
    pools: views,
  });
}

export async function singlePool(ctx: AntsContext, agentId: number): Promise<PoolView & { currentEpoch: number; walletSyncing: boolean }> {
  const indexer = ctx.indexer();
  // Load the index first so network totals come from the same source as its pool inputs, as in the list.
  const indexed = indexer ? await indexer.pools().catch(error => {
    if (error instanceof IndexerError) return null;
    throw error;
  }) : null;
  const verifications = loadVerifications(ctx);
  const context = await poolContext(ctx, indexed ?? undefined);
  if (indexer && indexed) {
    try {
      const sellerEpochs = await indexer.sellerEpochs(VOLUME_EPOCHS);
      const ownHere = new Map([...context.own.entries()].filter(([id]) => id === agentId));
      const explorer = { byAddress: context.explorer.byAddress, byAgent: new Map([...context.explorer.byAgent.entries()].filter(([id]) => id === agentId)) };
      const merged = mergePools({ indexed: { ...indexed, pools: indexed.pools.filter((pool) => pool.agentId === agentId) }, explorer, sellerEpochs, epochs: context.epochs, own: ownHere });
      const view = merged.find((pool) => pool.agentId === agentId);
      if (view) {
        await verifyStakeability(ctx, [view]);
        setVolumeStatus(view, indexed.currentEpoch, context.stack.currentEpoch);
        await enrichYields(ctx, context, [view], indexed);
        await addVerification(ctx, [view], verifications);
        const detail = indexer.displaySnapshot ? await indexer.pool(agentId, HISTORY_EPOCHS).catch(() => null) : null;
        if (detail) {
          view.stakers = detail.stakers;
          if (detail.openPositions != null) view.openPositions = detail.openPositions;
          if (detail.pendingStake != null) view.pendingStake = detail.pendingStake;
          if (detail.nextActiveStake != null && detail.nextWeight != null) { view.nextActiveStake = detail.nextActiveStake; view.nextWeight = detail.nextWeight; }
          if (detail.activeStake != null) view.activeStake = detail.activeStake;
          const indexedPool = indexed.pools.find((pool) => pool.agentId === agentId);
          view.history = poolHistory(detail.epochs, context.stack.currentEpoch, indexedPool && indexed.currentEpoch === context.stack.currentEpoch
            ? { last: indexedPool.lastEmission, current: indexedPool.projectedEmission } : undefined);
        }
        await capViews(ctx, context, [view]);
        return toJson({ ...view, currentEpoch: context.stack.currentEpoch, walletSyncing: context.walletSyncing });
      }
    } catch (error) {
      if (!(error instanceof IndexerError)) throw error;
    }
  }
  const [view] = await describePools(ctx, [[agentId, null]], context);
  if (view) {
    await enrichYields(ctx, context, [view]);
    await capViews(ctx, context, [view]);
    await addVerification(ctx, [view], verifications);
  }
  return toJson({ ...view!, currentEpoch: context.stack.currentEpoch, walletSyncing: context.walletSyncing });
}

/**
 * Oldest-first epoch rows up to the current epoch; the current epoch is a partial, unsettled point.
 * The indexer only records an emission once a claim settles it, so the previous epoch falls back to
 * the pool's running estimate and the current epoch to its projection until then.
 */
export function poolHistory(epochs: IndexedPoolEpoch[], currentEpoch: number, estimates?: { last: string; current: string }): PoolEpochPoint[] {
  return (epochs ?? [])
    .filter((row) => row.epoch <= currentEpoch)
    .sort((a, b) => a.epoch - b.epoch)
    .map((row) => {
      const settled = row.settled && row.epoch < currentEpoch;
      let emission = row.settledEmission;
      if (!settled && estimates && !/^[1-9]/.test(emission)) {
        if (row.epoch === currentEpoch - 1) emission = estimates.last;
        else if (row.epoch === currentEpoch) emission = estimates.current;
      }
      return { epoch: row.epoch, activeStake: row.activeStake, weight: row.weight, volumeUsdc: row.volumeUsdc, requests: row.requests, emission, settled };
    });
}

function setVolumeStatus(view: PoolView, indexedEpoch: number, currentEpoch: number): void {
  if (indexedEpoch !== currentEpoch) {
    view.volumes = [];
    view.volumeStatus = 'stale';
  } else view.volumeStatus = view.volumes.length ? 'available' : 'unavailable';
}

async function verifyStakeability(ctx: AntsContext, views: PoolView[]): Promise<void> {
  const eligibility = await displayStakeEligibility(ctx, views.map(view => view.agentId));
  for (const view of views) view.stakeable = eligibility.get(view.agentId)!.stakeable;
}

/** Read historical principal and emission inputs together; failed reads remain unknown. */
async function enrichYields(ctx: AntsContext, context: PoolContext, views: PoolView[], indexed?: IndexedPools): Promise<void> {
  if (ctx.indexer()?.displaySnapshot) {
    const current = await indexedYields(ctx, context, views);
    const rows = context.display.snapshot?.pools.filter(row => row.epoch === context.stack.currentEpoch) ?? [];
    addLiveYields(context, views.filter(view => current.has(view.agentId)), 'snapshot', rows.map(livePool));
    return;
  }
  const epoch = context.stack.currentEpoch - 1;
  const batch = new Batch();
  const minLock = batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'minStakeEpochs', []);
  const maxLock = batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'MAX_STAKE_EPOCHS', []);
  const budget = batch.add(ctx.chain.sellerPoolsRewardsAddress, REWARDS_IFACE, 'stakerEpochBudget', [Math.max(0, epoch)]);
  const totalPoints = batch.add(ctx.chain.usageAccountingAddress, ACCOUNTING_IFACE, 'totalWeightedPoolPointsByEpoch', [Math.max(0, epoch)]);
  const historical = new Map(indexed?.currentEpoch === context.stack.currentEpoch
    ? indexed.pools.flatMap(p => p.historicalYield ? [[p.agentId, p.historicalYield] as const] : []) : []);
  // The seller directory includes providers without a staking pool. Their yield is
  // unavailable; querying historical contracts for each of them dominates cold loads.
  const candidates = views.filter(view => view.hasPool || view.yourPositionIds.length > 0 || BigInt(historical.get(view.agentId)?.power ?? '0') > 0n);
  const reads = candidates.map(view => ({
    power: historical.has(view.agentId) ? () => [BigInt(historical.get(view.agentId)!.power)] : batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'poolWeightAtEpoch', [view.agentId, Math.max(0, epoch)]),
    principal: batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'poolActiveStakeAtEpoch', [view.agentId, Math.max(0, epoch)]),
    emission: historical.get(view.agentId)?.settled ? () => [true, BigInt(historical.get(view.agentId)!.reward)] : batch.add(ctx.chain.sellerPoolsRewardsAddress, REWARDS_IFACE, 'poolEpochEmissions', [Math.max(0, epoch), view.agentId]),
    points: batch.add(ctx.chain.usageAccountingAddress, ACCOUNTING_IFACE, 'agentEpochUsage', [Math.max(0, epoch), view.agentId]),
  }));
  const capped = context.cap.next < 10_000;
  const totalPower = capped ? batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'totalPowerWeightAtEpoch', [Math.max(0, epoch)]) : () => null;
  // Pricing under the cap needs every pool's points, also those a single-pool read does not show.
  const others = capped ? (indexed?.pools ?? []).filter(pool => !candidates.some(view => view.agentId === pool.agentId)).map(pool => ({
    agentId: pool.agentId,
    power: batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'poolWeightAtEpoch', [pool.agentId, Math.max(0, epoch)]),
    points: batch.add(ctx.chain.usageAccountingAddress, ACCOUNTING_IFACE, 'agentEpochUsage', [Math.max(0, epoch), pool.agentId]),
  })) : [];
  const storeRates = addVerificationRateReads(ctx, batch);
  await batch.run(ctx);
  storeRates();
  const networkPower = big(totalPower);
  const inputs = [...candidates.map((view, i) => ({ agentId: view.agentId, power: reads[i]!.power, points: reads[i]!.points })), ...others]
    .map((row): EpochPool => ({ agentId: row.agentId, power: big(row.power), weightedPoints: (row.points()?.[0] as { weightedPoints?: bigint } | undefined)?.weightedPoints ?? 0n }));
  const project = capped ? capProjector(inputs, {
    totalPower: networkPower, totalWeightedPoints: big(totalPoints), budget: big(budget), fromShareBps: context.cap.last, toShareBps: context.cap.next,
  }) : null;
  candidates.forEach((view, i) => {
    const read = reads[i]!;
    const emission = read.emission(), principal = read.principal()?.[0];
    let reward: bigint | null = emission?.[0] === true && typeof emission[1] === 'bigint' ? emission[1] : null;
    const b = budget()?.[0], total = totalPoints()?.[0];
    const points = (read.points()?.[0] as { weightedPoints?: bigint } | undefined)?.weightedPoints;
    if (reward === null && emission?.[0] === false && typeof b === 'bigint' && typeof total === 'bigint' && typeof points === 'bigint') reward = total > 0n ? b * points / total : 0n;
    view.yield = poolYield(reward, typeof principal === 'bigint' ? principal : null, epoch, context.stack.epochDuration, context.stack.genesis, emission?.[0] === true);
    view.yield.reward = reward?.toString() ?? null;
    view.yield.power = read.power()?.[0]?.toString() ?? null;
    view.yield.budget = context.projectable && typeof b === 'bigint' ? b.toString() : null;
    view.yield.minLockEpochs = minLock()?.[0] == null ? null : Number(minLock()![0]);
    view.yield.maxLockEpochs = maxLock()?.[0] == null ? null : Number(maxLock()![0]);
    setUnderCap(context, view.agentId, view.yield, project);
    view.statsUpdatedAt = Date.now();
  });
  // Indexed pool fields are only current when the index has reached this epoch.
  if (!indexed) addLiveYields(context, views, 'chain', views.map(livePool));
  else if (indexed.currentEpoch === context.stack.currentEpoch) addLiveYields(context, views, 'indexer', indexed.pools.map(livePool));
}

const livePool = (row: { agentId: number; weight: string; weightedUsagePoints: string }): EpochPool =>
  ({ agentId: row.agentId, power: BigInt(row.weight), weightedPoints: BigInt(row.weightedUsagePoints) });

/** Adds the projection beside the epoch's actual figures; without one, a capped pool's estimate holds its reward fixed. */
function setUnderCap(context: PoolContext, agentId: number, info: PoolYield, project: ReturnType<typeof capProjector>): void {
  if (context.cap.next >= 10_000) return;
  if (!project || info.reward == null || info.power == null) {
    info.budget = null;
    return;
  }
  const projection = project(agentId, BigInt(info.reward), BigInt(info.power));
  info.underCap = {
    epoch: context.stack.currentEpoch + 1,
    shareBps: context.cap.next,
    reward: projection.reward.toString(),
    countedPower: projection.countedPower.toString(),
    powerCeiling: projection.powerCeiling?.toString() ?? null,
    rivals: projection.rivals.map(rival => ({ reward: rival.reward.toString(), power: rival.power.toString(), others: rival.others.toString() })),
    // The projected reward on the same principal, so the rate scales with the reward.
    apr: info.apr === null || BigInt(info.reward) === 0n ? info.apr : info.apr * Number(projection.reward) / Number(info.reward),
  };
}

/**
 * Replace each view's raw power figures with what the cap counts, after every read has filled the
 * raw ones. `weight` stays raw: stakers split a pool's rewards by it.
 */
async function capViews(ctx: AntsContext, context: PoolContext, views: PoolView[]): Promise<void> {
  const epoch = context.stack.currentEpoch;
  const pools = ctx.requirePools();
  const nextTotal = context.cap.next < 10_000 && views.some(view => view.nextWeight != null)
    ? await safe(() => pools.totalPowerWeightAtEpoch(epoch + 1), 0n) : 0n;
  for (const view of views) {
    const power = BigInt(view.weight);
    const { others, counted } = measurePoolPower(power, context.totalPowerWeight, context.cap.current);
    view.countedWeight = counted.toString();
    view.powerShareBps = bps(counted, others + counted);
    if (power > 0n) view.yourPower = (BigInt(view.yourPower) * counted / power).toString();
    if (view.nextWeight != null) view.nextCountedWeight = measurePoolPower(BigInt(view.nextWeight), nextTotal, context.cap.next).counted.toString();
  }
}

/**
 * Your counted power across pools, and its share against the network with the shown pools' capped
 * excess taken out.
 */
function ownPowerSummary(context: PoolContext, views: PoolView[]): { yourTotalPower: string; yourNetworkShareBps: number } {
  const counted = new Map(views.map(view => [view.agentId, BigInt(view.yourPower)]));
  const total = [...context.own].reduce((sum, [agentId, entry]) => sum + (counted.get(agentId) ?? entry.power), 0n);
  const capped = views.reduce((sum, view) => sum + BigInt(view.weight) - BigInt(view.countedWeight ?? view.weight), 0n);
  return { yourTotalPower: total.toString(), yourNetworkShareBps: bps(total, context.totalPowerWeight - capped) };
}

/**
 * The epoch in progress, priced like a completed one: the pool's running share of
 * this epoch's staker budget over its current power. Early in an epoch the share
 * rests on little usage, so it is always an estimate. `views` must hold this
 * epoch's pool power and points from `source`; when the network totals came from
 * another source (one lagging the other), no live yield is published.
 */
function addLiveYields(context: PoolContext, views: PoolView[], source: PoolInputSource, inputs: EpochPool[]): void {
  if (context.networkSource !== source) return;
  const epoch = context.stack.currentEpoch;
  const duration = context.stack.epochDuration;
  const startsAt = context.stack.genesis + epoch * duration;
  const project = context.cap.next < 10_000 ? capProjector(inputs, {
    totalPower: context.totalPowerWeight, totalWeightedPoints: context.totalWeightedPoolPoints, budget: context.stakerBudget,
    fromShareBps: context.cap.current, toShareBps: context.cap.next,
  }) : null;
  for (const view of views) {
    const power = BigInt(view.weight);
    const points = BigInt(view.weightedUsagePoints);
    if (power === 0n || context.totalWeightedPoolPoints === 0n) continue;
    const reward = context.stakerBudget * points / context.totalWeightedPoolPoints;
    view.liveYield = {
      epoch, startsAt, endsAt: startsAt + duration, apr: null, apy: null, status: 'estimated',
      reward: reward.toString(), power: power.toString(), budget: context.projectable ? context.stakerBudget.toString() : null,
      minLockEpochs: view.yield?.minLockEpochs ?? null, maxLockEpochs: view.yield?.maxLockEpochs ?? null,
    };
    setUnderCap(context, view.agentId, view.liveYield, project);
  }
}

/** Fills display and historical yield fields from the snapshot; returns the agents whose current-epoch pool row it had. */
async function indexedYields(ctx: AntsContext, context: PoolContext, views: PoolView[]): Promise<Set<number>> {
  const snapshot = context.display.snapshot;
  const epoch = context.stack.currentEpoch - 1;
  const historical = new Map(snapshot?.pools.filter(row => row.epoch === epoch).map(row => [row.agentId, row]) ?? []);
  const current = new Map(snapshot?.pools.filter(row => row.epoch === context.stack.currentEpoch).map(row => [row.agentId, row]) ?? []);
  const network = snapshot?.epochs.find(row => row.epoch === epoch);
  const batch = new Batch();
  const minLock = batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'minStakeEpochs', []);
  const maxLock = batch.add(ctx.chain.sellerPoolsAddress, POOLS_IFACE, 'MAX_STAKE_EPOCHS', []);
  const storeRates = addVerificationRateReads(ctx, batch);
  await batch.run(ctx);
  storeRates();
  const project = context.cap.next < 10_000 && network ? capProjector([...historical.values()].map(row => ({ agentId: row.agentId, power: BigInt(row.weight), weightedPoints: BigInt(row.weightedUsagePoints) })), {
    totalPower: BigInt(network.totalPowerWeight), totalWeightedPoints: BigInt(network.totalWeightedPoolPoints), budget: BigInt(network.stakerBudget),
    fromShareBps: context.cap.last, toShareBps: context.cap.next,
  }) : null;
  for (const view of views) {
    view.displaySource = context.display.source;
    const now = current.get(view.agentId);
    if (now) {
      view.activeStake = now.activeStake;
      view.weight = now.weight;
      view.usagePoints = now.usagePoints;
      view.weightedUsagePoints = now.weightedUsagePoints;
      view.powerShareBps = bps(BigInt(now.weight), context.totalPowerWeight);
      view.yourPoolShareBps = bps(BigInt(view.yourPower), BigInt(now.weight));
      view.hasPool = view.hasPool || BigInt(now.weight) > 0n || BigInt(now.activeStake) > 0n;
      const projected = context.totalWeightedPoolPoints > 0n
        ? context.stakerBudget * BigInt(now.weightedUsagePoints) / context.totalWeightedPoolPoints : 0n;
      view.projectedRewardPer1kPower = per1k(projected, BigInt(now.weight));
    } else if (snapshot && view.hasPool) {
      view.displaySource = { ...context.display.source, error: 'Current pool epoch is missing; current statistics may lag.' };
    }
    const row = historical.get(view.agentId);
    if (!view.hasPool && view.yourPositionIds.length === 0 && !row) continue;
    const reward = row?.settled ? BigInt(row.settledEmission) : row && network
      ? BigInt(network.totalWeightedPoolPoints) > 0n ? BigInt(network.stakerBudget) * BigInt(row.weightedUsagePoints) / BigInt(network.totalWeightedPoolPoints) : 0n
      : null;
    view.yield = {
      ...poolYield(reward, row ? BigInt(row.activeStake) : null, epoch, context.stack.epochDuration, context.stack.genesis, row?.settled === true),
      reward: reward?.toString() ?? null, power: row?.weight ?? null, budget: context.projectable ? network?.stakerBudget ?? null : null,
      minLockEpochs: minLock()?.[0] == null ? null : Number(minLock()![0]), maxLockEpochs: maxLock()?.[0] == null ? null : Number(maxLock()![0]),
    };
    setUnderCap(context, view.agentId, view.yield, project);
    view.lastEpochEmission = reward?.toString() ?? null;
    view.lastEpochEmissionSettled = row?.settled === true;
    view.lastEpochRewardPer1kPower = reward !== null && row ? per1k(reward, BigInt(row.weight)) : null;
    if (row) view.lastEpochUsagePoints = row.usagePoints;
    if (snapshot && now) view.statsUpdatedAt = snapshot.indexedAt * 1000;
  }
  return new Set(current.keys());
}
