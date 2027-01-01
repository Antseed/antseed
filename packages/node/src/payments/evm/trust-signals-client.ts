import { Interface, type AbstractProvider } from 'ethers';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';
import { debugWarn } from '../../utils/debug.js';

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
 * and their signals come back `undefined`. A seller with a failed read of a
 * configured contract is left out, so callers never score a partial read. Only its
 * confirmed agent id and wash verdict are reported, apart from the rest.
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
  /** 0 for a proven wash trader without an agent id (`readWithMisses` only); only its wash verdict is set. */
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

export interface TrustSignalsRead {
  signals: Map<string, TrustSignals>;
  /** Sellers the registry confirmed have no agent id, and that are no proven wash traders. */
  unregistered: Set<string>;
  /** Sellers confirmed as proven wash traders while another read of them failed, with the share when it was read. Absent when there are none. */
  washOnly?: Map<string, { washShareBps?: number }>;
  /** Agent ids the registry confirmed for sellers of which another read failed, 0 for no agent id. Absent when there are none. */
  agentIds?: Map<string, number>;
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
    const { signals } = await this.readWithMisses(sellers);
    return new Map([...signals].filter(([, read]) => read.agentId > 0));
  }

  /**
   * Like `read`, and also reports which sellers the registry confirmed have
   * no agent id, so a caller can tell them apart from sellers with any failed
   * read (e.g. a throttled call), which are in neither. A proven wash trader
   * without an agent id is in `signals`, so giving up the id does not clear
   * its verdict. One with a failed read is in `washOnly`: its score is 0
   * whatever the rest says, but the rest still has to be read.
   */
  async readWithMisses(sellers: readonly string[]): Promise<TrustSignalsRead> {
    const out = new Map<string, TrustSignals>();
    const unregistered = new Set<string>();
    const washVerdicts = new Map<string, { washShareBps?: number }>();
    const confirmedIds = new Map<string, number>();
    const result = (): TrustSignalsRead => {
      const washOnly = new Map([...washVerdicts].filter(([seller]) => !out.has(seller)));
      const incompleteIds = new Map([...confirmedIds].filter(([seller]) => !out.has(seller) && !unregistered.has(seller)));
      return { signals: out, unregistered, ...(washOnly.size > 0 ? { washOnly } : {}), ...(incompleteIds.size > 0 ? { agentIds: incompleteIds } : {}) };
    };
    if (sellers.length === 0) return result();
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
    const agentIds = new Map<string, number>();
    for (const call of round1Calls) {
      const agentId = toSafeNumber(round1.value(call.agentId));
      const flagged = round1.value(call.washFlagged);
      const share = toSafeNumber(round1.value(call.washShare));
      if (flagged === true) washVerdicts.set(call.seller, share === undefined ? {} : { washShareBps: share });
      if (agentId === undefined) continue;
      confirmedIds.set(call.seller, agentId);
      // Without its wash verdict the answer is incomplete: leave the seller in neither.
      if (washTradingRegistry && (typeof flagged !== 'boolean' || share === undefined)) continue;
      if (agentId <= 0 && flagged !== true) {
        unregistered.add(call.seller);
        continue;
      }
      // Without the epoch, a registered seller's stake and usage cannot be read.
      if (agentId > 0 && usageAccounting && epoch === undefined) continue;
      if (agentId > 0) agentIds.set(call.seller, agentId);
      const signals: TrustSignals = { agentId };
      if (typeof flagged === 'boolean') signals.washFlagged = flagged;
      if (share !== undefined) signals.washShareBps = share;
      out.set(call.seller, signals);
    }
    if (agentIds.size === 0) return result();

    // Round 2: channel stats, pool power, last epoch's recognized usage.
    const poolsEnabled = Boolean(sellerPools) && epoch !== undefined;
    const usageEnabled = Boolean(usageAccounting) && epoch !== undefined;
    const lastEpoch = epoch === undefined ? 0 : Math.max(0, epoch - 1);
    const round2 = new Round();
    const totalPowerCall = poolsEnabled ? round2.add(sellerPools!, POOLS_IFACE, 'totalPowerWeightAtEpoch', [epoch]) : undefined;
    const totalPointsCall = usageEnabled ? round2.add(usageAccounting!, USAGE_IFACE, 'totalPoolPointsByEpoch', [lastEpoch]) : undefined;
    const round2Calls = [...agentIds].map(([seller, agentId]) => ({
      seller,
      stats: round2.add(channels, CHANNELS_IFACE, 'getAgentStats', [agentId]),
      power: poolsEnabled ? round2.add(sellerPools!, POOLS_IFACE, 'poolWeightAtEpoch', [agentId, epoch]) : undefined,
      stake: poolsEnabled ? round2.add(sellerPools!, POOLS_IFACE, 'poolActiveStakeAtEpoch', [agentId, epoch]) : undefined,
      points: usageEnabled ? round2.add(usageAccounting!, USAGE_IFACE, 'sellerPointsByEpoch', [lastEpoch, seller]) : undefined,
    }));
    try {
      await round2.run((requests) => this._read(requests));
    } catch (error) {
      debugWarn(`[TrustSignals] Second read failed: ${error instanceof Error ? error.message : error}`);
      // What round 1 confirmed still counts: agent ids, or that there is none, and wash verdicts. The rest is incomplete.
      for (const seller of agentIds.keys()) out.delete(seller);
      return result();
    }

    const totalPower = round2.value(totalPowerCall);
    const totalPoints = round2.value(totalPointsCall);
    for (const call of round2Calls) {
      const signals = out.get(call.seller);
      if (!signals) continue;
      const stats = round2.values(call.stats);
      const power = round2.value(call.power);
      const stake = round2.value(call.stake);
      const points = round2.value(call.points);
      const poolsRead = typeof power === 'bigint' && typeof stake === 'bigint' && typeof totalPower === 'bigint';
      const usageRead = typeof points === 'bigint' && typeof totalPoints === 'bigint';
      if (!stats || (poolsEnabled && !poolsRead) || (usageEnabled && !usageRead)) {
        out.delete(call.seller);
        continue;
      }
      signals.channelCount = toSafeNumber(stats[0]);
      signals.ghostCount = toSafeNumber(stats[1]);
      signals.totalVolumeUsdcMicros = toSafeNumber(stats[2]);
      signals.lastSettledAtSec = toSafeNumber(stats[3]);
      if (poolsRead) {
        signals.poolPowerShareBps = shareBps(power, totalPower);
        signals.poolStakeAnts = weiToAnts(stake);
      }
      if (usageRead && epoch !== undefined) {
        signals.usageEpoch = epoch;
        // Epoch 0 has no previous epoch to score.
        signals.usageLastEpochUsdcMicros = epoch === 0 ? 0 : toSafeNumber(points);
        signals.usageShareBps = epoch === 0 ? 0 : shareBps(points, totalPoints);
      }
    }
    return result();
  }
}
