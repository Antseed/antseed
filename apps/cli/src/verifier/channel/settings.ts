import type { VerifierCLIConfig } from '../config-schema.js'

/** Public Nostr relays that ask for no account or payment. One that is down or refuses does no harm. */
export const DEFAULT_CHANNEL_RELAYS = [
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://nostr.mom',
  'wss://relay.nostr.net',
  'wss://offchain.pub',
  'wss://nos.lol',
]

/** The relays of the auditor channel, or null when `verifier.channel.enabled` is false. */
export function channelRelays(config: Pick<VerifierCLIConfig, 'channel'> | undefined): string[] | null {
  if (config?.channel?.enabled === false) return null
  return config?.channel?.relays ?? DEFAULT_CHANNEL_RELAYS
}
