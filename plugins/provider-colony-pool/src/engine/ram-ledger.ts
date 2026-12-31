/**
 * `--ram-only`: a worker running a TensorFold engine defaults to
 * contributing spare compute for free and refuses paid, channel-bound
 * requests until its operator explicitly opts in with
 * `--allow-paid-channels`. Linux, CUDA, Vulkan and TDX workers have no
 * hardware-rooted attestation yet (that is `WorkerAttestation v2`, a
 * separate change); until it lands, a pool has nothing but this worker's
 * self-reported flags to trust it on, so the safe default is to let it serve
 * for free and keep real money off it, rather than trust a flag for pool
 * admission. A worker started with `--base-url` instead keeps its old
 * default (paid requests on): that path existed before `--ram-only` did, so
 * upgrading one must not silently take paid work away from it.
 */

/** The fields of a worker's options that make it accept paid (channel-bound) requests; opaque beyond that here. */
export interface PaymentWiring {
  channelVerifier?: unknown;
  channelsDomain?: unknown;
  poolCredit?: unknown;
  poolCode?: unknown;
}

export interface RamLedgerSnapshot {
  ramOnly: boolean;
  /** How many times `apply` removed payment wiring an operator passed in while `ramOnly` was still on. */
  strippedPaidWiringCount: number;
}

/**
 * Gates whether a worker's options may carry payment wiring. `ramOnly`
 * defaults to true: construct with `false` only once an operator passed
 * `--allow-paid-channels`.
 */
export class RamLedger {
  private strippedPaidWiringCount = 0;

  constructor(private readonly ramOnly: boolean = true) {}

  get allowsPaidChannels(): boolean {
    return !this.ramOnly;
  }

  /**
   * `options` with its payment wiring (`channelVerifier`, `channelsDomain`,
   * `poolCredit`, `poolCode`) removed while ram-only, so every request
   * without one of those stays free and every request that would need one
   * (a paid, channel-bound buyer request) is refused by the worker itself, the
   * same way it already refuses one when started with no RPC endpoint at all.
   * Returns `options` unchanged once the operator opted in.
   */
  apply<T extends PaymentWiring>(options: T): T {
    if (this.allowsPaidChannels) return options;
    const hadWiring = options.channelVerifier !== undefined || options.channelsDomain !== undefined
      || options.poolCredit !== undefined || options.poolCode !== undefined;
    if (hadWiring) this.strippedPaidWiringCount += 1;
    const { channelVerifier: _channelVerifier, channelsDomain: _channelsDomain, poolCredit: _poolCredit, poolCode: _poolCode, ...rest } = options;
    return rest as T;
  }

  snapshot(): RamLedgerSnapshot {
    return { ramOnly: this.ramOnly, strippedPaidWiringCount: this.strippedPaidWiringCount };
  }
}

/**
 * Whether a worker should run ram-only, from its three related flags.
 * `--allow-paid-channels` and `--ram-only` are each an explicit override, in
 * either direction, for either engine; with neither given, the default
 * depends on which engine is in use: on for a TensorFold engine (no hardware
 * attestation yet), off for `--base-url` (its behavior before `--ram-only`
 * existed, so an existing deployment keeps serving paid requests on upgrade
 * unless it asks for `--ram-only` itself).
 */
export function resolveRamOnly(opts: { usingTensorFoldEngine: boolean; ramOnlyFlag: boolean; allowPaidChannelsFlag: boolean }): boolean {
  if (opts.allowPaidChannelsFlag) return false;
  if (opts.ramOnlyFlag) return true;
  return opts.usingTensorFoldEngine;
}
