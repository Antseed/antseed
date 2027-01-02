import * as http from 'node:http'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { ATTRIBUTED_SPEND_PATH, CAPABILITIES_ONLY_PARAM, GATEWAY_KEY_SCOPE_CAPABILITY } from '../proxy/spend-attribution.js'
import { GATEWAY_CONTROL_HEADER } from '../routing-policy/policy.js'

const PROBE_DEADLINE_MS = 3_000
const MAX_PROBE_BODY_BYTES = 64 * 1024
/** How long a buyer that answers may take to confirm: it looks for a new control secret only once a second, and one that is being replaced still answers. */
const CONFIRM_WAIT_MS = 5_000
const CONFIRM_RETRY_MS = 250

export interface BuyerCapabilityProbeOptions {
  port: number
  controlSecret?: string | null
  signal?: AbortSignal
  /** How long to wait for the whole answer. */
  timeoutMs?: number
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
 * another control secret), and `'unreachable'` when it doesn't answer, on a
 * timeout, an abort or a connection error, or when it closed the connection
 * after its answer.
 */
export async function probeBuyerCapabilities(options: BuyerCapabilityProbeOptions): Promise<BoundBuyer | null | 'unreachable'> {
  const answer = await askCapabilities(options)
  if (!answer || answer === 'unreachable') return answer
  const { agent, socket, capabilities } = answer
  if (options.signal?.aborted || socket.destroyed || !socket.writable) {
    agent.destroy()
    return 'unreachable'
  }
  return { agent, capabilities }
}

/** What a buyer announces and the connection it did so on; null when it answers anything else. */
type ProbeAnswer = { socket: Socket; capabilities: string[] } | null | 'unreachable'

/** What the buyer announces, also when its connection is closed by now. The caller destroys the `agent` it does not use. */
async function askCapabilities({ port, controlSecret, signal, timeoutMs = PROBE_DEADLINE_MS }: BuyerCapabilityProbeOptions): Promise<BoundBuyer & { socket: Socket } | null | 'unreachable'> {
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
    const answer = await new Promise<ProbeAnswer>((resolve) => {
      let settled = false
      let probe: http.ClientRequest | null = null
      let probeResRef: http.IncomingMessage | null = null
      const settle = (value: ProbeAnswer): void => {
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
      const deadline = setTimeout(() => settle('unreachable'), timeoutMs)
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
        timeout: timeoutMs,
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
    if (!answer || answer === 'unreachable') {
      agent.destroy()
      return answer
    }
    return { agent, ...answer }
  } catch {
    agent.destroy()
    return 'unreachable'
  }
}

/**
 * For the start of a gateway: logs once when the buyer that runs on `port` does
 * not keep the gateway's API keys apart. The gateway runs all the same, for its
 * console and health checks, and asks the buyer again for each chat request,
 * which it refuses until the buyer confirms. A buyer that never answers is not
 * logged: it may start later. One that has answered without confirming has a
 * few seconds to confirm.
 */
export async function warnWithoutKeyScope({ port, controlSecret, signal, onLog }: { port: number; controlSecret: string; signal: AbortSignal; onLog: (message: string) => void }): Promise<void> {
  const deadline = Date.now() + CONFIRM_WAIT_MS
  let answered = false
  for (let left = CONFIRM_WAIT_MS; left > 0; left = deadline - Date.now()) {
    const buyer = await askCapabilities({ port, controlSecret, signal, timeoutMs: Math.min(left, PROBE_DEADLINE_MS) })
    if (buyer !== 'unreachable') {
      buyer?.agent.destroy()
      if (buyer?.capabilities.includes(GATEWAY_KEY_SCOPE_CAPABILITY)) return
      answered = true
    } else if (!answered) return
    await delay(Math.max(0, Math.min(CONFIRM_RETRY_MS, deadline - Date.now())), undefined, { signal }).catch(() => {})
    if (signal.aborted) return
  }
  onLog(`WARNING: the buyer on port ${port} did not confirm that it keeps the chats and stored responses of this gateway's API keys apart (${GATEWAY_KEY_SCOPE_CAPABILITY}). `
    + 'It is older than the gateway, or has another control secret. Every chat completions, messages and responses request gets 503 chat_isolation_unavailable '
    + 'until you upgrade the buyer and restart it with the same --data-dir as the gateway.')
}
