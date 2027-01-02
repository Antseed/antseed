import type { ProviderAdapter, ProviderEvidence } from './index.js'

/**
 * RedPill / ACI provider adapter (in-process). It gets a fresh, nonce-bound attestation from a
 * Private-AI-Gateway (ACI spec) endpoint, reads the TDX quote, and binds via aci-keyset-v1.
 * ANTSEED_VERIFIER_PROVIDER_ADAPTER=aci selects it.
 *
 * Env: ANTSEED_VERIFIER_PROVIDER_ACI_URL (required, e.g. https://<gateway>/v1/aci/attestation),
 * falling back to ACI_ATTESTATION_URL for existing deployments; ACI_API_KEY (optional Bearer).
 */

const TIMEOUT_MS = 20_000

interface AciReport {
  workload_keyset_digest?: string
  attestation?: { evidence?: { quote?: string; event_log?: unknown; app_compose?: unknown } }
}

/** Validate ACI's workload_keyset_digest ("sha256:<64 hex>") and return it verbatim. */
function keysetDigest(raw: unknown): string {
  if (typeof raw !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(raw)) {
    throw new Error('aci report workload_keyset_digest is not "sha256:<64 hex>"')
  }
  return raw
}

function attestationUrl(env: Record<string, string | undefined>): string | undefined {
  return env['ANTSEED_VERIFIER_PROVIDER_ACI_URL'] ?? env['ACI_ATTESTATION_URL']
}

function origin(env: Record<string, string | undefined>): string | undefined {
  const url = attestationUrl(env)
  return url && URL.canParse(url) ? new URL(url).origin : undefined
}

async function fetchEvidence(nonce: Uint8Array, env: Record<string, string | undefined>): Promise<ProviderEvidence> {
  const url = attestationUrl(env)
  if (!url) throw new Error('ANTSEED_VERIFIER_PROVIDER_ACI_URL is required (or ACI_ATTESTATION_URL; e.g. https://<gateway>/v1/aci/attestation)')

  const nonceHex = Buffer.from(nonce).toString('hex')
  const full = `${url}${url.includes('?') ? '&' : '?'}nonce=${nonceHex}`
  const headers: Record<string, string> = {}
  const key = env['ACI_API_KEY']
  if (key) headers['authorization'] = `Bearer ${key}`

  // No redirects, so the evidence comes from the configured URL's origin, which the buyer checks.
  const resp = await fetch(full, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!resp.ok) throw new Error(`aci attestation HTTP ${resp.status}`)

  const report = (await resp.json()) as AciReport
  const evidence = report?.attestation?.evidence
  const quoteHex = evidence?.quote
  if (typeof quoteHex !== 'string' || quoteHex.length === 0) {
    throw new Error('aci report has no attestation.evidence.quote')
  }
  return {
    quote: new Uint8Array(Buffer.from(quoteHex.replace(/^0x/, ''), 'hex')),
    bindingScheme: 'aci-keyset-v1',
    ingredients: { keysetDigest: keysetDigest(report.workload_keyset_digest) },
    ...(evidence?.event_log !== undefined ? { eventLog: evidence.event_log } : {}),
    ...(typeof evidence?.app_compose === 'string' ? { appCompose: evidence.app_compose } : {}),
    origin: new URL(full).origin,
  }
}

const adapter: ProviderAdapter = { id: 'aci', origin, fetchEvidence }
export default adapter
