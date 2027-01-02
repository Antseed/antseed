import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { parseDocument } from 'yaml'
import type { ProviderEvidence } from './adapters/index.js'
import { approvedProviderAt } from './approved-providers.js'
import { decodeTeeTdxEvidence, encodeTeeTdxEvidence } from './caps/tee-tdx.js'
import { measuredAppFromEventLog, rtmr3Events, type DstackEvent } from './dstack-event-log.js'
import { GITHUB_ACTIONS_ISSUER, githubRecords, lookupCache, subjectDigests, verifySignedRecord } from './image-provenance.js'
import { isObj } from './seller-config-rules.js'

/**
 * Ties the app an approved provider runs to its public code. The quote signs RTMR3, the boot log
 * replays to RTMR3 and names the hash of the deployment file (app-compose.json), and that file must be
 * one the provider's GitHub workflow signed. The seller's prover sends the log, the file and the
 * signed record, which it looks up by the file's hash; the buyer checks all of it offline.
 */

/** The provider's GitHub workflow signs each release, the deployment file included. */
export interface ProviderCodeRule {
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

/** Whether unchecked JSON is a rule, every field a string: another type could be converted into a value that passes. */
export function isProviderCodeRule(rule: unknown): rule is ProviderCodeRule {
  return isObj(rule) && rule['kind'] === 'signed-release'
    && ['repository', 'signer', 'predicateType', 'file', 'builtAfter'].every((field) => typeof rule[field] === 'string')
}

/** The public record a seller sends with the provider's boot log and deployment file. */
export interface ProviderCodeProof {
  /** The signed GitHub record of the release. */
  record: unknown
}

/** Sent in place of the proof while the seller has no record: still looking, or its last lookup failed. It proves nothing. */
const PROOF_PENDING = { pending: true }

/** Whether the seller says that it may have the proof later, so that a buyer asks again soon. */
export function isProofPending(code: unknown): boolean {
  return isObj(code) && code['pending'] === true
}

/** The provider's evidence, saying that the proof of its code may come later. */
export function withProofPending(evidence: Uint8Array): Uint8Array {
  const { quote, collateral, binding, origin } = decodeTeeTdxEvidence(evidence)
  return encodeTeeTdxEvidence(quote, collateral, binding, { code: PROOF_PENDING, origin })
}

export interface ProviderCodeEvidence {
  eventLog?: DstackEvent[]
  appCompose?: string
  code?: unknown
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** The init scripts in a deployment file. */
function readInitScripts(app: Record<string, unknown>): string[] {
  // Phala Cloud's CLI writes an empty string when there are none.
  const init = app['init_script'] || []
  const scripts = typeof init === 'string' ? [init] : init
  if (!Array.isArray(scripts) || !scripts.every((s): s is string => typeof s === 'string')) throw new Error('the deployment file has a malformed init_script')
  return scripts
}

/** The compose settings of a service that bring in no image or file. `image`, `volumes` are checked on their own. */
const SERVICE_KEYS = new Set(['image', 'volumes', ...(
  'cap_add cap_drop command configs container_name cpus depends_on devices entrypoint environment expose extra_hosts healthcheck '
  + 'hostname init labels logging mem_limit network_mode networks pid pids_limit platform ports privileged read_only restart secrets '
  + 'security_opt shm_size stop_grace_period stop_signal sysctls tmpfs ulimits user working_dir').split(' ')])

const hasOnly = (value: unknown, keys: string[]): boolean => value === null || (isObj(value) && Object.keys(value).every((key) => keys.includes(key)))
const eachHasOnly = (values: unknown, keys: string[]): boolean => values === undefined || (isObj(values) && Object.values(values).every((value) => hasOnly(value, keys)))

/** A named volume, or a path of the measured base system: not one next to the deployment file, in /dstack. */
function isKnownMount(volume: unknown): boolean {
  const { type, source } = typeof volume === 'string' ? { type: undefined, source: volume.split(':')[0]! } : isObj(volume) ? volume : { type: null, source: null }
  if (type === 'tmpfs' || (type === 'volume' && source === undefined)) return true
  if (typeof source !== 'string' || source.includes('$')) return false
  if (source.startsWith('/')) return type !== 'volume' && !/^\/+dstack(\/|$)/.test(posix.normalize(source))
  return (type === undefined || type === 'volume') && /^[a-zA-Z0-9][\w.-]*$/.test(source)
}

/**
 * Whether the deployment file alone fixes the image of every service and the files it gives them. Under a
 * tag, or through another file, other code could run while the signed file stays the same. A compose
 * setting that isn't known here is refused. The provider signed the file, so this is for its mistakes:
 * its scripts are trusted as written, and a service that mounts all of `/` can read /dstack.
 */
function fixesItsCode(app: Record<string, unknown>): boolean {
  if (app['runner'] !== 'docker-compose' || typeof app['docker_compose_file'] !== 'string') return false
  const document = parseDocument(app['docker_compose_file'], { merge: true })
  // An unknown tag is a warning, and compose may read it differently.
  if (document.errors.length > 0 || document.warnings.length > 0) return false
  const compose: unknown = document.toJS()
  if (!isObj(compose) || !isObj(compose['services'])) return false
  const { services, configs, secrets, volumes, ...rest } = compose
  const all = Object.values(services as Record<string, unknown>)
  return Object.keys(rest).every((key) => ['name', 'version', 'networks'].includes(key) || key.startsWith('x-'))
    && eachHasOnly(configs, ['name', 'content', 'environment']) && eachHasOnly(secrets, ['name', 'environment']) && eachHasOnly(volumes, ['name', 'labels'])
    && all.length > 0 && all.every((service) => isObj(service) && Object.keys(service).every((key) => SERVICE_KEYS.has(key))
      && typeof service['image'] === 'string' && /^[^\s$]+@sha256:[0-9a-f]{64}$/.test(service['image'])
      && (service['volumes'] === undefined || (Array.isArray(service['volumes']) && service['volumes'].every(isKnownMount))))
}

/** Check that a GitHub record is signed as the rule says and names `digest`. Returns what was signed. Throws otherwise. */
export async function verifyRecord(rule: ProviderCodeRule, record: unknown, digest: string): Promise<{ runs: string }> {
  const { statement, signer, signedAt } = await verifySignedRecord(record, { signer: rule.signer, issuer: GITHUB_ACTIONS_ISSUER, predicateType: rule.predicateType })
  if (!subjectDigests(statement, rule.file).includes(digest)) throw new Error('the signed record is for another deployment file')
  if (!(signedAt >= Date.parse(rule.builtAfter))) throw new Error(`the record was signed before ${rule.builtAfter}`)
  return { runs: `${signer.split('/').at(-1)} of ${signer.split('/').slice(3, 5).join('/')}, signed by its GitHub workflow` }
}

/**
 * Check that the app measured into `rtmr3` is the provider's public code. Returns what it runs, or
 * why that isn't proven. Never throws, so a malformed rule in a buyer's own policy approves nothing.
 */
export async function checkProviderCode(rule: ProviderCodeRule, evidence: ProviderCodeEvidence, rtmr3: Uint8Array): Promise<{ runs: string } | { error: string }> {
  try {
    const { eventLog, appCompose, code } = evidence
    if (!eventLog || appCompose === undefined || !isObj(code)) return { error: 'the seller sent no proof of the code: it may still be looking it up, or its image predates this check' }
    const app = measuredAppFromEventLog(eventLog, rtmr3)
    if ('error' in app) return app
    if (sha256(appCompose) !== app.composeHash) return { error: 'the deployment file is not the one the provider booted' }
    const deployment: unknown = JSON.parse(appCompose)
    if (!isObj(deployment)) return { error: 'the deployment file is not an object' }
    if (readInitScripts(deployment).map(sha256).join() !== app.initScriptHashes.join()) return { error: 'the provider ran init scripts that are not in its deployment file' }
    if (!fixesItsCode(deployment)) return { error: 'its deployment file does not pin every image by digest, or has settings that could take files from outside it' }
    if (rule.kind !== 'signed-release') return { error: 'unknown code rule' }
    return await verifyRecord(rule, code['record'], app.composeHash)
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/** What the seller knows about the provider's boot besides the quote. */
export type ProviderReport = Pick<ProviderEvidence, 'eventLog' | 'appCompose'>

/**
 * Apart from the seller's own image record, so that a provider's releases can't push that one out. A failed
 * lookup is tried again after 10 seconds at first: no round waits for it.
 */
const rememberRecord = lookupCache<unknown>(64, 10_000)

/** The record GitHub holds for a deployment file that passes the rule. It can hold others too, for example from another workflow. */
async function signedRecord(rule: ProviderCodeRule, digest: string, fetchImpl: typeof fetch): Promise<unknown> {
  let error: unknown = new Error(`GitHub has no signed record of ${digest} in ${rule.repository}`)
  for await (const record of githubRecords(rule.repository, `sha256:${digest}`, rule.predicateType, fetchImpl)) {
    try {
      await verifyRecord(rule, record, digest)
      return record
    } catch (err) {
      error = err
    }
  }
  throw error
}

/**
 * Add the proof of the provider's code to its evidence, when the provider is an approved one. Never
 * throws: without a proof `log` gets the reason, and the evidence says so when a later lookup may find
 * the record. The record is looked up once per release and can take long, so a round must not wait for
 * it: the lookup goes on and a later round has the result at once. Whether the quote is of this
 * deployment file is for the buyer to check.
 */
export async function withProviderCode(
  evidence: Uint8Array,
  report: ProviderReport,
  log: (reason: string) => void,
  { fetchImpl = fetch, now = Date.now() }: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<Uint8Array> {
  try {
    const { quote, collateral, binding, origin } = decodeTeeTdxEvidence(evidence)
    const rule = approvedProviderAt(origin)?.code
    // A buyer approves no quote that isn't bound to its round, so there is no use in a proof for one.
    if (!rule || !binding) return evidence
    const { eventLog: bootLog, appCompose } = report
    if (bootLog === undefined || appCompose === undefined) throw new Error('the provider\'s report has no boot log or deployment file')
    const eventLog = rtmr3Events(bootLog)
    const digest = sha256(appCompose)
    let record: unknown
    try {
      record = await rememberRecord(`${rule.repository} ${digest}`, () => signedRecord(rule, digest, fetchImpl), now)
    } catch (err) {
      log(err instanceof Error ? err.message : String(err))
      return withProofPending(evidence)
    }
    return encodeTeeTdxEvidence(quote, collateral, binding, { eventLog, appCompose, code: { record } satisfies ProviderCodeProof, origin })
  } catch (err) {
    log(err instanceof Error ? err.message : String(err))
    return evidence
  }
}
