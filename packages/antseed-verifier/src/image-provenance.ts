import { X509Certificate, createHash } from 'node:crypto'
import type { ApprovedSellerImage } from './approved-seller-images.js'
import { isObj } from './seller-config-rules.js'
import trustedRoot from './sigstore-trusted-root.json' with { type: 'json' }

/** The issuer in the signing certificate of every GitHub Actions workflow. */
export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com'

/**
 * Approval of a TEE seller image by its build record instead of a release: an image counts as
 * approved when its signed SLSA provenance shows the "Publish TEE seller image" workflow built it
 * from this repository's main branch. The seller sends the record (a Sigstore bundle, which the
 * workflow pushes to the registry next to the image) with its attestation; the buyer checks it offline against
 * Sigstore's public-good trust root (sigstore-trusted-root.json): the signing certificate's chain
 * to Fulcio, its certificate transparency proof, the Rekor log entry, the workflow identity in the
 * certificate, and that the record names the image digest.
 */
export const IMAGE_BUILD = {
  image: 'ghcr.io/antseed/tee-seller',
  repository: 'Antseed/antseed',
  /** The signing certificate's subject: the workflow file, on main. */
  workflow: 'https://github.com/Antseed/antseed/.github/workflows/tee-seller-image.yml@refs/heads/main',
  issuer: GITHUB_ACTIONS_ISSUER,
}

const SLSA_PROVENANCE_V1 = 'https://slsa.dev/provenance/v1'

/**
 * Images built before this time are not approved by their build record (only by the approved
 * list). Raise it in a release to retire every older image at once.
 */
export const IMAGES_BUILT_AFTER = '2026-11-07T00:00:00Z'

export interface ImageBuildPolicy {
  image: string
  workflow: string
  issuer: string
  builtAfter: string
}

const DEFAULT_POLICY: ImageBuildPolicy = { ...IMAGE_BUILD, builtAfter: IMAGES_BUILT_AFTER }

/** The bundled trust root, converted once (the type import does not load Sigstore). */
let trustMaterial: ReturnType<typeof import('@sigstore/verify').toTrustMaterial> | undefined

/** Which signed GitHub record counts: who signed it, and for what. */
export interface SignedRecordPolicy {
  /** Pattern for the signing workflow (the certificate's subject). It must match the whole name. */
  signer: string
  issuer: string
  predicateType: string
}

export interface SignedRecord {
  statement: Record<string, unknown>
  /** The workflow that signed it, with the ref it ran on. */
  signer: string
  signedAt: number
}

/**
 * Verify a signed GitHub record (a Sigstore bundle) offline against the bundled trust root: its
 * signature, certificate chain, transparency proofs and signer. Throws when any of it fails.
 */
export async function verifySignedRecord(bundle: unknown, policy: SignedRecordPolicy): Promise<SignedRecord> {
  const [{ bundleFromJSON }, { Verifier, toSignedEntity, toTrustMaterial }, { TrustedRoot }] = await Promise.all([
    import('@sigstore/bundle'),
    import('@sigstore/verify'),
    import('@sigstore/protobuf-specs'),
  ])
  const parsed = bundleFromJSON(bundle)
  if (parsed.content.$case !== 'dsseEnvelope') throw new Error('not a signed attestation')
  trustMaterial ??= toTrustMaterial(TrustedRoot.fromJSON(trustedRoot))
  const verifier = new Verifier(trustMaterial, { tlogThreshold: 1, ctlogThreshold: 1 })
  const { identity } = verifier.verify(toSignedEntity(parsed), { subjectAlternativeName: `^(?:${policy.signer})$`, extensions: { issuer: policy.issuer } })

  const envelope = parsed.content.dsseEnvelope
  if (envelope.payloadType !== 'application/vnd.in-toto+json') throw new Error('not an in-toto statement')
  const statement: unknown = JSON.parse(Buffer.from(envelope.payload).toString('utf8'))
  if (!isObj(statement) || statement['predicateType'] !== policy.predicateType) throw new Error(`not a ${policy.predicateType} record`)

  // The signing certificate's start, which Fulcio signed and sets to when it issued the certificate
  // for the build (the verifier just checked its chain); log entry times are not all signed.
  const material = parsed.verificationMaterial.content
  const leaf = material.$case === 'certificate' ? material.certificate : material.$case === 'x509CertificateChain' ? material.x509CertificateChain.certificates[0] : undefined
  if (!leaf) throw new Error('no signing certificate')
  return { statement, signer: identity?.subjectAlternativeName ?? '', signedAt: Date.parse(new X509Certificate(leaf.rawBytes).validFrom) }
}

/** The SHA-256 digests (hex) a record's statement gives for a subject name. */
export function subjectDigests(statement: Record<string, unknown>, name: string): string[] {
  const subjects = Array.isArray(statement['subject']) ? statement['subject'] : []
  return subjects
    .filter((s): s is { digest: { sha256: string } } => isObj(s) && s['name'] === name && isObj(s['digest']) && typeof s['digest']['sha256'] === 'string')
    .map((s) => s.digest.sha256)
}

/** A literal string as a pattern. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The commit a signed build record says the image was built from. */
function sourceCommit(statement: Record<string, unknown>): string | undefined {
  const predicate = isObj(statement['predicate']) ? statement['predicate'] : {}
  const definition = isObj(predicate['buildDefinition']) ? predicate['buildDefinition'] : {}
  const dependencies = Array.isArray(definition['resolvedDependencies']) ? definition['resolvedDependencies'] : []
  const source = dependencies.find((d): d is { digest: { gitCommit: string } } => isObj(d) && isObj(d['digest']) && typeof d['digest']['gitCommit'] === 'string')
  return source?.digest.gitCommit
}

/**
 * Verify an image's build record. Returns the images it approves (each digest it names for the
 * image, labelled with its build date and commit), or why it approves none.
 */
export async function verifyImageBuild(
  bundle: unknown,
  policy: ImageBuildPolicy = DEFAULT_POLICY,
): Promise<{ images: ApprovedSellerImage[] } | { error: string }> {
  try {
    const { statement, signedAt } = await verifySignedRecord(bundle, {
      signer: literal(policy.workflow), issuer: policy.issuer, predicateType: SLSA_PROVENANCE_V1,
    })
    if (!(signedAt >= Date.parse(policy.builtAfter))) return { error: `image was built before ${policy.builtAfter}` }
    const commit = sourceCommit(statement)?.slice(0, 7) ?? 'unknown commit'
    const version = `built ${new Date(signedAt).toISOString().slice(0, 10)} from ${commit}`
    const images = subjectDigests(statement, policy.image).map((digest) => ({ version, digest: `sha256:${digest}` }))
    if (images.length === 0) return { error: `build record names no ${policy.image} image` }
    return { images }
  } catch (err) {
    return { error: `build record does not verify: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** The image digest a dstack app compose runs ("sha256:<hex>"), if it names one. */
export function composeImageDigest(appCompose: string): string | undefined {
  try {
    const app: unknown = JSON.parse(appCompose)
    const compose: unknown = isObj(app) && typeof app['docker_compose_file'] === 'string' ? JSON.parse(app['docker_compose_file']) : undefined
    const services = isObj(compose) && isObj(compose['services']) ? Object.values(compose['services']) : []
    const image = services.length === 1 && isObj(services[0]) ? services[0]['image'] : undefined
    return typeof image === 'string' ? /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1] : undefined
  } catch {
    return undefined
  }
}

/** The image digest a Confidential Space token names, read without verifying the token (the buyer verifies it). */
export function tokenImageDigest(token: string): string | undefined {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
    const submods = isObj(claims) && isObj(claims['submods']) ? claims['submods'] : {}
    const digest = isObj(submods['container']) ? submods['container']['image_digest'] : undefined
    return typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : undefined
  } catch {
    return undefined
  }
}

const FETCH_TIMEOUT_MS = 10_000
const MAX_RECORD_BYTES = 256 * 1024
/** One page of GitHub's attestations API: 30 records, of 10 to 15 KB each today. */
const MAX_RECORDS_PAGE_BYTES = 1024 * 1024
/** Pages read for one lookup. GitHub allows 60 unauthenticated calls an hour per IP. */
const MAX_RECORDS_PAGES = 5
const GITHUB_API = 'https://api.github.com'
/** How long a failed lookup is remembered before the next round tries again. */
const RETRY_AFTER_MS = 10 * 60_000
const SIGSTORE_BUNDLE = 'application/vnd.dev.sigstore.bundle.v0.3+json'

/** A response body as text, refusing an error status. It stops reading once the body is over the limit. */
async function bodyText(res: Response, maxBytes = MAX_RECORD_BYTES): Promise<string> {
  if (!res.ok) throw new Error(`${new URL(res.url || 'https://unknown').host} answered HTTP ${res.status}`)
  const chunks: Uint8Array[] = []
  let size = 0
  // Leaving the loop early cancels the stream.
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > maxBytes) throw new Error(`answer too large (over ${maxBytes} bytes)`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The image's build record from the registry it is pulled from: the publish workflow pushes it
 * next to the image (the OCI referrers tag "sha256-<hex>"), and the registry serves it
 * anonymously, like the image.
 */
async function registryImageBuild(digest: string, fetchImpl: typeof fetch): Promise<unknown> {
  const [host, ...path] = IMAGE_BUILD.image.split('/')
  const repository = path.join('/')
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const get = (url: string, headers: Record<string, string>, redirect: 'error' | 'follow' = 'error') => fetchImpl(url, { headers, redirect, signal })
  const tokenBody: unknown = JSON.parse(await bodyText(await get(`https://${host}/token?scope=repository:${repository}:pull`, {})))
  const token = isObj(tokenBody) && typeof tokenBody['token'] === 'string' ? tokenBody['token'] : ''
  const auth = { authorization: `Bearer ${token}` }
  const base = `https://${host}/v2/${repository}`
  const indexRes = await get(`${base}/manifests/${digest.replace(':', '-')}`, { ...auth, accept: 'application/vnd.oci.image.index.v1+json' })
  if (indexRes.status === 404) return undefined
  const index: unknown = JSON.parse(await bodyText(indexRes))
  const entries = isObj(index) && Array.isArray(index['manifests']) ? index['manifests'] : []
  const entry = entries.find((m): m is { digest: string } => isObj(m) && m['artifactType'] === SIGSTORE_BUNDLE && typeof m['digest'] === 'string'
    && isObj(m['annotations']) && m['annotations']['dev.sigstore.bundle.predicateType'] === SLSA_PROVENANCE_V1)
  if (!entry) return undefined
  const manifest: unknown = JSON.parse(await bodyText(await get(`${base}/manifests/${entry.digest}`, { ...auth, accept: 'application/vnd.oci.image.manifest.v1+json' })))
  const layers = isObj(manifest) && Array.isArray(manifest['layers']) ? manifest['layers'] : []
  const layer = layers.find((l): l is { digest: string } => isObj(l) && l['mediaType'] === SIGSTORE_BUNDLE && typeof l['digest'] === 'string')
  if (!layer) return undefined
  // The registry redirects blob downloads to its storage; the blob is checked against its digest.
  const blob = await bodyText(await get(`${base}/blobs/${layer.digest}`, auth, 'follow'))
  if (`sha256:${createHash('sha256').update(blob).digest('hex')}` !== layer.digest) throw new Error('build record does not match its registry digest')
  return JSON.parse(blob)
}

/**
 * The cursor in the link to the next page. That link names the repository by its number, so only the
 * cursor is used, and a link without one or to anywhere but this file's records ends the list.
 */
function nextCursor(link: string | null, digest: string): string | null {
  const url = /<([^<>]*)>;\s*rel="next"/.exec(link ?? '')?.[1]
  if (!url || !URL.canParse(url)) return null
  const { origin, pathname, searchParams } = new URL(url)
  return origin === GITHUB_API && pathname.endsWith(`/attestations/${digest}`) ? searchParams.get('after') || null : null
}

/**
 * The signed records GitHub's attestations API holds for a file or image digest, a few pages of them at
 * most. A page is fetched only when the caller asks for more records, and all pages share one timeout.
 */
export async function* githubRecords(repository: string, digest: string, predicateType: string, fetchImpl: typeof fetch): AsyncGenerator<unknown> {
  const url = `${GITHUB_API}/repos/${repository}/attestations/${digest}?predicate_type=${encodeURIComponent(predicateType)}`
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const seen = new Set<string>()
  let cursor: string | null = null
  for (let page = 0; page < MAX_RECORDS_PAGES; page++) {
    const res = await fetchImpl(cursor === null ? url : `${url}&after=${encodeURIComponent(cursor)}`, {
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      redirect: 'error',
      signal,
    })
    if (res.status === 404) return
    const body: unknown = JSON.parse(await bodyText(res, MAX_RECORDS_PAGE_BYTES))
    const attestations = isObj(body) && Array.isArray(body['attestations']) ? body['attestations'] : []
    for (const a of attestations) if (isObj(a) && isObj(a['bundle'])) yield a['bundle']
    cursor = nextCursor(res.headers.get('link'), digest)
    if (cursor === null || seen.has(cursor)) return
    seen.add(cursor)
  }
}

/** The image's build record from its registry, else from GitHub. Throws when neither has it. */
async function fetchImageBuild(digest: string, fetchImpl: typeof fetch): Promise<unknown> {
  const record = await registryImageBuild(digest, fetchImpl).catch(() => undefined)
  if (record !== undefined && record !== null) return record
  for await (const first of githubRecords(IMAGE_BUILD.repository, digest, SLSA_PROVENANCE_V1, fetchImpl)) return first
  throw new Error('no build record')
}

/**
 * A cache for lookups, by key. A found result is kept; a failed lookup is remembered for a while, then
 * tried again: after `firstRetryMs`, then twice as long each time, up to RETRY_AFTER_MS. Only a lookup that
 * no round waits for may be tried again sooner than that. It holds `max` keys and drops the least recently
 * used one first.
 */
export function lookupCache<T>(max: number, firstRetryMs = RETRY_AFTER_MS) {
  const cache = new Map<string, { at: number; tries: number; value: Promise<T> }>()
  return async function remember(key: string, lookup: () => Promise<T>, now = Date.now()): Promise<T> {
    const hit = cache.get(key)
    if (hit) {
      cache.delete(key)
      cache.set(key, hit)
      if (now - hit.at < Math.min(firstRetryMs * 2 ** (hit.tries - 1), RETRY_AFTER_MS) || (await hit.value.then(() => true, () => false))) return hit.value
      // Another caller may have started the retry while this one waited.
      const newer = cache.get(key)
      if (newer && newer !== hit) return newer.value
    }
    const value = lookup()
    value.catch(() => undefined)
    cache.delete(key)
    cache.set(key, { at: now, tries: (hit?.tries ?? 0) + 1, value })
    for (const oldest of cache.keys()) {
      if (cache.size <= max) break
      cache.delete(oldest)
    }
    return value
  }
}

const rememberImage = lookupCache<unknown>(16)

/**
 * The seller's own image build record, fetched once per digest and kept; a failed or empty lookup
 * is retried after a while. Never throws: without a record the buyer falls back to the approved list.
 */
export async function imageBuildRecord(digest: string | undefined, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<unknown> {
  if (!digest) return undefined
  return rememberImage(digest, () => fetchImageBuild(digest, fetchImpl), now).catch(() => undefined)
}
