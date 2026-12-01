import type { Provider } from '@antseed/node'
import { capabilitiesBeforeFill, type InitializedProvider } from './same-name-capabilities.js'

/** Defer only known OAuth renewal failures to model health probes. */
export async function initializeProvider(provider: Provider, healthChecksEnabled: boolean): Promise<boolean> {
  try {
    await provider.init?.()
    return true
  } catch (err) {
    // Plugins can load a different copy of provider-core, so match the error
    // code rather than the OAuthRefreshError class identity.
    const isOAuthFailure = err instanceof Error
      && 'code' in err && err.code === 'ANTSEED_OAUTH_REFRESH_FAILED'
    if (!healthChecksEnabled || !isOAuthFailure) throw err
    provider.healthCheckAvailable = false
    return false
  }
}

/**
 * Start one provider: `init()` (see {@link initializeProvider}), then, when it is
 * ready, the fill of capabilities the seller left unset (`Provider.fillCapabilities`).
 * `before` is taken between the two, so the same-name step restores only what the
 * fill changed, and a disagreement `init()` made still reaches the node's check. A
 * fill that throws never stops the start: it comes back as `fillFailure`.
 */
export async function startProvider(
  provider: Provider,
  healthChecksEnabled: boolean,
): Promise<{ ready: boolean; before: InitializedProvider['before']; fillFailure: string | null }> {
  const ready = await initializeProvider(provider, healthChecksEnabled)
  const before = capabilitiesBeforeFill(provider)
  if (!ready) return { ready, before, fillFailure: null }
  try {
    await provider.fillCapabilities?.()
    return { ready, before, fillFailure: null }
  } catch (err) {
    const fillFailure = `could not read capabilities from the upstream (${err instanceof Error ? err.message : String(err)}); announcing the configured ones`
    return { ready, before, fillFailure }
  }
}
