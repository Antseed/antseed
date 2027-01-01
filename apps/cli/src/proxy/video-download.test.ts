import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { downloadVideo, VideoDownloadSlots, type DownloadVideoOptions } from './video-download.js'
import { VIDEO_DOWNLOAD_MAX_BYTES, type RequestStreamCallbacks, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node'

const request: SerializedHttpRequest = { requestId: 'download', method: 'POST', path: '/api/v1/video/retrieve', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"queue_id":"task"}') }
const video = Buffer.alloc(3 * 1024 * 1024 + 17, 42)
const start: SerializedHttpResponse = { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(video.length) }, body: new Uint8Array() }
/** The final answer once the buyer accepted the file as the finished video. */
const accepted: SerializedHttpResponse = { ...start, headers: { ...start.headers, 'x-antseed-video-delivered': '1' } }

async function serve(
  send: (request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, signal: AbortSignal) => Promise<SerializedHttpResponse>,
  run: (url: string) => Promise<void>,
  retire?: () => Promise<boolean>,
  onInterrupted?: (by: 'seller' | 'buyer' | 'cancelled') => void,
  slots = new VideoDownloadSlots(6),
  options?: DownloadVideoOptions,
) {
  const server = createServer((_incoming, response) => {
    const abort = new AbortController()
    response.on('close', () => abort.abort())
    void downloadVideo(request, response, send, abort.signal, slots, retire, onInterrupted, options)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try { await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`) }
  finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

test('streams several MB with one request and no ranges', async () => {
  let calls = 0
  await serve(async (sent, callbacks) => {
    calls += 1
    assert.equal(sent.headers.range, undefined)
    assert.equal(sent.headers['x-antseed-video-download'], 'video-stream-v1')
    // A seller on this release may send 16 chunks before an acknowledgement; an older one ignores the header.
    assert.equal(sent.headers['x-antseed-download-window'], '16')
    assert.equal(sent.headers['x-antseed-video-max-bytes'], String(VIDEO_DOWNLOAD_MAX_BYTES))
    callbacks.onResponseStart!(start, { streaming: true })
    for (let offset = 0; offset < video.length; offset += 65536) {
      await callbacks.onResponseChunk!({ requestId: sent.requestId, data: video.subarray(offset, offset + 65536), done: false })
    }
    return accepted
  }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'video/mp4')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), video)
  })
  assert.equal(calls, 1)
})

test('tells of the seller\'s reply only when that is what the client gets', async () => {
  const told: number[] = []
  const options = { onSellerReply: ({ statusCode }: SerializedHttpResponse) => { told.push(statusCode) } }
  const body = Buffer.from('{"error":{"message":"no such video"}}')
  const get = (send: Parameters<typeof serve>[0]) => serve(send, async url => { await (await fetch(url)).arrayBuffer().catch(() => undefined) }, undefined, undefined, undefined, options)
  await get(async () => ({ ...start, statusCode: 404, headers: { 'content-type': 'application/json' }, body }))
  await get(async (_sent, callbacks) => {
    callbacks.onResponseStart!(start, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: request.requestId, data: video, done: false })
    return accepted
  })
  assert.deepEqual(told, [404, 200])
  await get(async () => { throw new Error('connection lost') })
  await get(async (_sent, callbacks) => {
    callbacks.onResponseStart!({ ...start, headers: { 'content-type': 'text/html' } }, { streaming: true })
    return accepted
  })
  assert.deepEqual(told, [404, 200], 'not for an answer the buyer wrote')
})

test('asks for its own download window and max bytes, never the ones a client sent', async () => {
  const customMaxBytes = 200 * 1024 * 1024
  const withClientHeaders = {
    ...request,
    headers: {
      ...request.headers,
      'X-Antseed-Download-Window': '32',
      'x-antseed-download-window': '32',
      'X-Antseed-Video-Max-Bytes': '999999999',
      'x-antseed-video-max-bytes': '1234',
    },
  }
  const server = createServer((_incoming, response) => {
    void downloadVideo(withClientHeaders, response, async (sent, callbacks) => {
      const windows = Object.entries(sent.headers).filter(([key]) => key.toLowerCase() === 'x-antseed-download-window')
      const maxHeaders = Object.entries(sent.headers).filter(([key]) => key.toLowerCase() === 'x-antseed-video-max-bytes')
      assert.deepEqual(windows, [['x-antseed-download-window', '16']])
      assert.deepEqual(maxHeaders, [['x-antseed-video-max-bytes', String(customMaxBytes)]])
      callbacks.onResponseStart!(start, { streaming: true })
      await callbacks.onResponseChunk!({ requestId: sent.requestId, data: video, done: false })
      return accepted
    }, new AbortController().signal, new VideoDownloadSlots(1), undefined, undefined, { maxBytes: customMaxBytes })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), video)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('streams a video larger than the legacy 64 MiB limit under the raised default cap', async () => {
  const totalBytes = 65 * 1024 * 1024
  const chunk = Buffer.alloc(65536, 7)
  const largeStart: SerializedHttpResponse = {
    requestId: request.requestId,
    statusCode: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(totalBytes) },
    body: new Uint8Array(),
  }
  const largeAccepted: SerializedHttpResponse = {
    ...largeStart,
    headers: { ...largeStart.headers, 'x-antseed-video-delivered': '1' },
  }
  await serve(async (sent, callbacks) => {
    callbacks.onResponseStart!(largeStart, { streaming: true })
    for (let sentBytes = 0; sentBytes < totalBytes; sentBytes += chunk.length) {
      await callbacks.onResponseChunk!({ requestId: sent.requestId, data: chunk, done: false })
    }
    return largeAccepted
  }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 200)
    let receivedBytes = 0
    for await (const part of response.body!) receivedBytes += part.byteLength
    assert.equal(receivedBytes, totalBytes)
  })
})

test('enforces configured maxBytes on both declared content-length and chunked streams', async () => {
  const cap = 128 * 1024
  await serve(async (_sent, callbacks) => {
    callbacks.onResponseStart!({ ...start, headers: { 'content-type': 'video/mp4', 'content-length': String(cap + 1) } }, { streaming: true })
    return accepted
  }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 502)
    await response.arrayBuffer()
  }, undefined, undefined, new VideoDownloadSlots(6), { maxBytes: cap })

  const interrupted: string[] = []
  const chunk = Buffer.alloc(65536, 9)
  await serve(async (sent, callbacks) => {
    callbacks.onResponseStart!({ ...start, headers: { 'content-type': 'video/mp4' } }, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: chunk, done: false })
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: chunk, done: false })
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: Buffer.from([1]), done: false })
    return accepted
  }, async url => {
    await assert.rejects(async () => {
      const response = await fetch(url)
      await response.arrayBuffer()
    })
  }, undefined, by => { interrupted.push(by) }, new VideoDownloadSlots(6), { maxBytes: cap })
  assert.deepEqual(interrupted, ['seller'])
})

test('resets idle timeout on chunk progress, aborts on stall, and enforces total duration ceiling', async () => {
  const chunk = Buffer.alloc(1024, 3)
  const smallStart: SerializedHttpResponse = {
    requestId: request.requestId,
    statusCode: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(chunk.length * 4) },
    body: new Uint8Array(),
  }
  const smallAccepted: SerializedHttpResponse = {
    ...smallStart,
    headers: { ...smallStart.headers, 'x-antseed-video-delivered': '1' },
  }
  // 4 chunks spaced 30ms apart = 120ms > 60ms idle timeout: succeeds because each chunk resets idle timer.
  await serve(async (sent, callbacks) => {
    callbacks.onResponseStart!(smallStart, { streaming: true })
    for (let i = 0; i < 4; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 30))
      await callbacks.onResponseChunk!({ requestId: sent.requestId, data: chunk, done: false })
    }
    return smallAccepted
  }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 200)
    assert.equal((await response.arrayBuffer()).byteLength, chunk.length * 4)
  }, undefined, undefined, new VideoDownloadSlots(1), { idleTimeoutMs: 65, maxDurationMs: 1000 })

  // Stall before response start -> 504 seller_unreachable and frees slot.
  const stallSlots = new VideoDownloadSlots(1)
  await serve(async (_sent, _callbacks, signal) => {
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    return smallAccepted
  }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 504)
    const body = await response.json() as { status: string; retryable: boolean; error: { code: string } }
    assert.equal(body.status, 'seller_unreachable')
    assert.equal(body.retryable, true)
    assert.equal(body.error.code, 'video_download_failed')
  }, undefined, undefined, stallSlots, { idleTimeoutMs: 40, maxDurationMs: 1000 })
  assert.equal(stallSlots.take(), true)
  stallSlots.release()

  // Stall mid-stream after first chunk -> destroys response and reports seller drop.
  const stalledInterrupted: string[] = []
  await serve(async (sent, callbacks, signal) => {
    callbacks.onResponseStart!(smallStart, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: chunk, done: false })
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    return smallAccepted
  }, async url => {
    await assert.rejects(async () => {
      const response = await fetch(url)
      await response.arrayBuffer()
    })
  }, undefined, by => { stalledInterrupted.push(by) }, stallSlots, { idleTimeoutMs: 40, maxDurationMs: 1000 })
  assert.deepEqual(stalledInterrupted, ['seller'])
  assert.equal(stallSlots.take(), true)
  stallSlots.release()

  // Slow trickle stays under idle timeout but hits total duration ceiling.
  const trickleInterrupted: string[] = []
  await serve(async (sent, callbacks, signal) => {
    callbacks.onResponseStart!({ ...smallStart, headers: { 'content-type': 'video/mp4' } }, { streaming: true })
    for (let i = 0; i < 20; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
      if (signal.aborted) throw signal.reason
      await callbacks.onResponseChunk!({ requestId: sent.requestId, data: chunk, done: false })
    }
    return smallAccepted
  }, async url => {
    await assert.rejects(async () => {
      const response = await fetch(url)
      await response.arrayBuffer()
    })
  }, undefined, by => { trickleInterrupted.push(by) }, stallSlots, { idleTimeoutMs: 200, maxDurationMs: 90 })
  assert.deepEqual(trickleInterrupted, ['seller'])
  assert.equal(stallSlots.take(), true)
  stallSlots.release()
})

test('retires the job on permanent 413 video_too_large above seller limit, keeps it when only buyer limit is lower', async () => {
  const permanentBody = {
    error: {
      code: 'video_too_large',
      message: 'Video file size (700000000 bytes) exceeds seller download limit (536870912 bytes)',
      bytes: 700_000_000,
      max_bytes: 536_870_912,
      seller_max_bytes: 536_870_912,
    },
    retryable: false,
  }
  let retired = 0
  await serve(async sent => ({
    requestId: sent.requestId,
    statusCode: 413,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(permanentBody)),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 413)
    assert.equal(response.headers.get('x-antseed-video-job-retired'), '1')
    assert.deepEqual(await response.json(), permanentBody)
  }, async () => { retired += 1; return true })
  assert.equal(retired, 1)

  // If retirement cannot be persisted, return retryable unknown without retirement header so gateway keeps holding.
  await serve(async sent => ({
    requestId: sent.requestId,
    statusCode: 413,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(permanentBody)),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-antseed-video-job-retired'), null)
    const body = await response.json() as { status: string; retryable: boolean; error: { code: string } }
    assert.equal(body.status, 'unknown')
    assert.equal(body.retryable, true)
    assert.equal(body.error.code, 'video_status_unavailable')
  }, async () => false)

  // Buyer cap lower than seller cap: job stays active (not retired) so buyer can raise limit and retry.
  const buyerLimitedBody = {
    error: {
      code: 'video_too_large',
      message: 'Video file size (100000000 bytes) exceeds buyer download limit (67108864 bytes)',
      bytes: 100_000_000,
      max_bytes: 67_108_864,
      seller_max_bytes: 536_870_912,
    },
    retryable: false,
  }
  retired = 0
  await serve(async sent => ({
    requestId: sent.requestId,
    statusCode: 413,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(buyerLimitedBody)),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 413)
    assert.equal(response.headers.get('x-antseed-video-job-retired'), null)
    assert.deepEqual(await response.json(), buyerLimitedBody)
  }, async () => { retired += 1; return true })
  assert.equal(retired, 0)
})

test('handles mixed-case Content-Type and Retry-After headers on seller JSON responses', async () => {
  const permanentBody = {
    error: {
      code: 'video_too_large',
      message: 'Video file size (700000000 bytes) exceeds seller download limit (536870912 bytes)',
      bytes: 700_000_000,
      max_bytes: 536_870_912,
      seller_max_bytes: 536_870_912,
    },
    retryable: false,
  }
  let retired = 0
  await serve(async sent => ({
    requestId: sent.requestId,
    statusCode: 413,
    headers: { 'Content-Type': ' application/json; charset=utf-8 ' },
    body: Buffer.from(JSON.stringify(permanentBody)),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 413)
    assert.equal(response.headers.get('x-antseed-video-job-retired'), '1')
    assert.deepEqual(await response.json(), permanentBody)
  }, async () => { retired += 1; return true })
  assert.equal(retired, 1)

  const busy = { error: { code: 'video_download_busy', message: 'Too many concurrent video downloads; retry shortly' } }
  await serve(async sent => ({
    requestId: sent.requestId,
    statusCode: 429,
    headers: { 'Content-Type': 'Application/JSON; charset=utf-8', 'Retry-After': ' 7 ' },
    body: Buffer.from(JSON.stringify(busy)),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '7')
    assert.deepEqual(await response.json(), busy)
  })
})

test('cuts off a stream the buyer did not accept as the finished video, so it never ends like a delivery, and retires the job', async () => {
  let retired = 0
  await serve(async (sent, callbacks) => {
    callbacks.onResponseStart!(start, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: video, done: false })
    // A complete, well-formed stream that the buyer did not accept (too short or unreadable): not charged, not delivered.
    return start
  }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 200)
    await assert.rejects(response.arrayBuffer())
  }, async () => { retired += 1; return true })
  // It would only be rejected again: retired, so the next poll says it is gone and a gateway stops holding its price.
  assert.equal(retired, 1)
})

test('cuts off a good video whose delivery the buyer could not save, but keeps its job for another download', async () => {
  let retired = 0
  const interrupted: string[] = []
  const unrecorded: SerializedHttpResponse = { ...start, headers: { ...start.headers, 'x-antseed-video-delivered': 'unrecorded' } }
  await serve(async (sent, callbacks) => {
    callbacks.onResponseStart!(start, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: video, done: false })
    return unrecorded
  }, async url => {
    const response = await fetch(url)
    await assert.rejects(response.arrayBuffer())
  }, async () => { retired += 1; return true }, by => { interrupted.push(by) })
  assert.equal(retired, 0)
  // The seller delivered a good file: telemetry counts this buyer's failure, not the seller's.
  assert.deepEqual(interrupted, ['buyer'])
})

test('returns errors before a stream starts', async () => {
  for (const status of [404, 409, 410, 413, 429]) {
    await serve(async () => ({ ...start, statusCode: status }), async url => {
      const response = await fetch(url)
      assert.equal(response.status, status)
      await response.arrayBuffer()
    })
  }
})

test('rejects missing and oversized lengths', async () => {
  for (const length of ['', '4294967296']) {
    await serve(async (_request, callbacks) => {
      callbacks.onResponseStart!({ ...start, headers: { ...start.headers, 'content-length': length } }, { streaming: true })
      return start
    }, async url => {
      const response = await fetch(url)
      assert.equal(response.status, 502)
      await response.arrayBuffer()
    })
  }
})

test('destroys truncated streams instead of appending JSON, reported as a seller drop', async () => {
  const interrupted: string[] = []
  await serve(async (_request, callbacks) => {
    callbacks.onResponseStart!(start, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: request.requestId, data: video.subarray(0, 65536), done: false })
    throw new Error('upstream failed')
  }, async url => {
    await assert.rejects(async () => { const response = await fetch(url); await response.arrayBuffer() })
  }, undefined, by => { interrupted.push(by) })
  // Telemetry must count this as the seller failing, not the client cancelling.
  assert.deepEqual(interrupted, ['seller'])
})

test('propagates client disconnect to the single download request', async () => {
  const interrupted: string[] = []
  let cancelled!: () => void
  const cancellation = new Promise<void>(resolve => { cancelled = resolve })
  await serve(async (_request, callbacks, signal) => {
    callbacks.onResponseStart!(start, { streaming: true })
    await callbacks.onResponseChunk!({ requestId: request.requestId, data: video.subarray(0, 65536), done: false })
    await new Promise<void>(resolve => signal.addEventListener('abort', () => { cancelled(); resolve() }, { once: true }))
    return start
  }, async url => {
    const response = await fetch(url)
    await response.body!.cancel()
    await cancellation
  }, undefined, by => { interrupted.push(by) })
  await new Promise(resolve => setImmediate(resolve))
  // The client left: a cancellation, not a seller drop.
  assert.deepEqual(interrupted, ['cancelled'])
})

test('forwards a POST download body and passes JSON status answers through', async () => {
  const body = Buffer.from('{"model":"wan-2.5","queue_id":"q"}')
  const venice: SerializedHttpRequest = { requestId: 'venice', method: 'POST', path: '/api/v1/video/retrieve', headers: {}, body }
  let sentBody: Uint8Array | undefined
  const server = createServer((_incoming, response) => {
    void downloadVideo(venice, response, async sent => {
      sentBody = sent.body
      return { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"status":"PROCESSING"}') }
    }, new AbortController().signal, new VideoDownloadSlots(6))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { status: 'processing', upstream_status: 'PROCESSING' })
    assert.deepEqual(Buffer.from(sentBody!), body)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('passes seller JSON errors below 500 through unchanged', async () => {
  await serve(async sent => ({
    requestId: sent.requestId, statusCode: 404, headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ error: { code: 'resource_not_found', message: 'Video job not found' } })),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 404)
    assert.deepEqual(await response.json(), { error: { code: 'resource_not_found', message: 'Video job not found' } })
  })
})

test('passes a busy seller\'s Retry-After on with its 429', async () => {
  const busy = { error: { code: 'video_download_busy', message: 'Too many concurrent video downloads; retry shortly' } }
  await serve(async sent => ({
    requestId: sent.requestId, statusCode: 429, headers: { 'content-type': 'application/json', 'retry-after': '5' },
    body: Buffer.from(JSON.stringify(busy)),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '5')
    assert.deepEqual(await response.json(), busy)
  })
})

test('answers a retryable 429 with Retry-After while every download slot is taken, and frees the slot when a transfer ends', async () => {
  const slots = new VideoDownloadSlots(2)
  const releases: Array<() => void> = []
  let sellerCalls = 0
  await serve(async (sent, callbacks) => {
    sellerCalls += 1
    callbacks.onResponseStart!(start, { streaming: true })
    // The transfer holds its slot until the test lets it finish.
    await new Promise<void>(resolve => releases.push(resolve))
    await callbacks.onResponseChunk!({ requestId: sent.requestId, data: video, done: false })
    return accepted
  }, async url => {
    const first = fetch(url)
    const second = fetch(url)
    while (releases.length < 2) await new Promise(resolve => setImmediate(resolve))
    const busy = await fetch(url)
    assert.equal(busy.status, 429)
    assert.equal(busy.headers.get('retry-after'), '5')
    assert.deepEqual(await busy.json(), {
      retryable: true,
      error: { code: 'video_download_busy', message: 'This buyer is downloading as many videos as it allows at once; retry shortly' },
    })
    assert.equal(sellerCalls, 2, 'a busy retrieve never reaches the seller')
    releases.shift()!()
    assert.equal((await first).status, 200)
    await (await first).arrayBuffer()
    // The finished transfer gave its slot back.
    const third = fetch(url)
    while (releases.length < 2) await new Promise(resolve => setImmediate(resolve))
    for (const release of releases.splice(0)) release()
    for (const response of [await second, await third]) {
      assert.equal(response.status, 200)
      assert.equal((await response.arrayBuffer()).byteLength, video.length)
    }
  }, undefined, undefined, slots)
})

test('frees the download slot when the seller cannot be reached', async () => {
  const slots = new VideoDownloadSlots(1)
  await serve(async () => { throw new Error('unreachable') }, async url => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetch(url)
      assert.equal(response.status, 502)
      assert.equal((await response.json() as { error: { code: string } }).error.code, 'video_download_failed')
    }
  }, undefined, undefined, slots)
})

test('reports a reachable seller that cannot read the job state as unknown, not 502', async () => {
  const sellerError = (statusCode: number, code: string): SerializedHttpResponse => ({
    requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ error: { code, message: 'internal detail' } })),
  })
  for (const [statusCode, code, expectedCode] of [
    [502, 'video_status_unavailable', 'video_status_unavailable'],
    [502, 'video_download_failed', 'video_download_failed'],
    [504, 'video_download_failed', 'video_download_failed'],
    [503, 'resource_ownership_unavailable', 'resource_ownership_unavailable'],
    [502, 'video_too_large', 'video_too_large'],
    [500, 'secret_internal_code', 'video_status_unavailable'],
  ] as const) {
    await serve(async () => sellerError(statusCode, code), async url => {
      const response = await fetch(url)
      assert.equal(response.status, 200)
      const body = await response.json() as { status: string, retryable: boolean, error: { code: string } }
      assert.equal(body.status, 'unknown')
      assert.equal(body.retryable, true)
      assert.equal(body.error.code, expectedCode)
    })
  }
})

test('maps every seller status word to one vocabulary', async () => {
  for (const [upstream, expected] of [
    ['IN_QUEUE', 'processing'], ['IN_PROGRESS', 'processing'], ['QUEUED', 'processing'],
    ['FAILED', 'failed'], ['CANCELLED', 'failed'], ['error', 'failed'],
  ] as const) {
    await serve(async sent => ({
      requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ status: upstream, error: 'reason' })),
    }), async url => {
      const response = await fetch(url)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { status: expected, upstream_status: upstream, error: 'reason' })
    })
  }
})

test('reports a completed status without an MP4 as failed', async () => {
  await serve(async sent => ({
    requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ status: 'completed', video_url: '/v1/video/file/job-1' })),
  }), async url => {
    const response = await fetch(url)
    assert.equal(response.status, 200)
    const body = await response.json() as { status: string, upstream_status: string, video_url?: string, error: { code: string } }
    assert.equal(body.status, 'failed')
    assert.equal(body.upstream_status, 'completed')
    assert.equal(body.error.code, 'video_not_delivered')
    assert.equal(body.video_url, undefined)
  })
})

test('reports an unreachable seller as seller_unreachable and keeps the job', async () => {
  await serve(async () => { throw new Error('Connection to peer failed during request') }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 502)
    const body = await response.json() as { status: string, retryable: boolean, error: { code: string } }
    assert.equal(body.status, 'seller_unreachable')
    assert.equal(body.retryable, true)
    assert.equal(body.error.code, 'video_download_failed')
  })
})

test('reports a broken stream start from a reachable seller as a failed download', async () => {
  await serve(async (_request, callbacks) => {
    callbacks.onResponseStart!({ ...start, headers: { 'content-type': 'text/html' } }, { streaming: true })
    return start
  }, async url => {
    const response = await fetch(url)
    assert.equal(response.status, 502)
    const body = await response.json() as { status?: string, error: { code: string } }
    assert.equal(body.status, undefined)
    assert.equal(body.error.code, 'video_download_failed')
  })
})
