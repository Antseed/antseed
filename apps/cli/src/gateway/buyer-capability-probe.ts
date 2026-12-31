import * as http from 'node:http'
import type { Socket } from 'node:net'
import { ATTRIBUTED_SPEND_PATH, CAPABILITIES_ONLY_PARAM } from '../proxy/spend-attribution.js'
import { GATEWAY_CONTROL_HEADER } from '../routing-policy/policy.js'

const PROBE_DEADLINE_MS = 3_000
const MAX_PROBE_BODY_BYTES = 64 * 1024

export interface BuyerCapabilityProbeOptions {
  port: number
  controlSecret?: string | null
  signal?: AbortSignal
}

/** One live connection to the buyer process that announced `capabilities`. The caller destroys an `agent` it does not use. */
export interface BoundBuyer {
  agent: http.Agent
  capabilities: readonly string[]
}

/**
 * Opens one keep-alive TCP connection to the local buyer, checks
 * `GET /_antseed/attributed-spend?capabilitiesOnly=1` on that socket, and
 * returns what it announces with a single-use `http.Agent` locked to that live
 * socket. The returned agent can reuse the probed socket once for forwarding
 * and refuses to open any second connection, so the forwarded request can only
 * reach the exact buyer process that answered. Returns `null` (and destroys
 * the agent) when the buyer answers anything else (it is too old, or has
 * another control secret), and `'unreachable'` when it doesn't answer: on a
 * timeout, an abort or a connection error.
 */
export async function probeBuyerCapabilities(options: BuyerCapabilityProbeOptions): Promise<BoundBuyer | null | 'unreachable'> {
  const { port, controlSecret, signal } = options
  if (signal?.aborted) return 'unreachable'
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
    const answer = await new Promise<{ socket: Socket; capabilities: string[] } | null | 'unreachable'>((resolve) => {
      let settled = false
      let probe: http.ClientRequest | null = null
      let probeResRef: http.IncomingMessage | null = null
      const settle = (value: { socket: Socket; capabilities: string[] } | null | 'unreachable'): void => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        signal?.removeEventListener('abort', onAbort)
        if (!value || value === 'unreachable') {
          probeResRef?.destroy()
          probe?.destroy()
        }
        resolve(value)
      }
      const onAbort = (): void => settle('unreachable')
      const deadline = setTimeout(() => settle('unreachable'), PROBE_DEADLINE_MS)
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
            const capabilities = Array.isArray(page.capabilities) ? page.capabilities.filter((entry): entry is string => typeof entry === 'string') : []
            settle({ socket: responseSocket, capabilities })
          } catch {
            settle(null)
          }
        })
        probeRes.on('error', () => settle('unreachable'))
      })
      probe.on('timeout', () => settle('unreachable'))
      probe.on('error', () => settle('unreachable'))
      probe.end()
    })
    if (!answer) {
      agent.destroy()
      return null
    }
    if (signal?.aborted || answer === 'unreachable' || answer.socket.destroyed || !answer.socket.writable) {
      agent.destroy()
      return 'unreachable'
    }
    return { agent, capabilities: answer.capabilities }
  } catch {
    agent.destroy()
    return 'unreachable'
  }
}
