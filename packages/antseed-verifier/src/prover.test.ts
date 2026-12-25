import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import prover from './prover.js'
import { decodeAttestResponse, encodeAttestRequest } from './shared.js'
import { PROVIDER_CLAIMS_CAP_ID } from './caps/provider-claims.js'
import { decodeTeeTdxEvidence } from './caps/tee-tdx.js'

/**
 * Seller-side opt-in semantics: the prover offers only the capabilities that the buyer
 * requests and this seller supports. It omits everything else instead of a failure. A
 * commit to the verifier does not commit to every claim.
 */

const PEER = 'ab'.repeat(20)
const NONCE = randomBytes(32)
const PROVIDER_TEE = 'seller-provider-tee-genuine'

const CLAIMS_DOC = new TextEncoder().encode(JSON.stringify({
  version: 1,
  claims: { 'model-id': 'llama-3.1-70b' },
}))

const ENV_KEYS = [
  'ANTSEED_TEE_PEER_ID',
  'ANTSEED_VERIFIER_SIGNING_KEY',
  'ANTSEED_VERIFIER_NODE_TEE',
  'ANTSEED_VERIFIER_DSTACK_SOCKET',
  'ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL',
  'ANTSEED_VERIFIER_PROVIDER_TEE_FIELD',
  'ANTSEED_VERIFIER_PROVIDER_GPU_FIELD',
  'ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD',
  'ANTSEED_VERIFIER_PROVIDER_BINDING_SCHEME',
  'ANTSEED_VERIFIER_PROVIDER_BINDING_PUBKEY_FIELD',
  'ANTSEED_VERIFIER_PROVIDER_ADAPTER',
  'CHUTES_API_KEY',
  'CHUTES_CHUTE',
] as const
let saved: Record<string, string | undefined>

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  process.env['ANTSEED_TEE_PEER_ID'] = PEER
  process.env['ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL'] = 'https://prov.example/att/{nonce}'
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      quote: Buffer.from(randomBytes(64)).toString('base64'),
      claims_doc: Buffer.from(CLAIMS_DOC).toString('base64'),
    }),
  })))
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  vi.unstubAllGlobals()
})

async function attest(caps: string[]): Promise<Record<string, Uint8Array>> {
  const resp = await prover.prove({
    method: 'POST',
    path: '/_antseed/attest/antseed-verifier',
    headers: { 'content-type': 'application/json' },
    body: encodeAttestRequest(NONCE, caps),
  })
  expect(resp.statusCode).toBe(200)
  return decodeAttestResponse(resp.body)
}

describe('prover — provider-claims opt-in', () => {
  it('offers seller-provider-claims (verbatim doc bytes) when the claims field is configured', async () => {
    process.env['ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD'] = 'claims_doc'
    const evidence = await attest([PROVIDER_TEE, PROVIDER_CLAIMS_CAP_ID])
    expect(evidence[PROVIDER_TEE]).toBeDefined()
    expect(Buffer.from(evidence[PROVIDER_CLAIMS_CAP_ID]!).equals(CLAIMS_DOC)).toBe(true)
  })

  it('omits seller-provider-claims when the claims field is not configured', async () => {
    delete process.env['ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD']
    const evidence = await attest([PROVIDER_TEE, PROVIDER_CLAIMS_CAP_ID])
    expect(evidence[PROVIDER_TEE]).toBeDefined()
    expect(evidence[PROVIDER_CLAIMS_CAP_ID]).toBeUndefined()
  })

  it('omits any capability the buyer did not request, even when configured', async () => {
    process.env['ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD'] = 'claims_doc'
    const evidence = await attest([PROVIDER_TEE])
    expect(evidence[PROVIDER_CLAIMS_CAP_ID]).toBeUndefined()
  })
})

describe('prover — in-process provider adapter', () => {
  it('chutes adapter fetches provider evidence in-process and binds it under seller-provider-tee-genuine', async () => {
    delete process.env['ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL'] // use the adapter path only
    process.env['ANTSEED_VERIFIER_PROVIDER_ADAPTER'] = 'chutes'
    process.env['CHUTES_API_KEY'] = 'k'
    process.env['CHUTES_CHUTE'] = 'mychute'
    const quoteBytes = randomBytes(64)
    // Chutes serves the pubkey and the quote from two endpoints; the adapter joins them.
    vi.stubGlobal('fetch', vi.fn(async (u: string) => ({
      ok: true,
      status: 200,
      json: async () => String(u).includes('/e2e/instances/')
        ? { instances: [{ instance_id: 'i-1', e2e_pubkey: 'cHVia2V5' }] }
        : { evidence: [{ instance_id: 'i-1', quote: Buffer.from(quoteBytes).toString('base64') }] },
    })))
    const evidence = await attest([PROVIDER_TEE])
    expect(evidence[PROVIDER_TEE]).toBeDefined()
    const { quote, binding } = decodeTeeTdxEvidence(evidence[PROVIDER_TEE]!)
    expect(Buffer.from(quote).equals(quoteBytes)).toBe(true)
    expect(binding?.scheme).toBe('nonce-pubkey-sha256-v1')
    expect(binding?.ingredients.e2ePubkey).toBe('cHVia2V5')
  })

  it('unknown adapter id omits the provider caps (not a hard failure)', async () => {
    delete process.env['ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL']
    process.env['ANTSEED_VERIFIER_PROVIDER_ADAPTER'] = 'nope'
    const evidence = await attest([PROVIDER_TEE])
    expect(evidence[PROVIDER_TEE]).toBeUndefined()
  })
})

describe('prover — collection summary log', () => {
  it('logs which caps collected evidence and which were skipped', async () => {
    // node-tee has no configfs in the test env, so it is skipped; provider-tee collects via the stub.
    const [lines] = await linesPerRound([{ caps: ['seller-node-tee-genuine', PROVIDER_TEE] }])
    const summary = lines!.find((w) => w.includes('attest: collected'))
    expect(summary).toBeDefined()
    expect(summary).toMatch(/collected \[[^\]]*seller-provider-tee-genuine/)
    expect(summary).toMatch(/skipped \[[^\]]*seller-node-tee-genuine/)
  })

  /** The lines each round writes, for a prover that has not logged anything yet. */
  async function linesPerRound(rounds: Array<{ caps: string[]; bindChannel?: boolean; before?: () => void }>): Promise<string[][]> {
    vi.resetModules()
    const { default: fresh } = await import('./prover.js')
    const spy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      const lines: string[][] = []
      for (const { caps, bindChannel, before } of rounds) {
        before?.()
        spy.mockClear()
        const resp = await fresh.prove({
          method: 'POST',
          path: '/_antseed/attest/antseed-verifier',
          headers: {},
          body: encodeAttestRequest(randomBytes(32), caps, bindChannel),
        })
        expect(resp.statusCode).toBe(200)
        lines.push(spy.mock.calls.map((c) => String(c[0])))
      }
      return lines
    } finally {
      spy.mockRestore()
    }
  }

  it('writes an unchanged outcome once, not on every attestation', async () => {
    // Off-TEE, the node cap's reason names a random configfs entry, so its text differs every round.
    const caps = ['seller-node-tee-genuine', PROVIDER_TEE, PROVIDER_CLAIMS_CAP_ID]
    const [first, ...later] = await linesPerRound([{ caps }, { caps }, { caps }])
    expect(first).toHaveLength(3)
    expect(later).toEqual([[], []])
  })

  /** Answers the node cap's local service (the launcher or the dstack agent) in place of its socket. */
  async function linesPerReply(source: string, replies: Array<() => { status: number; body: string }>): Promise<string[][]> {
    process.env['ANTSEED_VERIFIER_NODE_TEE'] = source
    let reply = replies[0]!
    vi.doMock('./collect/unix-http.js', () => ({ postUnix: async () => reply() }))
    try {
      return await linesPerRound(replies.map((r) => ({ caps: ['seller-node-tee-genuine'], before: () => { reply = r } })))
    } finally {
      vi.doUnmock('./collect/unix-http.js')
    }
  }

  it('ignores the reply quoted after an HTTP status, but not a new status', async () => {
    const word = () => Array.from(randomBytes(8), (b) => String.fromCharCode(97 + (b % 26))).join('')
    const lines = await linesPerReply('confidential-space', [
      () => ({ status: 500, body: `{"id":"${word()}","time":"${new Date().toISOString()}"}` }),
      () => ({ status: 500, body: `request ${word()}\n${randomBytes(2).toString('hex')}` }),
      () => ({ status: 503, body: word() }),
    ])
    expect(lines.map((r) => r.length)).toEqual([2, 0, 2])
    expect(lines[0]!.join('')).toContain('HTTP 500: {"id":')
  })

  it('writes a failure in another step, though both replies are not JSON', async () => {
    const lines = await linesPerReply('dstack', [
      () => ({ status: 200, body: 'busy' }),
      () => ({ status: 200, body: JSON.stringify({ quote: '00', event_log: 'busy' }) }),
    ])
    expect(lines.map((r) => r.length)).toEqual([2, 2])
  })

  it('writes a new status when a configured name contains "JSON"', async () => {
    process.env['ANTSEED_VERIFIER_PROVIDER_ADAPTER'] = 'chutes'
    process.env['CHUTES_API_KEY'] = 'k'
    process.env['CHUTES_CHUTE'] = 'my-JSON-chute'
    delete process.env['ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL']
    const fail = (status: number) => () => { vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status }))) }
    const caps = [PROVIDER_TEE]
    const lines = await linesPerRound([{ caps, before: fail(500) }, { caps }, { caps, before: fail(503) }])
    expect(lines[0]!.join('')).toContain('my-JSON-chute HTTP 500')
    expect(lines[1]).toEqual([])
    expect(lines[2]!.join('')).toContain('my-JSON-chute HTTP 503')
  })

  it('ignores the nonce in a URL and the size of a reply that is too large', async () => {
    process.env['ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD'] = 'claims_doc'
    const caps = [PROVIDER_CLAIMS_CAP_ID]
    let size = 5_000_000
    const large = () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ 'content-length': `${size++}` }) })))
    }
    const badUrl = () => {
      vi.unstubAllGlobals()
      process.env['ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL'] = 'no-host/{nonce}'
    }
    const lines = await linesPerRound([{ caps, before: large }, { caps, before: large }, { caps, before: badUrl }, { caps }])
    expect(lines.map((r) => r.length)).toEqual([2, 0, 2, 0])
    expect(lines[2]!.join('')).toMatch(/no-host\/[0-9a-f]{64}/)
  })

  it('writes one failure for a service that answers with text in place of JSON', async () => {
    const caps = [PROVIDER_TEE]
    const answer = (text: () => string) => () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => JSON.parse(text()) })))
    }
    const id = () => randomBytes(8).toString('hex')
    const lines = await linesPerRound([
      { caps, before: answer(() => `Request ${id()} failed`) },
      { caps, before: answer(() => `Request a${id()} failed`) },
      { caps, before: answer(() => `a${id()}`) },
      { caps, before: answer(() => `1x${id()}`) },
      { caps, before: answer(() => `x${id().slice(0, 8)} HTTP 502`) },
      { caps, before: answer(() => '{}') },
    ])
    expect(lines.map((r) => r.length)).toEqual([2, 0, 0, 0, 0, 2])
  })

  it('writes the outcome again when it changes, and when it changes back', async () => {
    const caps = [PROVIDER_TEE]
    const field = 'ANTSEED_VERIFIER_PROVIDER_TEE_FIELD'
    const lines = await linesPerRound([
      { caps },
      { caps, before: () => { process.env[field] = 'missing' } },
      { caps },
      { caps, before: () => { delete process.env[field] } },
    ])
    expect(lines.map((round) => round.length)).toEqual([1, 2, 0, 1])
    expect(lines[1]!.join('')).toContain('has no base64 quote at "missing"')
  })

  it('keeps quiet when buyers that ask for different capabilities take turns', async () => {
    const a = { caps: [PROVIDER_TEE] }
    const b = { caps: [PROVIDER_CLAIMS_CAP_ID] }
    const lines = await linesPerRound([a, b, a, b])
    expect(lines.map((round) => round.length)).toEqual([1, 2, 0, 0])
  })

  it('keeps bound and unbound requests apart only when they ask for the node quote', async () => {
    // Without the seller node's header, a request that asks for a bound quote gets no node quote.
    const node = { caps: ['seller-node-tee-genuine'] }
    const provider = { caps: [PROVIDER_TEE] }
    const lines = await linesPerRound([
      node, { ...node, bindChannel: true }, node, { ...node, bindChannel: true },
      provider, { ...provider, bindChannel: true },
    ])
    expect(lines.map((round) => round.length)).toEqual([2, 2, 0, 0, 1, 0])
  })
})
