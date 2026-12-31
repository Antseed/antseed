import type { VerifierUpstreamConfig } from '../../config-schema.js'
import type { LabAccess, SignatureLab } from './signature.js'

const OFFICIAL_HOSTS: Record<SignatureLab, string> = { anthropic: 'api.anthropic.com', openai: 'api.openai.com' }

/**
 * The first `verifier.upstreams` entry on the lab's official API with a key: a signature the lab does not check is no
 * evidence, so a relay or a compatible API is never used.
 */
export function labAccessFrom(
  upstreams: Readonly<Record<string, VerifierUpstreamConfig>> | undefined,
  lab: SignatureLab,
  env: NodeJS.ProcessEnv = process.env,
): LabAccess | null {
  for (const upstream of Object.values(upstreams ?? {})) {
    if (upstream.type === 'antseed' || !upstream.baseUrl || !URL.canParse(upstream.baseUrl)) continue
    const url = new URL(upstream.baseUrl)
    const apiKey = (upstream.apiKeyEnv ? env[upstream.apiKeyEnv] : undefined) || upstream.apiKey
    if (url.protocol === 'https:' && url.hostname === OFFICIAL_HOSTS[lab] && apiKey) return { lab, baseUrl: url.origin, apiKey }
  }
  return null
}
