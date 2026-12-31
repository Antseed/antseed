import type { Command } from 'commander'
import chalk from 'chalk'
import pkg from '../../../../package.json' with { type: 'json' }
import { loadConfig } from '../../../config/loader.js'
import { gatewayConsole, normalizePublicUrl } from '../../../gateway/console.js'
import { detectExposure, detectHostFacts, unencryptedWalletWarning } from '../../../gateway/exposure.js'
import { startGatewayRuntime, type GatewayRuntime } from '../../../gateway/runtime.js'
import { createGatewayUpdates } from '../../../gateway/updates.js'
import { buysAnswers, type X402RequestsConfig } from '../../../gateway/x402-requests.js'
import { requestShutdown, setupShutdownHandler } from '../../shutdown.js'
import { stopWhenParentExits, stopWhenStdinCloses } from '../../../gateway/stop-on-stdin-close.js'
import { walletPassphraseForStart } from '../../wallet-passphrase.js'
import { getGlobalOptions } from '../types.js'
import { parsePositiveInteger } from '../parse-positive-integer.js'
import { registerGatewayActivityCommands } from './activity.js'
import { registerGatewayAdminTokenCommands } from './admin-token.js'
import { registerGatewayConsoleLinkCommand } from './console-link.js'
import { registerGatewayKeyCommands } from './key.js'
import { registerGatewayMemberCommands } from './member.js'
import { registerGatewayMigrateCommands } from './migrate.js'
import { registerGatewayPeerListCommands } from './peer-list.js'
import { registerGatewayPresetCommands } from './preset.js'
import { registerGatewayRoutingCommands } from './routing.js'
import { registerGatewayServiceCommands } from './service.js'
import { registerGatewayPeersCommand, registerGatewaySettingsCommands } from './settings.js'
import { DEFAULT_GATEWAY_PORT, startGatewayBuyer, topupConfig, x402RequestsConfig } from './shared.js'
import { registerGatewayWorkspaceCommands } from './workspace.js'

/**
 * Console URL; shared by `gateway start` and `tunnel start`. The owner setup
 * link is never printed here, since service output ends up in the journal
 * where anyone with log access could claim the console with it; only
 * `antseed gateway console-link` prints one, on demand.
 */
export function printConsoleInfo(runtime: GatewayRuntime, consoleUrl: string, log: (line: string) => void = console.log): void {
  if (!runtime.console) return
  log(`${chalk.bold('Console:')} ${consoleUrl}`)
  if (!runtime.store.isSetupComplete()) {
    log(chalk.dim('The console has no owner yet. Get a one-time setup link with `antseed gateway console-link`.'))
  }
}

/** What is sold without an API key; shared by `gateway start` and `tunnel start`. */
export function printX402Requests({ store }: GatewayRuntime, { keyId, prices, facilitator }: X402RequestsConfig): void {
  console.log(buysAnswers(store, keyId)
    ? chalk.dim(`x402 requests: ${Object.keys(prices).join(', ') || 'nothing'} sold without an API key, settled by ${facilitator}`)
    : chalk.yellow(`x402 requests are refused: "${keyId}" is not the ID of an active key with a spend limit`))
}

export function registerGatewayCommands(program: Command): void {
  const gateway = program
    .command('gateway')
    .description('Serve the buyer API to multiple users with per-key spend limits and usage, and a management console')

  gateway.command('start')
    .description('Run the API-key gateway and its console locally (use `antseed tunnel start` to publish it)')
    .option('--port <number>', 'gateway listen port', parsePositiveInteger, DEFAULT_GATEWAY_PORT)
    .option('--host <host>', 'listen address; use 0.0.0.0 to serve your LAN', '127.0.0.1')
    .option('--buyer-port <number>', 'port of the buyer (default: buyer.proxyPort from config)', parsePositiveInteger)
    .option('--no-buyer', 'do not start a buyer; use one you run yourself on the buyer port')
    .option('--public-url <url>', 'origin the console is reached at, e.g. https://llm.example.com (env: ANTSEED_GATEWAY_PUBLIC_URL); needed for passkeys and single sign-on off this machine')
    .option('--no-console', 'serve only the API, without the /console management console')
    .option('--x402-facilitator <url>', 'how x402 top-ups of key wallets settle: "network" (default: sellers on the Antseed network, no account needed), "cdp", "payai", a facilitator URL, or "off" (env: ANTSEED_X402_FACILITATOR_URL)')
    .option('--topup-min-usd <usd>', 'smallest top-up accepted (default: 2)')
    .option('--topup-max-usd <usd>', 'largest top-up accepted (default: 500)')
    .option('--x402-requests <file>', 'sell chat completions to clients without an API key, paid with x402 on Canton, as this JSON file says (env: ANTSEED_X402_REQUESTS)')
    .action(async (options: {
      port: number
      host: string
      buyerPort?: number
      buyer: boolean
      publicUrl?: string
      console: boolean
      x402Facilitator?: string
      topupMinUsd?: string
      topupMaxUsd?: string
      x402Requests?: string
    }) => {
      const topup = topupConfig(options)
      const x402Requests = x402RequestsConfig(options)
      const globalOptions = getGlobalOptions(gateway)
      const publicUrl = normalizePublicUrl(options.publicUrl ?? process.env['ANTSEED_GATEWAY_PUBLIC_URL'])
      const log = (message: string): void => { process.stderr.write(`[gateway] ${message}\n`) }
      // Read (or asked on the terminal for encrypted keys) up front, so an unreadable
      // ANTSEED_PASSPHRASE_FILE stops the start before anything runs; the buyer it starts inherits it.
      const passphraseSet = await walletPassphraseForStart(globalOptions.dataDir) !== null
      const buyerPort = options.buyerPort ?? (await loadConfig(globalOptions.config)).buyer.proxyPort
      // Before anything starts: a parent (Antseed Desktop) that goes away while
      // the buyer is still starting (that can take a minute) stops what has
      // started, and its closed pipes can't end the gateway first.
      stopWhenStdinCloses(process.stdin, requestShutdown)
      stopWhenParentExits(requestShutdown)
      const buyer = options.buyer ? await startGatewayBuyer(buyerPort, globalOptions, log) : null
      const updates = createGatewayUpdates({ dataDir: globalOptions.dataDir, current: pkg.version, log })
      let runtime: GatewayRuntime
      try {
        runtime = await startGatewayRuntime({
          dataDir: globalOptions.dataDir,
          configPath: globalOptions.config,
          listenPort: options.port,
          listenHost: options.host,
          buyerPort,
          ...(topup ? { topup } : {}),
          ...(x402Requests ? { x402Requests } : {}),
          ...(options.console
            ? {
                createConsole: gatewayConsole({
                  dataDir: globalOptions.dataDir,
                  configPath: globalOptions.config,
                  publicUrl,
                  log,
                  // Only when every request reaches the gateway through Cloudflare, which sets CF-Connecting-IP.
                  trustCloudflareHeaders: process.env['ANTSEED_TRUST_CLOUDFLARE_HEADERS'] === '1',
                  updates,
                }),
              }
            : {}),
          onLog: log,
        })
      } catch (error) {
        await buyer?.stop()
        throw error
      }
      console.log(chalk.green(`API-key gateway listening on http://${options.host}:${runtime.port}/v1`))
      console.log(chalk.dim(`${runtime.store.countActiveKeys()} active key(s). Manage them in the console or with \`antseed gateway key …\`.`))
      printConsoleInfo(runtime, `${publicUrl ?? `http://localhost:${runtime.port}`}/console`)
      if (topup) console.log(chalk.dim(`x402 top-ups: POST /v1/key/topup, settled by ${topup.facilitatorUrl ?? 'the Antseed network'}`))
      if (x402Requests) printX402Requests(runtime, x402Requests)
      const exposure = detectExposure({ publicUrl, listenHost: options.host, host: detectHostFacts() })
      if (exposure.mode === 'local') {
        console.log(chalk.dim('Only this computer can reach this gateway. To serve a team, move it to a server: antseed gateway export --out antseed-gateway.bundle'))
      } else if (exposure.mode === 'lan') {
        console.log(chalk.dim('No public URL: only your network can reach this gateway, over plain HTTP. To serve a team, move it to a server: antseed gateway export --out antseed-gateway.bundle'))
      }
      const walletWarning = await unencryptedWalletWarning(globalOptions.dataDir, passphraseSet)
      if (walletWarning) console.log(chalk.yellow(walletWarning))
      updates.watch()
      setupShutdownHandler(async () => {
        updates.stop()
        await runtime.stop()
        console.log(chalk.dim('API-key gateway stopped.'))
      })
    })

  registerGatewayKeyCommands(gateway)
  registerGatewayConsoleLinkCommand(gateway)
  registerGatewayMemberCommands(gateway)
  registerGatewayWorkspaceCommands(gateway)
  registerGatewayAdminTokenCommands(gateway)
  registerGatewayRoutingCommands(gateway)
  registerGatewayPeerListCommands(gateway)
  registerGatewayPresetCommands(gateway)
  registerGatewayActivityCommands(gateway)
  registerGatewaySettingsCommands(gateway)
  registerGatewayPeersCommand(gateway)
  registerGatewayMigrateCommands(gateway)
  registerGatewayServiceCommands(gateway)
}
