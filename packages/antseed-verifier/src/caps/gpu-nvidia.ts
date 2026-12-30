import type { JWTVerifyGetKey } from 'jose'
import type { ClaimResult } from '../antseed-node-types.js'
import type { Capability, CapabilityCollectInput, CapabilityVerifyInput } from '../capability.js'
import { claimId } from '../shared.js'
import { collectJsonFieldViaHttp } from '../collect/http.js'
import { decodeTeeTdxEvidence, PROVIDER_TEE_CAP_ID, type ReportDataBinding } from './tee-tdx.js'
import { chutesWorkloadV1, getReportDataScheme } from '../report-data.js'
import { parseChutesAttestedBody, reshapeChutesGpuEvidence } from '../chutes-verify.js'
import { parseStrictJson } from '../strict-json.js'
import {
  NRAS_GPU_ATTEST_URL_DEFAULT,
  NRAS_JWKS_URL_DEFAULT,
  buildNrasRequest,
  defaultNrasSubmit,
  verifyEar,
  type NrasSubmitFn,
  type NvidiaGpuEvidence,
} from '../nras.js'

/**
 * Capability 'seller-provider-gpu-cc': proves the inference provider's GPUs run NVIDIA
 * Confidential Computing, via NVIDIA's Remote Attestation Service (NRAS). The buyer submits
 * the provider's per-GPU CC evidence and the buyer's nonce to NRAS, then verifies the returned
 * EAR (signed JWT): the signature is valid against NVIDIA's JWKS, the overall result is success,
 * the CC mode is on, and the nonce binds this round.
 *
 * Informational, not required: a CPU-only seller (no GPUs) must still verify, so this cap is
 * never in the buyer's required set. The seller offers it only when it configures a provider
 * evidence route and a GPU evidence field; otherwise it omits the cap. The buyer-side check goes
 * through an injectable GpuVerifyFn (see below) so an offline verifier can replace it.
 */

export const GPU_CAP_ID = 'seller-provider-gpu-cc'

/** Mode switch: 'nras' (default, verify via NRAS) or 'local' (offline; not implemented). */
const GPU_MODE_ENV = 'ANTSEED_VERIFIER_GPU_MODE'
/** Env overrides for NVIDIA's endpoints (defaults point at NRAS; useful for tests and staging). */
const NRAS_URL_ENV = 'ANTSEED_VERIFIER_NRAS_URL'
const NRAS_JWKS_ENV = 'ANTSEED_VERIFIER_NRAS_JWKS_URL'

/** Result of a GPU-CC check — the cap maps this into a ClaimResult. */
export interface GpuVerification {
  ok: boolean
  detail: string
  /** Set on network or service errors (NRAS unreachable). These are retryable, not a real verdict. */
  transient?: boolean
}

/**
 * The injectable seam: verify a provider's GPU-CC evidence against the buyer's nonce. The
 * default is NRAS. A localGpuVerify implements the offline path behind the same type, so a
 * swap needs no cap change. Tests inject a stub to exercise the cap's policy.
 */
export type GpuVerifyFn = (evidence: Uint8Array, nonce: Uint8Array) => Promise<GpuVerification>

/** Decode the provider's GPU evidence bytes (JSON: { arch, evidence_list }). */
function decodeGpuEvidence(bytes: Uint8Array): NvidiaGpuEvidence {
  return JSON.parse(new TextDecoder().decode(bytes)) as NvidiaGpuEvidence
}

/** Config for the NRAS verifier. All fields are optional, so production uses NVIDIA defaults and real JWKS. */
export interface NrasOptions {
  nrasUrl?: string
  jwksUrl?: string
  /** Injectable NRAS submit (default POSTs to NRAS). */
  submit?: NrasSubmitFn
  /** Injectable jose key resolver (default fetches NVIDIA's JWKS). */
  getKey?: JWTVerifyGetKey
}

/** NVIDIA's signing keys by JWKS URL: jose keeps the fetched keys on the resolver, so a new one each time fetches them each time. */
const keysets = new Map<string, JWTVerifyGetKey>()

async function keysetOf(jwksUrl: string): Promise<JWTVerifyGetKey> {
  const { createRemoteJWKSet } = await import('jose')
  let keyset = keysets.get(jwksUrl)
  if (!keyset) keysets.set(jwksUrl, keyset = createRemoteJWKSet(new URL(jwksUrl)))
  return keyset
}

/** jose's errors for a keyset that was read but has no single key for this token. All others mean it could not be read. */
const NO_KEY_CODES: ReadonlySet<unknown> = new Set(['ERR_JWKS_NO_MATCHING_KEY', 'ERR_JWKS_MULTIPLE_MATCHING_KEYS', 'ERR_JOSE_NOT_SUPPORTED'])

/**
 * Build a NRAS-backed GpuVerifyFn. It submits the provider evidence and nonce to NRAS and
 * verifies the EAR. Network or service errors are marked transient (retryable). Anything else
 * (malformed evidence, bad signature, failed claim, nonce mismatch) fails closed as a real
 * verdict. jose is imported lazily (only here) so the seller half and CPU-only buyers never load it.
 */
export function makeNrasGpuVerify(opts: NrasOptions = {}): GpuVerifyFn {
  return async (evidenceBytes, nonce) => {
    const nrasUrl = opts.nrasUrl ?? process.env[NRAS_URL_ENV]?.trim() ?? NRAS_GPU_ATTEST_URL_DEFAULT

    let request
    try {
      request = buildNrasRequest(decodeGpuEvidence(evidenceBytes), nonce)
    } catch (err) {
      return { ok: false, detail: `invalid GPU evidence: ${msg(err)}` }
    }

    let response: unknown
    try {
      response = await (opts.submit ?? defaultNrasSubmit)(nrasUrl, request)
    } catch (err) {
      // NRAS unreachable or 5xx — transient, not an attestation verdict.
      return { ok: false, transient: true, detail: `NRAS request failed: ${msg(err)}` }
    }

    const keyset = opts.getKey ?? await keysetOf(opts.jwksUrl ?? process.env[NRAS_JWKS_ENV]?.trim() ?? NRAS_JWKS_URL_DEFAULT)
    let unreadable: unknown
    const getKey: JWTVerifyGetKey = async (header, token) => {
      try {
        return await keyset(header, token)
      } catch (err) {
        if (!NO_KEY_CODES.has((err as { code?: unknown } | null)?.code)) unreadable = err
        throw err
      }
    }
    const r = await verifyEar(response, nonce, getKey)
    // Without NVIDIA's keys nothing was checked, so it is no verdict either.
    if (!r.ok && unreadable !== undefined) return { ok: false, transient: true, detail: `NRAS signing keys could not be fetched: ${msg(unreadable)}` }
    return { ok: r.ok, detail: r.reason }
  }
}

/** Default NRAS verifier (production). */
export const nrasGpuVerify: GpuVerifyFn = makeNrasGpuVerify()

/**
 * Offline GPU verifier — reserved for the nvtrust-style local path (report + device cert chain
 * + RIM, no external service). Not implemented: it returns a clear, non-transient error so an
 * operator who sets ANTSEED_VERIFIER_GPU_MODE=local gets an explicit "not implemented", not silence.
 */
export const localGpuVerify: GpuVerifyFn = async () => ({
  ok: false,
  detail: 'offline GPU verification not yet implemented (ANTSEED_VERIFIER_GPU_MODE=local)',
})

/** Dispatch on ANTSEED_VERIFIER_GPU_MODE: 'nras' or 'local'. An unknown mode fails closed. */
export const defaultGpuVerify: GpuVerifyFn = (evidence, nonce) => {
  const mode = (process.env[GPU_MODE_ENV]?.trim() || 'nras').toLowerCase()
  if (mode === 'local') return localGpuVerify(evidence, nonce)
  if (mode === 'nras') return nrasGpuVerify(evidence, nonce)
  return Promise.resolve({ ok: false, detail: `unknown ${GPU_MODE_ENV} "${mode}" (expected "nras" or "local")` })
}

/** Config-key convention for this cap's collector settings (mirrors tee-tdx's tdxConfigKey). */
export function gpuConfigKey(key: string): string {
  return `${GPU_CAP_ID}.${key}`
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The report_data binding the provider quote in the bundle declares; undefined when there is no quote or it
 * declares none. Throws when the quote's evidence is malformed: read as "no binding", it would skip the
 * comparison with the signed GPU evidence.
 */
function providerBinding(bundle: Record<string, Uint8Array> | undefined): ReportDataBinding | undefined {
  const providerEvidence = bundle?.[PROVIDER_TEE_CAP_ID]
  return providerEvidence ? decodeTeeTdxEvidence(providerEvidence).binding : undefined
}

/**
 * The nonce to submit to NRAS this round. A provider that binds its TDX quote with a report_data
 * scheme (e.g. Chutes' nonce-pubkey-sha256-v1) also binds its GPU evidence to that scheme's derived
 * nonce, not the raw round nonce — so the code asks the declared scheme for it. With no scheme, it
 * uses the raw nonce. Any issue with the scheme falls back to the raw nonce (fail-open is safe
 * here — verifyEar still enforces the eat_nonce match).
 */
function nrasNonceFor(nonce: Uint8Array, binding: ReportDataBinding | undefined): Uint8Array {
  if (!binding) return nonce
  try {
    const scheme = getReportDataScheme(binding.scheme)
    return scheme ? scheme.gpuNonce(nonce, binding.ingredients) : nonce
  } catch {
    return nonce
  }
}

/**
 * A chutes-workload-v1 quote commits to the GPU evidence. The evidence this cap submits arrives
 * separately, so it must be that same evidence, or NVIDIA would vouch for other GPUs than the ones
 * the quote names. Returns why it isn't, if it isn't.
 */
function differsFromSignedGpuEvidence(evidence: Uint8Array, binding: ReportDataBinding | undefined): string | undefined {
  if (binding?.scheme !== chutesWorkloadV1.id) return undefined
  // The binding is the seller's word, but the provider TEE cap checks it against the quote.
  const { gpuEvidenceRaw, responderAttestedBodyB64 } = binding.ingredients
  let signed: NvidiaGpuEvidence | undefined
  let submitted: NvidiaGpuEvidence | undefined
  try {
    signed = reshapeChutesGpuEvidence(parseStrictJson(gpuEvidenceRaw ?? parseChutesAttestedBody(responderAttestedBodyB64 ?? '').gpuEvidenceRaw))
  } catch (err) {
    return `the signed GPU evidence committed in the provider TDX quote cannot be read: ${msg(err)}`
  }
  try {
    submitted = reshapeChutesGpuEvidence(parseStrictJson(new TextDecoder().decode(evidence)))
  } catch (err) {
    return `invalid GPU evidence: ${msg(err)}`
  }
  // Both are rebuilt with the same fields in the same order, so equal text means equal evidence.
  if (signed && submitted && JSON.stringify(signed) === JSON.stringify(submitted)) return undefined
  return 'GPU evidence does not match the signed GPU evidence committed in the provider TDX quote'
}

/**
 * Mint the GPU-CC capability. `gpuVerify` is the injected buyer-side check (default: NRAS);
 * tests pass a stub. collect fetches the provider's GPU evidence from the same provider
 * evidence route as the TDX quote (config-supplied url and field). It throws when either is
 * absent, so the cap is omitted.
 */
export function makeGpuNvidiaCap(gpuVerify: GpuVerifyFn = defaultGpuVerify): Capability {
  return {
    id: GPU_CAP_ID,

    async verify(input: CapabilityVerifyInput): Promise<ClaimResult> {
      const claim = claimId(GPU_CAP_ID)
      // Fail-closed: no evidence means the GPUs cannot be attested.
      if (!input.evidence) return { claim, ok: false, detail: 'seller returned no GPU CC evidence' }
      // Failed until it passes, so a check that throws or is unreachable never reads as "no GPU".
      const facts = input.round ? (input.round.providerFacts ??= {}) : undefined
      if (facts) facts.gpuCcStatus = 'failed'
      let binding: ReportDataBinding | undefined
      try {
        binding = providerBinding(input.evidenceBundle)
      } catch (err) {
        return { claim, ok: false, detail: `the provider TDX evidence cannot be read: ${msg(err)}` }
      }
      const differs = differsFromSignedGpuEvidence(input.evidence, binding)
      if (differs) return { claim, ok: false, detail: differs }
      const r = await gpuVerify(input.evidence, nrasNonceFor(input.nonce, binding))
      if (facts && r.ok) facts.gpuCcStatus = 'passed'
      // ClaimResult has no transient field; show retryability in the human-readable detail.
      const detail = r.transient ? `[transient] ${r.detail}` : r.detail
      return { claim, ok: r.ok, detail }
    },

    async collect(input: CapabilityCollectInput): Promise<Uint8Array> {
      const url = input.config[gpuConfigKey('url')]
      const field = input.config[gpuConfigKey('field')]
      if (!url || !field) throw new Error('seller-provider-gpu-cc requires a provider url + gpu field; not offered')
      // The GPU evidence is a structured JSON object ({ arch, evidence_list }), not a lone
      // base64 blob — collect it as JSON bytes so its shape survives to the NRAS submit.
      return collectJsonFieldViaHttp(url, input.nonce, field)
    },
  }
}

export const gpuNvidiaCapability = makeGpuNvidiaCap()
