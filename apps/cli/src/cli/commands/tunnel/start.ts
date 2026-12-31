import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { delimiter, join } from 'node:path'
import type { Command } from 'commander'
import chalk from 'chalk'
import ora from 'ora'
import pkg from '../../../../package.json' with { type: 'json' }
import { getGlobalOptions } from '../types.js'
import { setupShutdownHandler } from '../../shutdown.js'
import { errorMessage } from '../../../gateway/errors.js'
import { startGatewayRuntime, type GatewayRuntime } from '../../../gateway/runtime.js'
import { createGatewayUpdates } from '../../../gateway/updates.js'
import { DEFAULT_GATEWAY_PORT, startGatewayBuyer, topupConfig } from '../gateway/shared.js'
import { printConsoleInfo } from '../gateway/index.js'
import { CONSOLE_LOCATION_SETTING, gatewayConsole, normalizePublicUrl } from '../../../gateway/console.js'
import { ensureCloudflared } from '../../../tunnel/cloudflared.js'
import { tunnelDir, tunnelPidFile, tunnelStateFile } from './paths.js'
import { assertNoColonyPoolPins } from '../../../config/colony-pool-pins.js'
import { loadConfig } from '../../../config/loader.js'

const DEFAULT_BUYER_PORT = 8377
type TunnelProvider = 'cloudflare' | 'ngrok'

function parseTunnelProvider(value: string): TunnelProvider {
  const provider = value.trim().toLowerCase()
  if (provider === 'cloudflare' || provider === 'ngrok') return provider
  throw new Error('Tunnel provider must be cloudflare or ngrok.')
}

function providerDisplayName(provider: TunnelProvider): string {
  return provider === 'cloudflare' ? 'Cloudflare Tunnel' : 'ngrok'
}

function providerTokenEnvironmentName(provider: TunnelProvider): string {
  return provider === 'cloudflare' ? 'CLOUDFLARED_TUNNEL_TOKEN' : 'NGROK_AUTHTOKEN'
}

function resolveTunnelToken(provider: TunnelProvider): string {
  const providerToken = process.env[providerTokenEnvironmentName(provider)]
  return (process.env['ANTSEED_TUNNEL_TOKEN'] ?? providerToken ?? '').trim()
}

function parsePublicUrl(value: string, provider: TunnelProvider): URL | null {
  if (!value) {
    if (provider === 'cloudflare') {
      throw new Error('ANTSEED_TUNNEL_PUBLIC_URL is required for Cloudflare Tunnel.')
    }
    return null
  }

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('ANTSEED_TUNNEL_PUBLIC_URL must be a valid https:// URL.')
  }
  if (url.protocol !== 'https:') {
    throw new Error('ANTSEED_TUNNEL_PUBLIC_URL must be an https:// URL.')
  }
  return url
}

function ngrokArgs(gatewayPort: number, publicUrl: URL | null): string[] {
  return [
    'http',
    `http://127.0.0.1:${gatewayPort}`,
    ...(publicUrl ? ['--url', publicUrl.origin] : []),
    '--pooling-enabled',
    '--log', 'stdout', '--log-format', 'json', '--log-level', 'info',
  ]
}

function waitForProcessStartup(child: ReturnType<typeof spawn>, provider: TunnelProvider): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 1500)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`${provider} tunnel exited with code ${String(code)}`))
    })
  })
}

function findHttpsUrl(value: unknown): string | null {
  if (typeof value === 'string' && value.startsWith('https://')) return value
  if (!value || typeof value !== 'object') return null
  for (const [key, nested] of Object.entries(value)) {
    if ((key === 'url' || key === 'public_url') && typeof nested === 'string' && nested.startsWith('https://')) return nested
    const found = findHttpsUrl(nested)
    if (found) return found
  }
  return null
}

function waitForNgrokUrl(child: ReturnType<typeof spawn>): Promise<URL> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const finish = (error: Error | null, url?: URL) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.stderr?.off('data', onData)
      child.off('error', onError)
      child.off('exit', onExit)
      if (error) reject(error)
      else resolve(url!)
    }
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString()
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        try {
          const found = findHttpsUrl(JSON.parse(line))
          if (found) { finish(null, new URL(found)); return }
        } catch { /* wait for the structured startup line */ }
      }
    }
    const onError = (error: Error) => finish(error)
    const onExit = (code: number | null) => finish(new Error(`ngrok tunnel exited with code ${String(code)}`))
    const timer = setTimeout(() => finish(new Error('Timed out waiting for ngrok to publish its HTTPS URL.')), 15_000)
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}

function resolveNgrokBinary(): string {
  const configured = process.env['ANTSEED_NGROK_BIN']?.trim()
  if (configured) return configured
  const executable = process.platform === 'win32' ? 'ngrok.exe' : 'ngrok'
  const candidates = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((directory) => join(directory, executable)),
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin/ngrok', '/usr/local/bin/ngrok'] : []),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (found) return found
  throw new Error('ngrok CLI was not found. Install ngrok or set ANTSEED_NGROK_BIN.')
}

export function registerTunnelStartCommand(cmd: Command): void {
  cmd
    .command('start')
    .description('Expose the local buyer API through an authenticated HTTPS tunnel')
    .option('--provider <provider>', 'Tunnel provider: cloudflare or ngrok')
    .option('--buyer-port <number>', 'Local buyer proxy port', String(DEFAULT_BUYER_PORT))
    .option('--no-buyer', 'do not start a buyer; use one you run yourself on the buyer port')
    .option('--gateway-port <number>', 'Local authenticated gateway port', String(DEFAULT_GATEWAY_PORT))
    .option('--no-console', 'serve only the API, without the /console management console')
    .action(async (options: { provider?: string; buyerPort: string; buyer: boolean; gatewayPort: string; console: boolean }) => {
      const globalOptions = getGlobalOptions(cmd)
      assertNoColonyPoolPins(await loadConfig(globalOptions.config), 'antseed tunnel start')
      const dataDir = globalOptions.dataDir
      const buyerPort = parseInt(options.buyerPort, 10) || DEFAULT_BUYER_PORT
      const gatewayPort = parseInt(options.gatewayPort, 10) || DEFAULT_GATEWAY_PORT
      const provider = parseTunnelProvider(options.provider ?? process.env['ANTSEED_TUNNEL_PROVIDER'] ?? 'cloudflare')
      const tunnelToken = resolveTunnelToken(provider)
      const configuredPublicUrl = process.env['ANTSEED_TUNNEL_PUBLIC_URL']?.trim() ?? ''
      const apiKey = process.env['ANTSEED_TUNNEL_API_KEY']?.trim() ?? ''
      if (!tunnelToken) {
        throw new Error(`Set ${providerTokenEnvironmentName(provider)} before starting the tunnel.`)
      }
      let publicUrl = parsePublicUrl(configuredPublicUrl, provider)
      // The console's origin: the tunnel's hostname unless ANTSEED_GATEWAY_PUBLIC_URL overrides it.
      // A random ngrok URL is only known later; the console then goes by the request's Host.
      const consolePublicUrl = normalizePublicUrl(process.env['ANTSEED_GATEWAY_PUBLIC_URL']) ?? (publicUrl?.origin ?? null)
      const log = (message: string): void => { process.stderr.write(`[tunnel] ${message}\n`) }

      const topup = topupConfig()
      const buyer = options.buyer ? await startGatewayBuyer(buyerPort, globalOptions, log) : null
      const updates = createGatewayUpdates({ dataDir, current: pkg.version, log })
      const spinner = ora('Starting authenticated API gateway...').start()
      let gateway: GatewayRuntime
      try {
        gateway = await startGatewayRuntime({
          dataDir,
          configPath: globalOptions.config,
          listenPort: gatewayPort,
          buyerPort,
          environmentApiKey: apiKey || null,
          ...(topup ? { topup } : {}),
          ...(options.console
            ? { createConsole: gatewayConsole({ dataDir, configPath: globalOptions.config, publicUrl: consolePublicUrl, log, trustCloudflareHeaders: provider === 'cloudflare', updates }) }
            : {}),
          onLog: log,
        })
      } catch (error) {
        spinner.fail(chalk.red(`Could not start the API gateway: ${errorMessage(error)}`))
        await buyer?.stop()
        process.exitCode = 1
        return
      }
      let tunnelProcess: ReturnType<typeof spawn> | null = null
      try {
        const binary = provider === 'cloudflare'
          ? await ensureCloudflared(dataDir)
          : resolveNgrokBinary()
        const args = provider === 'cloudflare'
          ? ['tunnel', '--no-autoupdate', 'run']
          : ngrokArgs(gatewayPort, publicUrl)
        const tunnelEnvironment = provider === 'cloudflare'
          ? { TUNNEL_TOKEN: tunnelToken }
          : { NGROK_AUTHTOKEN: tunnelToken }
        tunnelProcess = spawn(binary, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ...tunnelEnvironment,
          },
        })
        const ngrokUrlPromise = provider === 'ngrok' ? waitForNgrokUrl(tunnelProcess) : null
        tunnelProcess.stdout?.pipe(process.stdout)
        tunnelProcess.stderr?.pipe(process.stderr)
        if (ngrokUrlPromise) {
          publicUrl = await ngrokUrlPromise
        } else {
          await waitForProcessStartup(tunnelProcess, provider)
        }
      } catch (error) {
        await gateway.stop()
        await buyer?.stop()
        spinner.fail(chalk.red(`Could not start ${providerDisplayName(provider)}: ${errorMessage(error)}`))
        process.exitCode = 1
        return
      }

      if (!publicUrl) throw new Error('Tunnel provider did not publish a public URL.')
      const baseUrl = `${publicUrl.toString().replace(/\/+$/, '')}/v1`
      await mkdir(tunnelDir(dataDir), { recursive: true })
      await writeFile(tunnelPidFile(dataDir), String(process.pid), 'utf8')
      await writeFile(tunnelStateFile(dataDir), JSON.stringify({
        running: true,
        pid: process.pid,
        provider,
        buyerPort,
        gatewayPort,
        publicUrl: publicUrl.toString(),
        baseUrl,
        startedAt: Date.now(),
      }), 'utf8')

      spinner.succeed(chalk.green('Public HTTPS tunnel is running'))
      console.log(`${chalk.bold('Base URL:')} ${baseUrl}`)
      console.log(chalk.dim(apiKey
        ? 'Use ANTSEED_TUNNEL_API_KEY or a key from `antseed gateway key create` as the client API key.'
        : 'Use a key from `antseed gateway key create` as the client API key.'))
      const consoleOrigin = consolePublicUrl ?? publicUrl.origin
      if (gateway.console && !consolePublicUrl) {
        // So `antseed gateway console-link` prints the tunnel's URL too.
        gateway.store.setSetting(CONSOLE_LOCATION_SETTING, { publicUrl: consoleOrigin, port: gateway.port })
      }
      printConsoleInfo(gateway, `${consoleOrigin}/console`)
      updates.watch()

      setupShutdownHandler(async () => {
        updates.stop()
        // The gateway drains its requests in flight through the tunnel first.
        await gateway.stop()
        tunnelProcess?.kill('SIGTERM')
        await unlink(tunnelPidFile(dataDir)).catch(() => undefined)
        await unlink(tunnelStateFile(dataDir)).catch(() => undefined)
        console.log(chalk.dim('Public HTTPS tunnel stopped.'))
      })
    })
}
