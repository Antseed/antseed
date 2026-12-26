/** Test-only: a request and a response to hand the buyer proxy's handler, without a socket. */
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { connect } from 'node:net'
import { Readable } from 'node:stream'
import type { AntseedNode } from '@antseed/node'
import type { BuyerProxy } from './buyer-proxy.js'

/**
 * A seller's `sendRequestStream` that streams `chunks` as its whole answer, with
 * `headers`; the last chunk ends the wire.
 */
export function streamingSellerStub(
  chunks: string[],
  headers: Record<string, string> = { 'content-type': 'text/event-stream' },
  options?: { statusCode?: number; failAfterChunks?: (requestId: string) => Promise<never> | never },
): AntseedNode['sendRequestStream'] {
  return async (_peer, sent, callbacks) => {
    const start = { requestId: sent.requestId, statusCode: options?.statusCode ?? 200, headers, body: new Uint8Array() }
    callbacks.onResponseStart?.(start, { streaming: true })
    for (const [index, part] of chunks.entries()) {
      const done = !options?.failAfterChunks && index === chunks.length - 1
      await callbacks.onResponseChunk?.({ requestId: sent.requestId, data: Buffer.from(part), done })
    }
    if (options?.failAfterChunks) return await options.failAfterChunks(sent.requestId)
    return { ...start, body: Buffer.from(chunks.join('')) }
  }
}

export function makeProxyRequest(options: {
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: Record<string, unknown>
  rawBody?: string
}): Readable {
  const body = options.rawBody ?? JSON.stringify(options.body ?? { model: 'gpt-4o', messages: [] })
  const req = Readable.from([Buffer.from(body)]) as Readable & {
    method: string
    url: string
    headers: Record<string, string>
    complete: boolean
  }
  req.method = options.method ?? 'POST'
  req.url = options.path ?? '/v1/chat/completions'
  req.headers = {
    'content-type': 'application/json',
    ...(options.headers ?? {}),
  }
  req.complete = true
  return req
}

export function makeProxyResponse(): {
  statusCode: number
  headers: Record<string, string>
  trailers: Record<string, string>
  body: string
  headersSent: boolean
  writableEnded: boolean
  /** Set with `writableEnded`: the reply reaches the client whole. */
  writableFinished: boolean
  destroyed: boolean
  writeHead: (statusCode: number, headers: Record<string, string>) => unknown
  setHeader: (name: string, value: string) => unknown
  removeHeader: (name: string) => void
  addTrailers: (headers: Record<string, string>) => unknown
  write: (chunk: string | Buffer | Uint8Array) => unknown
  end: (chunk?: string | Buffer | Uint8Array) => unknown
  destroy: () => unknown
  once: () => unknown
  on: () => unknown
  getHeader: (name: string) => string | undefined
} {
  // Headers set before writeHead merge into it, as on a Node ServerResponse.
  const pending: Record<string, string> = {}
  return {
    statusCode: 0,
    headers: {},
    trailers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    writableFinished: false,
    destroyed: false,
    writeHead(statusCode: number, headers: Record<string, string>) {
      this.statusCode = statusCode
      this.headers = { ...pending, ...headers }
      this.headersSent = true
      return this
    },
    setHeader(name: string, value: string) {
      pending[name.toLowerCase()] = value
      return this
    },
    removeHeader(name: string) {
      delete pending[name.toLowerCase()]
    },
    addTrailers(headers: Record<string, string>) {
      for (const [name, value] of Object.entries(headers)) {
        this.trailers[name.toLowerCase()] = value
      }
      return this
    },
    write(chunk: string | Buffer | Uint8Array) {
      this.body += Buffer.from(chunk).toString('utf8')
      return true
    },
    end(chunk?: string | Buffer | Uint8Array) {
      if (chunk !== undefined) {
        this.body += Buffer.from(chunk).toString('utf8')
      }
      this.writableEnded = true
      this.writableFinished = true
      return this
    },
    destroy() {
      this.destroyed = true
      return this
    },
    once() {
      return this
    },
    on() {
      return this
    },
    getHeader(name: string) {
      return pending[name.toLowerCase()]
    },
  }
}

export async function invokeProxy(proxy: BuyerProxy, req: Readable): Promise<ReturnType<typeof makeProxyResponse>> {
  const res = makeProxyResponse()
  await (proxy as any)._handleRequest(req, res)
  return res
}
/** About 5 MiB of one SSE frame, repeated: longer than any body the proxy once read whole (4 MiB). */
export function repeatSseFrameBeyondInspectionLimit(frame: string): string {
  return frame.repeat(Math.ceil((5 * 1024 * 1024) / frame.length))
}

export interface StreamingHttpOutcome {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  trailers: Record<string, string | undefined>
  body: string
  endedCleanly: boolean
  complete: boolean
  failed: boolean
  timedOut: boolean
}

export const DEFAULT_STREAMING_HTTP_TIMEOUT_MS = 5_000

export function collectStreamingHttpOutcome(
  createRequest: (onResponse: (res: IncomingMessage) => void) => ClientRequest,
  options: {
    body?: string | Buffer
    onData?: (chunk: string) => void
    timeoutMs?: number
  } = {},
): Promise<StreamingHttpOutcome> {
  return new Promise((resolve) => {
    let settled = false
    let statusCode = 0
    let headers: Record<string, string | string[] | undefined> = {}
    let trailers: Record<string, string | undefined> = {}
    let body = ''
    let endedCleanly = false
    let complete = false
    let failed = false
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ statusCode, headers, trailers, body, endedCleanly, complete, failed, timedOut })
    }
    const req = createRequest((res) => {
      statusCode = res.statusCode ?? 0
      headers = res.headers
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
        options.onData?.(chunk)
      })
      res.on('end', () => {
        endedCleanly = true
        complete = res.complete
        trailers = res.trailers
        finish()
      })
      res.on('aborted', () => {
        failed = true
        complete = res.complete
      })
      res.on('error', () => {
        failed = true
        complete = res.complete
        finish()
      })
      res.on('close', () => {
        complete = res.complete
        trailers = res.trailers
        finish()
      })
    })
    req.on('error', () => {
      failed = true
      finish()
    })
    const timeoutMs = options.timeoutMs ?? DEFAULT_STREAMING_HTTP_TIMEOUT_MS
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        req.destroy()
        finish()
      }, timeoutMs)
    }
    if (options.body !== undefined) req.end(options.body)
    else req.end()
  })
}

export function postStreamingChat(
  port: number,
  { onData, timeoutMs, model = 'example-model' }: { onData?: (chunk: string) => void; timeoutMs?: number; model?: string } = {},
): Promise<StreamingHttpOutcome> {
  return collectStreamingHttpOutcome(
    (onResponse) => httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      },
      onResponse,
    ),
    {
      body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      onData,
      timeoutMs,
    },
  )
}

/** What an HTTP/1.0 client gets: it takes a closed connection for the end of the answer, unless the connection is reset. */
export function postOverHttp10(
  port: number,
  { headers = {}, onData }: { headers?: Record<string, string>; onData?: () => void } = {},
): Promise<{ text: string; reset: boolean }> {
  const body = JSON.stringify({ model: 'example-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  const head = Object.entries({ 'content-type': 'application/json', 'content-length': String(body.length), ...headers })
    .map(([name, value]) => `${name}: ${value}\r\n`).join('')
  return new Promise((resolve) => {
    let text = ''
    let reset = false
    const socket = connect(port, '127.0.0.1', () => socket.write(`POST /v1/chat/completions HTTP/1.0\r\n${head}\r\n${body}`))
    socket.setTimeout(DEFAULT_STREAMING_HTTP_TIMEOUT_MS, () => socket.destroy())
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8')
      if (text.includes('partial')) onData?.()
    })
    socket.on('error', (error: NodeJS.ErrnoException) => { reset = error.code === 'ECONNRESET' })
    socket.on('close', () => resolve({ text, reset }))
  })
}
