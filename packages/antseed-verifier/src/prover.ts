import { randomBytes } from 'node:crypto'
import type { Prover, SellerRequest, SellerResponse } from './antseed-node-types.js'
import './caps/index.js' // side-effect: register the capability menu
import { listCapabilities } from './capability.js'
import { evmAddressFromPrivateKey, signerFromPrivateKey } from './caps/seller-bound.js'
import { NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID, encodeTeeTdxEvidence, tdxConfigKey } from './caps/tee-tdx.js'
import { GPU_CAP_ID, gpuConfigKey } from './caps/gpu-nvidia.js'
import { claimsConfigKey } from './caps/provider-claims.js'
import { withProofPending, withProviderCode, type ProviderReport } from './provider-code.js'
import { loadAdapter } from './adapters/index.js'
import { approvedProviderAt } from './approved-providers.js'
import {
  CHANNEL_BINDING_HEADER,
  MAX_ATTEST_RESPONSE_BYTES,
  NONCE_BYTES,
  SELLER_BOUND_CAP_ID,
  VERIFIER_ID,
  decodeAttestRequest,
  encodeAttestResponse,
  evidenceConfigKey,
  normalizeChannelBinding,
  normalizePeerId,
} from './shared.js'

/**
 * Seller half — embedded prover (type:'prover'). For each requested capability the seller
 * supports (has a collector for, and whose collection succeeds), it produces evidence and
 * builds a per-cap evidence map. It omits unsupported caps. Config alone handles provider
 * differences (no provider specifics live here).
 *
 * Env config (the seller offers each provider cap only when the evidence URL and its field are
 * set, all off the same route):
 *   ANTSEED_TEE_PEER_ID                    this node's peer id (EVM address, no 0x) — required
 *   ANTSEED_VERIFIER_NODE_TEE              seller-node-tee-genuine source: "configfs" (default), "dstack", "confidential-space", or "http"
 *   ANTSEED_VERIFIER_DSTACK_SOCKET         override the dstack guest-agent socket path (default /var/run/dstack.sock)
 *   ANTSEED_VERIFIER_PROVIDER_ADAPTER      in-process provider adapter id (e.g. "chutes", "aci"); fetches provider evidence directly, no separate shim
 *   ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL provider evidence route ({nonce} hex placeholder); offers seller-provider-tee-genuine via http (alternative to an adapter)
 *   ANTSEED_VERIFIER_PROVIDER_TEE_FIELD    JSON field that holds the base64 provider quote (default "quote")
 *   ANTSEED_VERIFIER_PROVIDER_GPU_FIELD    JSON field that holds the provider's GPU CC evidence; offers seller-provider-gpu-cc
 *   ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD JSON field that holds the provider's base64 claims document; offers seller-provider-claims
 *   ANTSEED_VERIFIER_PROVIDER_BINDING_SCHEME       frozen report_data scheme the provider quote uses (e.g. "nonce-pubkey-sha256-v1"); buyer then verifies round binding
 *   ANTSEED_VERIFIER_PROVIDER_BINDING_PUBKEY_FIELD JSON field that holds the provider's base64 E2E pubkey (the ingredient that scheme binds)
 *   ANTSEED_VERIFIER_SIGNING_KEY           seller identity private key (hex) for seller-bound
 */

const PEER_ID_KEY = 'ANTSEED_TEE_PEER_ID'
const SIGNING_KEY = 'ANTSEED_VERIFIER_SIGNING_KEY'
const PROVIDER_ADAPTER = 'ANTSEED_VERIFIER_PROVIDER_ADAPTER'
const NODE_TEE_SOURCE = 'ANTSEED_VERIFIER_NODE_TEE'
const DSTACK_SOCKET = 'ANTSEED_VERIFIER_DSTACK_SOCKET'
const PROVIDER_EVIDENCE_URL = 'ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL'
const PROVIDER_TEE_FIELD = 'ANTSEED_VERIFIER_PROVIDER_TEE_FIELD'
const PROVIDER_GPU_FIELD = 'ANTSEED_VERIFIER_PROVIDER_GPU_FIELD'
const PROVIDER_CLAIMS_FIELD = 'ANTSEED_VERIFIER_PROVIDER_CLAIMS_FIELD'
const PROVIDER_BINDING_SCHEME = 'ANTSEED_VERIFIER_PROVIDER_BINDING_SCHEME'
const PROVIDER_BINDING_PUBKEY_FIELD = 'ANTSEED_VERIFIER_PROVIDER_BINDING_PUBKEY_FIELD'

/** What the seller-bound entry adds to a response, with room to spare. */
const SIGNATURE_ROOM_BYTES = 1024

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The lines last written for each request shape (see `logOutcome`). */
const loggedOutcomes = new Map<string, string>()

/**
 * Buyers attest every few seconds, so an unchanged outcome is written once, not on every request.
 * Outcomes are kept per request shape (the capabilities asked for, and whether the node quote was
 * ruled out because the connection could not be bound), so buyers that ask for different things do
 * not make each other's look new.
 */
function logOutcome(shape: string, lines: string[]): void {
  // Compare without what differs on every round: the reply quoted after an HTTP status, the JSON
  // parser's error (it quotes the reply too), configfs's random entry name or the nonce in a URL, and
  // the size of a reply that is too large.
  const outcome = lines
    .map((line) => line
      .replace(/(not offered: [^"]*?HTTP \d{3}).*/s, '$1')
      .replace(/(not offered: (?:[\w ]+: )?).*\b(?:valid|in|after|of) JSON\b.*/s, '$1JSON')
      .replace(/[0-9a-f]{16,}|\(\d+ bytes\)/g, '*'))
    .join('\n')
  if (loggedOutcomes.get(shape) === outcome) return
  loggedOutcomes.set(shape, outcome)
  for (const line of lines) process.stderr.write(line)
}

/**
 * Provider adapter path: when ANTSEED_VERIFIER_PROVIDER_ADAPTER names an adapter, fetch the
 * provider's evidence in-process (the adapter handles that provider's auth and response shape)
 * and map it onto the provider caps, instead of the generic http evidence route. The evidence
 * is also exposed as evidence:<capId> config so seller-bound binds it. A failure omits the
 * provider caps, like an unconfigured http route. Returns the parts of the provider's report that
 * prove its code.
 */
async function collectViaAdapter(
  nonce: Uint8Array,
  caps: string[],
  put: (capId: string, bytes: Uint8Array) => void,
  log: string[],
): Promise<ProviderReport | undefined> {
  const id = process.env[PROVIDER_ADAPTER]?.trim()
  if (!id) return
  try {
    const adapter = await loadAdapter(id)
    const ev = await adapter.fetchEvidence(nonce, process.env)
    if (caps.includes(PROVIDER_TEE_CAP_ID)) {
      const binding = ev.bindingScheme ? { scheme: ev.bindingScheme, ingredients: ev.ingredients ?? {} } : undefined
      put(PROVIDER_TEE_CAP_ID, encodeTeeTdxEvidence(ev.quote, undefined, binding, ev.origin ? { origin: ev.origin } : undefined))
    }
    if (ev.gpuEvidence && caps.includes(GPU_CAP_ID)) {
      put(GPU_CAP_ID, new TextEncoder().encode(JSON.stringify(ev.gpuEvidence)))
    }
    return { eventLog: ev.eventLog, appCompose: ev.appCompose }
  } catch (err) {
    log.push(`[${VERIFIER_ID}] provider adapter "${id}" not offered: ${msg(err)}\n`)
  }
}

function json(statusCode: number, body: unknown): SellerResponse {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  }
}

/**
 * Generic, provider-neutral collector config, namespaced per TDX cap so the node cap and
 * the provider cap never collide. The node cap defaults to a local configfs quote; the
 * seller offers the provider cap (via http) only when a provider evidence URL is configured.
 */
function baseConfig(): Record<string, string> {
  const cfg: Record<string, string> = {}
  // seller-node-tee-genuine: mint the quote locally; default to configfs when unset.
  cfg[tdxConfigKey(NODE_TEE_CAP_ID, 'source')] = process.env[NODE_TEE_SOURCE]?.trim() || 'configfs'
  // Optional dstack guest-agent socket override (Phala CVMs); default locations are used when unset.
  const dstackSocket = process.env[DSTACK_SOCKET]?.trim()
  if (dstackSocket) cfg[tdxConfigKey(NODE_TEE_CAP_ID, 'dstack.socket')] = dstackSocket
  // seller-provider-tee-genuine: offered only when a provider evidence route is configured.
  const provUrl = process.env[PROVIDER_EVIDENCE_URL]?.trim()
  if (provUrl) {
    cfg[tdxConfigKey(PROVIDER_TEE_CAP_ID, 'source')] = 'http'
    cfg[tdxConfigKey(PROVIDER_TEE_CAP_ID, 'url')] = provUrl
    cfg[tdxConfigKey(PROVIDER_TEE_CAP_ID, 'field')] = process.env[PROVIDER_TEE_FIELD]?.trim() || 'quote'
    // Optional: declare the provider's frozen report_data scheme so the buyer verifies the
    // provider quote is bound to this round and instance (e.g. Chutes' nonce-pubkey-sha256-v1).
    const bindingScheme = process.env[PROVIDER_BINDING_SCHEME]?.trim()
    if (bindingScheme) {
      cfg[tdxConfigKey(PROVIDER_TEE_CAP_ID, 'binding.scheme')] = bindingScheme
      const pubkeyField = process.env[PROVIDER_BINDING_PUBKEY_FIELD]?.trim()
      if (pubkeyField) cfg[tdxConfigKey(PROVIDER_TEE_CAP_ID, 'binding.pubkeyField')] = pubkeyField
    }
    // seller-provider-gpu-cc: same evidence route, offered only when a GPU field is named.
    const gpuField = process.env[PROVIDER_GPU_FIELD]?.trim()
    if (gpuField) {
      cfg[gpuConfigKey('url')] = provUrl
      cfg[gpuConfigKey('field')] = gpuField
    }
    // seller-provider-claims: same evidence route, offered only when a claims field is named.
    const claimsField = process.env[PROVIDER_CLAIMS_FIELD]?.trim()
    if (claimsField) {
      cfg[claimsConfigKey('url')] = provUrl
      cfg[claimsConfigKey('field')] = claimsField
    }
  }
  return cfg
}

/**
 * A signer for seller-bound, built from the seller's private key. It returns undefined when
 * no key is set (cap not offered) or the key's address does not match this node's peer id
 * (a mismatch would only fail on the buyer, so the prover disables it and logs instead).
 */
function buildSigner(peerId: string, log: string[]): ((m: Uint8Array) => Promise<Uint8Array>) | undefined {
  const key = process.env[SIGNING_KEY]?.trim()
  if (!key) return undefined
  try {
    if (evmAddressFromPrivateKey(key) !== peerId) {
      log.push(`[${VERIFIER_ID}] ${SIGNING_KEY} address != ${PEER_ID_KEY}; seller-bound disabled\n`)
      return undefined
    }
    return signerFromPrivateKey(key)
  } catch (err) {
    log.push(`[${VERIFIER_ID}] invalid ${SIGNING_KEY}; seller-bound disabled: ${msg(err)}\n`)
    return undefined
  }
}

const prover: Prover = {
  type: 'prover',
  name: VERIFIER_ID,
  displayName: 'TEE attestation prover (capability-based)',
  version: '0.1.7',
  description: 'Produces per-capability seller attestation evidence (Intel TDX quote, seller-identity signature) for buyers to verify.',

  async prove(req: SellerRequest): Promise<SellerResponse> {
    const rawPeer = process.env[PEER_ID_KEY]?.trim()
    if (!rawPeer) {
      return json(500, {
        error: { message: `${PEER_ID_KEY} is not set; the prover must know this node's peer id (EVM address)`, type: 'tee_error' },
      })
    }
    let peerId: string
    try {
      peerId = normalizePeerId(rawPeer)
    } catch (err) {
      return json(500, { error: { message: msg(err), type: 'tee_error' } })
    }

    let nonce: Uint8Array
    let caps: string[]
    let bindChannel: boolean
    try {
      ;({ nonce, caps, bindChannel } = decodeAttestRequest(req.body ?? new Uint8Array()))
    } catch (err) {
      return json(400, { error: { message: msg(err), type: 'invalid_request_error' } })
    }

    const config = baseConfig()
    const log: string[] = []
    // A buyer that asks for it gets the node quote bound to its connection. The seller node sets
    // the header from the connection the request arrived on; without it the node cap is omitted
    // rather than minted unbound.
    if (bindChannel) {
      const header = Object.entries(req.headers ?? {}).find(([name]) => name.toLowerCase() === CHANNEL_BINDING_HEADER)?.[1]
      try {
        config[tdxConfigKey(NODE_TEE_CAP_ID, 'channelBinding')] = normalizeChannelBinding(header ?? '')
      } catch {
        config[tdxConfigKey(NODE_TEE_CAP_ID, 'source')] = 'unavailable'
      }
    }
    const sign = buildSigner(peerId, log)

    const evidence: Record<string, Uint8Array> = {}
    // Also exposed to later dependent collectors (seller-bound signs over all of it).
    const put = (capId: string, bytes: Uint8Array): void => {
      evidence[capId] = bytes
      config[evidenceConfigKey(capId)] = Buffer.from(bytes).toString('base64')
    }
    const skipped: string[] = []
    let shape = caps.includes(NODE_TEE_CAP_ID) ? `${config[tdxConfigKey(NODE_TEE_CAP_ID, 'source')]}` : ''
    // A selected provider adapter pre-fills the provider caps in-process, before the collect loop.
    const report = await collectViaAdapter(nonce, caps, put, log)
    // The proof of the provider's code is looked up while the other caps are collected. It goes along only
    // if it is ready by then, so a slow lookup never costs a buyer the caps it requires.
    const providerEvidence = evidence[PROVIDER_TEE_CAP_ID]
    const proving = report && providerEvidence && withProviderCode(providerEvidence, report, (reason) => {
      log.push(`[${VERIFIER_ID}] provider code not proven, so buyers do not approve it: ${reason}\n`)
    })
    const addProof = async (): Promise<void> => {
      if (!proving) return
      // One turn of the event loop: enough for a record that was found before, and no wait for a lookup.
      let bytes = await Promise.race([proving, new Promise<undefined>((resolve) => { setImmediate(() => resolve(undefined)) })])
      if (!bytes) {
        log.push(`[${VERIFIER_ID}] provider code proof not ready yet; a later round has it\n`)
        bytes = withProofPending(providerEvidence)
      }
      if (encodeAttestResponse({ ...evidence, [PROVIDER_TEE_CAP_ID]: bytes }).length > MAX_ATTEST_RESPONSE_BYTES - SIGNATURE_ROOM_BYTES) {
        log.push(`[${VERIFIER_ID}] provider code proof left out: the response would be too large for buyers\n`)
        return
      }
      put(PROVIDER_TEE_CAP_ID, bytes)
    }
    // Registry order guarantees a dependency (tee-tdx) is collected before its dependents.
    for (const cap of listCapabilities()) {
      if (!caps.includes(cap.id) || !cap.collect) continue
      shape += ` ${cap.id}`
      if (evidence[cap.id]) continue // already provided by the adapter
      if (cap.id === SELLER_BOUND_CAP_ID) await addProof() // it signs over the whole bundle
      try {
        put(cap.id, await cap.collect({ nonce, peerId, config, sign }))
      } catch (err) {
        // Unsupported by this seller's infra (or a dependency was missing) — omit the cap.
        skipped.push(cap.id)
        log.push(`[${VERIFIER_ID}] capability "${cap.id}" not offered: ${msg(err)}\n`)
      }
    }

    if (!evidence[SELLER_BOUND_CAP_ID]) await addProof()

    // One-line collection summary, so the seller sees which caps produced evidence this round.
    const collected = Object.keys(evidence)
    log.push(
      `[${VERIFIER_ID}] attest: collected [${collected.join(', ')}]`
      + (skipped.length ? `; skipped [${skipped.join(', ')}]` : '') + '\n',
    )
    logOutcome(shape, log)

    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: encodeAttestResponse(evidence) }
  },
}

/**
 * Look up the signed record of the provider's release before the first buyer asks. It asks nothing of a
 * provider that has no code to prove. Never throws.
 */
async function prepareProviderCode(id: string): Promise<void> {
  const adapter = await loadAdapter(id).catch(() => undefined)
  if (!approvedProviderAt(adapter?.origin?.(process.env))?.code) return
  let evidence: Uint8Array | undefined
  const report = await collectViaAdapter(randomBytes(NONCE_BYTES), [PROVIDER_TEE_CAP_ID], (_, bytes) => { evidence = bytes }, [])
  if (report && evidence) await withProviderCode(evidence, report, () => undefined)
}

// A seller loads this module when it starts; only a seller sets the adapter.
const startAdapter = process.env[PROVIDER_ADAPTER]?.trim()
if (startAdapter) void prepareProviderCode(startAdapter)

export default prover
