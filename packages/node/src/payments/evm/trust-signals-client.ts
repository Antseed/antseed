import { Interface, type AbstractProvider } from 'ethers';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';

/**
 * Reads every on-chain input of the buyer trust score for a batch of sellers
 * in two Multicall3 round trips, regardless of batch size:
 *
 *   round 1: usage.currentEpoch, and per seller
 *            registry.getAgentId, wash.isProvenWashTrader, wash.provenWashShareBps
 *   round 2: pools.totalPowerWeightAtEpoch, usage.totalPoolPointsByEpoch(last),
 *            and per seller channels.getAgentStats, pools.poolWeightAtEpoch,
 *            pools.poolActiveStakeAtEpoch, usage.sellerPointsByEpoch(last)
 *
 * Each round is chunked at 80 calls per `eth_call`. Contracts that are not
 * configured (older chains without the recognized-usage stack) are skipped
 * and their signals come back `undefined`.
 */

export interface TrustSignalsAddresses {
  /** `AntseedSellerRegistry` (or legacy `AntseedStaking`): `getAgentId`. */
  sellerRegistry: string;
  /** `AntseedChannels`: `getAgentStats`. */
  channels: string;
  /** `AntseedSellerPools`: pool power and active stake. */
  sellerPools?: string;
  /** `AntseedUsageAccounting`: epoch and recognized seller points. */
  usageAccounting?: string;
  /** `AntseedWashTradingRegistry`: proven wash-trader verdicts. */
  washTradingRegistry?: string;
}

export interface TrustSignals {
  agentId: number;
  channelCount?: number;
  ghostCount?: number;
  totalVolumeUsdcMicros?: number;
  lastSettledAtSec?: number;
  usageEpoch?: number;
  usageShareBps?: number;
  usageLastEpochUsdcMicros?: number;
  poolStakeAnts?: number;
  poolPowerShareBps?: number;
  washFlagged?: boolean;
  washShareBps?: number;
}

const REGISTRY_IFACE = new Interface(['function getAgentId(address seller) view returns (uint256)']);
const CHANNELS_IFACE = new Interface(['function getAgentStats(uint256 agentId) view returns (uint64 channelCount, uint64 ghostCount, uint256 totalVolumeUsdc, uint64 lastSettledAt)']);
const POOLS_IFACE = new Interface([
  'function poolWeightAtEpoch(uint256 agentId, uint256 epoch) view returns (uint256)',
  'function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) view returns (uint256)',
  'function totalPowerWeightAtEpoch(uint256 epoch) view returns (uint256)',
]);
const USAGE_IFACE = new Interface([
  'function currentEpoch() view returns (uint256)',
  'function sellerPointsByEpoch(uint256 epoch, address seller) view returns (uint256)',
  'function totalPoolPointsByEpoch(uint256 epoch) view returns (uint256)',
]);
const WASH_IFACE = new Interface([
  'function isProvenWashTrader(address seller) view returns (bool)',
  'function provenWashShareBps(address seller) view returns (uint256)',
]);

const ANTS_WEI = 10n ** 18n;

function toSafeNumber(value: unknown): number | undefined {
  if (typeof value !== 'bigint') return undefined;
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : Number.MAX_SAFE_INTEGER;
}

function shareBps(part: bigint, total: bigint): number {
  return total > 0n ? Number((part * 10_000n) / total) : 0;
}

function weiToAnts(wei: bigint): number {
  return Number(wei / ANTS_WEI) + Number(wei % ANTS_WEI) / 1e18;
}

/**
 * Collects the calls of one round and hands back a lookup for their results,
 * so callers address results by the handle they got when queueing instead of
 * by computed offsets.
 */
class Round {
  readonly requests: MulticallRequest[] = [];
  private results: Array<unknown[] | null> = [];

  add(target: string, iface: Interface, method: string, args: unknown[] = []): number {
    this.requests.push({ target, iface, method, args });
    return this.requests.length - 1;
  }

  async run(read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>): Promise<void> {
    this.results = this.requests.length > 0 ? await read(this.requests) : [];
  }

  /** First decoded return value of a call, or `undefined` when it failed or was not queued. */
  value(handle: number | undefined): unknown {
    if (handle === undefined) return undefined;
    const result = this.results[handle];
    return result && result.length > 0 ? result[0] : undefined;
  }

  /** All decoded return values of a call, or `undefined` when it failed. */
  values(handle: number): unknown[] | undefined {
    return this.results[handle] ?? undefined;
  }
}

export class TrustSignalsClient {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;

  constructor(
    provider: AbstractProvider,
    private readonly _addresses: TrustSignalsAddresses,
  ) {
    this._read = createCachedMulticallReader(provider);
  }

  /**
   * Read trust signals for `sellers` (EVM addresses). Sellers without an agent
   * id are omitted from the result.
   */
  async read(sellers: readonly string[]): Promise<Map<string, TrustSignals>> {
    return (await this.readWithMisses(sellers)).signals;
  }

  /**
   * Like `read`, and also reports which sellers the registry confirmed have
   * no agent id, so a caller can tell them apart from sellers omitted from
   * both `signals` and `unregistered` — which failed either their agent-id
   * lookup or any required configured scoring read (such as `currentEpoch`,
   * channel stats, pool power, usage points, or wash-trading status).
   * Also returns `washFlagged` for any seller whose Round 1 wash-trading read
   * confirmed `isProvenWashTrader === true`, even if `currentEpoch` or Round 2
   * failed, so callers never discard a confirmed wash verdict on an incomplete read.
   */
  async readWithMisses(sellers: readonly string[]): Promise<{
    signals: Map<string, TrustSignals>;
    unregistered: Set<string>;
    washFlagged: Map<string, { shareBps?: number }>;
  }> {
    const out = new Map<string, TrustSignals>();
    const unregistered = new Set<string>();
    const washFlagged = new Map<string, { shareBps?: number }>();
    if (sellers.length === 0) return { signals: out, unregistered, washFlagged };
    const { sellerRegistry, channels, sellerPools, usageAccounting, washTradingRegistry } = this._addresses;

    // Round 1: agent ids, wash verdicts, current epoch.
    const round1 = new Round();
    const epochCall = usageAccounting ? round1.add(usageAccounting, USAGE_IFACE, 'currentEpoch') : undefined;
    const round1Calls = sellers.map((seller) => ({
      seller,
      agentId: round1.add(sellerRegistry, REGISTRY_IFACE, 'getAgentId', [seller]),
      washFlagged: washTradingRegistry ? round1.add(washTradingRegistry, WASH_IFACE, 'isProvenWashTrader', [seller]) : undefined,
      washShare: washTradingRegistry ? round1.add(washTradingRegistry, WASH_IFACE, 'provenWashShareBps', [seller]) : undefined,
    }));
    await round1.run((requests) => this._read(requests));

    const epoch = toSafeNumber(round1.value(epochCall));
    const pending = new Map<string, TrustSignals>();
    for (const call of round1Calls) {
      const flagged = round1.value(call.washFlagged);
      const share = toSafeNumber(round1.value(call.washShare));
      if (flagged === true) {
        washFlagged.set(call.seller, share !== undefined ? { shareBps: share } : {});
      }
      const agentId = toSafeNumber(round1.value(call.agentId));
      if (agentId === undefined) continue;
      if (washTradingRegistry && typeof flagged !== 'boolean') {
        // Configured wash-trading verdict unread: omit from both signals and
        // unregistered (even when agentId === 0) so callers retain prior verdicts and retry.
        continue;
      }
      if (agentId <= 0) {
        unregistered.add(call.seller);
        continue;
      }
      const signals: TrustSignals = { agentId };
      if (typeof flagged === 'boolean') signals.washFlagged = flagged;
      if (share !== undefined) signals.washShareBps = share;
      pending.set(call.seller, signals);
    }
    if (pending.size === 0) return { signals: out, unregistered, washFlagged };

    // When recognized-usage accounting is configured, epoch is required to read
    // both usage and pool power shares. A failed currentEpoch read cannot yield
    // complete trust signals, so omit registered sellers (leaving confirmed
    // unregistered sellers and confirmed wash flags intact) and skip round 2.
    if (usageAccounting && epoch === undefined) {
      return { signals: out, unregistered, washFlagged };
    }

    // Round 2: channel stats, pool power, last epoch's recognized usage.
    const poolsAddress = epoch !== undefined ? sellerPools : undefined;
    const usageAddress = epoch !== undefined ? usageAccounting : undefined;
    const lastEpoch = epoch === undefined ? 0 : Math.max(0, epoch - 1);
    const round2 = new Round();
    const totalPowerCall = poolsAddress ? round2.add(poolsAddress, POOLS_IFACE, 'totalPowerWeightAtEpoch', [epoch]) : undefined;
    const totalPointsCall = usageAddress ? round2.add(usageAddress, USAGE_IFACE, 'totalPoolPointsByEpoch', [lastEpoch]) : undefined;
    const round2Calls = [...pending].map(([seller, signals]) => ({
      seller,
      signals,
      stats: round2.add(channels, CHANNELS_IFACE, 'getAgentStats', [signals.agentId]),
      power: poolsAddress ? round2.add(poolsAddress, POOLS_IFACE, 'poolWeightAtEpoch', [signals.agentId, epoch]) : undefined,
      stake: poolsAddress ? round2.add(poolsAddress, POOLS_IFACE, 'poolActiveStakeAtEpoch', [signals.agentId, epoch]) : undefined,
      points: usageAddress ? round2.add(usageAddress, USAGE_IFACE, 'sellerPointsByEpoch', [lastEpoch, seller]) : undefined,
    }));
    try {
      await round2.run((requests) => this._read(requests));
    } catch {
      // Round 2 failed (e.g. RPC timeout/502): leave registered sellers omitted
      // from `signals` so callers report RPC failure and retry, while preserving
      // confirmed Round 1 `unregistered` and `washFlagged` verdicts.
      return { signals: out, unregistered, washFlagged };
    }

    const totalPower = round2.value(totalPowerCall);
    const totalPoints = round2.value(totalPointsCall);
    for (const call of round2Calls) {
      const { signals } = call;
      const stats = round2.values(call.stats);
      if (stats && stats.length >= 4) {
        signals.channelCount = toSafeNumber(stats[0]);
        signals.ghostCount = toSafeNumber(stats[1]);
        signals.totalVolumeUsdcMicros = toSafeNumber(stats[2]);
        signals.lastSettledAtSec = toSafeNumber(stats[3]);
      }
      const power = round2.value(call.power);
      if (typeof power === 'bigint' && typeof totalPower === 'bigint') signals.poolPowerShareBps = shareBps(power, totalPower);
      const stake = round2.value(call.stake);
      if (typeof stake === 'bigint') signals.poolStakeAnts = weiToAnts(stake);
      const points = round2.value(call.points);
      if (typeof points === 'bigint' && typeof totalPoints === 'bigint' && epoch !== undefined) {
        signals.usageEpoch = epoch;
        // Epoch 0 has no previous epoch to score.
        signals.usageLastEpochUsdcMicros = epoch === 0 ? 0 : toSafeNumber(points);
        signals.usageShareBps = epoch === 0 ? 0 : shareBps(points, totalPoints);
      }
      const hasStats = signals.channelCount !== undefined && signals.totalVolumeUsdcMicros !== undefined;
      const hasPower = !poolsAddress || signals.poolPowerShareBps !== undefined;
      const hasUsage = !usageAddress || (signals.usageEpoch !== undefined && signals.usageShareBps !== undefined);
      if (hasStats && hasPower && hasUsage) {
        out.set(call.seller, signals);
      }
    }
    return { signals: out, unregistered, washFlagged };
  }
}
