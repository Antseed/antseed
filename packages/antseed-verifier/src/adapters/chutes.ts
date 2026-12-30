import type { ProviderAdapter, ProviderEvidence } from './index.js'
import { EvidenceHttpError, fetchEvidenceJson } from '../collect/http.js'
import { decodeBase64, parseChutesAttestedBody, parseChutesWorkload, reshapeChutesGpuEvidence, validateChutesE2ePubkey, type ChutesRawInstanceEvidence } from '../chutes-verify.js'
import { chutesWorkloadV1, noncePubkeySha256V1 } from '../report-data.js'
import { isObj } from '../seller-config-rules.js'

/**
 * Chutes provider adapter (in-process). Chutes splits the evidence across two Bearer-authed
 * endpoints. `/e2e/instances/{chute}` lists each instance's E2E pubkey (a report_data ingredient).
 * `/chutes/{chute}/evidence?nonce={hex}` returns every instance's TDX quote and GPU evidence, bound to
 * the nonce. The adapter joins them by instance_id and offers the first instance that has everything.
 * Chutes answers the second one about once a minute per chute, so the adapter then asks single
 * instances (`/instances/{id}/evidence`). ANTSEED_VERIFIER_PROVIDER_ADAPTER=chutes selects it.
 *
 * Env: CHUTES_API_KEY (required); ANTSEED_VERIFIER_PROVIDER_CHUTES_CHUTE (required; chute ids or model
 * names, comma-separated, tried in order), falling back to CHUTES_CHUTE;
 * ANTSEED_VERIFIER_PROVIDER_CHUTES_API_BASE, falling back to CHUTES_API_BASE, then https://api.chutes.ai.
 */

const DEFAULT_BASE = 'https://api.chutes.ai'
/** A chute-wide answer holds the evidence of all its instances, over 100 KB each. */
const MAX_CHUTES_RESPONSE_BYTES = 16 * 1024 * 1024
/** How many instances are asked one by one when the chute-wide answer is no use. */
const MAX_INSTANCE_REQUESTS = 3
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

type Get = (path: string, what: string) => Promise<unknown>
interface ListedInstance {
  e2ePubkey: string
  configId?: string
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))
/** The objects in `body[key]`, or none when it is not a list. */
const objects = (body: unknown, key: string): Record<string, unknown>[] => {
  const list = isObj(body) ? body[key] : undefined
  return Array.isArray(list) ? list.filter(isObj) : []
}

/** The API address, checked before the key is sent there: https (plain http only to this machine), and nothing but an address. */
function apiBase(raw: string): string {
  const base = raw.replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Error('the Chutes API base is not a URL')
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  if (!secure) throw new Error('the Chutes API base must use https (plain http only for localhost)')
  // A bare "?" or "#" leaves `search` and `hash` empty, but a path appended to it would land after it.
  if (url.username || url.password || /[?#]/.test(base)) throw new Error('the Chutes API base must have no credentials, query or fragment')
  return base
}

/** The chute id of an entry of the chute setting: itself, or that of the only public confidential chute with exactly this name. */
async function resolveChuteId(entry: string, get: Get): Promise<string> {
  if (UUID.test(entry)) return entry
  const body = await get(`/chutes/?include_public=true&name=${encodeURIComponent(entry)}`, `lookup of ${entry}`)
  const ids = objects(body, 'items')
    .filter((item) => item['name'] === entry && item['tee'] === true)
    .map((item) => item['chute_id'])
    .filter((id): id is string => isText(id) && UUID.test(id))
  if (ids.length === 0) throw new Error(`no confidential chute is named ${entry}`)
  // Anyone can publish a chute, under any name. Which one is meant is the seller's to say.
  if (ids.length > 1) throw new Error(`${ids.length} public confidential chutes are named ${entry}: set the chute's UUID instead`)
  return ids[0]!
}

/** Map one instance's evidence; throws when it lacks something its report_data scheme needs. */
function instanceEvidence(raw: ChutesRawInstanceEvidence, listed: ListedInstance, chuteId: string, nonceHex: string, origin: string): ProviderEvidence {
  const { e2ePubkey } = listed
  const text = (name: keyof ChutesRawInstanceEvidence): string => {
    const value = raw[name]
    if (!isText(value)) throw new Error(`instance evidence has no ${name}`)
    return value
  }
  const quote = new Uint8Array(decodeBase64(raw.quote, 'quote'))

  // From VM image 1.6.0 the quote binds the workload and the GPU evidence. Only signed GPU evidence is
  // offered: the unsigned copy beside it proves nothing. The buyer checks all of this again; here it makes a
  // broken instance give way to a healthy one.
  if (raw.workload !== undefined && raw.workload !== null) {
    validateChutesE2ePubkey(e2ePubkey)
    const workload = parseChutesWorkload(raw.workload)
    if (workload.chute_id !== chuteId) throw new Error('instance evidence is of another chute')
    if (listed.configId !== undefined && workload.config_id !== listed.configId) throw new Error('instance evidence is of another launch config')
    const signed = parseChutesAttestedBody(text('attested_body'))
    if (signed.nonce !== nonceHex) throw new Error('the signed evidence does not name this nonce')
    if (!Buffer.from(signed.quoteBytes).equals(quote)) throw new Error('the signed evidence carries another quote')
    if (signed.gpuEvidenceRaw !== text('gpu_evidence_raw')) throw new Error('the signed GPU evidence differs from gpu_evidence_raw')
    if (signed.nvswitchEvidenceRaw !== text('nvswitch_evidence_raw')) throw new Error('the signed NVSwitch evidence differs from nvswitch_evidence_raw')
    if (signed.workload?.chute_id !== workload.chute_id || signed.workload.config_id !== workload.config_id || signed.workload.image_digest !== workload.image_digest) {
      throw new Error('the signed workload differs from the evidence\'s workload')
    }
    return {
      quote,
      bindingScheme: chutesWorkloadV1.id,
      ingredients: {
        e2ePubkey,
        chuteId: workload.chute_id,
        configId: workload.config_id,
        imageDigest: workload.image_digest,
        responderCertDerB64: text('certificate'),
        responderSigB64: text('signature'),
        // It holds the GPU and NVSwitch evidence texts too, which are large, so they are not sent beside it.
        responderAttestedBodyB64: text('attested_body'),
      },
      gpuEvidence: signed.gpuEvidence,
      origin,
    }
  }

  const gpuEvidence = isText(raw.attested_body) ? parseChutesAttestedBody(raw.attested_body).gpuEvidence : reshapeChutesGpuEvidence(raw.gpu_evidence)
  return { quote, bindingScheme: noncePubkeySha256V1.id, ingredients: { e2ePubkey }, ...(gpuEvidence ? { gpuEvidence } : {}), origin }
}

/** The evidence of one instance of a chute. */
async function chuteEvidence(entry: string, nonceHex: string, origin: string, get: Get): Promise<ProviderEvidence> {
  const chuteId = await resolveChuteId(entry, get)
  const instancesPath = `/e2e/instances/${encodeURIComponent(chuteId)}`
  const listed = new Map<string, ListedInstance>()
  for (const { instance_id: id, e2e_pubkey: e2ePubkey, config_id: configId } of objects(await get(instancesPath, instancesPath), 'instances')) {
    if (isText(id) && isText(e2ePubkey)) listed.set(id, { e2ePubkey, ...(isText(configId) ? { configId } : {}) })
  }

  const problems = new Set<string>()
  /** This instance's evidence, or undefined, with why in `problems` when it was unusable. */
  const offer = (raw: ChutesRawInstanceEvidence, instanceId: unknown): ProviderEvidence | undefined => {
    const instance = isText(instanceId) ? listed.get(instanceId) : undefined
    // `include_amd=false` leaves AMD instances out; an answer that has one anyway is no use here.
    const teeType = raw.tee_type
    if (!instance || !isText(raw.quote) || (teeType !== undefined && teeType !== null && String(teeType).toLowerCase() !== 'tdx')) return undefined
    try {
      return instanceEvidence(raw, instance, chuteId, nonceHex, origin)
    } catch (err) {
      problems.add(msg(err))
      return undefined
    }
  }

  const query = `evidence?nonce=${nonceHex}&include_amd=false`
  const chutePath = `/chutes/${encodeURIComponent(chuteId)}`
  let legacyFallback: ProviderEvidence | undefined
  const pick = (evidence: ProviderEvidence | undefined): ProviderEvidence | undefined => {
    if (!evidence) return undefined
    // Mixed chutes can list older <1.6.0 instances before 1.6.0+ ones; prefer a workload-bound quote.
    if (evidence.bindingScheme === chutesWorkloadV1.id) return evidence
    legacyFallback ??= evidence
    return undefined
  }
  try {
    for (const raw of objects(await get(`${chutePath}/${query}`, `${chutePath}/evidence`), 'evidence')) {
      const evidence = pick(offer(raw, raw['instance_id']))
      if (evidence) return evidence
    }
    if (legacyFallback) return legacyFallback
  } catch (err) {
    if (!(err instanceof EvidenceHttpError && err.status === 429)) throw err
    problems.add(err.message)
  }

  for (const id of [...listed.keys()].slice(0, MAX_INSTANCE_REQUESTS)) {
    const path = `/instances/${encodeURIComponent(id)}`
    try {
      const raw = await get(`${path}/${query}`, `${path}/evidence`)
      // The answer may leave out which instance it is of, but may not name another one.
      const evidence = isObj(raw) && (raw['instance_id'] ?? id) === id ? pick(offer(raw, id)) : undefined
      if (evidence) return evidence
    } catch (err) {
      problems.add(msg(err))
    }
  }
  if (legacyFallback) return legacyFallback
  throw new Error(`no chutes instance had both a TDX quote and an e2e_pubkey${problems.size > 0 ? ` (${[...problems].join('; ')})` : ''}`)
}

async function fetchEvidence(nonce: Uint8Array, env: Record<string, string | undefined>): Promise<ProviderEvidence> {
  const setting = (...names: string[]): string | undefined => names.map((name) => env[name]?.trim()).find((value) => value)
  const base = apiBase(setting('ANTSEED_VERIFIER_PROVIDER_CHUTES_API_BASE', 'CHUTES_API_BASE') ?? DEFAULT_BASE)
  const key = setting('CHUTES_API_KEY')
  const chutes = (setting('ANTSEED_VERIFIER_PROVIDER_CHUTES_CHUTE', 'CHUTES_CHUTE') ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)
  if (!key) throw new Error('CHUTES_API_KEY is required')
  if (chutes.length === 0) throw new Error('ANTSEED_VERIFIER_PROVIDER_CHUTES_CHUTE (or CHUTES_CHUTE) is required')

  const headers = { authorization: `Bearer ${key}` }
  const get: Get = (path, what) => fetchEvidenceJson(`${base}${path}`, `chutes ${what}`, headers, MAX_CHUTES_RESPONSE_BYTES)
  const nonceHex = Buffer.from(nonce).toString('hex')
  const errors: string[] = []
  for (const chute of chutes) {
    try {
      return await chuteEvidence(chute, nonceHex, new URL(base).origin, get)
    } catch (err) {
      errors.push(msg(err))
    }
  }
  throw new Error(errors.join('; '))
}

const adapter: ProviderAdapter = { id: 'chutes', fetchEvidence }
export default adapter
