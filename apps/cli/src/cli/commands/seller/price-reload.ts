import { isDeepStrictEqual } from 'node:util'
import type { ConfigField, Provider } from '@antseed/node'
import { WORKER_E2E_CAPABILITY } from '@antseed/node/worker-e2e'
import { parseNonNegativeNumber, parseServicePricingJson } from '@antseed/provider-core'
import { resolveConfigPath } from '../../../config/loader.js'
import { configOverridesPath, loadSellerConfig } from '../../../config/overrides.js'
import { dropDisabledServices, resolveEffectiveSellerConfig, type SellerRuntimeOverrides } from '../../../config/effective.js'
import type { SellerCLIConfig } from '../../../config/types.js'
import { fileStamp } from '../../../seller-alerts/settings.js'

type ProviderPricing = Provider['pricing']

/** How often a running seller looks for edits to its config file and the dashboard's overrides. */
const CHECK_MS = 2_000

const INPUT = 'ANTSEED_INPUT_USD_PER_MILLION'
const OUTPUT = 'ANTSEED_OUTPUT_USD_PER_MILLION'
const CACHED = 'ANTSEED_CACHED_INPUT_USD_PER_MILLION'
const SERVICES = 'ANTSEED_SERVICE_PRICING_JSON'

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

/** A provider's token prices as `seller start` and the plugin resolve them: config, environment and flags, for the prices the plugin takes. */
function configuredPricing(env: Record<string, string>, { configFields }: PriceReloadProvider): ProviderPricing {
  const field = (key: string) => configFields.find((candidate) => candidate.key === key)
  const price = (key: string) => {
    const declared = field(key)
    return declared ? parseNonNegativeNumber(env[key], key, Number(declared.default ?? 0)) : 0
  }
  const services = field(SERVICES) && parseServicePricingJson(env[SERVICES])
  return {
    defaults: {
      inputUsdPerMillion: price(INPUT),
      outputUsdPerMillion: price(OUTPUT),
      ...(field(CACHED) && env[CACHED] ? { cachedInputUsdPerMillion: price(CACHED) } : {}),
    },
    ...(services ? { services } : {}),
  }
}

/**
 * Applies token price edits to a running seller: the config file and the
 * dashboard's overrides, read the way `seller start` reads them. Every other
 * setting still waits for a restart. An edit that can't be applied (see
 * `AntseedNode.updateProviderPricing`) keeps every current price.
 */
export class SellerPriceReload {
  private readonly _targets: readonly { target: PriceReloadProvider; atStart: ProviderPricing; reloadable: boolean }[]
  private _timer: ReturnType<typeof setInterval> | null = null
  private _stamp = ''
  private _lastWarning = ''
  private _checking = false
  private _stopped = false

  constructor(private readonly _options: PriceReloadOptions) {
    this._targets = _options.providers.map((target) => {
      const atStart = configuredPricing(_options.pluginConfig(_options.started, target), target)
      // Not for a Colony pool, whose workers got the prices at start, or a plugin that sets prices of its own.
      const reloadable = !target.provider.peerCapabilities?.includes(WORKER_E2E_CAPABILITY) && isDeepStrictEqual(atStart, target.provider.pricing)
      return { target, atStart, reloadable }
    })
  }

  start(): this {
    this._timer = setInterval(() => void this.check(), CHECK_MS)
    this._timer.unref()
    return this
  }

  stop(): void {
    this._stopped = true
    if (this._timer) clearInterval(this._timer)
  }

  async check(): Promise<void> {
    const { configPath, dataDir, runtimeOverrides, apply, log, warn } = this._options
    if (this._checking || this._stopped) return
    const readStamp = () => `${fileStamp(resolveConfigPath(configPath))}|${fileStamp(configOverridesPath(dataDir))}`
    const stamp = readStamp()
    if (stamp === this._stamp) return
    this._checking = true
    let warning = ''
    try {
      const { config } = await loadSellerConfig(configPath, dataDir)
      // Edited while it was read: the next check reads it again. So it does after a failed read or apply.
      if (this._stopped || readStamp() !== stamp) return
      const seller = resolveEffectiveSellerConfig({ config, sellerOverrides: runtimeOverrides })
      dropDisabledServices(seller, this._targets.map(({ target }) => target.name))
      const { updates, needRestart } = this._changedPrices(seller)
      if (needRestart.length > 0) warning = `New prices for ${needRestart.join(', ')} apply only when the seller restarts.`
      if (updates.size > 0) {
        apply(new Map([...updates].map(([target, pricing]) => [target.provider, pricing])))
        log(`New prices applied for ${[...updates.keys()].map((target) => target.name).join(', ')}. Cuts apply now, raises in 10 minutes.`)
      }
      this._stamp = stamp
    } catch (error) {
      warning = `Keeping the current prices: ${(error as Error).message}`
    } finally {
      this._checking = false
    }
    if (warning && warning !== this._lastWarning) warn(warning)
    this._lastWarning = warning
  }

  private _changedPrices(seller: SellerCLIConfig): { updates: Map<PriceReloadProvider, ProviderPricing>; needRestart: string[] } {
    const updates = new Map<PriceReloadProvider, ProviderPricing>()
    const needRestart: string[] = []
    for (const { target, atStart, reloadable } of this._targets) {
      const { name, provider } = target
      // A provider taken out of the config runs, at its current prices, until the restart.
      if (!seller.providers[name]) continue
      const current = reloadable ? provider.pricing : atStart
      const next = configuredPricing(this._options.pluginConfig(seller, target), target)
      const startServices = this._options.started.providers[name]?.services ?? {}
      const offered = new Set([...Object.keys(startServices), ...Object.keys(atStart.services ?? {})])
      const defaultsChange = !isDeepStrictEqual(next.defaults, current.defaults)
      // Likewise a service taken out or turned off; one added is not offered yet.
      const services = Object.fromEntries([...offered].flatMap((service) => {
        const removed = service in startServices && !(service in seller.providers[name]!.services)
        const price = removed
          ? current.services?.[service] ?? (defaultsChange ? current.defaults : undefined)
          : next.services?.[service]
        return price ? [[service, price]] : []
      }))
      const pricing: ProviderPricing = { defaults: next.defaults, ...(Object.keys(services).length > 0 ? { services } : {}) }
      if (isDeepStrictEqual(pricing, current)) continue
      if (reloadable) updates.set(target, pricing)
      else needRestart.push(`"${name}"`)
    }
    return { updates, needRestart }
  }
}
