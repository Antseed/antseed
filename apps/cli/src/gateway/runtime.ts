import { resolveChainConfig } from '@antseed/node'
import { Contract } from 'ethers'
import { resolveBaseRpcUrlOverride } from '../cli/payment-utils.js'
import { BuyerChainReads } from '../proxy/buyer-chain-reader.js'
import { sharedChainProvider } from '../proxy/chain-rpc.js'
import { loadConfig } from '../config/loader.js'
import { DEFAULT_MAX_PER_REQUEST_USDC, GatewayAccounting } from './accounting.js'
import { loadOrCreateControlSecret, recordGatewayBuyerPort } from './buyer-control.js'
import { createKeyWalletReader } from './key-wallet.js'
import { fetchComparableRetailPrices } from '../retail-prices.js'
import { BuyerPolicyProbe } from './buyer-policy-probe.js'
import { parseBaseUnits, parseUsdToUsdc } from './money.js'
import { GatewayServer, type GatewayServerOptions, type GatewayTopupOptions } from './server.js'
import { SpendFeedPoller } from './spend-feed.js'
import { GatewayStore, gatewayDir } from './store.js'
import { StreamResumeStore } from './stream-resume.js'
import { join } from 'node:path'
import { X402Facilitator, erc1271SignatureCheck, type X402Asset } from './x402.js'
import { facilitatorSettler, NetworkTopupSettlement, type TopupSettler } from './topup-settlement.js'
import { usdcTopupChain } from './topup-chain.js'
import { GatewayTelemetry } from '../telemetry/gateway.js'
import { createAlertTransport } from './alerts/channels.js'
import { GatewayAlerts } from './alerts/engine.js'
import { readConsoleLocation } from './console-location.js'
import type { ConsoleAlerts } from './console-api/deps.js'
import { cdpAuthorization, type CdpCredentials } from './cdp-auth.js'
import { errorMessage } from './errors.js'

// AntseedDeposits takes at least 1 USDC on a first deposit, after the sweep fee.
const DEFAULT_TOPUP_MIN_USD = '2'
const DEFAULT_TOPUP_MAX_USD = '500'
/** How often pending network top-ups are read from the chain (see NetworkTopupSettlement.resolvePending). */
const TOPUP_RESOLVE_INTERVAL_MS = 30_000

export interface GatewayTopupConfig {
  /**
   * x402 facilitator base URL (serves POST /verify and /settle). Without one,
   * top-ups settle through the Antseed network (see topup-settlement.ts).
   */
  facilitatorUrl?: string
  /** Fixed Authorization header value, for facilitators that use a static token. */
  facilitatorAuthorization?: string
  /** Coinbase CDP API key; each facilitator call is signed with it. */
  cdp?: CdpCredentials
  minUsd?: string
  maxUsd?: string
}

export interface GatewayRuntimeOptions {
  dataDir: string
  configPath: string
  listenPort: number
  listenHost?: string
  /** Port of the buyer every key is served through; defaults to the config's buyer.proxyPort. */
  buyerPort?: number
  /**
   * Legacy single key from ANTSEED_TUNNEL_API_KEY, kept as an unlimited
   * default key. `null` means the tunnel started without it, which retires
   * the stored key; omit it to leave that key as it is.
   */
  environmentApiKey?: string | null
  /** Accept x402 top-ups into keys' buyer wallets. */
  topup?: GatewayTopupConfig
  onLog?: (message: string) => void
  /**
   * Builds the console handler (`/console`) once the store exists. With a
   * console the gateway also starts without any keys, so the owner can
   * claim it and create the first one there.
   */
  createConsole?: (context: GatewayConsoleContext) => GatewayConsoleHandle | null
}

/** What `createConsole` returns: the request handler plus start-up hooks. */
export interface GatewayConsoleHandle extends NonNullable<GatewayServerOptions['console']> {
  /** Called once the gateway listens, with the bound port. */
  listening?(port: number): void
  /** A fresh single-use owner setup link while the console is unclaimed; null once it has an owner. */
  setupLink?(): string | null
}

export interface GatewayConsoleContext {
  store: GatewayStore
  buyerPort: number
  controlSecret: string
  spendFeedState: () => string
  x402Enabled: boolean
  /** The address the gateway listens on (`--host`, else loopback), for judging who can reach it. */
  listenHost: string
  /** The running gateway's alerts, for the console's test sends. */
  alerts?: ConsoleAlerts
}

export interface GatewayRuntime {
  port: number
  store: GatewayStore
  /** The console, when `createConsole` was given. */
  console: GatewayConsoleHandle | null
  stop: () => Promise<void>
}

function paymentChain(config: Awaited<ReturnType<typeof loadConfig>>): ReturnType<typeof resolveChainConfig> {
  const crypto = config.payments?.crypto
  return resolveChainConfig({
    chainId: crypto?.chainId,
    rpcUrl: resolveBaseRpcUrlOverride() ?? crypto?.rpcUrl,
    depositsContractAddress: crypto?.depositsContractAddress,
    usdcContractAddress: crypto?.usdcContractAddress,
  })
}

/** The x402 network id of the payment chain: the one payments are asked for and pending ones are settled on. */
function x402Network(chain: ReturnType<typeof resolveChainConfig>): string {
  return `eip155:${chain.evmChainId}`
}

/**
 * The USDC the buyer's chain uses, with the EIP-712 domain its
 * `transferWithAuthorization` signatures are checked against.
 */
function usdcAsset(chain: ReturnType<typeof resolveChainConfig>): () => Promise<X402Asset> {
  let asset: Promise<X402Asset> | null = null
  return () => {
    // Read once per process through the shared provider (which fails over between endpoints).
    asset ??= (async () => {
      const token = new Contract(chain.usdcContractAddress, [
        'function name() view returns (string)',
        'function version() view returns (string)',
      ], sharedChainProvider(chain))
      const [name, version] = await Promise.all([token.getFunction('name')(), token.getFunction('version')()]) as [string, string]
      return { network: x402Network(chain), chainId: chain.evmChainId, address: chain.usdcContractAddress, name, version }
    })().catch((error: unknown) => {
      asset = null
      throw error
    })
    return asset
  }
}

function facilitatorAuth(config: GatewayTopupConfig): { authorize?: (endpointUrl: string) => string } {
  const { cdp, facilitatorAuthorization } = config
  if (cdp) return { authorize: (endpointUrl) => cdpAuthorization(cdp, endpointUrl) }
  if (facilitatorAuthorization) return { authorize: () => facilitatorAuthorization }
  return {}
}

export async function liveBuyerIdentityAddress(buyerPort: number, name: string): Promise<string | null> {
  const response = await fetch(`http://127.0.0.1:${buyerPort}/_antseed/buyer-identities`, {
    signal: AbortSignal.timeout(3_000),
  })
  if (!response.ok) return null
  const body = await response.json() as { identities?: Array<{ name: string; address: string }> }
  return body.identities?.find((identity) => identity.name === name)?.address ?? null
}

/** Gateway server + spend feed, shared by `antseed gateway start` and `antseed tunnel start`. */
export async function startGatewayRuntime(options: GatewayRuntimeOptions): Promise<GatewayRuntime> {
  // Requests in the log that started before this are a previous process's (see `finishAbandonedRequests`).
  const startedAt = Date.now()
  const config = await loadConfig(options.configPath)
  const buyerPort = options.buyerPort ?? config.buyer.proxyPort
  const store = new GatewayStore(options.dataDir)

  try {
    if (options.environmentApiKey) {
      if (options.environmentApiKey.length < 16) throw new Error('ANTSEED_TUNNEL_API_KEY must be at least 16 characters.')
      store.syncEnvironmentKey(options.environmentApiKey)
    } else if (options.environmentApiKey === null && store.retireEnvironmentKey()) {
      options.onLog?.('ANTSEED_TUNNEL_API_KEY is unset; revoked the key it created')
    }
    if (store.countActiveKeys() === 0 && !options.createConsole) {
      throw new Error('No active API keys. Create one with `antseed gateway key create --label <name>`.')
    }
  } catch (error) {
    store.close()
    throw error
  }

  const controlSecret = loadOrCreateControlSecret(options.dataDir)
  // Confirm the buyer applies routing policies before trusting it with them;
  // an older buyer would ignore the header and route unrestricted.
  const policyProbe = new BuyerPolicyProbe({ buyerPort, secret: controlSecret, onLog: options.onLog })
  const identityAddress = (name: string): Promise<string | null> => liveBuyerIdentityAddress(buyerPort, name)
  const keyWallet = createKeyWalletReader({ buyerPort, secret: controlSecret, configPath: options.configPath, fetchRetailPrices: fetchComparableRetailPrices })

  const accounting = new GatewayAccounting(store, {
    holdUsdc: parseBaseUnits(config.payments?.maxPerRequestUsdc ?? DEFAULT_MAX_PER_REQUEST_USDC),
    // The buyer's limit for one video, read from the same config the buyer runs with.
    ...(config.payments?.maxVideoRequestUsdc ? { maxVideoRequestUsdc: parseBaseUnits(config.payments.maxVideoRequestUsdc) } : {}),
    ...(options.onLog ? { onLog: options.onLog } : {}),
  })
  const spendFeed = new SpendFeedPoller({
    buyerPort,
    controlSecret,
    onPage: (page) => {
      const recorded = accounting.ingest(page.bootId, page.events)
      if (recorded > 0) options.onLog?.(`recorded ${recorded} spend event(s)`)
    },
    onLog: options.onLog,
  })
  const chain = paymentChain(config)
  const log = (message: string): void => options.onLog?.(message)
  // Built whatever settles new top-ups: payments already handed to the network are still settled
  // from the chain after the gateway restarts with a facilitator, or with top-ups off.
  const networkSettlement = new NetworkTopupSettlement({
    store,
    network: x402Network(chain),
    chain: usdcTopupChain(sharedChainProvider(chain), chain.usdcContractAddress),
    buyerPort,
    secret: controlSecret,
    log,
  })
  let settle: TopupSettler | null = null
  if (options.topup?.facilitatorUrl) {
    settle = facilitatorSettler(
      new X402Facilitator({ url: options.topup.facilitatorUrl, ...facilitatorAuth(options.topup) }),
      store,
      log,
      (payment, requirements) => networkSettlement.recall(payment, requirements),
    )
  } else if (options.topup) {
    settle = networkSettlement
  }
  const topup: GatewayTopupOptions | null = options.topup && settle
    ? {
      asset: usdcAsset(chain),
      checkContractSignature: erc1271SignatureCheck(sharedChainProvider(chain)),
      settle,
      minUsdc: parseUsdToUsdc(options.topup.minUsd ?? DEFAULT_TOPUP_MIN_USD),
      maxUsdc: parseUsdToUsdc(options.topup.maxUsd ?? DEFAULT_TOPUP_MAX_USD),
    }
    : null
  const listenHost = options.listenHost ?? '127.0.0.1'
  // Setup-funnel telemetry (docs/telemetry.md): one step per audit entry that marks one.
  const telemetry = new GatewayTelemetry({
    configPath: options.configPath,
    dataDir: options.dataDir,
    ...(options.onLog ? { onLog: options.onLog } : {}),
  })
  store.setAuditObserver((record) => telemetry.observeAudit(record))
  // Workspace alerts (low credits, spend limits, spend tracking) to the destinations their admins set up.
  const alertTransport = createAlertTransport()
  const alerts = new GatewayAlerts({
    store,
    transport: alertTransport,
    balance: (name) => keyWallet.balance(name),
    chainBalance: async (address) => {
      // The config as it is now: saving another endpoint restarts the buyer, not the gateway.
      const current = paymentChain(await loadConfig(options.configPath))
      const reads = new BuyerChainReads({ provider: sharedChainProvider(current), depositsAddress: current.depositsContractAddress, usdcAddress: current.usdcContractAddress })
      const [credits, wallet] = await Promise.all([reads.getBuyerBalance(address), reads.getUSDCBalance(address)])
      return { availableUsdc: Number(credits.available), walletUsdc: Number(wallet) }
    },
    walletAddress: identityAddress,
    spendFeedState: () => spendFeed.state,
    anyBudgets: () => {
      // Each member and workspace is read once per check, not once per key.
      const members = new Map(store.listMembers().map((member) => [member.id, member]))
      const workspaces = new Map(store.listWorkspaces().map((workspace) => [workspace.id, workspace]))
      return store.listKeys().some((key) => key.status === 'active' && accounting.hasBudgets(key, {
        member: key.ownerMemberId ? members.get(key.ownerMemberId) ?? null : null,
        workspace: workspaces.get(key.workspaceId) ?? null,
      }))
    },
    consoleUrl: () => readConsoleLocation(store)?.publicUrl ?? null,
    emptyRecoveryUsdc: parseBaseUnits(config.payments?.maxPerRequestUsdc ?? DEFAULT_MAX_PER_REQUEST_USDC),
    ...(options.onLog ? { log: options.onLog } : {}),
  })
  const consoleHandler = options.createConsole?.({
    store,
    buyerPort,
    controlSecret,
    spendFeedState: () => spendFeed.state,
    x402Enabled: Boolean(topup),
    listenHost,
    alerts: { sendTest: (destination) => alerts.sendTest(destination), emailConfigured: () => alertTransport.emailConfigured() },
  }) ?? null
  // Streams whose client dropped, kept for the client's retry; copies too large for memory go here.
  const streamResume = new StreamResumeStore({ dir: join(gatewayDir(options.dataDir), 'stream-resume'), onLog: options.onLog })
  streamResume.prepare()
  const server = new GatewayServer({
    streamResume,
    console: consoleHandler,
    controlSecret,
    buyerPolicyUnsupported: () => policyProbe.policyUnsupported(),
    topup,
    store,
    accounting,
    buyerPort,
    identityAddress,
    identityBalance: (name, balanceOptions) => keyWallet.balance(name, balanceOptions),
    walletRewards: (address) => keyWallet.rewards(address),
    retailPrices: () => keyWallet.retailPrices(),
    spendFeedState: () => spendFeed.state,
    refreshSpendFeed: () => spendFeed.pollOnce(),
    buyerHasCapability: (name) => spendFeed.hasCapability(name),
    listenPort: options.listenPort,
    listenHost,
    onLog: options.onLog,
    alerts,
  })

  let port: number
  try {
    port = await server.start()
  } catch (error) {
    policyProbe.stop()
    accounting.dispose()
    store.setAuditObserver(null)
    store.close()
    await telemetry.stop()
    throw error
  }
  // Only once this gateway holds its port: requests a stopped gateway left unfinished can no longer finish.
  try {
    const abandoned = store.finishAbandonedRequests(startedAt)
    if (abandoned > 0) options.onLog?.(`gateway marked ${abandoned} request(s) a previous run left unfinished as ended (499)`)
  } catch (error) {
    options.onLog?.(`gateway could not finish requests a previous run left: ${error instanceof Error ? error.message : String(error)}`)
  }
  const clearBuyerPortRecord = recordGatewayBuyerPort(options.dataDir, buyerPort)
  spendFeed.start()
  alerts.start()
  // Network top-ups nobody asks about again are still settled, and booked, once the chain decides them.
  const resolveTopups = (): void => {
    void networkSettlement.resolvePending().catch((error: unknown) => log(`gateway top-up resolver: ${errorMessage(error)}`))
  }
  const topupResolver = setInterval(resolveTopups, TOPUP_RESOLVE_INTERVAL_MS)
  topupResolver.unref?.()
  resolveTopups()
  await policyProbe.start()
  consoleHandler?.listening?.(port)
  void telemetry.start()

  return {
    port,
    store,
    console: consoleHandler,
    stop: async () => {
      clearInterval(topupResolver)
      policyProbe.stop()
      clearBuyerPortRecord()
      await server.stop()
      await alerts.stop()
      await spendFeed.stop()
      accounting.dispose()
      store.setAuditObserver(null)
      store.close()
      await telemetry.stop()
    },
  }
}
