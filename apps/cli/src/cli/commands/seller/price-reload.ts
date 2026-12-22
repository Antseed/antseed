import { isDeepStrictEqual } from 'node:util'
import { isChargeablePrice, type ConfigField, type Provider } from '@antseed/node'
import { WORKER_E2E_CAPABILITY } from '@antseed/node/worker-e2e'
import { parseNonNegativeNumber, parseServicePricingJson } from '@antseed/provider-core'
import { resolveConfigPath } from '../../../config/loader.js'
import { configOverridesPath, loadSellerConfig } from '../../../config/overrides.js'
import { resolveEffectiveSellerConfig, type SellerRuntimeOverrides } from '../../../config/effective.js'
import type { SellerCLIConfig } from '../../../config/types.js'
import { fileStamp } from '../../../seller-alerts/settings.js'

type ProviderPricing = Provider['pricing']

/** How often a running seller looks for edits to its config file and the dashboard's overrides. */
const CHECK_MS = 2_000

const INPUT = 'ANTSEED_INPUT_USD_PER_MILLION'
const OUTPUT = 'ANTSEED_OUTPUT_USD_PER_MILLION'
const CACHED = 'ANTSEED_CACHED_INPUT_USD_PER_MILLION'

export interface PriceReloadProvider {
  /** Its name in `seller.providers`. */
  name: string
  /** The provider registered with the node. */
  provider: Provider
  configFields: readonly ConfigField[]
  /** The plugin config read from the environment at start, before the seller config is merged in. */
  basePluginConfig: Record<string, string>
}

export interface PriceReloadOptions {
  configPath: string
  dataDir: string
  /** The seller config this run started with. */
  started: SellerCLIConfig
  runtimeOverrides: SellerRuntimeOverrides
  /** The plugin config `seller start` builds for a provider from the seller config. */
  pluginConfig: (seller: SellerCLIConfig, target: PriceReloadProvider) => Record<string, string>
  providers: readonly PriceReloadProvider[]
  /** Applies the new prices of the providers whose prices changed; throws to refuse them all. */
  apply: (updates: ReadonlyMap<Provider, ProviderPricing>) => void
  log: (message: string) => void
  warn: (message: string) => void
}

/** A provider's token prices as `seller start` and the plugin resolve them: config, environment and flags. */
function configuredPricing(env: Record<string, string>, target: PriceReloadProvider): ProviderPricing {
  const price = (key: string) => parseNonNegativeNumber(env[key], key, Number(target.configFields.find((field) => field.key === key)?.default ?? 0))
  const services = parseServicePricingJson(env['ANTSEED_SERVICE_PRICING_JSON'])
  return {
    defaults: {
      inputUsdPerMillion: price(INPUT),
      outputUsdPerMillion: price(OUTPUT),
      ...(env[CACHED] ? { cachedInputUsdPerMillion: price(CACHED) } : {}),
    },
    ...(services ? { services } : {}),
  }
}

const priceOf = (pricing: ProviderPricing, service: string) => pricing.services?.[service] ?? pricing.defaults

/**
 * Applies token price edits to a running seller: the config file and the
 * dashboard's overrides, read the way `seller start` reads them. Every other
 * setting still waits for a restart, and so does a price that turns a paid
 * service free or a free one paid, which decides at start whether the seller
 * needs payments. An edit that can't be applied keeps every current price.
 */
export class SellerPriceReload {
  private readonly _targets: readonly { target: PriceReloadProvider; atStart: ProviderPricing; reloadable: boolean }[]
  private _timer: ReturnType<typeof setInterval> | null = null
  private _stamp = ''
  private _checking = false

  constructor(private readonly _options: PriceReloadOptions) {
    this._targets = _options.providers.map((target) => {
      const atStart = configuredPricing(_options.pluginConfig(_options.started, target), target)
      // Not for a plugin that sets prices of its own, nor a colony pool, which gave its workers the prices it started with.
      const reloadable = isDeepStrictEqual(atStart, target.provider.pricing) && !target.provider.peerCapabilities?.includes(WORKER_E2E_CAPABILITY)
      return { target, atStart, reloadable }
    })
  }

  start(): this {
    this._timer = setInterval(() => void this.check(), CHECK_MS)
    this._timer.unref()
    return this
  }

  stop(): void {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  async check(): Promise<void> {
    const { configPath, dataDir, runtimeOverrides, apply, log, warn } = this._options
    if (this._checking) return
    const stamp = `${fileStamp(resolveConfigPath(configPath))}|${fileStamp(configOverridesPath(dataDir))}`
    if (stamp === this._stamp) return
    this._stamp = stamp
    this._checking = true
    try {
      const { config } = await loadSellerConfig(configPath, dataDir)
      const updates = this._changedPrices(resolveEffectiveSellerConfig({ config, sellerOverrides: runtimeOverrides }))
      if (updates.size === 0) return
      apply(new Map([...updates].map(([target, pricing]) => [target.provider, pricing])))
      log(`New prices applied for ${[...updates.keys()].map((target) => target.name).join(', ')}. Open payment channels never pay more than before.`)
    } catch (error) {
      warn(`Keeping the current prices: ${(error as Error).message}`)
    } finally {
      this._checking = false
    }
  }

  private _changedPrices(seller: SellerCLIConfig): Map<PriceReloadProvider, ProviderPricing> {
    const updates = new Map<PriceReloadProvider, ProviderPricing>()
    for (const { target, atStart, reloadable } of this._targets) {
      const { name, provider } = target
      // A provider taken out of the config runs, at its current prices, until the restart.
      if (!seller.providers[name]) continue
      const next = configuredPricing(this._options.pluginConfig(seller, target), target)
      const startServices = this._options.started.providers[name]?.services ?? {}
      const offered = new Set([...Object.keys(startServices), ...Object.keys(atStart.services ?? {})])
      const defaultsChange = !isDeepStrictEqual(next.defaults, provider.pricing.defaults)
      // Likewise a service taken out; one added is not offered yet.
      const services = Object.fromEntries([...offered].flatMap((service) => {
        const removed = service in startServices && !(service in seller.providers[name]!.services)
        const price = removed
          ? provider.pricing.services?.[service] ?? (defaultsChange ? provider.pricing.defaults : undefined)
          : next.services?.[service]
        return price ? [[service, price]] : []
      }))
      const pricing: ProviderPricing = { defaults: next.defaults, ...(Object.keys(services).length > 0 ? { services } : {}) }
      if (isDeepStrictEqual(pricing, provider.pricing)) continue
      if (!reloadable) {
        if (isDeepStrictEqual(pricing, atStart)) continue
        throw new Error(`"${name}" takes new prices only when the seller restarts`)
      }
      for (const service of new Set([...offered, ...provider.services])) {
        if (isChargeablePrice(priceOf(pricing, service)) !== isChargeablePrice(priceOf(provider.pricing, service))) {
          throw new Error(`"${service}" changes between free and paid, which needs a seller restart`)
        }
      }
      updates.set(target, pricing)
    }
    return updates
  }
}
