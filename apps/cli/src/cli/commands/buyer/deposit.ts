import type { Command } from 'commander'
import chalk from 'chalk'
import ora, { type Ora } from 'ora'
import QRCode from 'qrcode'
import { getGlobalOptions, samePathsHint } from '../types.js'
import { loadConfig } from '../../../config/loader.js'
import type { AntseedConfig } from '../../../config/types.js'
import {
  loadCryptoContext,
  createDepositsClient,
  createDepositRelayClient,
  requireCryptoConfig,
  formatUsdc,
  parseUsdcToBaseUnits,
} from '../../payment-utils.js'
import { AntseedNode, peerRelaysSweeps, type DepositRelayClient } from '@antseed/node'
import { standaloneBuyerNodeOptions } from '../../../config/buyer-network.js'
import {
  DepositWatcher,
  UNSUPPORTED_WALLET_MESSAGE,
  reserveBaseUnits,
  supersedesSweepReceipt,
  type AttributedSweepReceipt,
  type DepositWatchEvent,
} from '../../../proxy/deposit-watcher.js'
import { daemonDepositsStatus, daemonSetWatchMode } from './daemon.js'

const DAEMON_STATUS_POLL_MS = 1_000
const BALANCE_CHECK_INTERVAL_MS = 5_000
const MAX_PEERS_TO_CONNECT = 4
const PAYMENTS_PORT = 3118

export interface DepositCommandOptions {
  amount?: string
  watch: boolean
  onchain?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** EIP-681 payment request: opens a prefilled USDC transfer in mobile wallets. */
function buildPaymentUri(usdcAddress: string, evmChainId: number, address: string, amountBaseUnits: bigint | null): string {
  const base = `ethereum:${usdcAddress}@${evmChainId}/transfer?address=${address}`
  return amountBaseUnits ? `${base}&uint256=${amountBaseUnits.toString()}` : base
}

// ─── Browser-wallet checkout (the retired portal's pay page) ───

interface WebCheckout {
  url: string
  /** True once the pay page reports the deposit transaction completed. */
  completed: () => boolean
}

interface DepositPaths {
  dataDir: string
  configPath: string
}

/** The pay page's server. It reads the config file the command was started with; settings from the environment are not passed. */
export async function createWebCheckoutServer({ dataDir, configPath }: DepositPaths, onPaymentCompleted: () => void) {
  const { createServer } = await import('@antseed/payments')
  const rawHex = process.env['ANTSEED_IDENTITY_HEX'] || undefined
  return createServer({
    port: PAYMENTS_PORT,
    dataDir,
    configPath,
    identityHex: rawHex ? rawHex.replace(/^0x/i, '') : undefined,
    onPaymentCompleted,
  })
}

/**
 * Serve the connected-wallet deposit page for the duration of the watch, for
 * users who prefer funding from a browser-extension wallet over sending to
 * the hot wallet. Returns null when the port is taken (e.g. the desktop app's
 * portal is running) — the QR/address flow works regardless.
 */
async function startWebCheckout(paths: DepositPaths, amountUsdc: string | null): Promise<WebCheckout | null> {
  try {
    let done = false
    const server = await createWebCheckoutServer(paths, () => { done = true })
    await server.listen({ port: PAYMENTS_PORT, host: '127.0.0.1' })
    const token = (server as unknown as { bearerToken?: string }).bearerToken ?? ''
    const params = new URLSearchParams()
    if (token) params.set('token', token)
    params.set('page', 'pay')
    params.set('action', 'deposit')
    const amount = Number(amountUsdc)
    if (Number.isFinite(amount) && amount > 0) params.set('amount', String(amount))
    return { url: `http://127.0.0.1:${PAYMENTS_PORT}?${params.toString()}`, completed: () => done }
  } catch {
    return null
  }
}

// ─── Watch rendering ───

/** Render a watcher event onto the spinner; returns true when the flow is done. */
export function renderEvent(spinner: Ora, event: DepositWatchEvent, ctx: Pick<WatchContext, 'unsupported' | 'initialTotal' | 'minFirstDeposit' | 'pathsHint'>): boolean {
  if (event.reason === 'unsupported-wallet') {
    // Printed for good: the spinner line is too short for what the user has to do.
    if (event.amountBaseUnits) {
      const amount = BigInt(event.amountBaseUnits)
      const minimum = ctx.initialTotal === 0n && ctx.minFirstDeposit !== null && amount < ctx.minFirstDeposit
        ? ` A first deposit is at least ${formatUsdc(ctx.minFirstDeposit)} USDC, so send more first.` : ''
      spinner.warn(chalk.yellow(`The wallet holds ${formatUsdc(amount)} USDC.${minimum} ${event.error} Or run \`antseed buyer deposit --onchain <usdc>\`.${ctx.pathsHint}`))
    } else if (!ctx.unsupported) {
      spinner.warn(chalk.yellow(event.error))
    }
    ctx.unsupported = true
    spinner.start('Waiting for USDC to arrive (Ctrl+C to stop watching)...')
    return false
  }
  switch (event.phase) {
    case 'received':
      spinner.text = `Received ${formatUsdc(BigInt(event.amountBaseUnits ?? '0'))} USDC in the hot wallet — sweeping into deposits...`
      return false
    case 'sweeping':
      spinner.text = `Sweeping ${formatUsdc(BigInt(event.amountBaseUnits ?? '0'))} USDC into your deposits balance...`
      return false
    case 'deferred':
      if (event.reason === 'below-minimum') {
        const have = BigInt(event.amountBaseUnits ?? '0')
        const need = BigInt(event.minRequiredBaseUnits ?? '0')
        const shortfall = need > have ? need - have : 0n
        spinner.text = `Waiting for more USDC: the wallet holds ${formatUsdc(have)} USDC but a deposit needs ${formatUsdc(need)} USDC (minimum plus relay fee). Send ${formatUsdc(shortfall)} USDC more.`
      } else if (!event.reason) {
        // The wallet no longer refuses sweeps.
        ctx.unsupported = false
        spinner.text = 'Waiting for USDC to arrive (Ctrl+C to stop watching)...'
      } else {
        spinner.text = 'Deposit deferred: your deposits balance is at its credit limit. Funds stay in the wallet and sweep when headroom frees up.'
      }
      return false
    case 'error':
      spinner.text = `${event.error ?? 'Sweep attempt failed'} (retrying automatically)`
      return false
    case 'credited':
      spinner.succeed(chalk.green(
        `Deposited ${formatUsdc(BigInt(event.amountBaseUnits ?? '0'))} USDC into your credits.`,
      ))
      if (event.txHash) console.log(chalk.dim(`Transaction: ${event.txHash}`))
      return true
  }
}

async function printFinalBalance(config: AntseedConfig, address: string): Promise<void> {
  try {
    const depositsClient = createDepositsClient(config)
    const balance = await depositsClient.getBuyerBalance(address)
    console.log(chalk.dim(`Deposits available: ${formatUsdc(balance.available)} USDC (total ${formatUsdc(balance.available + balance.reserved)} USDC)`))
  } catch {
    // best-effort display only
  }
}

/**
 * Shared completion signals for both watch paths: the browser-wallet pay
 * page reporting success, or the deposits balance rising without a sweep in
 * flight (a connected-wallet deposit credits the contract directly — the hot
 * wallet never moves, so watcher events alone would miss it).
 */
interface WatchContext {
  config: AntseedConfig
  /** The wallet refuses sweeps: the user adds arriving USDC themselves. */
  unsupported: boolean
  address: string
  web: WebCheckout | null
  depositsTotal: () => Promise<bigint | null>
  initialTotal: bigint | null
  /** The contract's minimum for a buyer without credits. */
  minFirstDeposit: bigint | null
  pathsHint: string
}

async function makeWatchContext(config: AntseedConfig, paths: DepositPaths, address: string, amountUsdc: string | null, unsupported: boolean, pathsHint: string): Promise<WatchContext> {
  const depositsClient = createDepositsClient(config)
  const depositsTotal = async (): Promise<bigint | null> => {
    try {
      const balance = await depositsClient.getBuyerBalance(address)
      return balance.available + balance.reserved
    } catch {
      return null
    }
  }
  const web = await startWebCheckout(paths, amountUsdc)
  const [initialTotal, minFirstDeposit] = await Promise.all([depositsTotal(), depositsClient.getMinBuyerDeposit().catch(() => null)])
  return { config, unsupported, address, web, depositsTotal, initialTotal, minFirstDeposit, pathsHint }
}

function printWebCheckoutHint(web: WebCheckout | null): void {
  if (!web) return
  console.log(`  Prefer a browser wallet? Open: ${chalk.bold(web.url)}`)
  console.log(chalk.dim('  (connect MetaMask / Coinbase Wallet / Rabby there — funds go straight into your deposits)'))
  console.log('')
}

/** Non-sweep completion check shared by both watch loops. Returns a success message or null. */
async function checkExternalCompletion(ctx: WatchContext, sweeping: boolean): Promise<string | null> {
  if (ctx.web?.completed()) return 'Deposit completed from the browser wallet.'
  if (ctx.initialTotal === null || sweeping) return null
  const total = await ctx.depositsTotal()
  if (total !== null && total > ctx.initialTotal) {
    return `Deposits balance increased by ${formatUsdc(total - ctx.initialTotal)} USDC.`
  }
  return null
}

/** Watch through the running buyer daemon's watcher (the normal path). */
async function watchViaDaemon(ctx: WatchContext, port: number): Promise<void> {
  // Read first: the watcher can report on this wallet as soon as it is active.
  let lastSeq = (await daemonDepositsStatus(port))?.status?.lastEvent?.seq ?? 0
  await daemonSetWatchMode(port, 'active')
  // discardStdin would put the TTY in raw mode for the whole (long-lived)
  // watch, which stops the terminal from ever delivering SIGINT on Ctrl+C.
  const spinner = ora({
    text: `Waiting for USDC to arrive (Ctrl+C to stop watching${ctx.unsupported ? '' : ' — funds sweep automatically either way'})...`,
    discardStdin: false,
  }).start()

  let demoted = false
  const demote = (): Promise<unknown> => {
    if (demoted) return Promise.resolve()
    demoted = true
    // Not a hard stop: the daemon keeps a slow background watch, so a
    // transfer that lands after Ctrl+C is still swept automatically.
    return daemonSetWatchMode(port, 'background').catch(() => {})
  }
  process.on('SIGINT', () => {
    spinner.info(`Stopped watching.${ctx.unsupported ? '' : ' The connection keeps sweeping incoming USDC in the background.'}`)
    // Let the demote request land, but never hang the exit on it.
    setTimeout(() => process.exit(0), 2_000)
    void demote().finally(() => process.exit(0))
  })

  const finish = async (message?: string): Promise<never> => {
    if (message) spinner.succeed(chalk.green(message))
    await demote()
    await printFinalBalance(ctx.config, ctx.address)
    process.exit(0)
  }

  let lastBalanceCheckAt = 0

  for (;;) {
    await sleep(DAEMON_STATUS_POLL_MS)
    const current = await daemonDepositsStatus(port)
    if (!current) {
      spinner.text = 'Lost contact with the buyer connection — waiting for it to come back...'
      continue
    }
    const event = current.status?.lastEvent
    if (event && event.seq > lastSeq) {
      lastSeq = event.seq
      if (renderEvent(spinner, event, ctx)) await finish()
    }
    const sweeping = current.status?.sweepInFlight === true || event?.phase === 'sweeping'
    if (Date.now() - lastBalanceCheckAt > BALANCE_CHECK_INTERVAL_MS) {
      lastBalanceCheckAt = Date.now()
      const message = await checkExternalCompletion(ctx, sweeping)
      if (message) await finish(message)
    }
  }
}

/** No daemon: watch locally and sweep through an ephemeral node. */
async function watchStandalone(
  ctx: WatchContext,
  dataDir: string,
  crypto: ReturnType<typeof requireCryptoConfig> & { depositRelayAddress: string },
  relayClient: DepositRelayClient,
): Promise<void> {
  // discardStdin: see watchViaDaemon — raw-mode stdin would swallow Ctrl+C.
  const spinner = ora({ text: 'Waiting for USDC to arrive (Ctrl+C to stop watching)...', discardStdin: false }).start()
  const { config, address } = ctx

  let node: AntseedNode | null = null
  let latestReceipt: AttributedSweepReceipt | null = null
  const ensureNode = async (): Promise<AntseedNode> => {
    if (node) return node
    node = new AntseedNode(standaloneBuyerNodeOptions(config.network, dataDir))
    await node.start()
    node.on('sweep:receipt', (event: AttributedSweepReceipt) => {
      if (supersedesSweepReceipt(latestReceipt, event)) latestReceipt = event
    })
    const relayers = (await node.discoverPeers()).filter(peerRelaysSweeps)
    await Promise.allSettled(relayers.slice(0, MAX_PEERS_TO_CONNECT).map((peer) => node!.connectToPeer(peer)))
    return node
  }

  let credited = false
  const watcher = new DepositWatcher({
    wallet: (await loadCryptoContext(dataDir)).wallet,
    address,
    depositsClient: createDepositsClient(config),
    relayClient,
    usdcAddress: crypto.usdcContractAddress,
    sessionReserveBaseUnits: reserveBaseUnits(config.payments?.maxReserveAmountUsdc),
    evmChainId: crypto.evmChainId,
    depositRelayAddress: crypto.depositRelayAddress,
    dispatch: async (payload) => (await ensureNode()).dispatchSweepRequest(payload),
    connectRelayers: async () => {
      const n = await ensureNode()
      const relayers = (await n.discoverPeers()).filter(peerRelaysSweeps)
      await Promise.allSettled(relayers.slice(0, MAX_PEERS_TO_CONNECT).map((peer) => n.connectToPeer(peer)))
    },
    getReceipt: async (authNonce) =>
      latestReceipt && latestReceipt.payload.authNonce === authNonce ? latestReceipt.payload : null,
    onEvent: (event) => {
      if (renderEvent(spinner, event, ctx)) credited = true
    },
    idleIntervalMs: null,
  })

  process.on('SIGINT', () => {
    watcher.stop()
    spinner.info(`Stopped watching. Funds already sent stay safe in the hot wallet — run \`antseed buyer ${ctx.unsupported ? 'deposit --onchain <usdc>' : 'sweep'}\` to deposit them.${ctx.pathsHint}`)
    // Let the ephemeral node close cleanly, but never hang the exit on it.
    setTimeout(() => process.exit(0), 2_000)
    void (node ? node.stop().catch(() => {}) : Promise.resolve()).then(() => process.exit(0))
  })

  watcher.promote()
  let lastBalanceCheckAt = 0
  let externalMessage: string | null = null
  while (!credited && !externalMessage) {
    await sleep(DAEMON_STATUS_POLL_MS)
    if (Date.now() - lastBalanceCheckAt > BALANCE_CHECK_INTERVAL_MS) {
      lastBalanceCheckAt = Date.now()
      externalMessage = await checkExternalCompletion(ctx, watcher.status().sweepInFlight)
    }
  }
  watcher.stop()
  if (externalMessage) spinner.succeed(chalk.green(externalMessage))
  await printFinalBalance(config, address)
  if (node) await (node as AntseedNode).stop().catch(() => {})
  process.exit(0)
}

// ─── Legacy direct on-chain deposit (hot wallet pays gas) ───

async function depositOnchain(config: AntseedConfig, dataDir: string, amount: string): Promise<void> {
  let amountBaseUnits: bigint
  try {
    amountBaseUnits = parseUsdcToBaseUnits(amount)
  } catch {
    console.error(chalk.red('Error: Amount must be a positive number.'))
    process.exit(1)
  }

  const { wallet, address } = await loadCryptoContext(dataDir)
  const depositsClient = createDepositsClient(config)

  console.log(chalk.dim(`Wallet: ${address}`))
  console.log(chalk.dim(`Amount: ${formatUsdc(amountBaseUnits)} USDC (${amountBaseUnits} base units)`))

  const spinner = ora('Depositing USDC into deposits contract...').start()
  try {
    const txHash = await depositsClient.deposit(wallet, address, amountBaseUnits)
    spinner.succeed(chalk.green(`Deposited ${formatUsdc(amountBaseUnits)} USDC into deposits contract`))
    console.log(chalk.dim(`Transaction: ${txHash}`))
  } catch (err) {
    spinner.fail(chalk.red(`Deposit failed: ${(err as Error).message}`))
    process.exit(1)
  }
}

// ─── Command ───

export async function runDepositAction(cmd: Command, options: DepositCommandOptions): Promise<void> {
  const globalOpts = getGlobalOptions(cmd)
  const config = await loadConfig(globalOpts.config)
  const paths = { dataDir: globalOpts.dataDir, configPath: globalOpts.config }
  const pathsHint = samePathsHint(cmd)

  try {
    if (options.onchain) {
      await depositOnchain(config, globalOpts.dataDir, options.onchain)
      return
    }

    const crypto = requireCryptoConfig(config)
    const { wallet, address } = await loadCryptoContext(globalOpts.dataDir)
    // One client for the whole command: it remembers a refusal when a later check fails.
    const relayClient = crypto.depositRelayAddress ? createDepositRelayClient(config) : null
    const unsupported = await relayClient?.refusesPlainSignature(wallet, crypto.usdcContractAddress) ?? false
    const amountBaseUnits = options.amount ? parseUsdcToBaseUnits(options.amount) : null
    const uri = buildPaymentUri(crypto.usdcContractAddress, crypto.evmChainId, address, amountBaseUnits)

    console.log('')
    console.log(chalk.bold('Deposit USDC on Base'))
    console.log(chalk.dim('Scan with a mobile wallet, or send USDC to the address below.'))
    console.log('')
    console.log(await QRCode.toString(uri, { type: 'terminal', small: true }))
    console.log(`  Address: ${chalk.bold(address)}`)
    if (amountBaseUnits) console.log(`  Amount:  ${formatUsdc(amountBaseUnits)} USDC`)
    console.log(chalk.yellow('  Only send USDC on the Base network to this address.'))
    console.log(unsupported
      ? chalk.yellow(`  ${UNSUPPORTED_WALLET_MESSAGE} USDC arrives in the wallet first. You then add it from there with \`antseed buyer deposit --onchain <usdc>\` or on the payment page, with a little ETH on Base for gas.${pathsHint}`)
      : chalk.dim('  Incoming USDC is swept into your deposits balance by the relayer network (fixed ~$0.05 fee, no ETH needed).'))
    console.log('')

    if (!crypto.depositRelayAddress || !relayClient) {
      console.log(chalk.yellow('Automatic deposit is not available on this chain (no deposit relay).'))
      console.log(chalk.dim('After funding, run `antseed buyer deposit --onchain <amount>` (requires ETH for gas).'))
      return
    }

    if (!options.watch) {
      if (unsupported) return
      console.log(chalk.dim('Not watching (--no-watch). A running buyer connection sweeps incoming USDC automatically;'))
      console.log(chalk.dim('without one, run `antseed buyer sweep` once the funds arrive.'))
      return
    }

    const ctx = await makeWatchContext(config, paths, address, options.amount ?? null, unsupported, pathsHint)
    printWebCheckoutHint(ctx.web)

    const proxyPort = config.buyer.proxyPort
    const daemon = await daemonDepositsStatus(proxyPort)
    if (daemon?.watcher) {
      await watchViaDaemon(ctx, proxyPort)
    } else if (daemon) {
      // A daemon is running but has no watcher (payments disabled, or it
      // predates deposit watching). An ephemeral node here would collide
      // with the daemon's peerId, so hand off to the manual command.
      console.log(chalk.yellow('The running buyer connection cannot watch deposits (payments disabled or older version).'))
      console.log(chalk.dim(`Once the funds arrive, run \`antseed buyer ${unsupported ? 'deposit --onchain <usdc>' : 'sweep'}\` to deposit them.${pathsHint}`))
    } else {
      await watchStandalone(ctx, globalOpts.dataDir, { ...crypto, depositRelayAddress: crypto.depositRelayAddress }, relayClient)
    }
  } catch (err) {
    console.error(chalk.red(`Deposit failed: ${(err as Error).message}`))
    process.exit(1)
  }
}

function addDepositOptions(cmd: Command): Command {
  return cmd
    .option('--amount <usdc>', 'Amount to prefill in the QR payment request and browser checkout')
    .option('--no-watch', 'Print the address and QR code without waiting for funds')
    .option('--onchain <usdc>', 'Legacy direct deposit: send <usdc> from the hot wallet on-chain (requires ETH for gas)')
}

export function registerBuyerDepositCommand(buyerCmd: Command): void {
  addDepositOptions(
    buyerCmd
      .command('deposit')
      .description('Show your USDC funding address and QR code — incoming funds deposit into your credits automatically (gasless)'),
  ).action(async (options: DepositCommandOptions) => {
    await runDepositAction(buyerCmd, options)
  })
}

/** Hidden top-level alias: `antseed deposit` → `antseed buyer deposit`. */
export function registerDepositAlias(program: Command): void {
  addDepositOptions(program.command('deposit', { hidden: true }))
    .action(async (options: DepositCommandOptions) => {
      await runDepositAction(program, options)
    })
}
