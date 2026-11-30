import type { Provider } from '@antseed/node'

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
 * Let a provider fill the capabilities the seller left unset from its upstream
 * (`Provider.fillCapabilities`), after a successful `init()`. A throw never stops
 * the start: it returns the line to warn with, and the capabilities stay as the
 * provider left them.
 */
export async function fillProviderCapabilities(provider: Provider): Promise<string | null> {
  try {
    await provider.fillCapabilities?.()
    return null
  } catch (err) {
    return `could not read capabilities from the upstream (${err instanceof Error ? err.message : String(err)}); announcing the configured ones`
  }
}
