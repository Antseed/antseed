import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ConsoleError } from '../console-error.js'
import {
  GATEWAY_CONTROL_HEADER,
  GATEWAY_CONTROL_SECRET_ENV,
  GATEWAY_CONTROL_SECRET_FILE,
  ROUTING_POLICY_HEADER,
  encodePolicyHeader,
  type RoutingPolicy,
} from '../routing-policy/policy.js'
import { errorMessage } from './errors.js'

const BUYER_FETCH_TIMEOUT_MS = 5_000

function readTrimmedFile(path: string): string | null {
  try {
    const value = readFileSync(path, 'utf8').trim()
    return value.length > 0 ? value : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * The secret proving to the buyer that a routing policy came from this
 * gateway. `ANTSEED_GATEWAY_CONTROL_SECRET` wins; otherwise it lives in
 * `<dataDir>/gateway/buyer-control.secret` (0600), created by whichever
 * process needs it first. The file appears atomically (written aside, then
 * hard-linked into place), so a concurrent reader never sees half of it and
 * two creators agree on one value.
 */
export function loadOrCreateControlSecret(dataDir: string): string {
  const fromEnv = process.env[GATEWAY_CONTROL_SECRET_ENV]?.trim()
  if (fromEnv) return fromEnv
  const path = join(dataDir, GATEWAY_CONTROL_SECRET_FILE)
  const existing = readTrimmedFile(path)
  if (existing) return existing
  mkdirSync(dirname(path), { recursive: true })
  const secret = randomBytes(32).toString('hex')
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temp, `${secret}\n`, { mode: 0o600, flag: 'wx' })
  try {
    linkSync(temp, path)
    return secret
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const winner = readTrimmedFile(path)
    if (!winner) throw new Error(`${path} exists but is empty`)
    return winner
  } finally {
    try { unlinkSync(temp) } catch { /* already gone */ }
  }
}

const RUNNING_BUYER_PORT_FILE = join('gateway', 'buyer-port')

/**
 * Records the buyer port a running gateway forwards to, so gateway CLI
 * commands reach the same buyer when it was started with `--buyer-port`.
 * Returns a function that clears the record when the gateway stops.
 */
export function recordGatewayBuyerPort(dataDir: string, buyerPort: number): () => void {
  const path = join(dataDir, RUNNING_BUYER_PORT_FILE)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${buyerPort}\n`)
  return () => { rmSync(path, { force: true }) }
}

/** The buyer port recorded by a running gateway, or null when none is running. */
export function runningGatewayBuyerPort(dataDir: string): number | null {
  const value = Number(readTrimmedFile(join(dataDir, RUNNING_BUYER_PORT_FILE)))
  return Number.isInteger(value) && value > 0 ? value : null
}

/**
 * Calls a buyer control endpoint with the gateway's secret, optionally
 * scoped to a routing policy and a buyer identity (`?identity=`).
 */
export async function buyerFetch(
  opts: { buyerPort: number; secret: string; timeoutMs?: number },
  path: string,
  init: { method?: string; body?: unknown; policy?: RoutingPolicy; identity?: string } = {},
): Promise<Response> {
  const url = new URL(path, `http://127.0.0.1:${opts.buyerPort}`)
  if (init.identity) url.searchParams.set('identity', init.identity)
  const headers: Record<string, string> = { [GATEWAY_CONTROL_HEADER]: opts.secret }
  if (init.policy) headers[ROUTING_POLICY_HEADER] = encodePolicyHeader(init.policy)
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  return fetch(url, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs ?? BUYER_FETCH_TIMEOUT_MS),
  })
}

export interface BuyerRequestInit {
  method?: string
  body?: unknown
  policy?: RoutingPolicy
  /** Overrides the default control-call timeout, for calls that wait on a seller. */
  timeoutMs?: number
}

/** Calls a buyer `/_antseed/*` endpoint with the gateway's control secret. */
export type BuyerClient = (path: string, init?: BuyerRequestInit) => Promise<Response>

export function defaultBuyerClient(deps: { buyerPort: number; controlSecret: string }): BuyerClient {
  return (path, init) => buyerFetch({ buyerPort: deps.buyerPort, secret: deps.controlSecret, ...(init?.timeoutMs ? { timeoutMs: init.timeoutMs } : {}) }, path, init)
}

/**
 * Adds `identity=<name>` to a buyer path. Built here rather than through
 * `buyerFetch`'s `identity` option so paths that already carry a query
 * (`?all=1`) stay well-formed.
 */
export function withIdentity(path: string, identity: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}identity=${encodeURIComponent(identity)}`
}

/** JSON body of a buyer call; buyer failures become console errors the UI can show. */
export async function buyerJson(client: BuyerClient, path: string, init?: BuyerRequestInit): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await client(path, init)
  } catch (err) {
    throw new ConsoleError(502, 'buyer_unreachable', `The buyer is not reachable: ${errorMessage(err)}`)
  }
  const body = await response.json().catch(() => null) as unknown
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null
  if (response.ok && raw && raw['ok'] !== false) return raw
  const message = typeof raw?.['error'] === 'string' ? raw['error'] : `The buyer answered HTTP ${response.status}.`
  if (response.status === 503) throw new ConsoleError(503, 'buyer_unavailable', message)
  if (response.status >= 400 && response.status < 500) throw new ConsoleError(409, 'buyer_rejected', message)
  throw new ConsoleError(502, 'buyer_error', message)
}
