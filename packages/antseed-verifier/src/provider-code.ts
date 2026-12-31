import { createHash } from 'node:crypto'
import { approvedProviderAt } from './approved-providers.js'
import { decodeTeeTdxEvidence, encodeTeeTdxEvidence } from './caps/tee-tdx.js'
import { measuredAppFromEventLog, rtmr3Events, type DstackEvent, type MeasuredApp } from './dstack-event-log.js'
import { GITHUB_ACTIONS_ISSUER, githubRecords, lookupCache, subjectDigests, verifySignedRecord } from './image-provenance.js'
import { isObj } from './seller-config-rules.js'

/**
 * Ties the app an approved provider runs to its public code. The quote signs RTMR3, the boot log
 * replays to RTMR3 and names the hash of the deployment file (app-compose.json), and that file must be
 * one the provider's GitHub workflow signed. The seller's prover collects the log, the file and the
 * signed record; the buyer checks them offline.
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

export interface ProviderCodeEvidence {
  eventLog?: DstackEvent[]
  appCompose?: string
  code?: unknown
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** The init scripts in a deployment file. */
function readInitScripts(appCompose: string): string[] {
  const app: unknown = JSON.parse(appCompose)
  // Phala Cloud's CLI writes an empty string when there are none.
  const init = (isObj(app) && app['init_script']) || []
  const scripts = typeof init === 'string' ? [init] : init
  if (!Array.isArray(scripts) || !scripts.every((s): s is string => typeof s === 'string')) throw new Error('the deployment file has a malformed init_script')
  return scripts
}

/** Check that a GitHub record is signed as the rule says and names `digest`. Returns what was signed. Throws otherwise. */
export async function verifyRecord(rule: ProviderCodeRule, record: unknown, digest: string): Promise<{ runs: string }> {
  const { statement, signer, signedAt } = await verifySignedRecord(record, { signer: rule.signer, issuer: GITHUB_ACTIONS_ISSUER, predicateType: rule.predicateType })
  if (!subjectDigests(statement, rule.file).includes(digest)) throw new Error('the signed record is for another deployment file')
  if (!(signedAt >= Date.parse(rule.builtAfter))) throw new Error(`the record was signed before ${rule.builtAfter}`)
  return { runs: `${signer.split('/').at(-1)} of ${rule.repository}, signed by its GitHub workflow` }
}

/** Check that a measured app is the provider's public code, for the seller and the buyer alike. Throws when it isn't proven. */
async function verifyApp(rule: ProviderCodeRule, app: MeasuredApp, appCompose: string, record: unknown): Promise<{ runs: string }> {
  if (sha256(appCompose) !== app.composeHash) throw new Error('the deployment file is not the one the provider booted')
  if (readInitScripts(appCompose).map(sha256).join() !== app.initScriptHashes.join()) throw new Error('the provider ran init scripts that are not in its deployment file')
  if (rule.kind !== 'signed-release') throw new Error('unknown code rule')
  return verifyRecord(rule, record, app.composeHash)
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
    return await verifyApp(rule, app, appCompose, code['record'])
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/** What the seller knows about the provider's boot besides the quote. */
export interface ProviderReport {
  eventLog?: unknown
  appCompose?: string
}

/** How long a round may wait for the proof. */
export const PROOF_DEADLINE_MS = 8_000

/** Apart from the seller's own image record, so that a provider's releases can't push that one out. */
const rememberRecord = lookupCache<unknown>(64)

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

/** Collect the proof for the app behind `rtmr3`, and check it as the buyer will. */
async function collectProof(rule: ProviderCodeRule, rtmr3: Uint8Array, report: ProviderReport, fetchImpl: typeof fetch, now: number): Promise<ProviderCodeEvidence> {
  const { eventLog: log, appCompose } = report
  if (log === undefined || appCompose === undefined) throw new Error('the provider\'s report has no boot log or deployment file')
  const eventLog = rtmr3Events(log)
  const app = measuredAppFromEventLog(eventLog, rtmr3)
  if ('error' in app) throw new Error(app.error)
  const record = await rememberRecord(`${rule.repository} ${app.composeHash}`, () => signedRecord(rule, app.composeHash, fetchImpl), now)
  await verifyApp(rule, app, appCompose, record)
  return { eventLog, appCompose, code: { record } satisfies ProviderCodeProof }
}

/**
 * Where RTMR3 starts in a raw TDX quote: 472 bytes into the TD report, which follows the 48-byte header
 * and, in version 5, a 6-byte body descriptor (type and size).
 */
const RTMR3_OFFSET_V4 = 48 + 472
const RTMR3_OFFSET_V5 = 48 + 6 + 472

/** RTMR3 in a raw TDX quote, version 4 or 5. Only for the lookup: the buyer reads it from the verified quote. */
function quoteRtmr3(quote: Uint8Array): Uint8Array {
  const raw = Buffer.from(quote)
  const at = raw.length > 2 && raw.readUInt16LE(0) === 5 ? RTMR3_OFFSET_V5 : RTMR3_OFFSET_V4
  if (raw.length < at + 48) throw new Error('the provider\'s quote is too short')
  return raw.subarray(at, at + 48)
}

/**
 * Add the proof of the provider's code to its evidence, when the provider is an approved one. The
 * signed record is looked up once per release of the provider. Never throws: without a proof the
 * evidence goes out as it is, and `log` gets the reason. A lookup that isn't done by `deadline` goes
 * on, and a later round uses its result.
 */
export async function withProviderCode(
  evidence: Uint8Array,
  report: ProviderReport,
  log: (reason: string) => void,
  { fetchImpl = fetch, now = Date.now(), deadline = now + PROOF_DEADLINE_MS }: { fetchImpl?: typeof fetch; now?: number; deadline?: number } = {},
): Promise<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const { quote, collateral, binding, origin } = decodeTeeTdxEvidence(evidence)
    const rule = approvedProviderAt(origin)?.code
    // A buyer approves no quote that isn't bound to its round, so there is no use in a proof for one.
    if (!rule || !binding) return evidence
    const proof = await Promise.race([
      collectProof(rule, quoteRtmr3(quote), report, fetchImpl, now),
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
