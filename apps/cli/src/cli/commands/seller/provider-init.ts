import type { Provider } from '@antseed/node'
import { restoreCapabilities, type InitializedProvider } from './same-name-capabilities.js'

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

export interface FilledProvider extends InitializedProvider {
  /** Why the fill threw, as a warning line; its changes were put back. Null when it did not throw. */
  fillFailure: string | null
}

/**
 * Fill the capabilities the seller left unset (`Provider.fillCapabilities`) of every
 * provider whose `init()` succeeded (`ready`), all at the same time, so the start
 * waits for the slowest upstream rather than for their sum. Returns the providers
 * in order. Each `before` is taken after `init()` and before the fill, so the
 * same-name step restores only what the fill changed, and a disagreement `init()`
 * made still reaches the node's check; a provider that does not fill keeps its live
 * map as `before` and is never copied. A fill that throws never stops the start:
 * what it wrote is put back, and it comes back as `fillFailure`, as does a map that
 * can't be copied (the fill does not run) and a put-back that throws.
 */
export async function fillProviders(started: readonly { provider: Provider; ready: boolean }[]): Promise<FilledProvider[]> {
  return Promise.all(started.map(async ({ provider, ready }): Promise<FilledProvider> => {
    const filled: FilledProvider = { provider, before: provider.serviceCapabilities, fillFailure: null }
    if (!ready || !provider.fillCapabilities) return filled
    try {
      filled.before = provider.serviceCapabilities && structuredClone(provider.serviceCapabilities)
    } catch (err) {
      // A map that can't be copied can't be put back, so the fill does not run.
      filled.fillFailure = `did not read capabilities from the upstream: they could not be copied (${reason(err)}); announcing the configured ones`
      return filled
    }
    try {
      await provider.fillCapabilities()
    } catch (err) {
      const failure = `could not read capabilities from the upstream (${reason(err)})`
      try {
        restoreCapabilities(filled)
        filled.fillFailure = `${failure}; announcing the configured ones`
      } catch (restoreErr) {
        filled.fillFailure = `${failure}; what it wrote could not all be put back (${reason(restoreErr)})`
      }
    }
    return filled
  }))
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
