import type { VerifierCLIConfig } from '../../config-schema.js'
import type { LabAccess, SignatureLab } from './signature.js'

const OFFICIAL_HOSTS = { anthropic: 'api.anthropic.com', openai: 'api.openai.com' } as const
const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token'

/** The access token of the Google Cloud service account the auditor runs as, kept until shortly before it expires. */
export function metadataToken(fetchFn: typeof fetch = fetch, now: () => number = Date.now): (signal?: AbortSignal) => Promise<string> {
  let held: { token: string; until: number } | null = null
  return async (signal) => {
    if (held && now() < held.until) return held.token
    const answer = await fetchFn(METADATA_TOKEN_URL, { headers: { 'metadata-flavor': 'Google' }, signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]) })
    const body = await answer.json() as { access_token?: string; expires_in?: number }
    if (!answer.ok || !body.access_token) throw new Error(`no Google access token: HTTP ${answer.status}`)
    held = { token: body.access_token, until: now() + Math.max(0, (body.expires_in ?? 0) - 120) * 1000 }
    return held.token
  }
}

/**
 * How the auditor reaches a lab. Anthropic and OpenAI: the first `verifier.upstreams` entry on the lab's official API
 * with a key, because a signature the lab does not check is no evidence, so a relay or a compatible API is never used.
 * Google: `verifier.geminiSignature`, with both of its APIs.
 */
export function labAccessFrom(
  verifier: Partial<Pick<VerifierCLIConfig, 'upstreams' | 'geminiSignature'>> | undefined,
  lab: SignatureLab,
  env: NodeJS.ProcessEnv = process.env,
): LabAccess | null {
  if (lab === 'google') {
    const google = verifier?.geminiSignature
    const studioKey = google ? env[google.studioApiKeyEnv] : undefined
    if (!google || !studioKey) return null
    const token = google.vertexTokenEnv ? env[google.vertexTokenEnv] : undefined
    if (google.vertexTokenEnv && !token) return null
    return {
      lab,
      baseUrl: `https://aiplatform.googleapis.com/v1/projects/${google.vertexProject}/locations/global/publishers/google`,
      apiKey: token ?? metadataToken(),
      studio: { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: studioKey },
    }
  }
  for (const upstream of Object.values(verifier?.upstreams ?? {})) {
    if (upstream.type === 'antseed' || !upstream.baseUrl || !URL.canParse(upstream.baseUrl)) continue
    const url = new URL(upstream.baseUrl)
    const apiKey = (upstream.apiKeyEnv ? env[upstream.apiKeyEnv] : undefined) || upstream.apiKey
    if (url.protocol === 'https:' && url.hostname === OFFICIAL_HOSTS[lab] && apiKey) return { lab, baseUrl: url.origin, apiKey }
  }
  return null
}
