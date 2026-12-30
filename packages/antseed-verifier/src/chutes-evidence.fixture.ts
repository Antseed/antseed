import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { APPROVED_PROVIDER_MEASUREMENTS, type ApprovedProviderMeasurement } from './approved-provider-measurements.js'
import type { RawTdxVerification, VerifyQuoteFn } from './caps/tee-tdx.js'
import type { ChutesRawInstanceEvidence, ChutesWorkload } from './chutes-verify.js'

/** Test-only: a Chutes instance's evidence, signed by its own attestation service key. The hashes are written out here, not taken from chutes-verify.ts. */

export const CHUTE_ID = '11111111-1111-4111-8111-111111111111'
export const INSTANCE_ID = '22222222-2222-4222-8222-222222222222'
export const CONFIG_ID = '33333333-3333-4333-8333-333333333333'
export const GPUS = [
  { arch: 'HOPPER', evidence: 'ZXYw', certificate: 'Y2VydDA=' },
  { arch: 'HOPPER', evidence: 'ZXYx', certificate: 'Y2VydDE=' },
]
export const GPU_EVIDENCE = { arch: 'HOPPER', evidence_list: GPUS.map(({ evidence, certificate }) => ({ evidence, certificate })) }

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts)
  const size = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...size]), body])
}

/** A minimal self-made X.509 certificate for a key, base64 DER; `serial` tells two for one key apart. */
export function certificateFor(publicKey: KeyObject, signer: KeyObject, serial = 1): string {
  const algorithm = Buffer.from('300d06092a864886f70d01010b0500', 'hex') // sha256WithRSAEncryption
  const name = der(0x30)
  const validity = der(0x30, der(0x17, Buffer.from('260101000000Z')), der(0x17, Buffer.from('360101000000Z')))
  const body = der(0x30, der(0x02, Buffer.from([serial])), algorithm, name, validity, name, publicKey.export({ type: 'spki', format: 'der' }))
  return der(0x30, body, algorithm, der(0x03, Buffer.from([0]), sign('sha256', body, signer))).toString('base64')
}

const responder = generateKeyPairSync('rsa', { modulusLength: 2048 })
export const RESPONDER_KEY = responder.privateKey
export const RESPONDER_CERT = certificateFor(responder.publicKey, responder.privateKey)
const otherResponder = generateKeyPairSync('rsa', { modulusLength: 2048 })
export const OTHER_RESPONDER_CERT = certificateFor(otherResponder.publicKey, otherResponder.privateKey)

/** Sign an attested body as the attestation service does. */
export function signBody(body: unknown, key: KeyObject = RESPONDER_KEY): { attested_body: string; signature: string } {
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  return { attested_body: bytes.toString('base64'), signature: sign('sha256', bytes, key).toString('base64') }
}

export interface ChutesInstance {
  version: string
  e2ePubkey: string
  workload: ChutesWorkload
  /** n = SHA-256(nonce_hex ‖ e2e_pubkey_b64). */
  n: Buffer
  quote: Uint8Array
  reportData: Uint8Array
  /** The signed body, before encoding. */
  body: { nonce: string; evidence: Record<string, unknown> }
  /** What `/instances/{id}/evidence` answers. */
  raw: ChutesRawInstanceEvidence & Record<string, unknown>
}

/** An instance on VM image `version`, answering `nonce`. Its quote is `verifyChutesQuote`'s kind. */
export function chutesInstance(version: string, nonce: Uint8Array, opts: { e2ePubkey?: string; instanceId?: string } = {}): ChutesInstance {
  const { e2ePubkey = randomBytes(1184).toString('base64'), instanceId = INSTANCE_ID } = opts
  const nonceHex = Buffer.from(nonce).toString('hex')
  const n = sha256(nonceHex + e2ePubkey)
  const workload = { image_digest: `sha256:${'ab'.repeat(32)}`, chute_id: CHUTE_ID, config_id: CONFIG_ID }
  const gpuRaw = JSON.stringify(GPUS)
  const nvswitchRaw = '[{"evidence":"c3c=","certificate":"c3dj"}]'
  const bound = version >= '1.6.0'
  const lo = bound
    ? sha256(Buffer.concat([n, Buffer.from('ab'.repeat(32), 'hex'), sha256(CHUTE_ID), sha256(CONFIG_ID), sha256(gpuRaw), sha256(nvswitchRaw)]))
    : n
  const reportData = new Uint8Array(Buffer.concat([lo, sha256(responder.publicKey.export({ type: 'spki', format: 'der' }))]))
  const quote = new Uint8Array(Buffer.concat([reportData, Buffer.from(version.padEnd(16))]))
  const quoteB64 = Buffer.from(quote).toString('base64')
  const body = {
    nonce: nonceHex,
    evidence: bound
      ? { quote: quoteB64, gpu_evidence: gpuRaw, nvswitch_evidence: nvswitchRaw, workload }
      : { quote: quoteB64, nvtrust_evidence: gpuRaw },
  }
  return {
    version, e2ePubkey, workload, n, quote, reportData, body,
    raw: {
      tee_type: 'tdx', quote: quoteB64, gpu_evidence: GPUS, instance_id: instanceId, certificate: RESPONDER_CERT, ...signBody(body),
      ...(bound ? { workload, gpu_evidence_raw: gpuRaw, nvswitch_evidence_raw: nvswitchRaw } : { workload: null }),
    },
  }
}

/** Chutes' last image without a bound workload. Not on the built-in list: only a caller's own list can approve it. */
export const CHUTES_1_5_0: ApprovedProviderMeasurement = {
  name: 'Chutes TDX VM 1.5.0', provider: 'Chutes', vmVersion: '1.5.0', source: 'https://api.chutes.ai/servers/tdx/measurements', origins: ['https://api.chutes.ai'],
  mrtd: '261ce538b435e2d0e85fc97e254bc99154c507b7a8e13d59b69f8532384f1d0bfaadfddf3fccc6e0a411203840bbee8d',
  rtmr1: 'd3a862ff47357f374fc72c7f02a480a13790d1805e24aaa8de1f03994256625ce0f593ae35ea8f0c24d09f7df36cb0ed',
  rtmr2: 'e1de99043052f3e1ab5a4463d3310b5680e851631adf10e071b15cbd8b4d664ea435b0ec33e7f18e908dda60734056f7',
  rtmr3: '9617be835beac8c62093a9db424f015f3e12651235d0101c112729e7225b7a70836a184dee0b45f28cd190f1871afe6e',
}

/** The measurements of a Chutes VM image. */
export function chutesMeasurements(version: string) {
  const entry = [...APPROVED_PROVIDER_MEASUREMENTS, CHUTES_1_5_0].find((item) => item.vmVersion === version)!
  const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
  return { mrTd: bytes(entry.mrtd), rtMr0: new Uint8Array(48).fill(0xcd), rtMr1: bytes(entry.rtmr1!), rtMr2: bytes(entry.rtmr2!), rtMr3: bytes(entry.rtmr3!) }
}

/** Stub DCAP for `chutesInstance` quotes: report_data, then the VM image version. */
export const verifyChutesQuote: VerifyQuoteFn = async (quote): Promise<RawTdxVerification> => ({
  status: 'UpToDate',
  td: { ...chutesMeasurements(Buffer.from(quote.subarray(64)).toString().trim()), reportData: new Uint8Array(quote.subarray(0, 64)), debug: false },
})
