import { X509Certificate, constants, createHash, verify as verifySignature, type KeyObject } from 'node:crypto'
import type { ApprovedProviderMeasurement } from './approved-provider-measurements.js'
import type { GpuVerifyFn } from './caps/gpu-nvidia.js'
import type { RawTdxVerification, TdMeasurements, VerifyQuoteFn } from './caps/tee-tdx.js'
import type { NvidiaGpuEvidence } from './nras.js'
import { isObj } from './seller-config-rules.js'
import { parseStrictJson } from './strict-json.js'
import { isTcbAcceptable } from './tcb-policy.js'

/**
 * How a Chutes instance's evidence is checked: the one implementation for the buyer (the
 * chutes-workload-v1 report_data scheme) and for the seller TEE, which encrypts a prompt only to an
 * instance verifyChutesInstanceEvidence passed. It follows chutesai/chutes-attest
 * (inference_evidence/report_data.py, evidence.py, checks.py) byte for byte.
 *
 * A quote's report_data[0:32] is `n` before VM image 1.6.0, where n = SHA-256(nonce_hex ‖ e2e_pubkey_b64).
 * From 1.6.0 it is a hash over n, the workload and the GPU and NVSwitch evidence texts.
 * report_data[32:64] is the SHA-256 of the public key of the VM's attestation service, which signs
 * its whole answer (`attested_body`); whatever the evidence shows outside that body is unsigned.
 *
 * report-data.ts imports this module and the capabilities import report-data.ts, so the parts of the
 * capabilities used here are loaded when called, not at the top.
 */

/** ML-KEM-768 encapsulation key size (FIPS 203). */
export const CHUTES_MLKEM768_PUBKEY_BYTES = 1184
export const CHUTES_MAX_ATTESTED_BODY_BYTES = 8 * 1024 * 1024
export const CHUTES_MAX_GPUS = 64
export const CHUTES_MAX_WORKLOAD_ID_LEN = 128
/** The first VM image whose quote binds the workload and the GPU evidence. */
export const CHUTES_WORKLOAD_MIN_VERSION = '1.6.0'

/** What a 1.6.0+ quote says runs in the instance. */
export interface ChutesWorkload {
  /** "sha256:<64 hex>" */
  image_digest: string
  chute_id: string
  config_id: string
}

/** One instance's evidence as Chutes serves it: `/instances/{id}/evidence`, or an entry of `/chutes/{id}/evidence`. Unchecked. */
export interface ChutesRawInstanceEvidence {
  tee_type?: unknown
  quote?: unknown
  gpu_evidence?: unknown
  gpu_evidence_raw?: unknown
  nvswitch_evidence_raw?: unknown
  workload?: unknown
  instance_id?: unknown
  certificate?: unknown
  signature?: unknown
  attested_body?: unknown
}

/** The attestation service's signed answer: its certificate, its signature and the exact bytes signed. */
export interface ChutesResponderProof {
  certificateB64: string
  signatureB64: string
  attestedBodyB64: string
}

export type ChutesVersionTuple = readonly [major: number, minor: number, patch: number]

/** What a signed `attested_body` holds. Parsed only: nothing here has been checked against a quote. */
export interface ChutesAttestedBody {
  nonce: unknown
  quoteBytes: Uint8Array
  gpuEvidence: NvidiaGpuEvidence
  /** The GPU evidence as the JSON text that was signed. */
  gpuEvidenceRaw: string
  nvswitchEvidenceRaw?: string
  workload?: ChutesWorkload
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function sha256(...parts: (Uint8Array | string)[]): Buffer {
  const h = createHash('sha256')
  for (const part of parts) h.update(part)
  return h.digest()
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b)
}

const isPresent = (value: unknown): boolean => value !== undefined && value !== null

/** Text to hash as UTF-8. A lone surrogate has no UTF-8 form, and two such texts would share one hash. */
function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`${what} is not text`)
  if (Buffer.from(value, 'utf8').toString('utf8') !== value) throw new Error(`${what} is not UTF-8 text`)
  return value
}

/** Decode standard, padded base64, refusing anything `Buffer.from` would repair or skip. */
export function decodeBase64(value: unknown, what: string, maxBytes = CHUTES_MAX_ATTESTED_BODY_BYTES): Buffer {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${what} is not base64 text`)
  if (value.length > Math.ceil(maxBytes / 3) * 4) throw new Error(`${what} is larger than ${maxBytes} bytes`)
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error(`${what} is not standard base64`)
  if (bytes.length > maxBytes) throw new Error(`${what} is larger than ${maxBytes} bytes`)
  return bytes
}

/** The leading major.minor.patch of a VM image version, as Chutes reads it; undefined when it has none. */
export function parseChutesVersion(version: string): ChutesVersionTuple | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

/** Whether a VM image's quotes bind the workload and the GPU evidence (from CHUTES_WORKLOAD_MIN_VERSION on). */
export function isChutesWorkloadBoundVersion(version: string): boolean {
  const have = parseChutesVersion(version)
  if (!have) return false
  const min = parseChutesVersion(CHUTES_WORKLOAD_MIN_VERSION)!
  const differs = have.findIndex((part, i) => part !== min[i])
  return differs === -1 || have[differs]! > min[differs]!
}

/** Decode an instance's E2E public key; throws unless it is exactly one ML-KEM-768 encapsulation key. */
export function validateChutesE2ePubkey(e2ePubkeyB64: string): Uint8Array {
  const key = decodeBase64(e2ePubkeyB64, 'chutes e2e_pubkey')
  if (key.length !== CHUTES_MLKEM768_PUBKEY_BYTES) {
    throw new Error(`chutes e2e_pubkey is ${key.length} bytes, not an ML-KEM-768 public key (${CHUTES_MLKEM768_PUBKEY_BYTES})`)
  }
  return new Uint8Array(key)
}

/**
 * The key binding n = SHA-256(nonce_hex ‖ e2e_pubkey_b64), over both as text. It is also the nonce the
 * instance's GPU evidence answers. `allowArbitraryKeyLen` is for the older nonce-pubkey-sha256-v1
 * scheme, which is defined over any key.
 */
export function chutesKeyBinding(nonce: Uint8Array, e2ePubkeyB64: string, opts?: { allowArbitraryKeyLen?: boolean }): Uint8Array {
  if (nonce.length !== 32) throw new Error('chutes key binding requires a 32-byte nonce')
  if (opts?.allowArbitraryKeyLen !== true) validateChutesE2ePubkey(e2ePubkeyB64)
  return new Uint8Array(sha256(Buffer.from(nonce).toString('hex'), e2ePubkeyB64))
}

const IMAGE_DIGEST = /^sha256:([0-9a-f]{64})$/

/** Check a workload object. Returns the three fields the quote binds; other members are ignored, as Chutes does. */
export function parseChutesWorkload(raw: unknown): ChutesWorkload {
  if (!isObj(raw)) throw new Error('chutes workload is not an object')
  const { image_digest, chute_id, config_id } = raw
  if (typeof image_digest !== 'string' || !IMAGE_DIGEST.test(image_digest)) {
    throw new Error('chutes workload image_digest is not "sha256:<64 hex>"')
  }
  const id = (value: unknown, name: string): string => {
    if (typeof value !== 'string' || value.length === 0 || value.length > CHUTES_MAX_WORKLOAD_ID_LEN) {
      throw new Error(`chutes workload ${name} is not text of 1 to ${CHUTES_MAX_WORKLOAD_ID_LEN} characters`)
    }
    return requireText(value, `chutes workload ${name}`)
  }
  return { image_digest, chute_id: id(chute_id, 'chute_id'), config_id: id(config_id, 'config_id') }
}

/**
 * The NVSwitch evidence is a JSON list with an object per switch: empty on a machine without switches, four
 * on an HGX board. Only its form is checked, as chutes-attest does: NVIDIA's GPU service takes no switch
 * evidence, so the quote's commitment is what stands behind it, and either length must pass.
 */
function checkNvswitchEvidence(raw: string): void {
  const switches = parseStrictJson(raw)
  if (!Array.isArray(switches)) throw new Error('chutes nvswitch_evidence_raw is not a JSON list')
  if (switches.length > CHUTES_MAX_GPUS) throw new Error(`chutes nvswitch_evidence_raw lists more than ${CHUTES_MAX_GPUS} switches`)
  if (!switches.every(isObj)) throw new Error('chutes nvswitch_evidence_raw has an entry that is not an object')
}

/** report_data[0:32] of a 1.6.0+ quote. The evidence texts are hashed exactly as Chutes serves them. */
export function chutesBoundReportData(
  keyBinding32: Uint8Array,
  workload: ChutesWorkload,
  gpuEvidenceRaw: string,
  nvswitchEvidenceRaw: string,
): Uint8Array {
  if (keyBinding32.length !== 32) throw new Error('chutes key binding must be 32 bytes')
  const { image_digest, chute_id, config_id } = parseChutesWorkload(workload)
  const gpu = requireText(gpuEvidenceRaw, 'chutes gpu_evidence_raw')
  const nvswitch = requireText(nvswitchEvidenceRaw, 'chutes nvswitch_evidence_raw')
  checkNvswitchEvidence(nvswitch)
  return new Uint8Array(sha256(
    keyBinding32,
    Buffer.from(IMAGE_DIGEST.exec(image_digest)![1]!, 'hex'),
    sha256(chute_id),
    sha256(config_id),
    sha256(gpu),
    sha256(nvswitch),
  ))
}

/** The public key of the attestation service's certificate, and the SHA-256 of its DER SPKI that report_data[32:64] holds. */
export function spkiSha256FromCertDerB64(certificateB64: string): { spkiSha256: Uint8Array; publicKey: KeyObject } {
  const der = decodeBase64(certificateB64, 'chutes certificate')
  const cert = new X509Certificate(der)
  // Node also reads PEM, and ignores bytes after a certificate.
  if (!cert.raw.equals(der)) throw new Error('chutes certificate is not one DER certificate')
  const { publicKey } = cert
  if (publicKey.asymmetricKeyType !== 'rsa') throw new Error(`chutes certificate key is ${publicKey.asymmetricKeyType ?? 'unknown'}, not RSA`)
  return { spkiSha256: new Uint8Array(sha256(publicKey.export({ type: 'spki', format: 'der' }))), publicKey }
}

/**
 * Chutes' GPU evidence, a list of { arch, evidence, certificate }, as the { arch, evidence_list } NVIDIA
 * takes. The latter form is accepted too. Undefined only when there is none; throws on anything malformed.
 */
export function reshapeChutesGpuEvidence(raw: unknown): NvidiaGpuEvidence | undefined {
  if (raw === undefined || raw === null) return undefined
  const text = (value: unknown, what: string): string => {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`chutes GPU evidence has no "${what}"`)
    return value
  }
  const reshaped = !Array.isArray(raw)
  if (reshaped && !isObj(raw)) throw new Error('chutes GPU evidence is not a list')
  const list = reshaped ? raw['evidence_list'] : raw
  if (!Array.isArray(list) || list.length === 0) throw new Error('chutes GPU evidence lists no GPU')
  if (list.length > CHUTES_MAX_GPUS) throw new Error(`chutes GPU evidence lists more than ${CHUTES_MAX_GPUS} GPUs`)
  const items = list.map((item: unknown) => {
    if (!isObj(item)) throw new Error('chutes GPU evidence has an entry that is not an object')
    return item
  })
  const arch = text(reshaped ? raw['arch'] : items[0]!['arch'], 'arch')
  return {
    arch,
    evidence_list: items.map((item) => {
      // An entry of the reshaped form names no architecture of its own.
      if (reshaped ? isPresent(item['arch']) && item['arch'] !== arch : text(item['arch'], 'arch') !== arch) {
        throw new Error('chutes GPU evidence mixes GPU architectures')
      }
      return { evidence: text(item['evidence'], 'evidence'), certificate: text(item['certificate'], 'certificate') }
    }),
  }
}

/** The one name of a pair the body uses: VM images renamed both fields, and a body with both could be read two ways. */
function oneOf(evidence: Record<string, unknown>, names: readonly [string, string]): unknown {
  const present = names.filter((name) => Object.hasOwn(evidence, name))
  if (present.length !== 1) throw new Error(`chutes attested_body must have exactly one of ${names.join(' and ')}`)
  return evidence[present[0]!]
}

/** Parse a base64 `attested_body`. Throws on anything malformed; the signature is the caller's to check. */
export function parseChutesAttestedBody(attestedBodyB64: string): ChutesAttestedBody {
  const bytes = decodeBase64(attestedBodyB64, 'chutes attested_body')
  const body = parseStrictJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  const evidence = isObj(body) ? body['evidence'] : undefined
  if (!isObj(body) || !isObj(evidence)) throw new Error('chutes attested_body has no evidence object')
  const quoteBytes = decodeBase64(oneOf(evidence, ['quote', 'tdx_quote']), 'chutes attested_body quote')
  const gpuEvidenceRaw = requireText(oneOf(evidence, ['gpu_evidence', 'nvtrust_evidence']), 'chutes attested_body GPU evidence')
  const gpuEvidence = reshapeChutesGpuEvidence(parseStrictJson(gpuEvidenceRaw))
  if (!gpuEvidence) throw new Error('chutes attested_body has no GPU evidence')
  const { nvswitch_evidence: nvswitch, workload } = evidence
  return {
    nonce: body['nonce'],
    quoteBytes: new Uint8Array(quoteBytes),
    gpuEvidence,
    gpuEvidenceRaw,
    ...(isPresent(nvswitch) ? { nvswitchEvidenceRaw: requireText(nvswitch, 'chutes attested_body nvswitch_evidence') } : {}),
    ...(isPresent(workload) ? { workload: parseChutesWorkload(workload) } : {}),
  }
}

export interface ChutesResponderParams extends ChutesResponderProof {
  /** The verified quote's 64-byte report_data. */
  reportData: Uint8Array
  quoteBytes: Uint8Array
  nonce: Uint8Array
  expectedGpuEvidenceRaw?: string
  expectedNvswitchEvidenceRaw?: string
  /** Left out, the signed body must name no workload either. */
  expectedWorkload?: ChutesWorkload
}

export type ChutesResponderResult =
  | { ok: true; gpuEvidence: NvidiaGpuEvidence; gpuEvidenceRaw: string; nvswitchEvidenceRaw?: string; workload?: ChutesWorkload }
  | { ok: false; error: string }

/**
 * Check I5 of chutes-attest: the certificate's key is the one the quote commits to, it signed this
 * `attested_body`, and the body answers this nonce with this quote and the evidence expected. Never throws.
 */
export function verifyChutesResponderProof(params: ChutesResponderParams): ChutesResponderResult {
  const fail = (error: string): ChutesResponderResult => ({ ok: false, error })
  try {
    if (params.reportData.length < 64) return fail('report_data is shorter than 64 bytes')
    const { spkiSha256, publicKey } = spkiSha256FromCertDerB64(params.certificateB64)
    if (!equalBytes(spkiSha256, params.reportData.subarray(32, 64))) return fail('report_data[32:64] is not the SHA-256 of the chutes certificate key')
    const signature = decodeBase64(params.signatureB64, 'chutes signature')
    const signed = decodeBase64(params.attestedBodyB64, 'chutes attested_body')
    if (!verifySignature('sha256', signed, { key: publicKey, padding: constants.RSA_PKCS1_PADDING }, signature)) {
      return fail('the chutes attested_body signature does not verify')
    }
    const body = parseChutesAttestedBody(params.attestedBodyB64)
    if (body.nonce !== Buffer.from(params.nonce).toString('hex')) return fail('the chutes attested_body does not name this nonce')
    if (!equalBytes(body.quoteBytes, params.quoteBytes)) return fail('the chutes attested_body carries another quote')
    if (params.expectedGpuEvidenceRaw !== undefined && body.gpuEvidenceRaw !== params.expectedGpuEvidenceRaw) {
      return fail('the signed GPU evidence differs from gpu_evidence_raw')
    }
    if (params.expectedNvswitchEvidenceRaw !== undefined && body.nvswitchEvidenceRaw !== params.expectedNvswitchEvidenceRaw) {
      return fail('the signed NVSwitch evidence differs from nvswitch_evidence_raw')
    }
    const { workload } = body
    const expected = params.expectedWorkload
    const sameWorkload = expected === undefined || workload === undefined
      ? expected === workload
      : workload.image_digest === expected.image_digest && workload.chute_id === expected.chute_id && workload.config_id === expected.config_id
    if (!sameWorkload) return fail('the signed workload differs from the evidence\'s workload')
    return {
      ok: true,
      gpuEvidence: body.gpuEvidence,
      gpuEvidenceRaw: body.gpuEvidenceRaw,
      ...(body.nvswitchEvidenceRaw !== undefined ? { nvswitchEvidenceRaw: body.nvswitchEvidenceRaw } : {}),
      ...(workload ? { workload } : {}),
    }
  } catch (err) {
    return fail(msg(err))
  }
}

export interface ChutesInstanceParams {
  chuteId: string
  instanceId: string
  /** The instance's key as `/e2e/instances` lists it: the key prompts will be encrypted to. */
  e2ePubkey: string
  /** The launch config `/e2e/instances` lists for the instance, when it does. */
  listedConfigId?: string
  /** The 32 bytes the evidence was requested with. */
  nonce: Uint8Array
  /** A ChutesRawInstanceEvidence, unchecked. */
  rawEvidence: unknown
  /** Default: APPROVED_PROVIDER_MEASUREMENTS. Only its Chutes entries with a VM version and RTMR1-3 count. */
  approvedMeasurements?: readonly ApprovedProviderMeasurement[]
  verifyQuote?: VerifyQuoteFn
  verifyGpu?: GpuVerifyFn
  nowSecs?: number
}

export type ChutesInstanceResult =
  | { ok: true; instanceId: string; e2ePubkey: string; vmVersion: string; gpuCount?: number }
  /** `transient`: NVIDIA's service gave no verdict, so asking again later may pass. */
  | { ok: false; error: string; transient?: boolean }

/** The version of the approved Chutes VM image this quote measured. */
async function approvedVmVersion(td: TdMeasurements, approved: readonly ApprovedProviderMeasurement[] | undefined): Promise<string | undefined> {
  const { matchesMeasurement } = await import('./caps/measured-image.js')
  const entries = approved ?? (await import('./approved-provider-measurements.js')).APPROVED_PROVIDER_MEASUREMENTS
  return entries.find((entry) => entry.provider === 'Chutes' && entry.vmVersion !== undefined
    && entry.rtmr1 !== undefined && entry.rtmr2 !== undefined && entry.rtmr3 !== undefined
    && matchesMeasurement(entry, td))?.vmVersion
}

/**
 * The GPU evidence of a quote whose report_data matches the layout of its VM image. Throws when it doesn't.
 * The layout comes from the measured image, never from the evidence, so a newer image cannot pass as an older one.
 */
function boundGpuEvidence(
  params: ChutesInstanceParams, evidence: ChutesRawInstanceEvidence, quoteBytes: Uint8Array, reportData: Uint8Array, n: Uint8Array, vmVersion: string,
): NvidiaGpuEvidence | undefined {
  const text = (name: keyof ChutesRawInstanceEvidence): string => requireText(evidence[name], `chutes ${name}`)
  const commitment = reportData.subarray(0, 32)
  const responder = (expected: Pick<ChutesResponderParams, 'expectedGpuEvidenceRaw' | 'expectedNvswitchEvidenceRaw' | 'expectedWorkload'>): NvidiaGpuEvidence => {
    const proof = verifyChutesResponderProof({
      reportData, quoteBytes, nonce: params.nonce,
      certificateB64: text('certificate'), signatureB64: text('signature'), attestedBodyB64: text('attested_body'), ...expected,
    })
    if (!proof.ok) throw new Error(proof.error)
    return proof.gpuEvidence
  }

  if (isChutesWorkloadBoundVersion(vmVersion)) {
    const workload = parseChutesWorkload(evidence.workload)
    if (workload.chute_id !== params.chuteId) throw new Error('the attested workload is another chute')
    if (params.listedConfigId !== undefined && workload.config_id !== params.listedConfigId) throw new Error('the attested workload is another launch config than the listed one')
    const gpuEvidenceRaw = text('gpu_evidence_raw')
    const nvswitchEvidenceRaw = text('nvswitch_evidence_raw')
    if (!equalBytes(chutesBoundReportData(n, workload, gpuEvidenceRaw, nvswitchEvidenceRaw), commitment)) {
      throw new Error(`report_data does not bind this nonce, key, workload and GPU evidence (VM image ${vmVersion})`)
    }
    return responder({ expectedGpuEvidenceRaw: gpuEvidenceRaw, expectedNvswitchEvidenceRaw: nvswitchEvidenceRaw, expectedWorkload: workload })
  }

  if (isPresent(evidence.workload)) throw new Error(`the evidence names a workload, which VM image ${vmVersion} does not attest`)
  if (!equalBytes(n, commitment)) throw new Error(`report_data does not bind this nonce and key (VM image ${vmVersion})`)
  // The quote says whether the VM has an attestation service. If it does, evidence without its signature had
  // it taken off, so the unsigned GPU evidence beside it proves nothing.
  const signed = reportData.length !== 64 || reportData.subarray(32, 64).some((byte) => byte !== 0)
  if (signed || isPresent(evidence.certificate) || isPresent(evidence.signature) || isPresent(evidence.attested_body)) {
    return responder(isPresent(evidence.gpu_evidence_raw) ? { expectedGpuEvidenceRaw: text('gpu_evidence_raw') } : {})
  }
  return reshapeChutesGpuEvidence(evidence.gpu_evidence)
}

/**
 * Whether prompts may be encrypted to a Chutes instance: genuine, current Intel TDX running an
 * approved Chutes VM image, whose quote binds this nonce and the instance's listed key, with NVIDIA
 * vouching for its GPUs. Never throws; anything short of all of it is `ok: false`.
 */
export async function verifyChutesInstanceEvidence(params: ChutesInstanceParams): Promise<ChutesInstanceResult> {
  const { instanceId, e2ePubkey, nonce, rawEvidence } = params
  const fail = (error: string, transient?: boolean): ChutesInstanceResult => ({ ok: false, error, ...(transient ? { transient } : {}) })
  try {
    if (!isObj(rawEvidence)) return fail('chutes instance evidence is not an object')
    const evidence: ChutesRawInstanceEvidence = rawEvidence
    if (isPresent(evidence.tee_type) && String(evidence.tee_type).toLowerCase() !== 'tdx') return fail('chutes instance is not Intel TDX')
    if (isPresent(evidence.instance_id) && evidence.instance_id !== instanceId) return fail('the evidence is of another chutes instance')
    const n = chutesKeyBinding(nonce, e2ePubkey)
    const quoteBytes = new Uint8Array(decodeBase64(evidence.quote, 'chutes quote'))

    const verifyQuote = params.verifyQuote ?? (await import('./caps/tee-tdx.js')).defaultVerifyQuote
    let raw: RawTdxVerification
    try {
      raw = await verifyQuote(quoteBytes, undefined, params.nowSecs ?? Math.floor(Date.now() / 1000))
    } catch (err) {
      return fail(`quote verification failed: ${msg(err)}`)
    }
    if (!isTcbAcceptable(raw.status)) return fail(`TCB status not acceptable: ${raw.status || 'unknown'}`)
    const { td } = raw
    if (!td) return fail('quote is not an Intel TDX quote')
    if (td.debug !== false) return fail(td.debug ? 'TDX debug mode is enabled' : 'TDX debug mode could not be determined')

    const vmVersion = await approvedVmVersion(td, params.approvedMeasurements)
    if (vmVersion === undefined) return fail('the quote matches no approved Chutes VM image')
    if (!parseChutesVersion(vmVersion)) return fail(`approved Chutes VM image version "${vmVersion}" cannot be read`)

    const gpuEvidence = boundGpuEvidence(params, evidence, quoteBytes, td.reportData, n, vmVersion)
    if (!gpuEvidence) return fail('chutes instance returned no GPU evidence')
    const verifyGpu = params.verifyGpu ?? (await import('./caps/gpu-nvidia.js')).defaultGpuVerify
    const gpu = await verifyGpu(new TextEncoder().encode(JSON.stringify(gpuEvidence)), n)
    if (!gpu.ok) return fail(`GPU attestation failed: ${gpu.detail}`, gpu.transient)
    return { ok: true, instanceId, e2ePubkey, vmVersion, gpuCount: gpuEvidence.evidence_list.length }
  } catch (err) {
    return fail(msg(err))
  }
}
