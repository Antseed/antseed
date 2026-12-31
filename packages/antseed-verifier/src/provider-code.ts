import { createHash } from 'node:crypto'
import { parse as parseYaml } from 'yaml'
import { APPROVED_PROVIDERS } from './approved-providers.js'
import { decodeTeeTdxEvidence, encodeTeeTdxEvidence } from './caps/tee-tdx.js'
import { measuredAppFromEventLog, rtmr3Events, runtimeEventDigest, type DstackEvent } from './dstack-event-log.js'
import { IMAGE_BUILD, SLSA_PROVENANCE_V1, bodyText, githubJson, githubRecords, lookupCache, subjectDigests, verifyImageBuild, verifySignedRecord } from './image-provenance.js'
import { isObj } from './seller-config-rules.js'

/**
 * Ties the app an approved provider runs to its public code. The quote signs RTMR3, the boot log
 * replays to RTMR3 and names the hash of the deployment file (app-compose.json), and the rule of the
 * provider says which public GitHub record that file must match. The seller's prover collects the log,
 * the file and the record; the buyer checks them offline.
 */

/** The provider's GitHub workflow signs each release, the deployment file included. */
export interface SignedReleaseRule {
  kind: 'signed-release'
  repository: string
  /** Pattern for the whole name of the signing workflow. */
  signer: string
  predicateType: string
  /** The deployment file's name in the signed record. */
  file: string
  /** Releases signed before this are not approved. Raise it to retire older ones. */
  builtAfter: string
}

/**
 * The provider's GitHub workflow signs its image, and its release holds the compose file unsigned.
 * Nothing signed says that a file is in a release, so the buyer relies on the attested seller node
 * that looked it up. The rest of the deployment file isn't public anywhere, so it is pinned here.
 */
export interface PublishedReleaseRule {
  kind: 'published-release'
  repository: string
  /** The compose file's name in the release. */
  asset: string
  /** The service that receives prompts. It must run `image` with the image's own start command. */
  service: string
  image: string
  /** The workflow that must have built the image. */
  workflow: string
  builtAfter: string
  /** SHA-256 of each reviewed deployment file with its compose file blanked: start scripts and settings. */
  settings: readonly string[]
  /** Where the provider serves its boot log and deployment file. */
  eventLogUrl: string
  appComposeUrl: string
  /** The response header in which the provider names the instance that answered. */
  instanceHeader: string
}

export type ProviderCodeRule = SignedReleaseRule | PublishedReleaseRule

/** The public records a seller sends with the provider's boot log and deployment file. */
export interface ProviderCodeProof {
  /** The signed GitHub record: of the release, or of the image. */
  record: unknown
  /** published-release: the GitHub release in which the seller node found the compose file. */
  release?: string
}

export interface ProviderCodeEvidence {
  eventLog?: DstackEvent[]
  appCompose?: string
  code?: unknown
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** The compose file inside a deployment file, and its init scripts. */
function readAppCompose(appCompose: string): { composeFile: string; initScripts: string[] } {
  const app: unknown = JSON.parse(appCompose)
  if (!isObj(app) || typeof app['docker_compose_file'] !== 'string') throw new Error('the deployment file has no compose file')
  const init = app['init_script'] ?? []
  const initScripts = typeof init === 'string' ? [init] : init
  if (!Array.isArray(initScripts) || !initScripts.every((s): s is string => typeof s === 'string')) throw new Error('the deployment file has a malformed init_script')
  return { composeFile: app['docker_compose_file'], initScripts }
}

/** The hash of everything around the compose file. Cut out of the text, not out of the parsed object, so that nothing in the file escapes it. */
function settingsHash(appCompose: string, composeFile: string): string {
  const around = appCompose.split(JSON.stringify(composeFile))
  if (around.length !== 2) throw new Error('the deployment file does not hold its compose file once')
  return sha256(around.join('""'))
}

const PINNED_IMAGE = /^([a-z0-9][a-z0-9._/:-]*?)(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?@sha256:([0-9a-f]{64})$/

/**
 * The SHA-256 digest (hex) of the image the prompt service runs. Read from the parsed compose file, so
 * an image that is only mentioned, as in a comment, doesn't count. Every service has to name a literal
 * image by digest, or what runs next to the prompt service could change without a new release.
 */
function promptImage(composeFile: string, rule: PublishedReleaseRule): string {
  const compose: unknown = parseYaml(composeFile, { logLevel: 'error' })
  if (!isObj(compose) || !isObj(compose['services']) || compose['include'] !== undefined) throw new Error('the compose file is not self-contained')
  const digests = new Map<string, string>()
  for (const [name, service] of Object.entries(compose['services'])) {
    // These bring in an image or settings from elsewhere.
    if (!isObj(service) || ['build', 'extends', '<<'].some((key) => key in service)) throw new Error(`service ${name} is not self-contained`)
    const [, image, digest] = (typeof service['image'] === 'string' && PINNED_IMAGE.exec(service['image'])) || []
    if (!image || !digest) throw new Error(`service ${name} does not pin its image by digest`)
    if (image === rule.image) digests.set(name, digest)
    if (name === rule.service && ('entrypoint' in service || 'command' in service)) throw new Error(`service ${name} replaces its image's start command`)
  }
  const digest = digests.get(rule.service)
  if (!digest) throw new Error(`service ${rule.service} does not run ${rule.image}`)
  if ([...digests.values()].some((other) => other !== digest)) throw new Error(`the compose file runs two versions of ${rule.image}`)
  return digest
}

/** Check that a GitHub record is signed as the rule says and names `digest`. Returns what it says was released. Throws otherwise. */
export async function verifyRecord(rule: ProviderCodeRule, record: unknown, digest: string): Promise<string> {
  if (rule.kind === 'signed-release') {
    const { statement, signer, signedAt } = await verifySignedRecord(record, { signer: rule.signer, issuer: IMAGE_BUILD.issuer, predicateType: rule.predicateType })
    if (!subjectDigests(statement, rule.file).includes(digest)) throw new Error('the signed release is for another deployment file')
    if (!(signedAt >= Date.parse(rule.builtAfter))) throw new Error(`the release was signed before ${rule.builtAfter}`)
    return `${signer.split('/').at(-1)} of ${rule.repository}, signed by its GitHub workflow`
  }
  const build = await verifyImageBuild(record, { image: rule.image, workflow: rule.workflow, issuer: IMAGE_BUILD.issuer, builtAfter: rule.builtAfter })
  if ('error' in build) throw new Error(build.error)
  const image = build.images.find((i) => i.digest === `sha256:${digest}`)
  if (!image) throw new Error('the signed build record is for another image')
  return `its image ${image.version} by its GitHub workflow`
}

/**
 * Check that the app measured into `rtmr3` is the provider's public code. Returns what it runs, or
 * why that isn't proven. Never throws, so a malformed rule in a buyer's own policy approves nothing.
 */
export async function checkProviderCode(rule: ProviderCodeRule, evidence: ProviderCodeEvidence, rtmr3: Uint8Array): Promise<{ runs: string } | { error: string }> {
  try {
    const { eventLog, appCompose, code } = evidence
    if (!eventLog || appCompose === undefined || !isObj(code)) return { error: 'the seller sent no proof of the code; its image may predate this check' }
    const app = measuredAppFromEventLog(eventLog, rtmr3)
    if ('error' in app) return app
    if (sha256(appCompose) !== app.composeHash) return { error: 'the deployment file is not the one the provider booted' }
    const { composeFile, initScripts } = readAppCompose(appCompose)
    if (initScripts.map(sha256).join() !== app.initScriptHashes.join()) return { error: 'the provider ran init scripts that are not in its deployment file' }

    if (rule.kind === 'signed-release') return { runs: await verifyRecord(rule, code['record'], app.composeHash) }
    if (rule.kind !== 'published-release') return { error: 'unknown code rule' }
    if (!rule.settings.includes(settingsHash(appCompose, composeFile))) return { error: 'the start scripts or settings around the compose file were not reviewed' }
    const built = await verifyRecord(rule, code['record'], promptImage(composeFile, rule))
    const release = code['release']
    if (typeof release !== 'string' || !release) return { error: `the compose file is in no GitHub release of ${rule.repository}` }
    return { runs: `${release} of ${rule.repository}, ${built}` }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/** What the seller knows about the provider's boot besides the quote. */
export interface ProviderReport {
  eventLog?: unknown
  appCompose?: string
  /** The instance that signed the quote (hex), as the provider's response names it. */
  instanceId?: string
}

/** Apart from the seller's own image record, so that a provider that boots often can't push that one out. */
const remember = lookupCache(64)

const FETCH_TIMEOUT_MS = 10_000
const MAX_FILE_BYTES = 512 * 1024
/** A page of releases, with their notes. */
const MAX_RELEASES_BYTES = 2 * 1024 * 1024
const RELEASES_PER_PAGE = 30
const MAX_RELEASE_PAGES = 5
/** A replica that didn't answer, or another one that did, is asked again after this. */
const RETRY_AFTER_MS = 60_000
/** Times the boot log and deployment file are fetched: during a rollout they can come from two releases, or a replica doesn't answer. */
const MAX_REPORT_FETCHES = 3

async function fetchText(url: string, fetchImpl: typeof fetch, headers: Record<string, string> = {}): Promise<string> {
  const res = await fetchImpl(url, { redirect: 'error', headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  return bodyText(res, MAX_FILE_BYTES)
}

/** The tag of the published GitHub release that holds a file with this name and hash. */
async function releaseWith(rule: PublishedReleaseRule, hash: string, fetchImpl: typeof fetch): Promise<string> {
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const releases = await githubJson(`${rule.repository}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`, fetchImpl, MAX_RELEASES_BYTES)
    if (!Array.isArray(releases)) break
    const release: unknown = releases.find((r) => isObj(r) && r['draft'] === false && Array.isArray(r['assets'])
      && r['assets'].some((a) => isObj(a) && a['name'] === rule.asset && a['digest'] === `sha256:${hash}`))
    if (isObj(release) && typeof release['tag_name'] === 'string') return release['tag_name']
    if (releases.length < RELEASES_PER_PAGE) break
  }
  throw new Error(`the compose file is in no recent GitHub release of ${rule.repository}`)
}

/** The record GitHub holds for a digest that passes the rule. It can hold others too, for example of a rebuild from another branch. */
async function signedRecord(rule: ProviderCodeRule, digest: string, fetchImpl: typeof fetch): Promise<unknown> {
  const predicateType = rule.kind === 'signed-release' ? rule.predicateType : SLSA_PROVENANCE_V1
  let error: unknown = new Error(`GitHub has no signed record of ${digest} in ${rule.repository}`)
  for (const record of await githubRecords(rule.repository, `sha256:${digest}`, predicateType, fetchImpl)) {
    try {
      await verifyRecord(rule, record, digest)
      return record
    } catch (err) {
      error = err
    }
  }
  throw error
}

/** The boot log as another replica has it. A wrong guess is harmless: the log then doesn't replay to the quote's RTMR3. */
function asInstance(eventLog: readonly DstackEvent[], instanceId: string): DstackEvent[] {
  const payload = Buffer.from(instanceId, 'hex')
  return eventLog.map((e) => (e.event === 'instance-id'
    ? { ...e, event_payload: payload.toString('hex'), digest: runtimeEventDigest(e.event, payload, e.version ?? 1).toString('hex') }
    : e))
}

/** The boot log and deployment file of the boot behind `rtmr3`. Throws when the report is of another one. */
function matchReport({ eventLog: log, appCompose, instanceId }: ProviderReport, rtmr3: Uint8Array): { eventLog: DstackEvent[]; appCompose: string; composeHash: string } {
  if (log === undefined || appCompose === undefined) throw new Error('the provider\'s report has no boot log or deployment file')
  let eventLog = rtmr3Events(log)
  let app = measuredAppFromEventLog(eventLog, rtmr3)
  if ('error' in app && instanceId) {
    // Another replica may have answered. Its log of the same release differs only in the instance id.
    eventLog = asInstance(eventLog, instanceId)
    app = measuredAppFromEventLog(eventLog, rtmr3)
  }
  if ('error' in app) throw new Error(app.error)
  if (sha256(appCompose) !== app.composeHash) throw new Error('the deployment file is not the one the provider booted')
  return { eventLog, appCompose, composeHash: app.composeHash }
}

/** Fetch the boot log and deployment file until both are of the boot behind `rtmr3`, a few times at most. */
async function fetchReport(rule: PublishedReleaseRule, rtmr3: Uint8Array, instanceId: string | undefined, fetchImpl: typeof fetch): Promise<ReturnType<typeof matchReport>> {
  for (let attempt = 1; ; attempt++) {
    try {
      // A new connection each time, so that another replica can answer.
      const [answer, appCompose] = await Promise.all([rule.eventLogUrl, rule.appComposeUrl].map((url) => fetchText(url, fetchImpl, { connection: 'close' }))) as [string, string]
      const parsed: unknown = JSON.parse(answer)
      return matchReport({ eventLog: isObj(parsed) ? parsed['event_log'] : undefined, appCompose, instanceId }, rtmr3)
    } catch (err) {
      // An answer that is too large stays too large.
      if (err instanceof RangeError || attempt === MAX_REPORT_FETCHES) throw err
    }
  }
}

/** Collect the proof for the app behind `rtmr3`, and check it as the buyer will. */
async function collectProof(rule: ProviderCodeRule, rtmr3: Uint8Array, report: ProviderReport, fetchImpl: typeof fetch, now: number): Promise<ProviderCodeEvidence> {
  const { eventLog, appCompose, composeHash } = rule.kind === 'published-release'
    ? await fetchReport(rule, rtmr3, report.instanceId, fetchImpl)
    : matchReport(report, rtmr3)
  const { composeFile } = readAppCompose(appCompose)
  const fileHash = sha256(composeFile)
  const digest = rule.kind === 'signed-release' ? composeHash : promptImage(composeFile, rule)
  const [record, release] = await Promise.all([
    remember(`record ${rule.repository} ${digest}`, () => signedRecord(rule, digest, fetchImpl), now),
    rule.kind === 'published-release'
      ? remember(`release ${rule.repository} ${fileHash}`, () => releaseWith(rule, fileHash, fetchImpl), now)
      : undefined,
  ])
  const evidence = { eventLog, appCompose, code: { record, ...(release ? { release } : {}) } satisfies ProviderCodeProof }
  const checked = await checkProviderCode(rule, evidence, rtmr3)
  if ('error' in checked) throw new Error(checked.error)
  return evidence
}

/**
 * Where RTMR3 starts in a raw TDX quote: 472 bytes into the TD report, which follows the 48-byte header
 * and, in version 5, a 6-byte body descriptor (type and size).
 */
const RTMR3_OFFSET_V4 = 48 + 472
const RTMR3_OFFSET_V5 = 48 + 6 + 472

/** RTMR3 in a raw TDX quote, version 4 or 5. Only a key for the lookup: the buyer reads it from the verified quote. */
function quoteRtmr3(quote: Uint8Array): Uint8Array {
  const raw = Buffer.from(quote)
  const at = raw.length > 2 && raw.readUInt16LE(0) === 5 ? RTMR3_OFFSET_V5 : RTMR3_OFFSET_V4
  if (raw.length < at + 48) throw new Error('the provider\'s quote is too short')
  return raw.subarray(at, at + 48)
}

/**
 * Add the proof of the provider's code to its evidence, when the provider is an approved one. The
 * proof is looked up once per boot of the provider. Never throws: without a proof the evidence goes
 * out as it is, and `log` gets the reason. A lookup that isn't done by `deadline` goes on, and a later
 * round uses its result.
 */
export async function withProviderCode(
  evidence: Uint8Array,
  report: ProviderReport,
  log: (reason: string) => void,
  { fetchImpl = fetch, now = Date.now(), deadline = now + 8_000 }: { fetchImpl?: typeof fetch; now?: number; deadline?: number } = {},
): Promise<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const { quote, collateral, binding, origin } = decodeTeeTdxEvidence(evidence)
    const rule = APPROVED_PROVIDERS.find((p) => origin !== undefined && p.origins.includes(origin))?.code
    if (!rule) return evidence
    const rtmr3 = quoteRtmr3(quote)
    const proof = await Promise.race([
      remember(`proof ${origin} ${Buffer.from(rtmr3).toString('hex')}`, () => collectProof(rule, rtmr3, report, fetchImpl, now), now, RETRY_AFTER_MS),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('still looking it up')), Math.max(0, deadline - now)) }),
    ])
    return encodeTeeTdxEvidence(quote, collateral, binding, { ...proof, origin })
  } catch (err) {
    log(err instanceof Error ? err.message : String(err))
    return evidence
  } finally {
    clearTimeout(timer)
  }
}
