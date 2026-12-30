import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { teeControlFileName, type TeeSnapshot } from '@antseed/node/tee-status'
import type { TeeSnapshotOptions } from './tee-verification.js'

/** How long the buyer lets one check of a seller's TEE run. */
export const TEE_CHECK_LIMIT_MS = 31_000

export interface TeeCheckOptions {
  minCheckedAtMs?: number
}

/** The body of a check request, or why it is refused: exactly a `peerId` and an optional `minCheckedAtMs`. */
function parseCheckRequest(body: unknown): { peerId: string; options?: TeeCheckOptions } | { error: string } {
  const { peerId, minCheckedAtMs, ...unknownKeys } = (body ?? {}) as Record<string, unknown>
  if (typeof peerId !== 'string' || !/^(?:0x)?[a-f0-9]{40}$/i.test(peerId) || Object.keys(unknownKeys).length > 0) {
    return { error: 'A known seller peerId is required' }
  }
  if (minCheckedAtMs === undefined) return { peerId }
  if (typeof minCheckedAtMs !== 'number' || !Number.isSafeInteger(minCheckedAtMs) || minCheckedAtMs < 0) {
    return { error: 'minCheckedAtMs must be a non-negative integer' }
  }
  return { peerId, options: { minCheckedAtMs } }
}

export class TeeControl {
  private readonly token = randomBytes(32).toString('hex')
  private file: string | undefined
  private ready = false
  private lastCheck = 0

  constructor(private readonly sessionId: string) {}

  async publish(directory: string, port: number): Promise<void> {
    await mkdir(directory, { recursive: true })
    this.file = join(directory, teeControlFileName(port))
    const temporary = `${this.file}.${this.sessionId}.tmp`
    try {
      await writeFile(temporary, JSON.stringify({ token: this.token, sessionId: this.sessionId, port }), { mode: 0o600, flag: 'wx' })
      await chmod(temporary, 0o600)
      await rename(temporary, this.file)
      this.ready = true
    } finally {
      await unlink(temporary).catch(() => {})
    }
  }

  async close(): Promise<void> {
    this.ready = false
    if (!this.file) return
    try {
      const current = JSON.parse(await readFile(this.file, 'utf8')) as { sessionId?: string }
      if (current.sessionId === this.sessionId) await unlink(this.file)
    } catch {}
  }

  async handle(req: IncomingMessage, res: ServerResponse, method: string, path: string,
    snapshot: (options?: TeeSnapshotOptions) => TeeSnapshot, check: (peerId: string, options?: TeeCheckOptions) => Promise<void>,
    /** True when the caller already proved it is the local gateway (control secret). */
    gatewayAuthenticated = false): Promise<void> {
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    const supplied = req.headers.authorization ?? ''
    const expected = `Bearer ${this.token}`
    const remote = req.socket.remoteAddress
    if (!this.ready || req.headers.origin !== undefined
      || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote ?? '')
      || (!gatewayAuthenticated && (Buffer.byteLength(supplied) !== Buffer.byteLength(expected)
        || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))))) {
      reply(403, { error: 'Local verification authorization required' })
      return
    }
    const url = new URL(path, 'http://127.0.0.1')
    if (method === 'GET' && url.pathname === '/_antseed/verification') {
      if (url.search === '') {
        reply(200, snapshot())
        return
      }
      const entries = [...url.searchParams.entries()]
      const peerId = entries.length === 1 && entries[0]![0] === 'peerId' ? entries[0]![1] : undefined
      if (!peerId || !/^(?:0x)?[a-f0-9]{40}$/i.test(peerId)) {
        reply(400, { error: 'A known seller peerId is required' })
        return
      }
      reply(200, snapshot({ peerId }))
      return
    }
    if (method !== 'POST' || url.pathname !== '/_antseed/verification/check' || url.search !== '') {
      reply(404, { error: 'Unknown verification endpoint' })
      return
    }
    if (Date.now() - this.lastCheck < 1000) {
      reply(429, { error: 'Wait before checking another seller' })
      return
    }
    this.lastCheck = Date.now()
    try {
      const chunks: Buffer[] = []
      let size = 0
      const timer = setTimeout(() => req.destroy(), 5000)
      try {
        for await (const chunk of req) {
          const bytes = Buffer.from(chunk as Uint8Array)
          size += bytes.length
          if (size > 1024) { reply(413, { error: 'Request too large' }); return }
          chunks.push(bytes)
        }
      } finally { clearTimeout(timer) }
      const parsed = parseCheckRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      if ('error' in parsed) {
        reply(400, { error: parsed.error })
        return
      }
      await check(parsed.peerId, parsed.options)
      reply(200, snapshot({ includeSellerConfigForPeerId: parsed.peerId }))
    } catch (error) {
      reply(400, { error: error instanceof Error ? error.message : 'Verification unavailable' })
    }
  }
}
