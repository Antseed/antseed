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
  /** Called with the ones a buyer that did answer doesn't advertise. */
  onMissing?: (missing: string[]) => void
}

/**
 * Opens one keep-alive TCP connection to the local buyer, checks
 * `GET /_antseed/attributed-spend?capabilitiesOnly=1` on that socket for
 * every one of `capabilities`, and returns a single-use `http.Agent` locked to that live
 * socket. The returned agent can reuse the probed socket once for forwarding
 * and refuses to open any second connection, so the forwarded request can only
 * reach the exact buyer process that answered. Returns `null` (and destroys
 * the agent) on any timeout, abort, oversize body, error, or missing capability,
 * and `'refused'` when nothing listens on the port: the buyer is down or restarting.
 */
export async function probeBuyerCapabilities(options: BuyerCapabilityProbeOptions): Promise<http.Agent | null | 'refused'> {
  const { port, controlSecret, capabilities, signal, onMissing } = options
  if (signal?.aborted) return null
  let connected = false
  let refused = false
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
    const socket = await new Promise<Socket | null>((resolve) => {
      let settled = false
      let probe: http.ClientRequest | null = null
      let probeResRef: http.IncomingMessage | null = null
      const settle = (value: Socket | null): void => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        signal?.removeEventListener('abort', onAbort)
        if (!value) {
          probeResRef?.destroy()
          probe?.destroy()
        }
        resolve(value)
      }
      const onAbort = (): void => settle(null)
      const deadline = setTimeout(() => settle(null), PROBE_DEADLINE_MS)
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
            settle(null)
            return
          }
          chunks.push(chunk)
        })
        probeRes.on('end', () => {
          if (settled) return
          if (probeRes.statusCode !== 200) { settle(null); return }
          try {
            const page = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { capabilities?: unknown }
            const advertised: unknown[] = Array.isArray(page.capabilities) ? page.capabilities : []
            const missing = capabilities.filter((capability) => !advertised.includes(capability))
            if (missing.length > 0) onMissing?.(missing)
            settle(missing.length === 0 ? responseSocket : null)
          } catch {
            settle(null)
          }
        })
        probeRes.on('error', () => settle(null))
      })
      probe.on('timeout', () => settle(null))
      probe.on('error', (error) => {
        refused = (error as NodeJS.ErrnoException).code === 'ECONNREFUSED'
        settle(null)
      })
      probe.end()
    })
    if (signal?.aborted || !socket || socket.destroyed || !socket.writable) {
      agent.destroy()
      return refused && !signal?.aborted ? 'refused' : null
    }
    return agent
  } catch {
    agent.destroy()
    return null
  }
}
