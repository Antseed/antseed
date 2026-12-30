import { InvalidArgumentError, type Command } from 'commander'
import chalk from 'chalk'
import ora, { type Ora } from 'ora'
import { readFile, rename, writeFile, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve, isAbsolute, dirname } from 'node:path'
import { getGlobalOptions } from '../types.js'
import pkg from '../../../../package.json' with { type: 'json' }
import { watchForUpdates } from '../../../update/watch.js'
import { resolveConfigPath } from '../../../config/loader.js'
import { configOverridesPath, loadSellerConfig } from '../../../config/overrides.js'
import { isTeeSeller } from '../../../config/tee-seller.js'
import { networkNodeOptions } from '../../../config/network.js'
import { DEFAULT_RESTRICTED_COUNTRIES } from '../../../config/defaults.js'
import {
  AntseedNode,
  ModelHealthChecker,
  GasHealthMonitor,
  GasAutoRefueler,
  UsdcEthSwapClient,
  usdcEthSwapDeployment,
  CONNECTION_CAPABILITY_MODEL_HEALTH_V1,
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD,
  DEFAULT_GAS_CHECK_INTERVAL_MS,
  DEFAULT_MIN_GAS_BALANCE_WEI,
  DEFAULT_SELLER_SHUTDOWN_DRAIN_MS,
  SellerFreeTierLimiter,
  formatEther,
  isPricedProviderService,
  type Provider,
  type Prover,
  type ConfigField,
  type ReserveFailure,
  type SweepRelayFailure,
  resolveChainConfig,
  loadOrCreateIdentity,
} from '@antseed/node'
import type { PaymentConfig } from '@antseed/node/payments'
import { checkSellerReadiness, DEFAULT_MIN_SETTLE_DELTA_STR, probeRpcEndpoint, redactRpcUrls } from '@antseed/node/payments'
import {
  ANTSEED_BASE_RPC_URL_ENV,
  createIdentityClient,
  createStakingClient,
  parseUsdcToBaseUnits,
  requireCryptoConfig,
  resolveBaseFallbackRpcUrls,
  resolveBaseRpcUrlOverride,
  type CryptoConfigOverrides,
} from '../../payment-utils.js'
import type { AntseedConfig, SellerCLIConfig, SellerProviderConfig } from '../../../config/types.js'
import { ANTSEED_VERIFIER_SDKS_ENV, buildVerifierCapabilities, normalizeVerifierIds } from '../../../plugins/verifier.js'
import { parseBootstrapList, toBootstrapConfig } from '@antseed/node/discovery'
import { isRestarting, setupShutdownHandler, shutdownForRestart } from '../../shutdown.js'
import { loadProviderPlugin, loadProverPlugin, buildPluginConfig, getPackageVersions } from '../../../plugins/loader.js'
import { ensurePluginsUpToDate } from '../../../plugins/drift.js'
import { dropDisabledServices, pricedSellerServices, resolveEffectiveSellerConfig, resolveSellerFreeTier, type SellerRuntimeOverrides } from '../../../config/effective.js'
import { ensureDerivedIdentityDisplayName } from '../../../config/identity-display-name.js'
import { sellerCachedPriceProblems } from '../../../config/validation.js'
import { ALIAS_MAP_KEY, inlineServiceAliases, inlineUnitPricing } from '../../../config/seller-start.js'
import { UNIT_BILLING_MODELS_CONFIG_FIELD } from '@antseed/provider-core'
import { AntAgentProvider, loadAntAgent, type AntAgentDefinition } from '@antseed/ant-agent'
import { WORKER_E2E_CAPABILITY } from '@antseed/node/worker-e2e'
import { resolvePluginPackage } from '../../../plugins/registry.js'
import { startupReachabilityWarning } from './reachability.js'
import { fillProviders, initializeProvider } from './provider-init.js'
import { restoreDivergedCapabilities } from './same-name-capabilities.js'
import { redact, redactUrlsIn, sharedChainProvider } from '../../../proxy/chain-rpc.js'
import { rpcUsage, withRpcSource } from '../../../proxy/rpc-sources.js'
import { DEFAULT_LOW_BALANCE_USD, SellerAlerts, type SellerAlertsOptions } from '../../../seller-alerts/alerts.js'
import { alertOverridesPath, alertSecretsPath, DEFAULT_TELEGRAM_TOKEN_ENV } from '../../../seller-alerts/settings.js'
import { normalizeSellerAlerts } from '../../../config/seller-alerts.js'
import { UpstreamAlerts } from '../../../seller-alerts/upstream-alerts.js'
import { ethToWei } from './gas.js'
import { gasRefuelState, loadGasRefuelHistory, resolveGasRefuelSettings, saveGasRefuelHistory } from './gas-refuel.js'
import { startIdleWatch, uncleanExitEvent, waitAtMost } from '../../../seller-alerts/lifecycle.js'
import { startSellerDashboard, type SellerDashboardServer } from '../../../seller-monitor/dashboard-server.js'
import { previousDashboardPort, previousDashboardToken, removeDashboardLink, writeDashboardLink } from '../../../seller-monitor/dashboard-link.js'
import { DEFAULT_SELLER_DASHBOARD_PORT } from './dashboard.js'
import { patchSellerConfig } from '../../../seller-monitor/settings.js'

/** How long shutdown waits, after channels are finalized, for a gas refuel swap already sent to be mined and recorded. */
const GAS_REFUEL_SHUTDOWN_WAIT_MS = 20_000

function getStateFile(dataDir: string): string {
  return join(dataDir, 'daemon.state.json')
}

/** The gas monitor's last reading for daemon.state.json, in ETH (bigint is not JSON). */
export function gasHealthState(
  monitor: Pick<GasHealthMonitor, 'getSnapshot'> | null,
  refueler: Pick<GasAutoRefueler, 'getSnapshot'> | null = null,
) {
  if (!monitor) return null
  const snapshot = monitor.getSnapshot()
  return {
    address: snapshot.address,
    depleted: snapshot.depleted,
    balanceEth: snapshot.lastBalanceWei === null ? null : Number(formatEther(snapshot.lastBalanceWei)),
    minBalanceEth: Number(formatEther(snapshot.minBalanceWei)),
    lastCheckedAt: snapshot.lastCheckedAt,
    refuel: gasRefuelState(refueler),
  }
}

export function selectSellerProviderNames(
  sellerConfig: SellerCLIConfig,
  rawNames?: string,
): { selected: string[]; unknown: string[]; chosen: boolean } {
  const configured = Object.keys(sellerConfig.providers)
  // Chosen with --provider; otherwise every configured provider, those added later included.
  const chosen = typeof rawNames === 'string' && rawNames.trim().length > 0
  const selected = chosen
    ? rawNames.split(',').map((name) => name.trim()).filter((name) => name.length > 0)
    : configured
  const unknown = selected.filter((name) => !sellerConfig.providers[name])
  return { selected, unknown, chosen }
}

function parseOptionalBoolEnv(value: string | undefined): boolean | null {
  if (value === undefined) return null
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return null
}

const PUBLIC_BASE_RPC_HOSTS = new Set([
  'base.gateway.tenderly.co',
  'base-public.nodies.app',
  'base.publicnode.com',
  'base-rpc.publicnode.com',
  'base.drpc.org',
  'base.llamarpc.com',
  'mainnet.base.org',
  'sepolia.base.org',
])

export function isPublicRpcUrl(rpcUrl: string): boolean {
  try {
    const host = new URL(rpcUrl).hostname.toLowerCase()
    return PUBLIC_BASE_RPC_HOSTS.has(host)
  } catch {
    return false
  }
}

/**
 * The "Effective seller settings" lines about the Base RPC: its origin only (the rest can hold an
 * API key) and where it comes from, then a warning when it is public.
 */
export function describeBaseRpc(rpcUrl: string, source: 'runtime override' | 'config/default'): string[] {
  const lines = [chalk.dim(`  Base RPC URL: ${redact(rpcUrl)} (${source})`)]
  if (isPublicRpcUrl(rpcUrl)) {
    lines.push(chalk.yellow('  Warning: using a public Base RPC. Public RPCs can be rate-limited or lag on event/log polling; sellers should use a dedicated RPC for reliable payment channel settlement. Learn how to configure one: https://antseed.com/docs/buyer-config#base-rpc-url'))
  }
  return lines
}

/** What the unreachable-RPC failure shows: the primary's redacted origin and the number of fallbacks, never a fallback, which can be a secret. */
export interface UnreachableRpcSummary {
  primaryDisplay: string
  fallbackCount: number
}

export function summarizeUnreachableRpc(urls: string[]): UnreachableRpcSummary {
  return { primaryDisplay: redact(urls[0] ?? ''), fallbackCount: Math.max(0, urls.length - 1) }
}

/**
 * Gate `antseed seller start` on required prerequisites:
 *   1. At least one service is configured for the selected provider.
 *   2. (When payments are enabled) seller is registered on-chain and staked.
 * Runtime pricing overrides that would be silently ignored (because the
 * providers map is empty) are also flagged as a hard error here.
 *
 * On failure: print a clear list of what's missing with the exact command(s)
 * to fix each one, then throw. Callers should catch and `process.exit(1)`.
 */
export async function assertSellerPrerequisites(input: {
  dataDir: string
  config: AntseedConfig
  effectiveSeller: SellerCLIConfig
  providerNames: string[]
  paymentsEnabled: boolean
  runtimePricingOverride: boolean
  skipChainChecks: boolean
  rpcOverrides?: CryptoConfigOverrides
  /** Set when the startup probe got no answer from any RPC: the chain checks fail without querying. */
  unreachableRpc?: UnreachableRpcSummary & { pricedServiceIds: string[] }
}): Promise<void> {
  const {
    dataDir,
    config,
    effectiveSeller,
    providerNames,
    paymentsEnabled,
    runtimePricingOverride,
    skipChainChecks,
    rpcOverrides,
    unreachableRpc,
  } = input

  const failures: Array<{ title: string; detail: string; command?: string }> = []

  // 1. Provider has at least one service configured.
  for (const providerName of providerNames) {
    const providerCfg = effectiveSeller.providers[providerName]
    const serviceCount = providerCfg ? Object.keys(providerCfg.services).length : 0
    if (serviceCount === 0) {
      failures.push({
        title: `No services configured for provider "${providerName}"`,
        detail: 'A seller must announce at least one service. Add one with:',
        command: `antseed config seller add-service ${providerName} <serviceId> --input <usd> --output <usd>`,
      })
    }
  }

  // 2. Runtime pricing override was supplied but would silently no-op because
  // no providers are configured. This is the Greptile P2 flag from PR #275.
  if (runtimePricingOverride && Object.keys(effectiveSeller.providers).length === 0) {
    failures.push({
      title: 'Pricing override has nothing to apply to',
      detail: `--input-usd-per-million / --output-usd-per-million (or ANTSEED_SELLER_*_USD_PER_MILLION env) were supplied, but no providers are configured in seller.providers. The override would silently no-op.`,
      command: `antseed config seller add-service ${providerNames[0] ?? '<provider>'} <serviceId> --input <usd> --output <usd>`,
    })
  }

  // 3. On-chain readiness — only when payments are actually on.
  const shouldCheckChain = paymentsEnabled && Boolean(config.payments.crypto) && !skipChainChecks
  if (shouldCheckChain && unreachableRpc) {
    // A priced seller must not fall back to serving for free: fail closed.
    const { primaryDisplay, fallbackCount } = unreachableRpc
    const fallbackSummary = fallbackCount > 0 ? ` and ${fallbackCount} fallback${fallbackCount === 1 ? '' : 's'}` : ''
    failures.push({
      title: 'Base RPC unreachable',
      detail: `No answer from ${primaryDisplay}${fallbackSummary} after ${RPC_PROBE_ATTEMPTS} tries (${RPC_PROBE_TIMEOUT_MS / 1000} s each). `
        + `This seller charges for ${unreachableRpc.pricedServiceIds.join(', ')}, so it needs the chain to check registration and gas and to settle payments. `
        + 'Check the network, or set a working RPC with --base-rpc-url or payments.crypto.rpcUrl. To run without payments (local testing only), set ANTSEED_ENABLE_SETTLEMENT=false.',
    })
  } else if (shouldCheckChain) {
    try {
      const identity = await loadOrCreateIdentity(dataDir)
      const identityClient = createIdentityClient(config, rpcOverrides)
      const stakingClient = createStakingClient(config, rpcOverrides)
      const sellerContract = config.payments.sellerContract?.address
      const checks = await checkSellerReadiness(identity, identityClient, stakingClient, sellerContract)
      for (const check of checks) {
        if (!check.passed) {
          failures.push({
            title: check.name,
            detail: check.message,
            command: check.command,
          })
        }
      }
    } catch (err) {
      // If we can't even reach the chain, surface the error rather than
      // silently skipping — that's what broke testnet-together earlier today.
      failures.push({
        title: 'On-chain readiness check failed',
        // No URL, not even an origin: the failing endpoint may be a secret fallback.
        detail: `Could not query the configured chain (${redactRpcUrls((err as Error).message)}). Set payments.crypto.rpcUrl or pass --skip-prereq-check to bypass.`,
      })
    }
  }

  if (failures.length === 0) return

  console.error(chalk.red('\nCannot start seller node — prerequisites not met:\n'))
  for (const f of failures) {
    console.error(`  ${chalk.red('✗')} ${chalk.bold(f.title)}`)
    console.error(`    ${chalk.dim(f.detail)}`)
    if (f.command) {
      console.error(`    ${chalk.cyan(f.command)}`)
    }
    console.error('')
  }
  console.error(chalk.dim('Run `antseed seller setup` for a guided walkthrough, or pass --skip-prereq-check to skip the on-chain readiness checks (gas balance, registration, and stake; not recommended, service checks still apply).'))
  throw new Error('seller prerequisites not met')
}

/** Per-request timeout of the startup RPC probe. Public RPCs can take a few seconds under load. */
export const RPC_PROBE_TIMEOUT_MS = 5_000
/** Rounds of the startup RPC probe. Each round asks every configured RPC at once. */
export const RPC_PROBE_ATTEMPTS = 3
const RPC_PROBE_RETRY_DELAY_MS = 1_000

/**
 * True once any of `rpcUrls` (the primary and its fallbacks, as the payment
 * clients use them) answers `eth_chainId`. Retries, so one slow or
 * rate-limited answer does not count as "unreachable".
 */
export async function probeRpcUrls(
  rpcUrls: readonly string[],
  options: { timeoutMs?: number; attempts?: number; retryDelayMs?: number; expectedChainId?: number } = {},
): Promise<boolean> {
  const {
    timeoutMs = RPC_PROBE_TIMEOUT_MS,
    attempts = RPC_PROBE_ATTEMPTS,
    retryDelayMs = RPC_PROBE_RETRY_DELAY_MS,
    expectedChainId,
  } = options
  const urls = [...new Set(rpcUrls.filter((url) => url.length > 0))]
  if (urls.length === 0) return false
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const answered = await Promise.any(urls.map(async (url) => {
      if (await probeRpcEndpoint(url, timeoutMs, expectedChainId)) return true
      throw new Error('no answer')
    })).catch(() => false)
    if (answered) return true
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
  }
  return false
}

/**
 * Whether payments stay on after the startup RPC probe. Without an answer, a
 * free-only seller runs without payments as before. A seller with priced
 * services keeps them on, so it never serves those services for free just
 * because the RPC was slow; the prerequisite check then refuses to start.
 * `ANTSEED_ENABLE_SETTLEMENT` (`true` or `false`) skips the probe.
 */
export async function resolveSellerPaymentsAfterRpcProbe(input: {
  paymentsEnabled: boolean
  settlementEnv: boolean | null
  rpcUrls: readonly string[]
  pricedServiceIds: readonly string[]
  /** The chain an answering RPC must be on. */
  expectedChainId?: number | undefined
  probe?: (rpcUrls: readonly string[], options: { expectedChainId?: number }) => Promise<boolean>
}): Promise<{ paymentsEnabled: boolean; rpcReachable: boolean | null }> {
  const { paymentsEnabled, settlementEnv, rpcUrls, pricedServiceIds, expectedChainId, probe = probeRpcUrls } = input
  if (!paymentsEnabled || settlementEnv !== null || rpcUrls.length === 0) {
    return { paymentsEnabled, rpcReachable: null }
  }
  if (await probe(rpcUrls, expectedChainId === undefined ? {} : { expectedChainId })) return { paymentsEnabled: true, rpcReachable: true }
  return { paymentsEnabled: pricedServiceIds.length > 0, rpcReachable: false }
}

/**
 * Services the loaded providers announce with a price: the seller config's
 * own token and unit prices, plus any token default or unit billing model a
 * plugin applies itself (as the node decides a service is paid).
 */
export function announcedPricedServices(
  seller: SellerCLIConfig,
  providerNames: readonly string[],
  providers: ReadonlyArray<Pick<Provider, 'services' | 'pricing' | 'serviceUnitBillingModels'>>,
): string[] {
  const priced = new Set(pricedSellerServices(seller, providerNames))
  for (const provider of providers) {
    for (const serviceId of provider.services) {
      if (isPricedProviderService(provider, serviceId)) priced.add(serviceId)
    }
  }
  return [...priced]
}

function toUSDCBaseUnits(value: string | undefined, fallbackBaseUnits: string): string {
  if (value === undefined) return fallbackBaseUnits
  const parsed = Number.parseFloat(value.trim())
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackBaseUnits
  return String(Math.round(parsed * 1_000_000))
}

/**
 * Convert a positive --min-settle-delta value from decimal USDC to base units without rounding;
 * reject values with more than six decimal places. If the flag is omitted, use the config's
 * base-unit string or the node default.
 */
export function resolveMinSettleDelta(flag: string | undefined, configured: string | undefined): string {
  if (flag === undefined) return configured ?? DEFAULT_MIN_SETTLE_DELTA_STR
  return parseUsdcToBaseUnits(flag).toString()
}

/** A whole number from an env var, 0 included (it turns a setting off); undefined when unset or malformed. */
export function parseOptionalNonNegativeIntegerEnv(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

export function parseOptionalPositiveIntegerEnv(value: string | undefined): number | undefined {
  const parsed = parseOptionalNonNegativeIntegerEnv(value)
  return parsed !== undefined && parsed > 0 ? parsed : undefined
}

export function buildSellerRuntimeOverridesFromFlags(options: {
  reserve?: number
  inputUsdPerMillion?: number
  outputUsdPerMillion?: number
}): SellerRuntimeOverrides {
  const overrides: SellerRuntimeOverrides = {}
  if (options.reserve !== undefined) {
    overrides.reserveFloor = options.reserve
  }
  if (options.inputUsdPerMillion !== undefined) {
    overrides.inputUsdPerMillion = options.inputUsdPerMillion
  }
  if (options.outputUsdPerMillion !== undefined) {
    overrides.outputUsdPerMillion = options.outputUsdPerMillion
  }
  return overrides
}

/** Config-key prefix of a provider plugin package. Other plugins use `OPENAI`. */
const PROVIDER_ENV_PREFIXES: Readonly<Record<string, string>> = {
  '@antseed/provider-anthropic': 'ANTHROPIC',
  '@antseed/provider-openai-responses': 'OPENAI_RESPONSES',
  '@antseed/provider-local-llm': 'LOCAL_LLM',
  '@antseed/provider-typesafe': 'TYPESAFE',
  '@antseed/provider-venice-video': 'VENICE_VIDEO',
  '@antseed/provider-fal-video': 'FAL_VIDEO',
  '@antseed/provider-fal-image': 'FAL_IMAGE',
  '@antseed/provider-alibaba-video': 'ALIBABA_VIDEO',
  '@antseed/provider-runware-video': 'RUNWARE_VIDEO',
  '@antseed/provider-runware-image': 'RUNWARE_IMAGE',
  '@antseed/provider-irp-router': 'IRP_ROUTER',
  '@antseed/provider-colony-pool': 'COLONY_POOL',
}

/**
 * Translate the unified `seller.providers[name]` block into the flat
 * `ANTSEED_*` env keys that provider plugins consume. Plugins continue to
 * receive the same shape they always have — the CLI just produces it from
 * config.json instead of having users set env vars by hand.
 */
export function buildSellerPluginRuntimeEnv(
  sellerConfig: SellerCLIConfig,
  providerName: string,
): Record<string, string> {
  const providerCfg = sellerConfig.providers?.[providerName]
  const runtimeEnv: Record<string, string> = {
    ANTSEED_MAX_CONCURRENCY: String(sellerConfig.maxConcurrentBuyers),
  }
  if (!providerCfg) {
    return runtimeEnv
  }

  if (providerCfg.defaults) {
    runtimeEnv['ANTSEED_INPUT_USD_PER_MILLION'] = String(providerCfg.defaults.inputUsdPerMillion)
    runtimeEnv['ANTSEED_OUTPUT_USD_PER_MILLION'] = String(providerCfg.defaults.outputUsdPerMillion)
    if (providerCfg.defaults.cachedInputUsdPerMillion != null) {
      runtimeEnv['ANTSEED_CACHED_INPUT_USD_PER_MILLION'] = String(providerCfg.defaults.cachedInputUsdPerMillion)
    }
  }

  const serviceIds = Object.keys(providerCfg.services)
  if (serviceIds.length > 0) {
    runtimeEnv['ANTSEED_ALLOWED_SERVICES'] = serviceIds.join(',')
  }

  // Per-service pricing: { serviceId -> TokenPricingUsdPerMillion }
  // Note: categories are NOT emitted as an env var. No plugin reads
  // ANTSEED_SERVICE_CATEGORIES_JSON — the CLI writes them directly onto
  // `provider.serviceCategories` in seed.ts below. Keeping categories out of
  // the plugin env avoids dead noise in process.env.
  const servicePricing: Record<string, unknown> = {}
  const serviceAliasMap = inlineServiceAliases(providerCfg.services)
  const serviceImageEditModelMap: Record<string, string> = {}
  const serviceCapabilities: Record<string, unknown> = {}
  const serviceUnitBillingModels = inlineUnitPricing(providerCfg.services)
  const serviceExtraProtocols: Record<string, unknown> = {}
  for (const [serviceId, serviceCfg] of Object.entries(providerCfg.services)) {
    if (serviceCfg.pricing) {
      servicePricing[serviceId] = serviceCfg.pricing
    }
    if (serviceCfg.imageEditModel) {
      serviceImageEditModelMap[serviceId] = serviceCfg.imageEditModel
    }
    if (serviceCfg.capabilities) {
      serviceCapabilities[serviceId] = serviceCfg.capabilities
    }
    if (serviceCfg.extraProtocols !== undefined) {
      serviceExtraProtocols[serviceId] = serviceCfg.extraProtocols
    }
  }
  if (Object.keys(servicePricing).length > 0) {
    runtimeEnv['ANTSEED_SERVICE_PRICING_JSON'] = JSON.stringify(servicePricing)
  }
  if (Object.keys(serviceAliasMap).length > 0) {
    runtimeEnv[ALIAS_MAP_KEY] = JSON.stringify(serviceAliasMap)
  }
  if (Object.keys(serviceImageEditModelMap).length > 0) {
    runtimeEnv['ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON'] = JSON.stringify(serviceImageEditModelMap)
  }
  if (Object.keys(serviceCapabilities).length > 0) {
    runtimeEnv['ANTSEED_SERVICE_CAPABILITIES_JSON'] = JSON.stringify(serviceCapabilities)
  }
  if (Object.keys(serviceUnitBillingModels).length > 0) {
    runtimeEnv[UNIT_BILLING_MODELS_CONFIG_FIELD.key] = JSON.stringify(serviceUnitBillingModels)
  }
  if (Object.keys(serviceExtraProtocols).length > 0) {
    runtimeEnv['ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON'] = JSON.stringify(serviceExtraProtocols)
  }
  const pluginPackage = resolvePluginPackage(providerCfg.plugin)
  const envPrefix = PROVIDER_ENV_PREFIXES[pluginPackage] ?? 'OPENAI'
  if (providerCfg.baseUrl) {
    runtimeEnv[`${envPrefix}_BASE_URL`] = providerCfg.baseUrl
  }
  if (providerCfg.pathRewrite && Object.keys(providerCfg.pathRewrite).length > 0) {
    runtimeEnv['OPENAI_PATH_REWRITE_JSON'] = JSON.stringify(providerCfg.pathRewrite)
  }
  if (providerCfg.apiKeyEnv) {
    const apiKey = process.env[providerCfg.apiKeyEnv]
    if (apiKey) {
      runtimeEnv[`${envPrefix}_API_KEY`] = apiKey
    }
  }
  if (providerCfg.fallbackUpstreams && providerCfg.fallbackUpstreams.length > 0) {
    runtimeEnv['ANTSEED_FALLBACK_UPSTREAMS_JSON'] = JSON.stringify(
      providerCfg.fallbackUpstreams.map((fallback, index) => {
        let apiKey: string | undefined
        if (fallback.apiKeyEnv) {
          apiKey = process.env[fallback.apiKeyEnv]
          if (!apiKey) {
            throw new Error(`fallbackUpstreams[${index}] of provider "${providerName}" reads its API key from ${fallback.apiKeyEnv}, which is not set`)
          }
        }
        const serviceAliasMap = Object.fromEntries(
          Object.entries(fallback.services ?? {})
            .filter(([, service]) => service.upstreamModel)
            .map(([serviceId, service]) => [serviceId, service.upstreamModel]),
        )
        return {
          baseUrl: fallback.baseUrl,
          ...(apiKey ? { apiKey } : {}),
          ...(fallback.services ? { services: Object.keys(fallback.services) } : {}),
          ...(Object.keys(serviceAliasMap).length > 0 ? { serviceAliasMap } : {}),
          ...(fallback.pathRewrite ? { pathRewrite: fallback.pathRewrite } : {}),
        }
      }),
    )
  }

  return runtimeEnv
}

/**
 * Why `seller.agentDir` can't wrap these providers, or null when it can. An
 * agent runs its loop on the plaintext prompt and announces only the wrapped
 * provider's services, not its capabilities: a provider buyers encrypt to its
 * workers (a Colony pool) would be announced without the capability that
 * tells them to, so they would send their prompts in plaintext.
 */
export function agentWrapProblem(providers: readonly Pick<Provider, 'name' | 'peerCapabilities'>[]): string | null {
  const sealed = providers.filter((provider) => provider.peerCapabilities?.includes(WORKER_E2E_CAPABILITY)).map((provider) => provider.name)
  if (sealed.length === 0) return null
  return `seller.agentDir can't be used with ${sealed.join(', ')}: buyers encrypt its requests to the pool's workers, which an ant agent can't read. Remove seller.agentDir, or seed that provider from a seller without one.`
}

export function getUnsupportedFallbackUpstreamsWarning(
  providerName: string,
  providerConfig: SellerProviderConfig,
  configFields: ConfigField[],
): string | undefined {
  if (!providerConfig.fallbackUpstreams?.length) return undefined
  if (configFields.some((field) => field.key === 'ANTSEED_FALLBACK_UPSTREAMS_JSON')) {
    return undefined
  }
  return `Provider "${providerName}" (${providerConfig.plugin}) ignores fallbackUpstreams because its plugin does not support them.`
}

export function getUnsupportedUnitBillingWarning(
  providerName: string,
  providerConfig: SellerProviderConfig,
  configFields: ConfigField[],
): string | undefined {
  const configuredServices = Object.entries(providerConfig.services)
    .filter(([, service]) => service.unitBillingModels !== undefined)
    .map(([serviceId]) => serviceId)
  if (configuredServices.length === 0) return undefined
  if (configFields.some((field) => field.key === UNIT_BILLING_MODELS_CONFIG_FIELD.key)) {
    return undefined
  }
  return `Provider "${providerName}" (${providerConfig.plugin}) ignores unitBillingModels for service(s): ${configuredServices.join(', ')} because its plugin does not support unit billing.`
}

export function getImageEditUnitBillingWarning(
  providerName: string,
  providerConfig: SellerProviderConfig,
): string | undefined {
  const unpricedEditServices = Object.entries(providerConfig.services)
    .filter(([, service]) => service.imageEditModel !== undefined
      && service.unitBillingModels?.['openai-images'] === undefined)
    .map(([serviceId]) => serviceId)
  if (unpricedEditServices.length === 0) return undefined
  return `Provider "${providerName}" has imageEditModel configured for service(s): ${unpricedEditServices.join(', ')} without openai-images unit billing. Configure a shared output_images price for generation and edits.`
}

export function mergeSellerRuntimeEnv(
  baseConfig: Record<string, string>,
  runtimeEnv: Record<string, string>,
  options?: {
    forcePricingOverride?: boolean
  },
): Record<string, string> {
  const merged = { ...baseConfig }
  const forcePricingOverride = options?.forcePricingOverride ?? false
  const pricingKeys = new Set([
    'ANTSEED_INPUT_USD_PER_MILLION',
    'ANTSEED_OUTPUT_USD_PER_MILLION',
  ])

  for (const [key, value] of Object.entries(runtimeEnv)) {
    if (!forcePricingOverride && pricingKeys.has(key) && merged[key] !== undefined) {
      continue
    }
    merged[key] = value
  }

  return merged
}

/**
 * Gives a seller config without a display name one derived from its identity, saved where dashboard saves go. A TEE
 * seller keeps the name in memory: it writes no settings.
 */
export async function ensureSellerDisplayName(config: AntseedConfig, configPath: string, dataDir: string, teeSeller: boolean): Promise<void> {
  await ensureDerivedIdentityDisplayName({
    config,
    configPath,
    dataDir,
    // Only the name, where dashboard saves go (the config file, or its overrides when it is read-only):
    // the config loaded here has the overrides applied, so writing it whole would bake them into the file.
    // Pass `teeSeller` explicitly so a fresh daemon.state.json left by a crashed TEE seller cannot block a non-TEE start.
    save: teeSeller ? async () => {} : (displayName) => patchSellerConfig(resolveConfigPath(configPath), dataDir, (raw) => {
      const identity = (raw.identity && typeof raw.identity === 'object' ? raw.identity : (raw.identity = {})) as Record<string, unknown>
      identity.displayName = displayName
    }, undefined, process.env, false).catch(() => {}),
  })
}

/**
 * The settings files saved in a data dir that a TEE seller does not apply, those that exist: the dashboard's config
 * overrides, alert settings and alert secrets.
 */
export function ignoredTeeSavedFiles(dataDir: string): string[] {
  return [configOverridesPath(dataDir), alertOverridesPath(dataDir), alertSecretsPath(dataDir)].filter((file) => existsSync(file))
}

/** The start notice naming the saved settings files a TEE seller leaves out; null when there are none. */
export function ignoredTeeFilesNotice(configPath: string, files: readonly string[]): string | null {
  if (files.length === 0) return null
  const named = files.length === 1 ? files[0] : `${files.slice(0, -1).join(', ')} and ${files.at(-1)}`
  return `TEE seller: running from ${configPath} alone; ${named} ${files.length === 1 ? 'is' : 'are'} not applied.`
}

/** Whether `seller start` serves the dashboard: unless `--no-dashboard`, and never for a TEE seller, whose settings can't change while it runs. */
export function sellerDashboardEnabled(dashboardOption: unknown, teeSeller: boolean): boolean {
  return dashboardOption !== false && !teeSeller
}

/**
 * Where a running seller's alert settings come from: the config file, re-read when it changes, so alert edits
 * (dashboard, console, by hand) apply without a restart; for a TEE seller, the config it loaded at start.
 */
export function sellerAlertsSource(config: AntseedConfig, configPath: string, teeSeller: boolean): Pick<SellerAlertsOptions, 'config' | 'configPath'> {
  if (!teeSeller) return { configPath: resolveConfigPath(configPath) }
  const alerts = normalizeSellerAlerts(config.seller.alerts)
  return alerts ? { config: alerts } : {}
}

/** The start line when no alert channel is set up: how to set one up for this seller. */
export function alertsOffLine(teeSeller: boolean): string {
  return teeSeller
    ? `  alerts: off (journal only). A TEE seller sends them to Telegram or a webhook when \`seller.alerts\` in its config file names one; the Telegram bot token comes from its bot-token environment variable (default ${DEFAULT_TELEGRAM_TOKEN_ENV}).`
    : '  alerts: off (journal only). Send them to Telegram or a webhook with `antseed seller alerts set` or `antseed seller dashboard`; a running seller picks the change up.'
}

const SHUTDOWN_DRAIN_TIMEOUT_ENV = 'ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS'

function parseShutdownDrainTimeoutMs(value: string): number {
  const parsed = Number(value)
  // The highest delay a timer takes.
  if (!/^\d+$/.test(value) || parsed > 2_147_483_647) {
    throw new InvalidArgumentError('Must be a whole number of milliseconds between 0 and 2147483647.')
  }
  return parsed
}

/** The flag, else the environment variable (empty counts as unset), else the default. A value that is no valid wait throws. */
export function resolveShutdownDrainTimeoutMs(flag: number | undefined, env: string | undefined): number {
  if (flag !== undefined) return flag
  const value = env?.trim()
  if (!value) return DEFAULT_SELLER_SHUTDOWN_DRAIN_MS
  try {
    return parseShutdownDrainTimeoutMs(value)
  } catch (err) {
    throw new Error(`${SHUTDOWN_DRAIN_TIMEOUT_ENV}: ${(err as Error).message}`)
  }
}

export function registerSellerStartCommand(sellerCmd: Command): void {
  sellerCmd
    .command('start')
    .description('Start providing AI services on the P2P network')
    .option('--provider <names>', 'start only these providers (comma-separated, default: all configured)')
    .option('-r, --reserve <number>', 'runtime-only reserve floor override (does not write config file)', parseFloat)
    .option('--input-usd-per-million <number>', 'runtime-only input pricing override in USD per 1M tokens', parseFloat)
    .option('--output-usd-per-million <number>', 'runtime-only output pricing override in USD per 1M tokens', parseFloat)
    .option('--shutdown-drain-timeout-ms <number>', `how long active requests may still run on shutdown (default: ${DEFAULT_SELLER_SHUTDOWN_DRAIN_MS}; 0 stops at once; also ${SHUTDOWN_DRAIN_TIMEOUT_ENV})`, parseShutdownDrainTimeoutMs)
    .option('--dht-port <number>', 'UDP port for DHT (default: 6881)', parseInt)
    .option('--signaling-port <number>', 'TCP port for P2P signaling (default: 6882)', parseInt)
    .option('--min-settle-delta <usdc>', 'minimum unsettled delta (USDC decimal, e.g. 0.002) before idle settle submits a tx')
    .option('--base-rpc-url <url>', `runtime-only Base JSON-RPC URL override (also ${ANTSEED_BASE_RPC_URL_ENV})`)
    .option('--skip-prereq-check', 'skip on-chain readiness checks (gas balance, registration, and stake); service checks still apply. Use only for local testing.')
    .option('--no-dashboard', 'do not serve the local seller dashboard (on by default, 127.0.0.1 only)')
    .option('--dashboard-port <port>', `seller dashboard port (default: ${DEFAULT_SELLER_DASHBOARD_PORT}; another free port if taken)`, parseInt)
    .option('--verifiers <ids>', `comma-separated verifier SDK ids this seller supports (first is default; also ${ANTSEED_VERIFIER_SDKS_ENV})`)
    .action(async (options) => {
      let shutdownDrainTimeoutMs: number
      try {
        shutdownDrainTimeoutMs = resolveShutdownDrainTimeoutMs(options.shutdownDrainTimeoutMs as number | undefined, process.env['ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS'])
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`))
        process.exit(1)
      }
      const globalOpts = getGlobalOptions(sellerCmd)
      // Settings saved from the dashboard when the config file is read-only apply over it, except in a TEE.
      const teeSeller = isTeeSeller(process.env)
      let config: AntseedConfig
      let overriddenSettings: string[] = []
      try {
        ({ config, overridden: overriddenSettings } = await loadSellerConfig(globalOpts.config, globalOpts.dataDir, process.env))
      } catch (err) {
        console.error(chalk.red(`Could not load the seller config: ${(err as Error).message}`))
        // A TEE seller never reads the data dir's overrides file.
        if (!teeSeller) console.error(chalk.dim(`  Settings saved from the dashboard are in ${configOverridesPath(globalOpts.dataDir)}; fix or delete that file to start from the config file alone.`))
        process.exit(1)
      }
      const ignoredNotice = teeSeller ? ignoredTeeFilesNotice(resolveConfigPath(globalOpts.config), ignoredTeeSavedFiles(globalOpts.dataDir)) : null
      if (ignoredNotice) console.log(chalk.dim(ignoredNotice))
      await ensureSellerDisplayName(config, globalOpts.config, globalOpts.dataDir, teeSeller)
      let baseRpcUrlOverride: string | undefined
      try {
        baseRpcUrlOverride = resolveBaseRpcUrlOverride({
          flagValue: options.baseRpcUrl as string | undefined,
        })
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`))
        process.exit(1)
      }
      let minSettleDelta: string
      try {
        minSettleDelta = resolveMinSettleDelta(options.minSettleDelta as string | undefined, config.payments.minSettleDelta)
      } catch (err) {
        console.error(chalk.red(`Error: --min-settle-delta: ${(err as Error).message}`))
        process.exit(1)
      }

      const runtimeOverrides = buildSellerRuntimeOverridesFromFlags({
        reserve: options.reserve as number | undefined,
        inputUsdPerMillion: options.inputUsdPerMillion as number | undefined,
        outputUsdPerMillion: options.outputUsdPerMillion as number | undefined,
      })
      const forcePricingOverride = runtimeOverrides.inputUsdPerMillion !== undefined
        || runtimeOverrides.outputUsdPerMillion !== undefined
      const effectiveSellerConfig = resolveEffectiveSellerConfig({
        config,
        sellerOverrides: runtimeOverrides,
      })
      const configuredProviderNames = Object.keys(effectiveSellerConfig.providers)
      const providerSelection = selectSellerProviderNames(
        effectiveSellerConfig,
        options.provider as string | undefined,
      )
      // Models turned off from the dashboard (`enabled: false`) are not offered; a provider left with none is not started.
      const disabled = dropDisabledServices(effectiveSellerConfig, providerSelection.selected)
      const selectedProviderNames = providerSelection.selected.filter((name) => !disabled.emptyProviders.includes(name))
      if (disabled.off.length > 0) console.log(chalk.dim(`  models turned off: ${disabled.off.join(', ')}${disabled.emptyProviders.length > 0 ? ` (not starting ${disabled.emptyProviders.join(', ')}: every model is off)` : ''}`))

      if (selectedProviderNames.length === 0) {
        console.error(chalk.red('Error: No seller providers are configured.'))
        console.error(chalk.dim('Run: antseed seller setup  or  antseed config seller add-provider <name> --plugin <plugin>'))
        process.exit(1)
      }

      const unknownProviderNames = providerSelection.unknown
      if (unknownProviderNames.length > 0) {
        console.error(chalk.red(`Unknown provider name(s): ${unknownProviderNames.join(', ')}`))
        console.error(chalk.dim(`Configured providers: ${configuredProviderNames.join(', ') || '(none)'}`))
        process.exit(1)
      }
      const sellerFreeTier = resolveSellerFreeTier(effectiveSellerConfig, selectedProviderNames)

      // Refresh any installed plugin whose pinned `@antseed/*` core deps are
      // older than the versions the CLI itself bundles. Must run BEFORE the
      // first `loadProviderPlugin` import below — once a plugin is `import()`-ed,
      // refreshing it on disk has no effect on the running process.
      // Best-effort: failures here log a warning and let startup continue
      // with the existing (possibly stale) plugins.
      const selectedProviderPackages = selectedProviderNames.map((name) =>
        resolvePluginPackage(effectiveSellerConfig.providers[name]!.plugin),
      )
      await ensurePluginsUpToDate(selectedProviderPackages)

      const started: { name: string; provider: Provider; ready: boolean }[] = []
      for (const providerName of selectedProviderNames) {
        const providerCfg = effectiveSellerConfig.providers[providerName]!
        const packageName = resolvePluginPackage(providerCfg.plugin)
        const spinner = ora(`Loading provider plugin "${packageName}" for "${providerName}"...`).start()
        try {
          const plugin = await loadProviderPlugin(packageName)
          const configFields = plugin.configSchema ?? plugin.configKeys ?? []
          for (const warning of [
            getUnsupportedUnitBillingWarning(providerName, providerCfg, configFields),
            getUnsupportedFallbackUpstreamsWarning(providerName, providerCfg, configFields),
            getImageEditUnitBillingWarning(providerName, providerCfg),
          ]) {
            if (!warning) continue
            spinner.warn(chalk.yellow(warning))
            spinner.start(`Loading provider plugin "${packageName}" for "${providerName}"...`)
          }
          const runtimeEnv = buildSellerPluginRuntimeEnv(effectiveSellerConfig, providerName)
          const basePluginConfig = buildPluginConfig(configFields)
          const pluginConfig = {
            ...mergeSellerRuntimeEnv(basePluginConfig, runtimeEnv, { forcePricingOverride }),
            // Lets plugins keep small state (e.g. pending video download URLs) across restarts.
            ANTSEED_DATA_DIR: globalOpts.dataDir,
          }
          const provider = await plugin.createProvider(pluginConfig)
          let ready = true
          if (provider.init) {
            spinner.text = `Validating credentials for "${providerName}"...`
            ready = await initializeProvider(provider, effectiveSellerConfig.healthCheck?.enabled !== false)
            if (!ready) {
              spinner.warn(chalk.yellow(`Provider "${providerName}" OAuth unavailable; services hidden until health checks recover`))
            }
          }
          started.push({ name: providerName, provider, ready })
          spinner.succeed(chalk.green(`Provider "${providerName}" loaded via ${packageName}`))
        } catch (err) {
          spinner.fail(chalk.red(`Failed to load provider "${providerName}": ${(err as Error).message}`))
          process.exit(1)
        }
      }
      // Every ready provider fills what the config left unset from its upstream, all at the same time.
      const fillSpinner = ora('Reading capabilities from the upstreams...')
      if (started.some(({ provider, ready }) => ready && provider.fillCapabilities)) fillSpinner.start()
      const filled = await fillProviders(started)
      for (const [index, { fillFailure }] of filled.entries()) {
        if (fillFailure) fillSpinner.warn(chalk.yellow(`Provider "${started[index]!.name}": ${fillFailure}`))
      }
      fillSpinner.stop()
      // Same-name providers whose upstreams filled a shared service differently announce what the config sets.
      for (const warning of restoreDivergedCapabilities(filled)) console.log(chalk.yellow(`  ${warning}`))
      const providers = filled.map(({ provider }) => provider)

      const bootstrapNodes = config.network.bootstrapNodes.length > 0
        ? toBootstrapConfig(parseBootstrapList(config.network.bootstrapNodes))
        : undefined

      const preferredMethod = config.payments.preferredMethod
      const defaultDepositAmountUSDC = process.env['ANTSEED_DEFAULT_DEPOSIT_USDC'] ?? config.payments.crypto?.defaultLockAmountUSDC ?? '1'
      const defaultDepositAmountUSDCBaseUnits = toUSDCBaseUnits(defaultDepositAmountUSDC, '1000000')
      const settlementIdleMsRaw = process.env['ANTSEED_SETTLEMENT_IDLE_MS']
      const settlementIdleMs = settlementIdleMsRaw ? parseInt(settlementIdleMsRaw, 10) : 600_000
      const sellerWalletAddress = process.env['ANTSEED_SELLER_WALLET_ADDRESS']

      let paymentConfig: PaymentConfig | null = null
      let evmChainId: number | undefined
      let depositRelayAddress: string | undefined
      let ethUsdPriceFeedAddress: string | undefined
      let sellerPoolsAddress: string | undefined
      if (preferredMethod === 'crypto') {
        const cc = resolveChainConfig({
          chainId: config.payments.crypto?.chainId,
          rpcUrl: baseRpcUrlOverride ?? config.payments.crypto?.rpcUrl,
          fallbackRpcUrls: config.payments.crypto?.fallbackRpcUrls,
          depositsContractAddress: config.payments.crypto?.depositsContractAddress,
          channelsContractAddress: config.payments.crypto?.channelsContractAddress,
          freeUsageContractAddress: config.payments.crypto?.freeUsageContractAddress,
          stakingContractAddress: config.payments.crypto?.stakingContractAddress,
          usdcContractAddress: config.payments.crypto?.usdcContractAddress,
          identityRegistryAddress: config.payments.crypto?.identityRegistryAddress,
          emissionsContractAddress: config.payments.crypto?.emissionsContractAddress,
          depositRelayAddress: config.payments.crypto?.depositRelayAddress,
          sellerPoolsAddress: config.payments.crypto?.sellerPoolsAddress,
        })
        const fallbackRpcUrls = resolveBaseFallbackRpcUrls(cc)
        evmChainId = cc.evmChainId
        depositRelayAddress = cc.depositRelayAddress
        ethUsdPriceFeedAddress = cc.ethUsdPriceFeedAddress
        sellerPoolsAddress = cc.sellerPoolsAddress || undefined
        const defaultLockAmountUSDCBaseUnits = toUSDCBaseUnits(
          config.payments.crypto?.defaultLockAmountUSDC ?? defaultDepositAmountUSDC,
          defaultDepositAmountUSDCBaseUnits,
        )
        const cryptoConfig: NonNullable<PaymentConfig['crypto']> = {
          chainId: cc.chainId,
          rpcUrl: cc.rpcUrl,
          ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
          depositsContractAddress: cc.depositsContractAddress,
          channelsContractAddress: cc.channelsContractAddress,
          ...(cc.freeUsageContractAddress ? { freeUsageContractAddress: cc.freeUsageContractAddress } : {}),
          usdcAddress: cc.usdcContractAddress,
          defaultLockAmountUSDC: defaultLockAmountUSDCBaseUnits,
        }

        paymentConfig = {
          crypto: cryptoConfig,
        }
      }

      const settlementEnv = parseOptionalBoolEnv(process.env['ANTSEED_ENABLE_SETTLEMENT'])
      const cryptoRpcUrl = paymentConfig?.crypto?.rpcUrl
      const fallbackRpcUrls = paymentConfig?.crypto?.fallbackRpcUrls
      const rpcUrls = cryptoRpcUrl ? [cryptoRpcUrl, ...(fallbackRpcUrls ?? [])] : []
      const rpcOverrides = { rpcUrl: baseRpcUrlOverride, fallbackRpcUrls }
      const pricedServiceIds = announcedPricedServices(effectiveSellerConfig, selectedProviderNames, providers)
      const rpcProbe = await resolveSellerPaymentsAfterRpcProbe({
        paymentsEnabled: settlementEnv ?? paymentConfig !== null,
        settlementEnv,
        rpcUrls,
        pricedServiceIds,
        expectedChainId: evmChainId,
      })
      const paymentsEnabled = rpcProbe.paymentsEnabled
      if (rpcProbe.rpcReachable === false && !paymentsEnabled) {
        console.log(chalk.yellow(`Payments disabled: RPC node unreachable at ${redact(cryptoRpcUrl ?? '')}`))
        console.log(chalk.dim('Every service is free, so the seller runs without payments. Start your chain node or set ANTSEED_ENABLE_SETTLEMENT=true to force-enable payments.'))
      } else if (rpcProbe.rpcReachable === false && options.skipPrereqCheck) {
        console.log(chalk.yellow(`RPC node unreachable at ${redact(cryptoRpcUrl ?? '')}. Payments stay on because this seller charges for ${pricedServiceIds.join(', ')}; paid requests settle once the RPC answers.`))
        console.log(chalk.dim('To run without payments (local testing only), set ANTSEED_ENABLE_SETTLEMENT=false.'))
      }

      const primaryProviderName = selectedProviderNames[0] ?? providers[0]?.name ?? 'unknown'

      // Pre-flight: refuse to start if the user hasn't added any services,
      // hasn't registered on-chain, or hasn't staked. A clear error is much
      // better than a seller peer that's online but can't take requests.
      try {
        await assertSellerPrerequisites({
          dataDir: globalOpts.dataDir,
          config,
          effectiveSeller: effectiveSellerConfig,
          providerNames: selectedProviderNames,
          paymentsEnabled,
          runtimePricingOverride: forcePricingOverride,
          skipChainChecks: Boolean(options.skipPrereqCheck),
          rpcOverrides,
          ...(rpcProbe.rpcReachable === false ? { unreachableRpc: { ...summarizeUnreachableRpc(rpcUrls), pricedServiceIds } } : {}),
        })
      } catch {
        process.exit(1)
      }

      // Write service categories directly from config onto the plugin's
      // Provider object — plugins don't parse this env key themselves.
      for (let index = 0; index < providers.length; index += 1) {
        const provider = providers[index]!
        const providerName = selectedProviderNames[index]!
        const configProviderCfg = effectiveSellerConfig.providers?.[providerName]
        if (configProviderCfg) {
          const categoriesByService: Record<string, string[]> = {}
          for (const [serviceId, svc] of Object.entries(configProviderCfg.services)) {
            if (svc.categories && svc.categories.length > 0) {
              categoriesByService[serviceId] = [...svc.categories]
            }
          }
          if (Object.keys(categoriesByService).length > 0) {
            provider.serviceCategories = categoriesByService
          }
        }
      }

      const versionsByPackage = new Map<string, string>()
      for (const providerName of selectedProviderNames) {
        const providerCfg = effectiveSellerConfig.providers[providerName]!
        for (const [pkg, version] of Object.entries(getPackageVersions(providerCfg.plugin))) {
          versionsByPackage.set(pkg, version)
        }
      }
      if (versionsByPackage.size > 0) {
        console.log(chalk.dim(`Package versions: ${Array.from(versionsByPackage.entries()).map(([k, v]) => `${k}@${v}`).join(', ')}`))
      }
      const healthCheckCfg = effectiveSellerConfig.healthCheck
      const healthCheckEnabled = healthCheckCfg?.enabled !== false
      const gasCheckCfg = effectiveSellerConfig.gasCheck
      const gasCheckEnabled = paymentsEnabled && Boolean(config.payments.crypto) && gasCheckCfg?.enabled !== false
      const gasCheckIntervalMs = gasCheckCfg?.intervalMs ?? DEFAULT_GAS_CHECK_INTERVAL_MS
      const minGasBalanceWei = gasCheckCfg?.minBalanceEth !== undefined
        ? ethToWei(gasCheckCfg.minBalanceEth)
        : DEFAULT_MIN_GAS_BALANCE_WEI
      const gasRefuelSettings = resolveGasRefuelSettings(effectiveSellerConfig.gasRefuel)

      console.log(chalk.bold('Effective seller settings:'))
      if (overriddenSettings.length > 0) {
        console.log(chalk.dim(`  saved from the dashboard (over ${resolveConfigPath(globalOpts.config)}): ${overriddenSettings.join(', ')}`))
      }
      console.log(chalk.dim(`  providers: ${selectedProviderNames.join(', ')}`))
      for (let index = 0; index < providers.length; index += 1) {
        const provider = providers[index]!
        const providerName = selectedProviderNames[index]!
        console.log(
          chalk.dim(
            `  ${providerName} pricing defaults (USD/1M): input=${provider.pricing.defaults.inputUsdPerMillion}, output=${provider.pricing.defaults.outputUsdPerMillion}`
            + (provider.pricing.defaults.cachedInputUsdPerMillion != null ? `, cached input=${provider.pricing.defaults.cachedInputUsdPerMillion}` : '')
          )
        )
      }
      // Buyers skip these offers; the seller still starts so its other models keep serving.
      const selectedProviders = Object.fromEntries(selectedProviderNames.map((name) => [name, effectiveSellerConfig.providers[name]!]))
      for (const problem of sellerCachedPriceProblems(selectedProviders)) {
        console.log(chalk.yellow(`  Warning: ${problem}`))
      }
      const minBudgetPerRequest = config.payments.minBudgetPerRequest ?? '10000'
      console.log(chalk.dim(`  min budget per request: ${minBudgetPerRequest} base units`))
      if (paymentConfig?.crypto?.rpcUrl) {
        for (const line of describeBaseRpc(paymentConfig.crypto.rpcUrl, baseRpcUrlOverride ? 'runtime override' : 'config/default')) console.log(line)
      }
      console.log(chalk.dim(`  min settle delta: ${minSettleDelta} base units`))
      if (config.payments.serveWhileClosePending) {
        console.log(chalk.yellow('  Warning: serveWhileClosePending is enabled. Channels whose buyer already requested close on-chain will still be served, and their withdraw timer may already have matured — work served on them can become uncollectible.'))
      }
      console.log(chalk.dim(`  reserve floor: ${effectiveSellerConfig.reserveFloor}`))
      console.log(chalk.dim(`  max concurrent buyers: ${effectiveSellerConfig.maxConcurrentBuyers}`))
      if (sellerFreeTier) {
        const freeTierPreview = new SellerFreeTierLimiter(sellerFreeTier)
        freeTierPreview.setPaidServices(pricedSellerServices(effectiveSellerConfig, selectedProviderNames))
        console.log(chalk.dim('  free tier:'))
        for (const line of freeTierPreview.describePrograms()) console.log(chalk.dim(`    ${line}`))
        if (!sellerFreeTier.maxRequestsPerAddress && !sellerFreeTier.maxRequestsPerIp) {
          console.log(chalk.dim('    other free models: unlimited'))
        }
      } else {
        console.log(chalk.dim('  free tier: unlimited for fully zero-priced services'))
      }
      if (healthCheckEnabled) {
        const intervalMs = healthCheckCfg?.intervalMs ?? DEFAULT_HEALTH_CHECK_INTERVAL_MS
        const failureThreshold = healthCheckCfg?.failureThreshold ?? DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD
        console.log(chalk.dim(`  model health checks: every ${Math.round(intervalMs / 1000)}s for models without buyer traffic, announce failing after ${failureThreshold} consecutive failures`))
      } else {
        console.log(chalk.dim('  model health checks: disabled'))
      }
      if (gasCheckEnabled) {
        console.log(chalk.dim(`  gas checks: every ${Math.round(gasCheckIntervalMs / 1000)}s, pause advertising below ${formatEther(minGasBalanceWei)} ETH`))
        console.log(chalk.dim(gasRefuelSettings.enabled
          ? `  gas auto-refuel: below ${formatEther(gasRefuelSettings.triggerBalanceWei)} ETH swap ${Number(gasRefuelSettings.swapUsdcUnits) / 1e6} USDC for ETH (max ${Number(gasRefuelSettings.maxUsdcPerDayUnits) / 1e6} USDC/day)`
          : '  gas auto-refuel: off'))
      }
      const restrictedCountries = new Set(effectiveSellerConfig.restrictedCountries ?? DEFAULT_RESTRICTED_COUNTRIES)
      let acceptInboundAddress: ((remoteAddress: string) => boolean) | undefined
      if (restrictedCountries.size > 0) {
        try {
          const geoip = createRequire(import.meta.url)('geoip-country') as typeof import('geoip-country')
          acceptInboundAddress = (ip) => !restrictedCountries.has(geoip.lookup(ip)?.country ?? '')
          console.log(chalk.dim(`  restricted countries: ${[...restrictedCountries].join(', ')}`))
        } catch (err) {
          console.log(chalk.yellow(`  restricted countries: off, geoip-country failed to load (${(err as Error).message})`))
        }
      }
      const maxUploadBodyBytes = parseOptionalPositiveIntegerEnv(process.env['ANTSEED_MAX_UPLOAD_BODY_BYTES'])
        ?? effectiveSellerConfig.maxUploadBodyBytes
      if (maxUploadBodyBytes !== undefined) {
        console.log(chalk.dim(`  max upload body bytes: ${maxUploadBodyBytes}`))
      }
      const maxInFlightRequestBytes = parseOptionalPositiveIntegerEnv(process.env['ANTSEED_MAX_IN_FLIGHT_REQUEST_BYTES'])
        ?? effectiveSellerConfig.maxInFlightRequestBytes
      if (maxInFlightRequestBytes !== undefined) {
        console.log(chalk.dim(`  max request bytes in flight: ${maxInFlightRequestBytes}`))
      }
      // ANTSEED_BLOCKED_BUYERS (comma-separated) replaces seller.blockedBuyers.
      const blockedBuyersEnv = process.env['ANTSEED_BLOCKED_BUYERS']
      const blockedBuyers = blockedBuyersEnv !== undefined
        ? blockedBuyersEnv.split(',').map((id) => id.trim()).filter(Boolean)
        : effectiveSellerConfig.blockedBuyers ?? []
      if (blockedBuyers.length > 0) {
        console.log(chalk.dim(`  blocked buyers: ${blockedBuyers.length}`))
      }
      const maxInboundConnections = parseOptionalPositiveIntegerEnv(process.env['ANTSEED_MAX_INBOUND_CONNECTIONS'])
        ?? effectiveSellerConfig.maxInboundConnections
      if (maxInboundConnections !== undefined) {
        console.log(chalk.dim(`  max inbound connections: ${maxInboundConnections}`))
      }
      const maxInboundConnectionsPerIp = effectiveSellerConfig.maxInboundConnectionsPerIp
      if (maxInboundConnectionsPerIp !== undefined) {
        console.log(chalk.dim(`  max inbound connections per IP: ${maxInboundConnectionsPerIp}`))
      }
      const metadataRequestsPerIpPerMinute = effectiveSellerConfig.metadataRequestsPerIpPerMinute
      if (metadataRequestsPerIpPerMinute !== undefined) {
        console.log(chalk.dim(`  metadata requests per IP per minute: ${metadataRequestsPerIpPerMinute || 'no limit'}`))
      }
      const announceProviderIds = effectiveSellerConfig.announceProviderIds === true
      if (announceProviderIds) {
        console.log(chalk.dim('  providers announced by ID'))
      }
      const inboundIdleTimeoutMs = parseOptionalNonNegativeIntegerEnv(process.env['ANTSEED_INBOUND_IDLE_TIMEOUT_MS'])
        ?? effectiveSellerConfig.inboundIdleTimeoutMs
      const meteringRetentionDays = effectiveSellerConfig.meteringRetentionDays
      if (meteringRetentionDays !== undefined) {
        console.log(chalk.dim(`  metering retention: set to ${meteringRetentionDays} day(s)`))
      }
      if (inboundIdleTimeoutMs !== undefined) {
        console.log(chalk.dim(`  idle buyer connections: ${inboundIdleTimeoutMs === 0 ? 'kept' : `closed after ${Math.round(inboundIdleTimeoutMs / 60_000)} min`}`))
      }
      const verificationDomains = (effectiveSellerConfig.verifications?.domains ?? []).map((claim) => claim.domain)
      if (verificationDomains.length > 0) {
        console.log(chalk.dim(`  domain verification: ${verificationDomains.join(', ')}`))
      }
      const verificationGithub = (effectiveSellerConfig.verifications?.github ?? []).map((claim) => claim.username)
      if (verificationGithub.length > 0) {
        console.log(chalk.dim(`  github verification: ${verificationGithub.join(', ')}`))
      }
      console.log('')

      const nodeSpinner = ora('Starting seeding daemon...').start()

      const sellerContractCfg = config.payments?.sellerContract
      const announcerSellerContract = sellerContractCfg
        ? { sellerContract: sellerContractCfg.address }
        : undefined

      // Load provers before advertising verifier capabilities.
      let requestedVerifierIds: string[]
      try {
        requestedVerifierIds = normalizeVerifierIds(
          (options.verifiers as string | undefined)
            ?? process.env[ANTSEED_VERIFIER_SDKS_ENV]
            ?? config.seller.verifiers?.join(',')
            ?? '',
        )
      } catch (err) {
        console.error(chalk.red((err as Error).message))
        process.exit(1)
      }
      const loadedProvers: Prover[] = []
      for (const id of requestedVerifierIds) {
        try {
          const prover = await loadProverPlugin(id)
          if (prover.name !== id) {
            throw new Error(`its package exported a prover named "${prover.name}" — advertised id and prover name must match`)
          }
          loadedProvers.push(prover)
        } catch (err) {
          console.error(chalk.red(`Cannot advertise verifier "${id}": ${(err as Error).message.split('\n')[0]}`))
          process.exit(1)
        }
      }
      const verifierCapabilities = buildVerifierCapabilities(requestedVerifierIds)

      const announcedCapabilities = [
        ...verifierCapabilities,
        ...(healthCheckEnabled ? [CONNECTION_CAPABILITY_MODEL_HEALTH_V1] : []),
      ]

      const node = new AntseedNode({
        role: 'seller',
        shutdownDrainTimeoutMs,
        displayName: config.identity.displayName,
        ...(config.seller.publicAddress ? { publicAddress: config.seller.publicAddress } : {}),
        ...(effectiveSellerConfig.verifications ? { verifications: effectiveSellerConfig.verifications } : {}),
        ...(announcedCapabilities.length > 0 ? { capabilities: announcedCapabilities } : {}),
        bootstrapNodes,
        dataDir: globalOpts.dataDir,
        ...networkNodeOptions(config.network, {
          dhtPort: options.dhtPort as number | undefined,
          signalingPort: options.signalingPort as number | undefined,
        }),
        ...(maxUploadBodyBytes !== undefined ? { maxUploadBodyBytes } : {}),
        ...(maxInFlightRequestBytes !== undefined ? { maxInFlightRequestBytes } : {}),
        ...(blockedBuyers.length > 0 ? { blockedBuyers } : {}),
        ...(maxInboundConnections !== undefined ? { maxInboundConnections } : {}),
        ...(maxInboundConnectionsPerIp !== undefined ? { maxInboundConnectionsPerIp } : {}),
        ...(metadataRequestsPerIpPerMinute !== undefined ? { metadataRequestsPerIpPerMinute } : {}),
        ...(announceProviderIds ? { announceProviderIds } : {}),
        ...(inboundIdleTimeoutMs !== undefined ? { inboundIdleTimeoutMs } : {}),
        ...(meteringRetentionDays !== undefined ? { meteringRetentionDays } : {}),
        ...(sellerFreeTier ? { freeTier: sellerFreeTier } : {}),
        ...(effectiveSellerConfig.freeUsage ? { freeUsage: effectiveSellerConfig.freeUsage } : {}),
        ...(effectiveSellerConfig.buyerLimits ? { buyerLimits: effectiveSellerConfig.buyerLimits } : {}),
        ...(acceptInboundAddress ? { acceptInboundAddress } : {}),
        payments: {
          enabled: paymentsEnabled,
          paymentMethod: preferredMethod,
          settlementIdleMs: Number.isFinite(settlementIdleMs) ? settlementIdleMs : 30_000,
          defaultDepositAmountUSDC: defaultDepositAmountUSDCBaseUnits,
          sellerWalletAddress,
          paymentConfig,
          ...(config.payments.defaultAuthDurationSecs !== undefined ? { defaultAuthDurationSecs: config.payments.defaultAuthDurationSecs } : {}),
          minBudgetPerRequest: config.payments.minBudgetPerRequest ?? '10000',
          ...(config.payments.suggestedReserveAmount ? { suggestedReserveAmount: config.payments.suggestedReserveAmount } : {}),
          minSettleDelta,
          ...(config.payments.serveWhileClosePending !== undefined
            ? { serveWhileClosePending: config.payments.serveWhileClosePending }
            : {}),
          // Top-level fields required by the node for contract clients + EIP-712 domain
          ...(paymentConfig?.crypto ? {
            rpcUrl: paymentConfig.crypto.rpcUrl,
            ...(paymentConfig.crypto.fallbackRpcUrls ? { fallbackRpcUrls: paymentConfig.crypto.fallbackRpcUrls } : {}),
            depositsAddress: paymentConfig.crypto.depositsContractAddress,
            channelsAddress: paymentConfig.crypto.channelsContractAddress,
            ...(paymentConfig.crypto.freeUsageContractAddress ? { freeUsageAddress: paymentConfig.crypto.freeUsageContractAddress } : {}),
            usdcAddress: paymentConfig.crypto.usdcAddress,
            identityRegistryAddress: resolveChainConfig({ chainId: paymentConfig.crypto.chainId }).identityRegistryAddress,
            stakingAddress: resolveChainConfig({ chainId: paymentConfig.crypto.chainId }).stakingContractAddress,
            chainId: resolveChainConfig({ chainId: paymentConfig.crypto.chainId }).evmChainId,
            ...(sellerPoolsAddress ? { sellerPoolsAddress } : {}),
            ...(depositRelayAddress ? { depositRelayAddress } : {}),
            ...(ethUsdPriceFeedAddress ? { ethUsdPriceFeedAddress } : {}),
          } : {}),
        },
        ...(config.relayer ? { relayer: config.relayer } : {}),
        ...(announcerSellerContract ? { sellerContract: announcerSellerContract } : {}),
      })

      let registeredProviders = providers

      // Wrap provider with ant agent if configured
      if (effectiveSellerConfig.agentDir) {
        const problem = agentWrapProblem(providers)
        if (problem) {
          console.error(chalk.red(problem))
          process.exit(1)
        }
        const baseDir = globalOpts.config ? dirname(resolve(globalOpts.config)) : process.cwd()
        const resolvePath = (p: string) => isAbsolute(p) ? p : resolve(baseDir, p)

        try {
          if (typeof effectiveSellerConfig.agentDir === 'string') {
            // Single agent for all services
            const agentDef = await loadAntAgent(resolvePath(effectiveSellerConfig.agentDir))
            registeredProviders = registeredProviders.map((provider) => new AntAgentProvider(provider, agentDef))
            const k = agentDef.knowledge.length
            console.log(chalk.dim(`  ant agent: "${agentDef.name}" (${k} knowledge module${k !== 1 ? 's' : ''})`))
          } else {
            // Per-service agents
            const agentMap: Record<string, AntAgentDefinition> = {}
            for (const [service, dir] of Object.entries(effectiveSellerConfig.agentDir)) {
              const agentDef = await loadAntAgent(resolvePath(dir))
              agentMap[service] = agentDef
              const k = agentDef.knowledge.length
              const label = service === '*' ? '(default)' : service
              console.log(chalk.dim(`  ant agent: "${agentDef.name}" → ${label} (${k} knowledge module${k !== 1 ? 's' : ''})`))
            }
            registeredProviders = registeredProviders.map((provider) => new AntAgentProvider(provider, agentMap))
          }
        } catch (err) {
          console.error(chalk.red(`Failed to load ant agent: ${(err as Error).message}`))
          process.exit(1)
        }
      }

      for (const [index, provider] of registeredProviders.entries()) {
        // Preserve initial unavailability across optional agent wrappers.
        if (providers[index]?.healthCheckAvailable === false) provider.healthCheckAvailable = false
        node.registerProvider(provider)
      }

      for (const prover of loadedProvers) {
        node.registerProver(prover)
        console.log(chalk.dim(`  Verifier prover embedded: ${prover.name}`))
      }

      // Before start, so a store that cannot be opened is reported too.
      node.on('metering:retention-warning', ({ message }: { message: string }) => {
        console.warn(chalk.yellow(`Metering retention: ${message.replace(/\s+/g, ' ').slice(0, 300)}`))
      })
      node.on('buyer:flagged', ({ buyerPeerId, reason }: { buyerPeerId: string; reason: string }) => {
        console.warn(chalk.yellow(`Flagged buyer ${buyerPeerId}: ${reason}. Its requests are refused from now on; remove it from flagged-buyers.json in the data directory to lift this.`))
      })

      try {
        await node.start()
        nodeSpinner.succeed(chalk.green('Seeding active'))
        console.log(chalk.dim(`  Peer ID: ${node.peerId ?? 'unknown'}`))
        console.log(chalk.dim(`  DHT port: ${node.dhtPort}`))
        console.log(chalk.dim(`  Signaling port: ${node.signalingPort}`))
        const reachabilityWarning = startupReachabilityWarning(config.seller.publicAddress)
        if (reachabilityWarning) {
          console.log('')
          console.warn(chalk.yellow.bold(reachabilityWarning))
        }
        if (requestedVerifierIds.length > 0) {
          console.log(chalk.dim(`  Verifiers advertised: ${requestedVerifierIds.join(', ')}`))
        }
      } catch (err) {
        nodeSpinner.fail(chalk.red(`Failed to start seeding: ${(err as Error).message}`))
        process.exit(1)
      }

      // Periodic model health self-checks: buyer traffic counts as a check, and
      // idle text services are probed with a minimal completion. Services that
      // keep failing stay announced with a failing status in signed metadata
      // (buyers skip them) until a check passes again.
      // Image and video services are not probed because a meaningful probe
      // would generate and charge for media. Providers check them with free
      // account and model-list calls instead (checkUpstreamAccount,
      // checkServiceHealth).
      // Seller events: journaled to <dataDir>/seller-events.jsonl for the dashboard,
      // and sent to the channels in seller.alerts (if any).
      const alerts = new SellerAlerts({
        dataDir: globalOpts.dataDir,
        ...sellerAlertsSource(config, globalOpts.config, teeSeller),
        teeSeller,
        sellerName: config.identity.displayName || `seller ${(node.peerId ?? '').slice(0, 8)}`,
        ...(node.peerId ? { peerId: node.peerId } : {}),
        log: (line) => console.log(chalk.yellow(line)),
      })
      const previousState = await readFile(getStateFile(globalOpts.dataDir), 'utf-8').catch(() => null)
      const crashed = uncleanExitEvent(previousState, Date.now())
      if (crashed) void alerts.record(crashed)
      void alerts.record({ kind: 'started', severity: 'info', title: `Seller started (v${pkg.version})` })
      if (alerts.channels().length > 0) console.log(chalk.dim(`  alerts: ${alerts.channels().join(', ')}`))
      else console.log(chalk.dim(alertsOffLine(teeSeller)))
      // Model and upstream-credit alerts go out per upstream: one message for a round of withdrawals, and the cause when it is billing.
      const upstreamHost = (providerId: string) => {
        const baseUrl = effectiveSellerConfig.providers[providerId]?.baseUrl
        try { return baseUrl ? new URL(baseUrl).host : null } catch { return null }
      }
      const upstreamAlerts = new UpstreamAlerts(alerts, { hostOf: upstreamHost })
      // A buyer only sees "unavailable on this seller"; the operator sees what the upstream said.
      node.on('provider:error-masked', ({ provider, service, reason, statusCode, detail }: { provider: string; service: string; reason: string; statusCode: number; detail: string }) => {
        console.log(chalk.yellow(`Upstream error on ${provider}/${service} answered ${statusCode} to the buyer (${reason}): ${detail}`))
      })

      let healthChecker: ModelHealthChecker | null = null
      if (healthCheckEnabled && registeredProviders.length > 0) {
        healthChecker = new ModelHealthChecker({
          targets: registeredProviders.map((provider, index) => ({
            provider,
            // Probe the unwrapped provider so an ant-agent wrapper doesn't
            // run a full agent loop for every probe.
            ...(providers[index] && providers[index] !== provider ? { probeProvider: providers[index]! } : {}),
            ...(selectedProviderNames[index] ? { id: selectedProviderNames[index] } : {}),
          })),
          ...(healthCheckCfg?.intervalMs !== undefined ? { intervalMs: healthCheckCfg.intervalMs } : {}),
          ...(healthCheckCfg?.failureThreshold !== undefined ? { failureThreshold: healthCheckCfg.failureThreshold } : {}),
          onChange: (event) => {
            if (event.status === 'failing') {
              console.log(chalk.yellow(`Model ${event.provider}/${event.service} announced as failing — self health check failed (${event.detail})`))
            } else {
              console.log(chalk.green(`Model ${event.provider}/${event.service} announced as healthy — self health check recovered (${event.detail})`))
            }
            upstreamAlerts.modelChanged(event)
            void node.refreshSellerMetadata().catch(() => {})
          },
          onUpstreamAccount: (event) => {
            console.log((event.status === 'funded' ? chalk.green : chalk.yellow)(`Upstream ${event.providerId}: ${event.status.replace('_', ' ')} (${event.detail})`))
            upstreamAlerts.account(event)
          },
          onSweepComplete: () => {
            upstreamAlerts.flush()
            // Re-sign so announced check times stay current between status changes.
            void node.refreshSellerMetadata().catch(() => {})
          },
          // Read on every check, so a dashboard edit applies without a restart.
          lowBalanceUsd: () => alerts.settings.config.lowBalanceUsd ?? DEFAULT_LOW_BALANCE_USD,
        })
        const checker = healthChecker
        // Live traffic is health evidence: a success spares the next probe, an
        // upstream failure triggers one early, and an out-of-credit error is seen first.
        node.on('provider:response', ({ provider, service, statusCode, body, billable }: { provider: Provider; service: string; statusCode: number; body: string; billable: boolean }) => checker.reportUpstreamResponse(provider, statusCode, body, billable, service))
        node.on('provider:failure', ({ provider, service, billable }: { provider: Provider; service: string; billable: boolean }) => checker.reportUpstreamFailure(provider, service, billable))
        healthChecker.start()
      }

      // Operator-facing notices surfaced via daemon.state.json (seller status
      // command and desktop). Currently only the out-of-gas notice.
      let gasNotice: string | null = null
      let gasMonitor: GasHealthMonitor | null = null
      let gasRefueler: GasAutoRefueler | null = null

      // Write daemon state so dashboard and connect can discover this seeder
      const startedAt = Date.now()
      const syntheticSessionStarts = new Map<string, number>()
      let stateWriteInFlight = false
      let stateWritePending = false

      function formatUptime(): string {
        const ms = Date.now() - startedAt
        const s = Math.floor(ms / 1000)
        if (s < 60) return `${s}s`
        const m = Math.floor(s / 60)
        if (m < 60) return `${m}m ${s % 60}s`
        const h = Math.floor(m / 60)
        return `${h}h ${m % 60}m`
      }

      function buildDaemonState() {
        const now = Date.now()
        const primaryProvider = registeredProviders[0]!
        const capacity = registeredProviders.map((provider) => provider.getCapacity())
        const cap = capacity.reduce(
          (acc, entry) => ({ current: acc.current + entry.current, max: acc.max + entry.max }),
          { current: 0, max: 0 },
        )
        const trackedSessions = node
          .getActiveSellerSessions()
          .filter((session) => !session.settling)
          .map((session) => ({
            sessionId: session.sessionId,
            buyerPeerId: session.buyerPeerId,
            provider: session.provider,
            startedAt: session.startedAt,
            lastActivityAt: session.lastActivityAt,
            totalRequests: session.totalRequests,
            totalTokens: session.totalTokens,
            avgLatencyMs: session.avgLatencyMs,
          }))

        const syntheticCount = Math.max(0, cap.current - trackedSessions.length)
        const syntheticIds = new Set<string>()
        const syntheticDetails: Array<{
          sessionId: string
          buyerPeerId: string
          provider: string
          startedAt: number
          lastActivityAt: number
          totalRequests: number
          totalTokens: number
          avgLatencyMs: number
        }> = []

        for (let i = 0; i < syntheticCount; i += 1) {
          const sessionId = `provider-slot-${i + 1}`
          syntheticIds.add(sessionId)

          const existingStart = syntheticSessionStarts.get(sessionId)
          const startedAtTs = typeof existingStart === 'number' ? existingStart : now
          syntheticSessionStarts.set(sessionId, startedAtTs)

          syntheticDetails.push({
            sessionId,
            buyerPeerId: 'unknown',
            provider: primaryProviderName,
            startedAt: startedAtTs,
            lastActivityAt: now,
            totalRequests: 0,
            totalTokens: 0,
            avgLatencyMs: 0,
          })
        }

        for (const existingId of syntheticSessionStarts.keys()) {
          if (!syntheticIds.has(existingId)) {
            syntheticSessionStarts.delete(existingId)
          }
        }

        const activeChannelDetails = [...trackedSessions, ...syntheticDetails]
        const activeChannelsCount = Math.max(node.getActiveSellerChannelCount(), cap.current)

        return {
          state: 'seeding',
          pid: process.pid,
          peerId: node.peerId,
          dhtPort: node.dhtPort,
          signalingPort: node.signalingPort,
          provider: primaryProviderName,
          defaultInputUsdPerMillion: primaryProvider.pricing.defaults.inputUsdPerMillion,
          defaultOutputUsdPerMillion: primaryProvider.pricing.defaults.outputUsdPerMillion,
          // The providers this seller starts with (`--provider`, or all configured), models turned off or not.
          selectedProviders: providerSelection.selected,
          // Without --provider, the next start takes every configured provider, those added since included.
          providersChosen: providerSelection.chosen,
          providerPricing: Object.fromEntries(registeredProviders.map((provider, index) => {
            const providerName = selectedProviderNames[index]!
            return [providerName, {
              defaults: {
                inputUsdPerMillion: provider.pricing.defaults.inputUsdPerMillion,
                outputUsdPerMillion: provider.pricing.defaults.outputUsdPerMillion,
              },
              ...(provider.pricing.services ? { services: provider.pricing.services } : {}),
            }]
          })),
          ...(primaryProvider.serviceCategories
            ? {
                providerServiceCategories: {
                  [primaryProviderName]: {
                    services: primaryProvider.serviceCategories,
                  },
                },
              }
            : {}),
          startedAt,
          // Fields the dashboard reads
          peerCount: 0,
          activeChannels: activeChannelsCount,
          activeChannelDetails,
          capacityUsedPercent: cap.max > 0 ? Math.round((cap.current / cap.max) * 100) : 0,
          earningsToday: '0',
          tokensToday: 0,
          uptime: formatUptime(),
          notices: gasNotice ? [gasNotice] : [],
          // Read by `antseed metrics serve --role seller` for model and gas alerts.
          modelHealth: healthChecker?.getSnapshot() ?? [],
          gas: gasHealthState(gasMonitor, gasRefueler),
          alerts: alerts.state(),
          // Chain RPC calls this process made, per source (the dashboard and metrics exporter show them).
          rpc: rpcUsage(),
          // Read by other processes (`antseed seller settings`, the gateway), which may not share this environment:
          // a TEE seller ignores settings saved in its data dir.
          teeSeller,
          updatedAt: now,
          proxyPort: null,
        }
      }

      // Set on shutdown: the state file is removed then, and no late write may bring it back (a "crash" on the next start).
      let stateStopped = false
      let stateWriteCurrent: Promise<void> | null = null
      async function writeDaemonState(): Promise<void> {
        if (stateStopped) return
        if (stateWriteInFlight) {
          stateWritePending = true
          return
        }

        stateWriteInFlight = true
        try {
          // Replaced whole (temp file, then rename): a reader never sees a half-written state.
          const stateFile = getStateFile(globalOpts.dataDir)
          const temp = `${stateFile}.${process.pid}.tmp`
          stateWriteCurrent = writeFile(temp, JSON.stringify(buildDaemonState(), null, 2)).then(() => rename(temp, stateFile))
          await stateWriteCurrent
        } finally {
          stateWriteInFlight = false
          if (stateWritePending && !stateStopped) {
            stateWritePending = false
            await writeDaemonState()
          }
        }
      }

      function scheduleDaemonStateWrite(): void {
        void writeDaemonState().catch(() => {})
      }

      await writeDaemonState()
      // Billing by estimate works, but only an upstream that reports usage bills exactly.
      node.on('provider:usage-missing', ({ provider, service }: { provider: string; service: string }) => {
        console.log(chalk.yellow(`Upstream ${provider}/${service} sent an answer with no usage figure; such answers are billed by an estimate of their tokens.`))
      })
      // A compaction cannot be estimated: one without a usage figure is withheld and nothing is charged for it.
      node.on('provider:compaction-withheld', ({ provider, service }: { provider: string; service: string }) => {
        console.log(chalk.yellow(`Upstream ${provider}/${service} answered a compaction with no usage figure; such compactions are withheld from the buyer and not charged.`))
      })
      // A buyer whose opening reserve fails is never told; without this line a stalled chain write looks like a healthy seller.
      node.on('payment:reserve-failed', ({ buyerPeerId, channelId, error }: ReserveFailure) => {
        const reason = redactUrlsIn(error).replace(/\s+/g, ' ').slice(0, 300)
        console.log(chalk.yellow(`Could not open a payment channel on-chain for buyer ${buyerPeerId.slice(0, 12)}… (channel ${channelId.slice(0, 10)}…): ${reason}`))
      })
      // Relaying buyer deposits needs ETH for gas; without this line a dry wallet only shows up as buyers' stuck top-ups.
      node.on('sweep:relay-failed', ({ buyer, reason, detail }: SweepRelayFailure) => {
        const text = redactUrlsIn(detail).replace(/\s+/g, ' ').slice(0, 300)
        console.log(chalk.yellow(reason === 'insufficient-gas'
          ? `Declined to relay a deposit for buyer wallet ${buyer.slice(0, 10)}…: ${text}. Add ETH on Base to this seller's wallet to relay deposits.`
          : `Could not send a relayed deposit for buyer wallet ${buyer.slice(0, 10)}…: ${text}`))
      })
      node.on('connection', scheduleDaemonStateWrite)
      node.on('session:updated', scheduleDaemonStateWrite)
      node.on('session:finalized', scheduleDaemonStateWrite)

      const idleWatch = startIdleWatch({
        idleMinutes: () => alerts.idleMinutes(),
        node,
        record: (event) => alerts.record(event),
      })

      // Refresh state file every 1s so the desktop dashboard reflects live counters.
      const stateInterval = setInterval(async () => {
        await writeDaemonState().catch(() => {})
      }, 1_000)

      // Periodic seller-wallet gas checks: a seller whose wallet cannot fund
      // reserve/settle/close transactions rejects every buyer that connects,
      // so pause advertising (and say so) until the wallet is funded again.
      if (gasCheckEnabled && node.identity) {
        const gasWalletAddress = node.identity.wallet.address
        try {
          // Balance reads go through the process's shared provider (coalescing, back-off), tagged for the RPC counters.
          const gasCrypto = requireCryptoConfig(config, rpcOverrides)
          const gasProvider = sharedChainProvider(gasCrypto)
          // Auto-refuel: swap some of the wallet's USDC earnings for ETH before it runs dry (Base mainnet only).
          const usdcAddress = gasCrypto.usdcContractAddress
          const swapDeployment = usdcEthSwapDeployment(resolveChainConfig({ chainId: gasCrypto.chainId }), { evmChainId: gasCrypto.evmChainId, usdcAddress })
          if (gasRefuelSettings.enabled && !swapDeployment) {
            console.log(chalk.dim('  gas auto-refuel: unavailable on this chain (Base mainnet only)'))
          } else if (gasRefuelSettings.enabled && swapDeployment) {
            const swapClient = new UsdcEthSwapClient({ rpcUrl: gasCrypto.rpcUrl, evmChainId: gasCrypto.evmChainId, usdcAddress, deployment: swapDeployment }).withProvider(gasProvider)
            const wallet = node.identity.wallet
            const dataDir = globalOpts.dataDir
            gasRefueler = new GasAutoRefueler({
              address: gasWalletAddress,
              triggerBalanceWei: gasRefuelSettings.triggerBalanceWei,
              swapUsdcUnits: gasRefuelSettings.swapUsdcUnits,
              maxUsdcPerDayUnits: gasRefuelSettings.maxUsdcPerDayUnits,
              slippageBps: gasRefuelSettings.slippageBps,
              history: await loadGasRefuelHistory(dataDir),
              saveHistory: (records) => saveGasRefuelHistory(dataDir, records),
              swapper: {
                quote: (amount) => withRpcSource('gas', () => swapClient.quote(amount)),
                usdcBalance: (address) => withRpcSource('gas', () => swapClient.usdcBalance(address)),
                maxSwapCostWei: () => withRpcSource('gas', () => swapClient.maxSwapCostWei()),
                swap: (amount, minEthOut) => withRpcSource('gas', () => swapClient.swapUsdcForEth(wallet, amount, minEthOut)),
              },
              onEvent: (event) => {
                if (event.status === 'refueled') {
                  const usdc = Number(event.record.usdcUnits) / 1e6
                  console.log(chalk.green(`Gas auto-refuel: swapped ${usdc} USDC for ~${formatEther(event.expectedEthWei)} ETH (tx ${event.record.txHash}).`))
                  void alerts.record({ kind: 'gas_refueled', severity: 'info', title: `Gas refueled: swapped ${usdc} USDC for ETH`, detail: `tx ${event.record.txHash}` })
                  void gasMonitor?.checkNow()
                } else if (event.status === 'failed') {
                  console.log(chalk.yellow(`Gas auto-refuel failed: ${event.error}. Retrying at ${new Date(event.retryAt).toISOString()}.`))
                  void alerts.record({ kind: 'gas_refuel_failed', severity: 'warning', title: 'Gas auto-refuel failed', detail: `${event.error}. Send ETH to ${event.address} if this persists.` })
                } else {
                  console.log(chalk.yellow(`Gas auto-refuel skipped (${event.reason}): ${event.detail}.`))
                  void alerts.record({ kind: 'gas_refuel_failed', severity: 'warning', title: 'Gas auto-refuel skipped', detail: `${event.detail}. Send ETH to ${event.address} to keep selling.` })
                }
                scheduleDaemonStateWrite()
              },
            })
          }
          gasMonitor = new GasHealthMonitor({
            address: gasWalletAddress,
            getBalance: (address) => withRpcSource('gas', () => gasProvider.getBalance(address)),
            intervalMs: gasCheckIntervalMs,
            minBalanceWei: minGasBalanceWei,
            ...(gasRefueler ? { onBalance: (balanceWei: bigint) => gasRefueler?.onBalance(balanceWei) } : {}),
            onChange: (event) => {
              const balanceSummary = `wallet ${event.address} holds ${formatEther(event.balanceWei)} ETH (minimum ${formatEther(event.minBalanceWei)} ETH)`
              if (event.status === 'depleted') {
                gasNotice = `Out of gas: ${balanceSummary}. Advertising is paused; send ETH to ${event.address} to resume.`
                console.log(chalk.yellow.bold('\nSeller out of gas — advertising paused.'))
                console.log(chalk.yellow(`  On-chain settlement would fail and buyers would be rejected: ${balanceSummary}.`))
                console.log(chalk.cyan(`  Send ETH to ${event.address} — advertising resumes automatically once funded.`))
                void node.pauseAdvertising('out-of-gas').catch(() => {})
                void alerts.record({ kind: 'gas_low', severity: 'critical', title: 'Out of gas: advertising paused', detail: `${balanceSummary}. Send ETH to ${event.address} to resume.` })
              } else {
                gasNotice = null
                void alerts.record({ kind: 'gas_ok', severity: 'info', title: `Gas restored (${formatEther(event.balanceWei)} ETH): advertising resumed` })
                console.log(chalk.green(`Gas balance restored (${formatEther(event.balanceWei)} ETH) — advertising resumed.`))
                node.resumeAdvertising()
              }
              scheduleDaemonStateWrite()
            },
          })
          gasMonitor.start()
        } catch (err) {
          console.log(chalk.dim(`  gas checks unavailable: ${(err as Error).message}`))
        }
      }

      // The local dashboard, unless turned off. Its link carries a session token, so it is printed only to a
      // terminal; a service's logs say how to get it (`antseed seller dashboard` reads it from the data dir).
      let dashboard: SellerDashboardServer | null = null
      if (sellerDashboardEnabled(options.dashboard, teeSeller)) {
        // A restart from the dashboard is a clean stop: only offered where a supervisor starts the seller again.
        const supervisor = restartSupervisor()
        const restart = {
          unavailableReason: supervisor ? null : 'Restart `antseed seller start` where it runs to apply saved changes. (Under a supervisor that starts it again when it exits, set ANTSEED_SUPERVISED=1 to restart it from here.)',
          run: () => {
            console.log(chalk.yellow(`Restarting from the dashboard to apply saved settings (${supervisor} starts the seller again).`))
            shutdownForRestart()
          },
        }
        // A restart keeps the link (and the sessions signed with it), so an open dashboard reconnects.
        const previousToken = previousDashboardToken(globalOpts.dataDir)
        const dashboardOptions = { dataDir: globalOpts.dataDir, configPath: resolveConfigPath(globalOpts.config), version: pkg.version, host: '127.0.0.1', restart, sellerEnv: process.env, ...(previousToken ? { token: previousToken } : {}), log: (line: string) => console.log(chalk.dim(line)) }
        // The flag's port; else the one the last run served on (an open page reconnects there after a restart),
        // then the default, then any free one.
        const previousPort = previousDashboardPort(globalOpts.dataDir)
        const ports = options.dashboardPort ? [Number(options.dashboardPort)] : [...new Set([previousPort, DEFAULT_SELLER_DASHBOARD_PORT, 0].filter((port): port is number => port !== null))]
        try {
          for (const [index, port] of ports.entries()) {
            try {
              dashboard = await startSellerDashboard({ ...dashboardOptions, port })
              break
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || index === ports.length - 1) throw err
            }
          }
          if (!dashboard) throw new Error('no port to serve on')
          await writeDashboardLink(globalOpts.dataDir, dashboard.url)
          const origin = new URL(dashboard.url).origin
          if (process.stdout.isTTY) console.log(`  dashboard: ${chalk.cyan(dashboard.url)}`)
          else console.log(`  dashboard: ${origin} (\`antseed seller dashboard\` on this host prints its link; --no-dashboard turns it off)`)
        } catch (err) {
          console.log(chalk.yellow(`  dashboard unavailable: ${(err as Error).message}`))
        }
      } else if (options.dashboard !== false) {
        console.log(chalk.dim('  dashboard: off (a TEE seller runs from its config file and environment alone)'))
      }

      const updateWatch = watchForUpdates({
        dataDir: globalOpts.dataDir,
        current: pkg.version,
        running: 'seller',
        log: (line) => console.log(chalk.yellow(line)),
      })

      let stopSpinner: Ora | undefined
      setupShutdownHandler(async () => {
        updateWatch.stop()
        idleWatch.stop()
        healthChecker?.stop()
        gasMonitor?.stop()
        // A refuel swap already sent keeps going while channels finalize; it is saved to the daily-cap history when mined.
        const refuelStopped = gasRefueler?.stop() ?? Promise.resolve()
        clearInterval(stateInterval)
        node.off('connection', scheduleDaemonStateWrite)
        node.off('session:updated', scheduleDaemonStateWrite)
        node.off('session:finalized', scheduleDaemonStateWrite)
        upstreamAlerts.close()
        alerts.close()
        if (dashboard) {
          // Never long: channels are finalized next, and a dashboard request must not hold that up.
          await waitAtMost((isRestarting() ? Promise.resolve() : removeDashboardLink(globalOpts.dataDir)).then(() => dashboard!.close()), 2_000)
        }
        stopSpinner = startShutdownSpinner(shutdownDrainTimeoutMs)
        try {
          await node.stop()
          stopSpinner.succeed('Seeding daemon stopped. Channels finalized.')
        } catch (err) {
          stopSpinner.fail(`Seeding daemon stopped with an error: ${err instanceof Error ? err.message : String(err)}`)
        } finally {
          // A clean stop, even one whose node shutdown failed: no state file, so the next start reports no crash.
          stateStopped = true
          await stateWriteCurrent?.catch(() => {})
          await unlink(getStateFile(globalOpts.dataDir)).catch(() => {})
          await waitAtMost(refuelStopped, GAS_REFUEL_SHUTDOWN_WAIT_MS)
          // Only once the node is down, and never for long: alert delivery is remote and best effort.
          await waitAtMost(alerts.record({ kind: 'stopped', severity: 'info', title: 'Seller stopped' }))
        }
      }, { onInterruptAgain: () => { (stopSpinner ?? ora()).fail('Stopped before the shutdown finished.') } })
    })
}

/** What the seller says while it stops: how long requests may still run and, on a terminal, how to stop at once. */
export function shutdownText(drainTimeoutMs: number, isTerminal: boolean): string {
  const text = drainTimeoutMs > 0
    ? `Shutting down: active requests get up to ${drainTimeoutMs / 1_000} s to finish.`
    : 'Shutting down seeding daemon...'
  return isTerminal ? `${text} Press Ctrl-C again to stop now; a payment still waiting on a top-up can then be lost.` : text
}

/** By default a spinner takes over the terminal's input and swallows Ctrl-C; this one leaves it, so Ctrl-C again works. */
export function startShutdownSpinner(drainTimeoutMs: number): Ora {
  return ora({ text: shutdownText(drainTimeoutMs, process.stderr.isTTY === true), discardStdin: false }).start()
}

/**
 * Who starts the seller again after a restart from the dashboard, or null when
 * nothing would (the restart would stop it for good). Never inferred from
 * variables a shell inherits: `ANTSEED_SUPERVISED=1` says so explicitly (`0`
 * turns it off), and otherwise only a Kubernetes container's main process
 * counts, which the kubelet restarts.
 */
export function restartSupervisor(env: NodeJS.ProcessEnv = process.env, pid = process.pid): string | null {
  if (env.ANTSEED_SUPERVISED === '0') return null
  if (env.ANTSEED_SUPERVISED === '1') return 'its supervisor'
  return env.KUBERNETES_SERVICE_HOST && pid === 1 ? 'Kubernetes' : null
}
