import { describe, it, expect, vi, afterEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import { collectViaHttp, collectJsonFieldViaHttp } from './http.js'

const NONCE = randomBytes(32)
const HEX = Buffer.from(NONCE).toString('hex')

/** Stub fetch: capture the URL and return a JSON body. */
function stubFetch(body: unknown, status = 200): { seenUrl: () => string } {
  let url = ''
  vi.stubGlobal('fetch', vi.fn(async (u: string) => {
    url = u
    return new Response(JSON.stringify(body), { status })
  }))
  return { seenUrl: () => url }
}

afterEach(() => vi.unstubAllGlobals())

describe('collectViaHttp', () => {
  it('substitutes {nonce} with the hex nonce and extracts a flat FIELD', async () => {
    const quote = randomBytes(96)
    const f = stubFetch({ quote: Buffer.from(quote).toString('base64') })
    const out = await collectViaHttp('https://x.example/att/{nonce}', NONCE, 'quote')
    expect(f.seenUrl()).toBe(`https://x.example/att/${HEX}`)
    expect(Buffer.from(out).equals(quote)).toBe(true)
  })

  it('extracts a nested dot-path FIELD', async () => {
    const quote = randomBytes(64)
    stubFetch({ data: { quote: Buffer.from(quote).toString('base64') } })
    const out = await collectViaHttp('https://x.example/att', NONCE, 'data.quote')
    expect(Buffer.from(out).equals(quote)).toBe(true)
  })

  it('throws on a non-2xx response', async () => {
    stubFetch({}, 503)
    await expect(collectViaHttp('https://x.example/att', NONCE, 'quote')).rejects.toThrow(/HTTP 503/)
  })

  it('throws when the FIELD is absent', async () => {
    stubFetch({ nope: 'x' })
    await expect(collectViaHttp('https://x.example/att', NONCE, 'quote')).rejects.toThrow(/no base64 quote at "quote"/)
  })
})

describe('evidence response limits', () => {
  it('stops reading past 4 MiB when the endpoint declares no size, and refuses a declared one', async () => {
    let pulled = 0
    let cancelled = false
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20)) },
      cancel() { cancelled = true },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(endless)))
    await expect(collectViaHttp('https://x.example/att', NONCE, 'quote')).rejects.toThrow(/larger than 4194304 bytes/)
    expect(pulled).toBeLessThan(10)
    expect(cancelled).toBe(true)

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'content-length': '4194305' } })))
    await expect(collectViaHttp('https://x.example/att', NONCE, 'quote')).rejects.toThrow(/larger than/)
  })

  it('reads JSON that starts with a byte order mark, and holds it to the same rules', async () => {
    const answer = (body: string) => vi.stubGlobal('fetch', vi.fn(async () => new Response(new TextEncoder().encode(`\uFEFF${body}`))))
    answer('{"quote":"AAAA"}')
    expect(await collectViaHttp('https://x.example/att', NONCE, 'quote')).toEqual(new Uint8Array(3))
    answer('{"quote":"AAAA","quote":"BBBB"}')
    await expect(collectViaHttp('https://x.example/att', NONCE, 'quote')).rejects.toThrow(/repeats the key/)
    answer(' '.repeat(4 * 1024 * 1024))
    await expect(collectViaHttp('https://x.example/att', NONCE, 'quote')).rejects.toThrow(/larger than 4194304 bytes/)
  })

  it('refuses a repeated key and never follows a redirect', async () => {
    const fetch = vi.fn(async () => new Response('{"quote":"AAAA","quote":"BBBB"}'))
    vi.stubGlobal('fetch', fetch)
    await expect(collectViaHttp('https://x.example/att', NONCE, 'quote')).rejects.toThrow(/repeats the key/)
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'error' }))
  })
})

describe('collectJsonFieldViaHttp', () => {
  it('extracts a structured field and preserves it as JSON bytes', async () => {
    const gpu = { arch: 'HOPPER', evidence_list: [{ evidence: 'e', certificate: 'c' }] }
    const f = stubFetch({ gpu_evidence: gpu })
    const out = await collectJsonFieldViaHttp('https://x.example/att/{nonce}', NONCE, 'gpu_evidence')
    expect(f.seenUrl()).toBe(`https://x.example/att/${HEX}`)
    expect(JSON.parse(new TextDecoder().decode(out))).toEqual(gpu)
  })

  it('throws when the field is absent', async () => {
    stubFetch({ nope: 'x' })
    await expect(collectJsonFieldViaHttp('https://x.example/att', NONCE, 'gpu_evidence')).rejects.toThrow(/no value at "gpu_evidence"/)
  })
})
