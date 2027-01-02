import { createHash, type KeyObject } from 'node:crypto'
import { createRequire } from 'node:module'
import { describe, it, expect } from 'vitest'
import record from './image-build.fixture.json' with { type: 'json' }
import records from './provider-code.fixture.json' with { type: 'json' }
import { IMAGE_BUILD, IMAGES_BUILT_AFTER, composeImageDigest, githubRecords, imageBuildRecord, lookupCache, tokenImageDigest, verifyImageBuild } from './image-provenance.js'

/** The build record GitHub serves for TEE seller image 0.1.234 (attestation of the Publish TEE seller image workflow on main). */
const DIGEST = 'sha256:74972a3ce21531fcfc4bdd48a3cac95d20afe39f234cb7c472fae2e004e605bc'
const policy = { ...IMAGE_BUILD, builtAfter: IMAGES_BUILT_AFTER }

describe('verifyImageBuild', () => {
  it('approves the image a build record from the workflow on main names, offline', async () => {
    expect(await verifyImageBuild(record)).toEqual({ images: [{ version: 'built 2026-11-07 from 2a3bd77', digest: DIGEST }] })
  })

  it('verifies where crypto names no default digest for EC keys, as in Electron', async () => {
    // Sigstore checks the log's signature without naming a digest. OpenSSL then uses SHA-256;
    // BoringSSL, which Electron's Node uses, throws, so the desktop's buyer approved no image.
    const crypto = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto')
    const verify = crypto.verify
    crypto.verify = ((algorithm: string | null | undefined, data: Buffer, key: KeyObject, signature: Buffer) => {
      if (algorithm == null && key.asymmetricKeyType === 'ec') throw new Error('NO_DEFAULT_DIGEST')
      return verify(algorithm, data, key, signature)
    }) as typeof crypto.verify
    try {
      expect(await verifyImageBuild(record)).toEqual({ images: [{ version: 'built 2026-11-07 from 2a3bd77', digest: DIGEST }] })
    } finally {
      crypto.verify = verify
    }
  })

  it('rejects a record from another workflow or branch', async () => {
    const other = await verifyImageBuild(record, { ...policy, workflow: IMAGE_BUILD.workflow.replace('refs/heads/main', 'refs/heads/dev') })
    expect(other).toMatchObject({ error: expect.stringMatching(/does not verify/) })
    // The whole name must match: a workflow name that only starts the same is another workflow.
    const prefix = await verifyImageBuild(record, { ...policy, workflow: IMAGE_BUILD.workflow.replace('/main', '/mai') })
    expect(prefix).toMatchObject({ error: expect.stringMatching(/does not verify/) })
  })

  it('rejects a record whose statement was changed after signing', async () => {
    const payload = Buffer.from(record.dsseEnvelope.payload, 'base64').toString().replace(DIGEST.slice(7, 15), '00000000')
    const tampered = { ...record, dsseEnvelope: { ...record.dsseEnvelope, payload: Buffer.from(payload).toString('base64') } }
    expect(await verifyImageBuild(tampered)).toMatchObject({ error: expect.stringMatching(/does not verify/) })
  })

  it('dates the build by its signing certificate, not by a log entry time the seller could add', async () => {
    const [entry] = record.verificationMaterial.tlogEntries
    const { inclusionPromise: _p, ...proofOnly } = entry!
    const forged = { ...record, verificationMaterial: { ...record.verificationMaterial, tlogEntries: [{ ...proofOnly, integratedTime: '1900000000' }, entry] } }
    expect(await verifyImageBuild(forged, { ...policy, builtAfter: '2026-11-08T00:00:00Z' })).toMatchObject({ error: expect.stringMatching(/built before|does not verify/) })
  })

  it('rejects an image built before the cutoff, and anything that is not a record', async () => {
    expect(await verifyImageBuild(record, { ...policy, builtAfter: '2026-11-08T00:00:00Z' })).toEqual({ error: 'image was built before 2026-11-08T00:00:00Z' })
    expect(await verifyImageBuild(record, { ...policy, image: 'ghcr.io/other/image' })).toEqual({ error: 'build record names no ghcr.io/other/image image' })
    expect(await verifyImageBuild({ hello: 'world' })).toMatchObject({ error: expect.stringMatching(/does not verify/) })
  })
})

describe('the seller image digest', () => {
  it('is read from a dstack app compose that pins one service by digest', () => {
    const app = (image: string) => JSON.stringify({ docker_compose_file: JSON.stringify({ services: { seller: { image } } }) })
    expect(composeImageDigest(app(`ghcr.io/antseed/tee-seller@${DIGEST}`))).toBe(DIGEST)
    expect(composeImageDigest(app('ghcr.io/antseed/tee-seller:0.1.234'))).toBeUndefined()
    expect(composeImageDigest('not json')).toBeUndefined()
  })

  it('is read from a Confidential Space token', () => {
    const token = (claims: unknown) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`
    expect(tokenImageDigest(token({ submods: { container: { image_digest: DIGEST } } }))).toBe(DIGEST)
    expect(tokenImageDigest(token({ submods: {} }))).toBeUndefined()
    expect(tokenImageDigest('garbage')).toBeUndefined()
  })
})

describe('lookupCache', () => {
  it('shares one retry among callers that find the same expired failure', async () => {
    const remember = lookupCache<string>(2)
    let lookups = 0
    const lookup = async () => { if (++lookups === 1) throw new Error('down'); return 'found' }
    await expect(remember('a', lookup, 0)).rejects.toThrow('down')
    expect(await Promise.all([1, 2, 3].map(() => remember('a', lookup, 11 * 60_000)))).toEqual(['found', 'found', 'found'])
    expect(lookups).toBe(2)
  })

  it('waits longer after each failure, up to ten minutes', async () => {
    const remember = lookupCache<string>(2, 10_000)
    let lookups = 0
    const lookup = async () => { lookups++; throw new Error('down') }
    let now = 0
    await expect(remember('a', lookup, now)).rejects.toThrow('down')
    for (const seconds of [10, 20, 40, 80, 160, 320, 600, 600]) {
      const before = lookups
      await expect(remember('a', lookup, now + seconds * 1_000 - 1)).rejects.toThrow('down')
      expect(lookups).toBe(before)
      now += seconds * 1_000
      await expect(remember('a', lookup, now)).rejects.toThrow('down')
      expect(lookups).toBe(before + 1)
    }
  })

  it('drops the least recently used key, and does not touch the seller image records', async () => {
    const digest = `sha256:${'7'.repeat(64)}`
    let calls = 0
    const once = (async () => { calls++; return new Response(JSON.stringify({ attestations: [{ bundle: { a: 1 } }] })) }) as unknown as typeof fetch
    await imageBuildRecord(digest, once)
    const before = calls
    const remember = lookupCache<string>(2)
    const lookups: string[] = []
    const get = (key: string) => remember(key, async () => { lookups.push(key); return key })
    for (const key of ['a', 'b', 'a', 'c', 'a', 'b']) await get(key)
    expect(lookups).toEqual(['a', 'b', 'c', 'b'])
    for (let i = 0; i < 100; i++) await get(`boot ${i}`)
    expect(await imageBuildRecord(digest, once)).toEqual({ a: 1 })
    expect(calls).toBe(before)
  })
})

describe('githubRecords', () => {
  const DIGEST_8 = `sha256:${'8'.repeat(64)}`
  /** Every record of these pages, and the addresses asked for. The last page repeats. */
  const read = async (...pages: { body: string | ReadableStream; link?: string }[]) => {
    const urls: string[] = []
    const fetchImpl = (async (url: string) => {
      const { body, link } = pages[Math.min(urls.length, pages.length - 1)]!
      urls.push(url)
      return new Response(body, link ? { headers: { link } } : {})
    }) as unknown as typeof fetch
    const found: unknown[] = []
    for await (const one of githubRecords('example/repo', DIGEST_8, 'https://example.com/type', fetchImpl)) found.push(one)
    return { found, urls }
  }
  const page = (...ids: number[]) => JSON.stringify({ attestations: ids.map((id) => ({ bundle: { id } })) })
  const next = (cursor: string, base = `https://api.github.com/repositories/1/attestations/${DIGEST_8}`) => `<${base}?after=${cursor}>; rel="next", <https://docs.github.com/>; rel="deprecation"`

  it('reads a full page of real records', async () => {
    const body = JSON.stringify({ attestations: Array.from({ length: 30 }, () => ({ bundle: records.phala })) })
    expect(body.length).toBeGreaterThan(256 * 1024)
    expect((await read({ body })).found).toEqual(Array.from({ length: 30 }, () => records.phala))
  })

  it('stops reading an answer that is too large, also without a declared length', async () => {
    let sent = 0
    const endless = new ReadableStream({ pull: (c) => { sent += 64 * 1024; c.enqueue(new Uint8Array(64 * 1024)) } })
    await expect(read({ body: endless })).rejects.toThrow(/too large/)
    expect(sent).toBeLessThan(2 * 1024 * 1024)
  })

  it('follows the cursor to the next page, at the same address, and stops after a few', async () => {
    const two = await read({ body: page(1), link: next('a%26b') }, { body: page(2) })
    expect(two.found).toEqual([{ id: 1 }, { id: 2 }])
    const first = `https://api.github.com/repos/example/repo/attestations/${DIGEST_8}?predicate_type=https%3A%2F%2Fexample.com%2Ftype`
    expect(two.urls).toEqual([first, `${first}&after=a%26b`])
    expect((await read(...[1, 2, 3, 4, 5, 6].map((id) => ({ body: page(id), link: next(`${id}`) })))).found).toHaveLength(5)
  })

  it('stops at an empty cursor, or one it has followed before', async () => {
    expect((await read({ body: page(1), link: next('') })).urls).toHaveLength(1)
    expect((await read({ body: page(1), link: next('again') })).urls).toHaveLength(2)
    expect((await read(...['a', 'b', 'a'].map((cursor) => ({ body: page(1), link: next(cursor) })))).urls).toHaveLength(3)
  })

  it('ends the list at a link that leads anywhere else', async () => {
    for (const base of [
      `https://evil.example/repositories/1/attestations/${DIGEST_8}`,
      `http://api.github.com/repositories/1/attestations/${DIGEST_8}`,
      `https://api.github.com.evil.example/attestations/${DIGEST_8}`,
      `https://api.github.com/repositories/1/attestations/sha256:${'9'.repeat(64)}`,
      'https://api.github.com/user',
      'not a url',
    ]) expect((await read({ body: page(1), link: next('x', base) })).urls, base).toHaveLength(1)
  })
})

describe('imageBuildRecord', () => {
  const answer = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  const blob = JSON.stringify(record)
  const blobDigest = `sha256:${createHash('sha256').update(blob).digest('hex')}`
  const registry = 'https://ghcr.io/v2/antseed/tee-seller'
  /** GHCR serving the record the way the publish workflow pushes it, and GitHub's API answering `github`. */
  const routes = (digest: string, github: () => Response, { bundle = blob, hasRecord = true, layer = blobDigest } = {}) => {
    const urls: string[] = []
    const fetchImpl = (async (url: string) => {
      urls.push(url)
      if (url.startsWith('https://ghcr.io/token')) return answer(200, { token: 't' })
      if (url === `${registry}/manifests/${digest.replace(':', '-')}`) {
        if (!hasRecord) return answer(404, {})
        return answer(200, { manifests: [
          { digest: 'sha256:sbom', artifactType: 'application/spdx+json' },
          { digest: 'sha256:prov', artifactType: 'application/vnd.dev.sigstore.bundle.v0.3+json', annotations: { 'dev.sigstore.bundle.predicateType': 'https://slsa.dev/provenance/v1' } },
        ] })
      }
      if (url === `${registry}/manifests/sha256:prov`) return answer(200, { layers: [{ mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json', digest: layer }] })
      if (url === `${registry}/blobs/${layer}`) return answer(200, bundle)
      if (url.startsWith('https://api.github.com/')) return github()
      return answer(404, {})
    }) as unknown as typeof fetch
    return { urls, fetchImpl }
  }
  const githubRecord = () => answer(200, { attestations: [{ bundle: { from: 'github' } }] })

  it('fetches the record from the image registry once per digest', async () => {
    const digest = `sha256:${'1'.repeat(64)}`
    const { urls, fetchImpl } = routes(digest, githubRecord)
    expect(await imageBuildRecord(digest, fetchImpl, 0)).toEqual(record)
    expect(await imageBuildRecord(digest, fetchImpl, 3_600_000)).toEqual(record)
    expect(urls.filter((u) => u.startsWith('https://api.github.com/'))).toEqual([])
    expect(urls.filter((u) => u.includes('/blobs/'))).toHaveLength(1)
  })

  it("falls back to GitHub's attestations API when the registry has no record or a corrupted one", async () => {
    const missing = `sha256:${'4'.repeat(64)}`
    expect(await imageBuildRecord(missing, routes(missing, githubRecord, { hasRecord: false }).fetchImpl, 0)).toEqual({ from: 'github' })
    const corrupted = `sha256:${'5'.repeat(64)}`
    const { urls, fetchImpl } = routes(corrupted, githubRecord, { bundle: blob.replace('dsseEnvelope', 'dsseEnvelopX') })
    expect(await imageBuildRecord(corrupted, fetchImpl, 0)).toEqual({ from: 'github' })
    expect(urls.at(-1)).toBe(`https://api.github.com/repos/Antseed/antseed/attestations/${corrupted}?predicate_type=https%3A%2F%2Fslsa.dev%2Fprovenance%2Fv1`)
  })

  it('falls back to GitHub when the registry has an empty record under its right digest', async () => {
    const digest = `sha256:${'6'.repeat(64)}`
    const layer = `sha256:${createHash('sha256').update('null').digest('hex')}`
    const { urls, fetchImpl } = routes(digest, githubRecord, { bundle: 'null', layer })
    for (const now of [0, 3_600_000]) expect(await imageBuildRecord(digest, fetchImpl, now)).toEqual({ from: 'github' })
    expect(urls.filter((u) => u.startsWith('https://api.github.com/'))).toHaveLength(1)
  })

  it('answers undefined without a record, and tries again after a while', async () => {
    let calls = 0
    const digest = `sha256:${'2'.repeat(64)}`
    const { fetchImpl } = routes(digest, () => { calls++; return calls === 1 ? answer(500, {}) : answer(404, {}) }, { hasRecord: false })
    expect(await imageBuildRecord(digest, fetchImpl, 0)).toBeUndefined()
    expect(await imageBuildRecord(digest, fetchImpl, 60_000)).toBeUndefined()
    expect(calls).toBe(1)
    expect(await imageBuildRecord(digest, fetchImpl, 11 * 60_000)).toBeUndefined()
    expect(calls).toBe(2)
    expect(await imageBuildRecord(undefined, fetchImpl)).toBeUndefined()
  })
})
