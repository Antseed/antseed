import type { Command } from 'commander'
import chalk from 'chalk'
import ora from 'ora'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createConnection } from 'node:net'
import { getGlobalOptions } from '../types.js'
import pkg from '../../../../package.json' with { type: 'json' }
import { watchForUpdates } from '../../../update/watch.js'
import { loadConfig } from '../../../config/loader.js'
import {
  BUYER_DISCOVERY_SCOPE_HEADER,
  buildBuyerBootstrapNodes,
  computeBuyerDiscoveryScope,
  type BuyerDiscoveryScope,
} from '../../../config/buyer-network.js'
import { networkNodeOptions } from '../../../config/network.js'
import { DEFAULT_BUYER_MAX_VIDEO_DOWNLOAD_BYTES, DEFAULT_BUYER_MAX_VIDEO_DOWNLOADS } from '../../../config/defaults.js'
import { AntseedNode, DepositRelayClient, DepositsClient, getInstance, peerRelaysSweeps, resolveChainConfig } from '@antseed/node'
import type { Identity, NodePaymentsConfig } from '@antseed/node'
import { setupShutdownHandler } from '../../shutdown.js'
import { walletPassphraseForStart } from '../../wallet-passphrase.js'
import { loadRouterPlugin, loadVerifierPlugin, buildPluginConfig, getPackageVersions } from '../../../plugins/loader.js'
import { ensurePluginsUpToDate } from '../../../plugins/drift.js'
import { resolvePluginPackage } from '../../../plugins/registry.js'
import { BUYER_RESTART_EXIT_CODE, BUYER_SHUTDOWN_DEADLINE_MS, BuyerProxy, type DepositWatcherAbsenceReason } from '../../../proxy/buyer-proxy.js'
import { DEPOSIT_WATCH_ACTIVE_INTERVAL_MS, DepositWatcher, reserveBaseUnits } from '../../../proxy/deposit-watcher.js'
import { DepositWatchHub } from '../../../proxy/deposit-watch-hub.js'
import { CachedBuyerChainReader, constantRelayReads } from '../../../proxy/buyer-chain-reader.js'
import { redact, sharedChainProvider } from '../../../proxy/chain-rpc.js'
import { resolveBaseRpcUrlOverride } from '../../payment-utils.js'
import { BuyerIdentityLoader } from '../../../buyer-identities/loader.js'
import { curatedVerifierIds, resolveVerifierPolicy, type VerifierPolicy } from '../../../plugins/verifier.js'
import { buyerSettingOverrides, resolveEffectiveBuyerConfig, type BuyerRuntimeOverrides } from '../../../config/effective.js'
import type { BuyerCLIConfig } from '../../../config/types.js'
import { BuyerTelemetry } from '../../../telemetry/buyer.js'
import { formatToolHints, toolHintBaseUrl, type ToolHint } from '@antseed/router-core'

const SHUTDOWN_DEADLINE_MS = BUYER_SHUTDOWN_DEADLINE_MS

interface LocalSeederInfo {
  dhtPort: number
  signalingPort: number
  pid: number
}

export function buildBuyerRuntimeOverridesFromFlags(options: {
  port?: number
  minPeerReputation?: number
  maxInputUsdPerMillion?: number
  maxOutputUsdPerMillion?: number
  metadataFetchTimeoutMs?: number
  disableMetadataV2Services?: boolean
}): BuyerRuntimeOverrides {
  const overrides: BuyerRuntimeOverrides = {}
  if (options.port !== undefined) overrides.proxyPort = options.port
  if (options.minPeerReputation !== undefined) overrides.minPeerReputation = options.minPeerReputation
  if (options.maxInputUsdPerMillion !== undefined) overrides.maxInputUsdPerMillion = options.maxInputUsdPerMillion
  if (options.maxOutputUsdPerMillion !== undefined) overrides.maxOutputUsdPerMillion = options.maxOutputUsdPerMillion
  if (options.metadataFetchTimeoutMs !== undefined) overrides.metadataFetchTimeoutMs = options.metadataFetchTimeoutMs
  if (options.disableMetadataV2Services === true) overrides.disableMetadataV2Services = true
  return overrides
}

export function buildRouterRuntimeEnvFromBuyerConfig(buyerConfig: BuyerCLIConfig): Record<string, string> {
  return {
    ANTSEED_MIN_REPUTATION: String(buyerConfig.minPeerReputation),
    ANTSEED_MAX_PRICING_JSON: JSON.stringify(buyerConfig.maxPricing),
  }
}

/**
 * Whether a supervisor restarts this process when it exits, so the buyer may
 * accept `POST /_antseed/restart`. Explicit opt-in only (ANTSEED_SUPERVISED=1,
 * set by the server installer's systemd unit, a Docker restart policy,
 * launchd, pm2, …): systemd's INVOCATION_ID is not a signal, since desktop
 * terminals running as user units pass it on to every shell they open, and a
 * buyer started by hand there would exit and never come back.
 */
export function isSupervisedProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['ANTSEED_SUPERVISED']?.trim() === '1'
}

/**
 * Keeps the buyer running when whoever reads its output is gone (a gateway
 * that spawned it and was SIGKILLed): writes to the dead pipe fail with EPIPE,
 * which would otherwise crash the process. Other stream errors still throw.
 */
export function ignoreBrokenPipes(streams: NodeJS.EventEmitter[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') throw err
    })
  }
}

/**
 * The "Configure your tools" lines printed once the proxy listens. OpenAI
 * clients need the base URL with /v1; Anthropic clients use the root.
 */
export function buyerToolHintLines(proxyUrl: string, toolHints: ToolHint[]): string[] {
  if (toolHints.length > 0) {
    return formatToolHints(toolHints, proxyUrl).map((line) => `  ${line}`)
  }
  return [
    `  export ANTHROPIC_BASE_URL=${toolHintBaseUrl('ANTHROPIC_BASE_URL', proxyUrl)}`,
    `  export OPENAI_BASE_URL=${toolHintBaseUrl('OPENAI_BASE_URL', proxyUrl)}`,
  ]
}

export function resolveBuyerRouterName(options: { router?: string }): string {
  return (options.router as string | undefined) ?? 'local'
}

function parseOptionalBoolEnv(value: string | undefined): boolean | null {
  if (value === undefined) return null
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return null
}

async function isRpcReachable(rpcUrl: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_chainId',
        params: [],
      }),
      signal: controller.signal,
    })
    if (!response.ok) return false
    const payload = await response.json() as { result?: unknown }
    return typeof payload.result === 'string' && payload.result.startsWith('0x')
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
}

async function getLocalSeederInfo(dataDir: string): Promise<LocalSeederInfo | null> {
  try {
    const stateFile = join(dataDir, 'daemon.state.json')
    const raw = await readFile(stateFile, 'utf-8')
    const state = JSON.parse(raw) as { state?: string; dhtPort?: number; signalingPort?: number; pid?: number }
    if (state.state === 'seeding' && state.dhtPort && state.pid) {
      try {
        process.kill(state.pid, 0)
        const signalingPort = state.signalingPort ?? state.dhtPort
        return { dhtPort: state.dhtPort, signalingPort, pid: state.pid }
      } catch {
        return null
      }
    }
  } catch {}
  return null
}

function isAddrInUseError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('EADDRINUSE')
}

async function isPortReachable(port: number, timeoutMs = 700): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Math.floor(port) })
    let settled = false
    const finish = (reachable: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reachable)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(timeoutMs, () => finish(false))
  })
}

export type ExistingBuyerProxyProbe =
  | { status: 'compatible' }
  | { status: 'scope-mismatch'; reportedScope: string }
  | { status: 'scope-unreported' }
  | { status: 'not-buyer-proxy' }

const MAX_PROXY_PROBE_BODY_BYTES = 64 * 1024

async function readBoundedProbeBody(response: Response, maxBytes: number): Promise<string | null> {
  const contentLength = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void response.body?.cancel().catch(() => {})
    return null
  }
  if (!response.body) {
    const text = await response.text()
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        void reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } catch {
    void reader.cancel().catch(() => {})
    return null
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export async function probeExistingBuyerProxy(
  port: number,
  expectedScope: BuyerDiscoveryScope,
  timeoutMs = 1200,
): Promise<ExistingBuyerProxyProbe> {
  const overallBudgetMs = Math.max(1, timeoutMs)
  const startedAt = Date.now()
  const reachabilityTimeoutMs = Math.min(overallBudgetMs, 700)
  if (!await isPortReachable(port, reachabilityTimeoutMs)) return { status: 'not-buyer-proxy' }

  const elapsedMs = Date.now() - startedAt
  const remainingBudgetMs = overallBudgetMs - elapsedMs
  if (remainingBudgetMs <= 0) return { status: 'not-buyer-proxy' }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), remainingBudgetMs)
  try {
    const response = await fetch(`http://127.0.0.1:${Math.floor(port)}/v1/models`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    })
    const reportedScope = response.headers.get(BUYER_DISCOVERY_SCOPE_HEADER)?.trim() ?? ''
    const antseedHeaderNames = ['x-antseed-request-id', 'x-antseed-peer-id', 'x-antseed-provider']
    const hasAntseedHeader = reportedScope.length > 0
      || antseedHeaderNames.some((header) => response.headers.has(header))

    if (hasAntseedHeader) {
      void response.body?.cancel().catch(() => {})
    } else {
      const rawBody = await readBoundedProbeBody(response, MAX_PROXY_PROBE_BODY_BYTES)
      if (rawBody === null) return { status: 'not-buyer-proxy' }
      const body = rawBody.toLowerCase()
      const isLegacyBuyerBody = body.includes('no sellers available on the network')
        || body.includes('no peers support')
        || body.includes('p2p request failed')
        || body.includes('pinned peer')
        || body.includes('no peer pinned')
        || body.includes('"no_peer_pinned"')
      if (!isLegacyBuyerBody) return { status: 'not-buyer-proxy' }
    }

    if (reportedScope.length === 0) return { status: 'scope-unreported' }
    if (reportedScope !== expectedScope.scope) {
      return { status: 'scope-mismatch', reportedScope }
    }
    return { status: 'compatible' }
  } catch {
    return { status: 'not-buyer-proxy' }
  } finally {
    clearTimeout(timeout)
  }
}

export async function isCompatibleBuyerProxy(
  port: number,
  expectedScope: BuyerDiscoveryScope,
  timeoutMs = 1200,
): Promise<boolean> {
  return (await probeExistingBuyerProxy(port, expectedScope, timeoutMs)).status === 'compatible'
}

export function formatPortReuseRefusal(
  port: number,
  probe: Exclude<ExistingBuyerProxyProbe, { status: 'compatible' }>,
  error: Error,
): string {
  if (probe.status === 'scope-mismatch') {
    return `Proxy port ${port} is already in use by an Antseed buyer running with a different discovery scope; refusing to reuse it. Stop the existing buyer or choose another port with --port.`
  }
  if (probe.status === 'scope-unreported') {
    return `Proxy port ${port} is already in use by an Antseed buyer that does not report its discovery scope; refusing to reuse it. Stop the existing buyer or choose another port with --port.`
  }
  return `Failed to start proxy: ${error.message}`
}

export function registerBuyerStartCommand(buyerCmd: Command): void {
  buyerCmd
    .command('start')
    .description('Start the buyer proxy and connect to sellers on the P2P network')
    .option('-p, --port <number>', 'local proxy port', (v) => parseInt(v, 10))
    .option('--router <name>', 'router plugin name or npm package')
    .option('--instance <id>', 'use a configured plugin instance by ID')
    .option('--max-input-usd-per-million <number>', 'runtime-only max input pricing override in USD per 1M tokens', parseFloat)
    .option('--max-output-usd-per-million <number>', 'runtime-only max output pricing override in USD per 1M tokens', parseFloat)
    .option('--metadata-fetch-timeout-ms <number>', 'runtime-only timeout for each peer metadata HTTP fetch during discovery', Number)
    .option('--disable-metadata-v2-services', 'runtime-only opt-out from per-service buyer metadata v2 attribution')
    .option('--peer <peerId>', 'pin all requests to a specific peer ID (40-char hex EVM address), bypassing the router')
    .option('--log-filter <sourceOrText>', 'show only debug logs matching a source or text, e.g. ProxyMux')
    .option('--verifiers <ids>', "ordered, comma-separated verifier SDK ids to verify sellers with (default: the seller's advertised default if trusted)")
    .option('--require-verifier', 'refuse to route unless a verifier SDK verifies the seller (default: verify but route anyway)')
    .option('--no-verifier', 'disable seller verification entirely')
    .action(async (options, command: Command) => {
      ignoreBrokenPipes()
      const globalOpts = getGlobalOptions(buyerCmd)
      const config = await loadConfig(globalOpts.config)
      const logFilter = typeof options.logFilter === 'string' ? options.logFilter.trim() : ''
      if (logFilter.length > 0) {
        process.env['ANTSEED_DEBUG'] = '1'
        process.env['ANTSEED_LOG_FILTER'] = logFilter
      }

      const pinnedPeerId = options.peer as string | undefined
      if (pinnedPeerId !== undefined && !/^(0x)?[0-9a-f]{40}$/i.test(pinnedPeerId)) {
        console.error(chalk.red('Error: --peer must be a 40-character hex peer ID (EVM address).'))
        process.exit(1)
      }

      // Before any spinner: an encrypted wallet key with no passphrase configured is asked for on a terminal.
      await walletPassphraseForStart(globalOpts.dataDir)

      const runtimeOverrides = buildBuyerRuntimeOverridesFromFlags({
        port: options.port as number | undefined,
        maxInputUsdPerMillion: options.maxInputUsdPerMillion as number | undefined,
        maxOutputUsdPerMillion: options.maxOutputUsdPerMillion as number | undefined,
        metadataFetchTimeoutMs: options.metadataFetchTimeoutMs as number | undefined,
        disableMetadataV2Services: options.disableMetadataV2Services as boolean | undefined,
      })
      const effectiveBuyerConfig = resolveEffectiveBuyerConfig({
        config,
        buyerOverrides: runtimeOverrides,
      })

      let router
      let toolHints: ToolHint[] = []
      const routerName = resolveBuyerRouterName({ router: options.router as string | undefined })

      if (options.instance) {
        const configPath = join(homedir(), '.antseed', 'config.json')
        const instance = await getInstance(configPath, options.instance)
        if (!instance) {
          console.error(chalk.red(`Instance "${options.instance}" not found.`))
          process.exit(1)
        }
        if (instance.type !== 'router') {
          console.error(chalk.red(`Instance "${options.instance}" is a ${instance.type}, not a router.`))
          process.exit(1)
        }
        // Refresh stale plugins before importing them. Best-effort; see
        // ensurePluginsUpToDate / plugins/drift.ts for the full rationale.
        await ensurePluginsUpToDate([resolvePluginPackage(instance.package)])
        const spinner = ora(`Loading router plugin "${instance.package}"...`).start()
        try {
          const plugin = await loadRouterPlugin(instance.package)
          const runtimeEnv = buildRouterRuntimeEnvFromBuyerConfig(effectiveBuyerConfig)
          const pluginConfig = buildPluginConfig(plugin.configSchema ?? plugin.configKeys ?? [], runtimeEnv, instance.config as Record<string, string>)
          router = await plugin.createRouter(pluginConfig)
          spinner.succeed(chalk.green(`Router "${plugin.displayName}" loaded`))
          toolHints = (plugin as any).TOOL_HINTS ?? []
        } catch (err) {
          spinner.fail(chalk.red(`Failed to load router: ${(err as Error).message}`))
          process.exit(1)
        }
      } else {
        // Refresh stale plugins before importing them. Best-effort; see
        // ensurePluginsUpToDate / plugins/drift.ts for the full rationale.
        await ensurePluginsUpToDate([resolvePluginPackage(routerName)])
        const spinner = ora(`Loading router plugin "${routerName}"...`).start()
        try {
          const plugin = await loadRouterPlugin(routerName)
          const runtimeEnv = buildRouterRuntimeEnvFromBuyerConfig(effectiveBuyerConfig)
          const pluginConfig = buildPluginConfig(plugin.configSchema ?? plugin.configKeys ?? [], runtimeEnv)
          router = await plugin.createRouter(pluginConfig)
          spinner.succeed(chalk.green(`Router "${plugin.displayName}" loaded`))
          toolHints = (plugin as any).TOOL_HINTS ?? []
        } catch (err) {
          spinner.fail(chalk.red(`Failed to load router: ${(err as Error).message}`))
          process.exit(1)
        }
      }

      const seederInfo = await getLocalSeederInfo(globalOpts.dataDir)
      const bootstrapNodes = buildBuyerBootstrapNodes(config.network, seederInfo?.dhtPort)

      const nodeSpinner = ora('Connecting to P2P network...').start()

      let paymentsConfig: NodePaymentsConfig | undefined
      const settlementEnv = parseOptionalBoolEnv(process.env['ANTSEED_ENABLE_SETTLEMENT'])
      const cryptoOverrides = config.payments?.crypto
      const chainConfig = resolveChainConfig({
        chainId: cryptoOverrides?.chainId,
        rpcUrl: resolveBaseRpcUrlOverride() ?? cryptoOverrides?.rpcUrl,
        depositsContractAddress: cryptoOverrides?.depositsContractAddress,
        channelsContractAddress: cryptoOverrides?.channelsContractAddress,
        freeUsageContractAddress: cryptoOverrides?.freeUsageContractAddress,
        usdcContractAddress: cryptoOverrides?.usdcContractAddress,
        verificationContractAddress: cryptoOverrides?.verificationContractAddress,
        verificationResultsAddress: cryptoOverrides?.verificationResultsAddress,
        verificationPointsPolicyAddress: cryptoOverrides?.verificationPointsPolicyAddress,
      })
      const settlementEnabled = settlementEnv ?? true

      // Advisory only: a transient RPC failure at launch must not disable
      // payments for the whole session. Buyer payments sign off-chain, and the
      // node's RpcHealthMonitor re-probes in the background, so on-chain reads
      // resume on their own once the RPC answers.
      if (settlementEnabled && settlementEnv !== true) {
        const rpcUp = await isRpcReachable(chainConfig.rpcUrl)
        if (!rpcUp) {
          console.log(chalk.yellow(`Chain RPC not answering at ${redact(chainConfig.rpcUrl)} — payments stay enabled; on-chain reads resume automatically once it is reachable.`))
          console.log(chalk.dim('Set ANTSEED_ENABLE_SETTLEMENT=false to run without payments.'))
        }
      }

      if (settlementEnabled) {
        paymentsConfig = {
          enabled: true,
          rpcUrl: chainConfig.rpcUrl,
          ...(chainConfig.fallbackRpcUrls ? { fallbackRpcUrls: chainConfig.fallbackRpcUrls } : {}),
          depositsAddress: chainConfig.depositsContractAddress,
          channelsAddress: chainConfig.channelsContractAddress,
          ...(chainConfig.freeUsageContractAddress ? { freeUsageAddress: chainConfig.freeUsageContractAddress } : {}),
          usdcAddress: chainConfig.usdcContractAddress,
          // Staking + identity registry addresses let the buyer-side node wire
          // a StakingClient and IdentityClient. Without stakingAddress, the
          // on-chain verification loop in AntseedNode.discoverPeers() is
          // skipped entirely, so `onChainTotalVolumeUsdcMicros` and
          // `onChainLastSettledAtSec` never populate on PeerInfo (and end up
          // as `null` in buyer.state.json). The seller-pools, usage-accounting
          // and wash-trading-registry addresses feed the TrustSignalsClient
          // behind the buyer trust score (`onChainReputationScore` + `trust`);
          // without them the usage, stake and wash parts of the score stay null.
          ...(chainConfig.stakingContractAddress ? { stakingAddress: chainConfig.stakingContractAddress } : {}),
          ...(chainConfig.identityRegistryAddress ? { identityRegistryAddress: chainConfig.identityRegistryAddress } : {}),
          ...(chainConfig.sellerPoolsAddress ? { sellerPoolsAddress: chainConfig.sellerPoolsAddress } : {}),
          ...(chainConfig.usageAccountingAddress ? { usageAccountingAddress: chainConfig.usageAccountingAddress } : {}),
          ...(chainConfig.washTradingRegistryAddress ? { washTradingRegistryAddress: chainConfig.washTradingRegistryAddress } : {}),
          // Live DIFF verdicts on AntseedVerificationResults (found through the
          // KBF audits contract) cut a service's effective reputation to 10%.
          ...(chainConfig.verificationContractAddress ? { verificationContractAddress: chainConfig.verificationContractAddress } : {}),
          ...(chainConfig.verificationResultsAddress ? { verificationResultsAddress: chainConfig.verificationResultsAddress } : {}),
          // The seller's verification points multiplier, when below 100%, cuts its trust score.
          ...(chainConfig.verificationPointsPolicyAddress ? { verificationPointsPolicyAddress: chainConfig.verificationPointsPolicyAddress } : {}),
          chainId: chainConfig.evmChainId,
          defaultDepositAmountUSDC: cryptoOverrides?.defaultLockAmountUSDC
            ? String(Math.round(parseFloat(cryptoOverrides.defaultLockAmountUSDC) * 1_000_000))
            : '1000000',
          // $0.30 overdraft window per channel — large enough that a single
          // typical long-context request (~$0.05–$0.15 on the priciest
          // published models) fits within verifiedCost + maxPerRequest, so the
          // budget-exhausted 402 catch-up closes in a single signature. Set
          // conservatively to bound the worst-case exposure a malicious
          // seller can extract via an inflated 402 target (per 402 round trip).
          maxPerRequestUsdc: config.payments?.maxPerRequestUsdc ?? '300000',
          maxReserveAmountUsdc: config.payments?.maxReserveAmountUsdc ?? '1000000',
          ...(config.payments?.maxVideoRequestUsdc ? { maxVideoRequestUsdc: config.payments.maxVideoRequestUsdc } : {}),
          ...(config.payments?.defaultAuthDurationSecs !== undefined ? { defaultAuthDurationSecs: config.payments.defaultAuthDurationSecs } : {}),
          disableMetadataV2Services: effectiveBuyerConfig.disableMetadataV2Services,
        }
      }

      const resolvedRouterName = options.instance
        ? (await getInstance(join(homedir(), '.antseed', 'config.json'), options.instance))?.package
        : routerName
      const versions = getPackageVersions(resolvedRouterName ?? undefined)
      if (Object.keys(versions).length > 0) {
        console.log(chalk.dim(`Package versions: ${Object.entries(versions).map(([k, v]) => `${k}@${v}`).join(', ')}`))
      }
      console.log(chalk.bold('Effective buyer settings:'))
      console.log(chalk.dim(`  max pricing defaults (USD/1M): input=${effectiveBuyerConfig.maxPricing.defaults.inputUsdPerMillion}, output=${effectiveBuyerConfig.maxPricing.defaults.outputUsdPerMillion}`))
      const maxPerRequestUsdc = config.payments?.maxPerRequestUsdc ?? '300000'
      const maxReserveAmountUsdc = config.payments?.maxReserveAmountUsdc ?? '1000000'
      console.log(chalk.dim(`  max per-request USDC: ${(Number(maxPerRequestUsdc) / 1_000_000).toFixed(6)}`))
      console.log(chalk.dim(`  max reserve USDC: ${(Number(maxReserveAmountUsdc) / 1_000_000).toFixed(6)}`))
      console.log(chalk.dim(`  min peer reputation: ${effectiveBuyerConfig.minPeerReputation}`))
      console.log(chalk.dim(
        `  auto routing: min trust=${effectiveBuyerConfig.routingPreferences.minTrustScore}, `
        + `max input=${effectiveBuyerConfig.routingPreferences.maxInputUsdPerMillion} USD/1M, `
        + `prefer free=${effectiveBuyerConfig.routingPreferences.preferFreePeers ? 'yes' : 'no'}`,
      ))
      console.log(chalk.dim(`  peer refresh interval: ${effectiveBuyerConfig.peerRefreshIntervalMs}ms`))
      console.log(chalk.dim(`  metadata fetch timeout: ${effectiveBuyerConfig.metadataFetchTimeoutMs}ms`))
      console.log(chalk.dim(`  request timeout: ${effectiveBuyerConfig.requestTimeoutMs}ms`))
      console.log(chalk.dim(`  max stream duration: ${effectiveBuyerConfig.maxStreamDurationMs}ms`))
      console.log(chalk.dim(`  max video downloads at once: ${effectiveBuyerConfig.maxVideoDownloads ?? DEFAULT_BUYER_MAX_VIDEO_DOWNLOADS}`))
      console.log(chalk.dim(`  max video download size: ${effectiveBuyerConfig.maxVideoDownloadBytes ?? DEFAULT_BUYER_MAX_VIDEO_DOWNLOAD_BYTES} bytes`))
      console.log(chalk.dim(`  metadata v2 service opt-out: ${effectiveBuyerConfig.disableMetadataV2Services ? 'enabled' : 'disabled'}`))
      if (logFilter.length > 0) {
        console.log(chalk.dim(`  debug log filter: ${logFilter}`))
      }
      console.log(chalk.dim(`  proxy port: ${effectiveBuyerConfig.proxyPort}`))
      if (pinnedPeerId) {
        console.log(chalk.yellow(`  pinned peer: ${pinnedPeerId} (router bypassed)`))
      } else {
        console.log(chalk.yellow('  pinned peer: none — model-only requests use the configured Price + Trust ranking'))
        console.log(chalk.dim('    Explicit session pin: antseed network browse → antseed buyer connection set --peer <peerId>'))
        console.log(chalk.dim('    Explicit request pin: x-antseed-pin-peer: <peerId> header'))
        console.log(chalk.dim('    Explicit model pin:   <peerId>@<model>'))
      }
      console.log('')

      const node = new AntseedNode({
        role: 'buyer',
        bootstrapNodes,
        allowPrivateIPs: true,
        ...networkNodeOptions(config.network),
        dataDir: globalOpts.dataDir,
        configPath: globalOpts.config,
        metadataFetchTimeoutMs: effectiveBuyerConfig.metadataFetchTimeoutMs,
        requestTimeoutMs: effectiveBuyerConfig.requestTimeoutMs,
        maxStreamDurationMs: effectiveBuyerConfig.maxStreamDurationMs,
        ...(effectiveBuyerConfig.maxVideoDownloadBytes !== undefined ? { maxVideoDownloadBytes: effectiveBuyerConfig.maxVideoDownloadBytes } : {}),
        payments: paymentsConfig,
        verification: effectiveBuyerConfig.verification,
        ...(config.buyer.freeTierDelegations ? { freeTierDelegations: config.buyer.freeTierDelegations } : {}),
      })

      node.setRouter(router)
      // `antseed buyer free-tier share` writes new delegations to the config
      // file; pick them up without a restart.
      const freeTierDelegationsReload = setInterval(() => {
        void loadConfig(globalOpts.config)
          .then((latest) => node.setFreeTierDelegations(latest.buyer.freeTierDelegations ?? []))
          .catch(() => {})
      }, 60_000)
      freeTierDelegationsReload.unref()

      try {
        await node.start()
        nodeSpinner.succeed(chalk.green('Connected to P2P network'))
      } catch (err) {
        nodeSpinner.fail(chalk.red(`Failed to connect: ${(err as Error).message}`))
        process.exit(1)
      }

      // The gateway's chain reads for workspace wallets (balances, their deposit
      // watchers) share one rate-aware provider and one cache; see
      // proxy/chain-rpc.ts. The default wallet keeps its own clients.
      const chainReader = paymentsConfig?.enabled
        ? new CachedBuyerChainReader({
            provider: sharedChainProvider(chainConfig),
            depositsAddress: chainConfig.depositsContractAddress,
            usdcAddress: chainConfig.usdcContractAddress,
          })
        : null
      const newDepositsClient = (): DepositsClient => new DepositsClient({
        rpcUrl: chainConfig.rpcUrl,
        ...(chainConfig.fallbackRpcUrls ? { fallbackRpcUrls: chainConfig.fallbackRpcUrls } : {}),
        contractAddress: chainConfig.depositsContractAddress,
        usdcAddress: chainConfig.usdcContractAddress,
        evmChainId: chainConfig.evmChainId,
      })

      if (paymentsConfig?.enabled) {
        try {
          const identity = node.identity!
          const address = identity.wallet.address
          const account = await newDepositsClient().getBuyerBalance(address)
          console.log(chalk.dim(`Wallet: ${address}`))
          const availUsdc = Number(account.available) / 1_000_000
          console.log(chalk.dim(`Deposits available: ${availUsdc.toFixed(6)} USDC`))
        } catch {
          console.log(chalk.dim('Payment balance unavailable (chain not reachable)'))
        }
      }

      const proxyPort = effectiveBuyerConfig.proxyPort
      const proxySpinner = ora(`Starting local proxy on port ${proxyPort}...`).start()
      let verifierPolicy: VerifierPolicy | undefined
      // `buyer.verifier` in the config, unless a verifier flag is given: the flags then decide alone.
      const verifierFlags = command.getOptionValueSource('verifier') === 'cli'
        || options.verifiers !== undefined || options.requireVerifier !== undefined
      let verifierInput: Parameters<typeof resolveVerifierPolicy>[0]
      if (verifierFlags) {
        verifierInput = { verifier: options.verifier, verifiers: options.verifiers, requireVerifier: options.requireVerifier }
      } else {
        const configuredVerifier = effectiveBuyerConfig.verifier ?? {}
        verifierInput = {
          verifier: configuredVerifier.enabled,
          ...(configuredVerifier.prefer?.length ? { verifiers: configuredVerifier.prefer.join(',') } : {}),
          requireVerifier: configuredVerifier.require,
        }
      }
      try {
        verifierPolicy = resolveVerifierPolicy(verifierInput)
      } catch (err) {
        console.error(chalk.red((err as Error).message))
        process.exit(1)
      }

      // Keep the request path import-only; the seller-specific default is known per peer.
      if (verifierPolicy) {
        const toPreload = verifierPolicy.prefer?.length ? verifierPolicy.prefer : [...curatedVerifierIds()]
        for (const id of toPreload) {
          try {
            await loadVerifierPlugin(id)
          } catch (err) {
            const msg = `Verifier "${id}" could not be prepared: ${(err as Error).message}`
            if (verifierPolicy.require) {
              proxySpinner.fail(chalk.red(msg))
              process.exit(1)
            }
            console.warn(chalk.yellow(`${msg} — optional verification for this SDK will be skipped.`))
          }
        }
      }

      // Extra buyer identities pay through this same node. Each gets its own
      // deposit watcher once watchers can run (see below).
      let createDepositWatcher: ((identity: Identity, shared?: boolean) => DepositWatcher) | null = null
      const identityWatchers: DepositWatcher[] = []
      // A request can load its identity as soon as the proxy listens, before
      // watchers can run; those identities get their watcher once they can.
      const unwatchedIdentities: Array<[string, Identity]> = []
      const watchIdentity = (name: string, identity: Identity): void => {
        if (!createDepositWatcher) {
          unwatchedIdentities.push([name, identity])
          return
        }
        // Every identity (workspace wallet) gets its own watcher so the gateway
        // can read and promote it via /_antseed/deposits/*?identity=<name>.
        const watcher = createDepositWatcher(identity, true)
        if (effectiveBuyerConfig.autoSweep !== false) watcher.startIdle()
        identityWatchers.push(watcher)
        proxy.setIdentityDepositWatcher(name, watcher)
      }
      const buyerIdentities = new BuyerIdentityLoader(node, globalOpts.dataDir, (name, identity) => {
        console.log(chalk.dim(`Buyer identity ${name} loaded (${identity.wallet.address})`))
        watchIdentity(name, identity)
      })

      // One graceful shutdown path for signals and for a gateway-requested
      // restart (`POST /_antseed/restart`, which then exits with code 75).
      // A hung stop (node.stop() waiting on the network) must still end the
      // process: the port is already closed, and a supervisor restarts only
      // a process that exits.
      let shutdownPromise: Promise<void> | null = null
      const runShutdown = (exitCodeOnTimeout = 1): Promise<void> => {
        if (!shutdownPromise) {
          setTimeout(() => {
            console.error(chalk.red(`Shutdown did not finish within ${SHUTDOWN_DEADLINE_MS / 1000} s; exiting.`))
            process.exit(exitCodeOnTimeout)
          }, SHUTDOWN_DEADLINE_MS).unref()
          shutdownPromise = shutdown()
        }
        return shutdownPromise
      }

      // Anonymous request telemetry (docs/telemetry.md), following `telemetry.enabled` in the config live.
      const buyerTelemetry = new BuyerTelemetry({
        configPath: globalOpts.config,
        getDistinctId: () => node.identity?.wallet.address ?? null,
      })
      const discoveryScope = computeBuyerDiscoveryScope(config.network)
      const proxy = new BuyerProxy({
        telemetry: buyerTelemetry,
        buyerIdentities,
        port: proxyPort,
        node,
        pinnedPeerId,
        dataDir: globalOpts.dataDir,
        configPath: globalOpts.config,
        discoveryScope,
        routingPreferences: effectiveBuyerConfig.routingPreferences,
        minPeerReputation: effectiveBuyerConfig.minPeerReputation,
        maxPricing: effectiveBuyerConfig.maxPricing.defaults,
        maxReserveAmountUsdc: config.payments?.maxReserveAmountUsdc ?? '1000000',
        settingOverrides: buyerSettingOverrides({ buyerOverrides: runtimeOverrides, verifierFlags }),
        backgroundRefreshIntervalMs: effectiveBuyerConfig.peerRefreshIntervalMs,
        ...(effectiveBuyerConfig.maxVideoDownloads !== undefined ? { maxVideoDownloads: effectiveBuyerConfig.maxVideoDownloads } : {}),
        ...(effectiveBuyerConfig.maxVideoDownloadBytes !== undefined ? { maxVideoDownloadBytes: effectiveBuyerConfig.maxVideoDownloadBytes } : {}),
        ...(verifierPolicy ? { verifier: verifierPolicy } : {}),
        ...(chainReader ? { balanceReader: chainReader } : {}),
        ...(isSupervisedProcess()
          ? {
              onRestartRequested: async () => {
                try {
                  await runShutdown(BUYER_RESTART_EXIT_CODE)
                } finally {
                  process.exit(BUYER_RESTART_EXIT_CODE)
                }
              },
            }
          : {}),
      })
      let ownsProxyListener = false
      let depositWatcher: DepositWatcher | null = null
      let depositWatchHub: DepositWatchHub | null = null
      // Set before the proxy listens: a restart can be requested from then on,
      // and stops whatever has started by the time it runs.
      const shutdown = async (): Promise<void> => {
        nodeSpinner.start('Shutting down...')
        depositWatcher?.stop()
        for (const watcher of identityWatchers) watcher.stop()
        depositWatchHub?.stop()
        if (ownsProxyListener) await proxy.stop()
        await buyerTelemetry.close()
        await node.stop()
        nodeSpinner.succeed('Disconnected. All channels finalized.')
      }

      try {
        await proxy.start()
        ownsProxyListener = true
        proxySpinner.succeed(chalk.green(`Proxy listening on http://localhost:${proxyPort}`))
        if (verifierPolicy) {
          const sel = verifierPolicy.prefer?.length ? verifierPolicy.prefer.join(', ') : 'seller default (trusted set)'
          console.log(chalk.dim(`  Verifier: ${sel} (${verifierPolicy.require ? 'required' : 'optional'})`))
        } else {
          console.log(chalk.dim('  Verifier: disabled'))
        }
      } catch (err) {
        if (isAddrInUseError(err)) {
          const probe = await probeExistingBuyerProxy(proxyPort, discoveryScope)
          if (probe.status === 'compatible') {
            proxySpinner.succeed(chalk.yellow(`Proxy port ${proxyPort} already in use; reusing existing local proxy.`))
            console.log(chalk.yellow('Proxy request logs will be emitted by the process that already owns this port.'))
          } else {
            proxySpinner.fail(chalk.red(formatPortReuseRefusal(proxyPort, probe, err as Error)))
            await node.stop()
            process.exit(1)
          }
        } else {
          proxySpinner.fail(chalk.red(`Failed to start proxy: ${(err as Error).message}`))
          await node.stop()
          process.exit(1)
        }
      }

      buyerTelemetry.started({
        paymentsEnabled: Boolean(paymentsConfig?.enabled),
        verifierEnabled: Boolean(verifierPolicy),
        ownsProxyPort: ownsProxyListener,
      })

      // Hot-wallet deposit watcher (auto-sweep): incoming USDC is swept into
      // the deposits balance gaslessly via the relayer network. Skipped when
      // another daemon owns the proxy port — it already runs a watcher, and a
      // second signer against the same wallet would race it.
      const depositRelayAddress = cryptoOverrides?.depositRelayAddress || chainConfig.depositRelayAddress
      let watcherAbsence: DepositWatcherAbsenceReason | null = null
      if (!ownsProxyListener) {
        watcherAbsence = 'external-daemon'
      } else if (!paymentsConfig?.enabled) {
        watcherAbsence = 'payments-disabled'
      } else if (!depositRelayAddress) {
        watcherAbsence = 'no-deposit-relay'
      }
      if (watcherAbsence !== null) {
        proxy.setDepositWatcher(null, watcherAbsence)
      }
      if (ownsProxyListener && chainReader && depositRelayAddress) {
        // One poll loop for the workspace wallets: each tick is a single
        // batched read of all due wallets' USDC balances, shared with the
        // balance cache. The default wallet polls on its own timer.
        const reader = chainReader
        depositWatchHub = new DepositWatchHub({
          // A wallet whose balance was read a moment ago (the console's
          // balance request) is not read again for the watcher.
          readBalances: (addresses) => reader.usdcBalancesForWatch(addresses, DEPOSIT_WATCH_ACTIVE_INTERVAL_MS / 2),
        })
        const hub = depositWatchHub
        const newRelayClient = (): DepositRelayClient => new DepositRelayClient({
          rpcUrl: chainConfig.rpcUrl,
          ...(chainConfig.fallbackRpcUrls ? { fallbackRpcUrls: chainConfig.fallbackRpcUrls } : {}),
          contractAddress: depositRelayAddress,
          evmChainId: chainConfig.evmChainId,
        })
        const sharedRelayClient = constantRelayReads(newRelayClient().withProvider(sharedChainProvider(chainConfig)))
        createDepositWatcher = (identity, shared = false) => new DepositWatcher({
          wallet: identity.wallet,
          address: identity.wallet.address,
          ...(shared
            ? { depositsClient: reader.reads, relayClient: sharedRelayClient, scheduler: hub }
            : { depositsClient: newDepositsClient(), relayClient: newRelayClient() }),
          // Without auto-sweep a workspace wallet is watched only while a
          // deposit flow is open (and its linger window), never at a resting
          // cadence. The default wallet keeps its earlier behavior.
          ...(shared && effectiveBuyerConfig.autoSweep === false ? { idleIntervalMs: null } : {}),
          onEvent: (event) => {
            if (event.phase !== 'credited') return
            buyerTelemetry.depositCredited(identity.wallet.address, event)
            proxy.invalidateBalances(identity.wallet.address)
            // Kept for the gateway's deposit confirmations; the hash can arrive in a second 'credited' event.
            if (event.txHash && event.amountBaseUnits) {
              proxy.recordDeposit(identity.wallet.address, { txHash: event.txHash, creditedBaseUnits: event.amountBaseUnits, at: event.at })
            }
          },
          usdcAddress: chainConfig.usdcContractAddress,
          sessionReserveBaseUnits: reserveBaseUnits(config.payments?.maxReserveAmountUsdc),
          evmChainId: chainConfig.evmChainId,
          depositRelayAddress,
          dispatch: (payload) => node.dispatchSweepRequest(payload),
          connectRelayers: async () => {
            const relayers = (await node.discoverPeers()).filter(peerRelaysSweeps)
            await Promise.allSettled(relayers.slice(0, 4).map((peer) => node.connectToPeer(peer)))
          },
          getReceipt: async (authNonce) => proxy.getSweepReceipt(authNonce),
        })
        depositWatcher = createDepositWatcher(node.identity!)
        proxy.setDepositWatcher(depositWatcher)
        if (effectiveBuyerConfig.autoSweep !== false) {
          depositWatcher.startIdle()
          console.log(chalk.dim('Auto-sweep: watching the hot wallet — incoming USDC deposits automatically (buyer.autoSweep=false disables).'))
        }
        for (const [name, identity] of unwatchedIdentities.splice(0)) watchIdentity(name, identity)
      }

      if (ownsProxyListener) {
        const { loaded, failed } = await buyerIdentities.loadAll().catch((err: unknown) => {
          console.warn(chalk.yellow(`Could not load buyer identities: ${(err as Error).message}`))
          return { loaded: [], failed: [] }
        })
        for (const entry of failed) {
          console.warn(chalk.yellow(`Buyer identity ${entry.name} not loaded: ${entry.error}`))
        }
        if (loaded.length > 0) {
          console.log(chalk.dim(`  Buyer identities: default + ${loaded.map((entry) => entry.name).join(', ')} (select with the x-antseed-buyer-identity header)`))
        }
      }

      const proxyUrl = `http://localhost:${proxyPort}`
      console.log('')
      console.log(chalk.bold(toolHints.length > 0 ? 'Configure your tools:' : 'Configure your CLI tools:'))
      for (const line of buyerToolHintLines(proxyUrl, toolHints)) console.log(line)
      console.log('')
      console.log(chalk.dim('Enable debug logs: export ANTSEED_DEBUG=1'))
      console.log(chalk.dim('Filter debug logs: antseed buyer start --log-filter ProxyMux'))
      console.log('')

      // A buyer the gateway runs leaves this to the gateway, which tells its console too.
      const updateWatch = process.env['ANTSEED_SUPERVISED'] === '1' || process.env['ANTSEED_UPDATER_REQUEST']
        ? null
        : watchForUpdates({ dataDir: globalOpts.dataDir, current: pkg.version, running: 'buyer', log: (line) => console.log(chalk.yellow(line)) })
      setupShutdownHandler(() => { updateWatch?.stop(); return runShutdown() })
    })
}
