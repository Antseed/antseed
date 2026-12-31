import * as http from 'node:http'
import type { Socket } from 'node:net'
import { ATTRIBUTED_SPEND_PATH, CAPABILITIES_ONLY_PARAM } from '../proxy/spend-attribution.js'
import { GATEWAY_CONTROL_HEADER } from '../routing-policy/policy.js'

const PROBE_DEADLINE_MS = 3_000
const MAX_PROBE_BODY_BYTES = 64 * 1024

export interface BuyerCapabilityProbeOptions {
  port: number
  controlSecret?: string | null
  /** Every capability the buyer must advertise. */
  capabilities: readonly string[]
  signal?: AbortSignal
}

export type BuyerCapabilityProbe =
  /** The buyer advertises every capability; the agent forwards one request to that very process. */
  | { status: 'bound'; agent: http.Agent }
  /** The buyer answered without these. */
  | { status: 'missing'; missing: string[] }
  /** Nothing listens on the port: the buyer is down or restarting. */
  | { status: 'refused' }
  /** No usable answer: a timeout, an abort, an oversize body or an error. */
  | { status: 'failed' }

type ProbeAnswer = { status: 'answered'; socket: Socket } | Exclude<BuyerCapabilityProbe, { status: 'bound' }>

const FAILED = { status: 'failed' } as const

/**
 * Opens one keep-alive TCP connection to the local buyer, checks
 * `GET /_antseed/attributed-spend?capabilitiesOnly=1` on that socket for
 * every one of `capabilities`, and when it has them all binds a single-use `http.Agent` to that
 * live socket. The agent can reuse the probed socket once for forwarding
 * and refuses to open any second connection, so the forwarded request can only
 * reach the exact buyer process that answered. In every other case it is destroyed.
 */
export async function probeBuyerCapabilities(options: BuyerCapabilityProbeOptions): Promise<BuyerCapabilityProbe> {
  const { port, controlSecret, capabilities, signal } = options
  if (signal?.aborted) return FAILED
  let connected = false
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const baseCreate = agent.createConnection.bind(agent)
  agent.createConnection = ((connOptions, callback) => {
    if (connected) {
      const err = new Error('Bound buyer connection closed before forwarding')
      if (typeof callback === 'function') {
        queueMicrotask(() => callback(err, undefined as unknown as Socket))
        return undefined as unknown as Socket
      }
      throw err
    }
    connected = true
    return baseCreate(connOptions, callback)
  }) as typeof agent.createConnection
  try {
    const answer = await new Promise<ProbeAnswer>((resolve) => {
      let settled = false
      let probe: http.ClientRequest | null = null
      let probeResRef: http.IncomingMessage | null = null
      const settle = (value: ProbeAnswer): void => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        signal?.removeEventListener('abort', onAbort)
        if (value.status !== 'answered') {
          probeResRef?.destroy()
          probe?.destroy()
        }
        resolve(value)
      }
      const onAbort = (): void => settle(FAILED)
      const deadline = setTimeout(() => settle(FAILED), PROBE_DEADLINE_MS)
      deadline.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      probe = http.request({
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path: `${ATTRIBUTED_SPEND_PATH}?${CAPABILITIES_ONLY_PARAM}=1`,
        agent,
        headers: {
          connection: 'keep-alive',
          ...(controlSecret ? { [GATEWAY_CONTROL_HEADER]: controlSecret } : {}),
        },
        timeout: PROBE_DEADLINE_MS,
      }, (probeRes) => {
        probeResRef = probeRes
        const responseSocket = probeRes.socket
        const chunks: Buffer[] = []
        let totalBytes = 0
        probeRes.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (totalBytes > MAX_PROBE_BODY_BYTES) {
            settle(FAILED)
            return
          }
          chunks.push(chunk)
        })
        probeRes.on('end', () => {
          if (settled) return
          if (probeRes.statusCode !== 200) { settle(FAILED); return }
          try {
            const page = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { capabilities?: unknown }
            const advertised: unknown[] = Array.isArray(page.capabilities) ? page.capabilities : []
            const missing = capabilities.filter((capability) => !advertised.includes(capability))
            settle(missing.length === 0 ? { status: 'answered', socket: responseSocket } : { status: 'missing', missing })
          } catch {
            settle(FAILED)
          }
        })
        probeRes.on('error', () => settle(FAILED))
      })
      probe.on('timeout', () => settle(FAILED))
      probe.on('error', (error) => {
        settle((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? { status: 'refused' } : FAILED)
      })
      probe.end()
    })
    if (!signal?.aborted && answer.status === 'answered' && !answer.socket.destroyed && answer.socket.writable) return { status: 'bound', agent }
    agent.destroy()
    return signal?.aborted || answer.status === 'answered' ? FAILED : answer
  } catch {
    agent.destroy()
    return FAILED
  }
}
