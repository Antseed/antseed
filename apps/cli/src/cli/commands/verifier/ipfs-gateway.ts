import { providerBaseUrl } from '@antseed/provider-core'

/** Validate during parsing so a missing URL cannot consume --no-submit or --dry-run. */
export function parseIpfsGateway(value: string): string {
  try {
    return providerBaseUrl(value, '', '--ipfs-gateway')
  } catch {
    // Commander's InvalidArgumentError would echo the URL, which may contain credentials.
    throw new Error('--ipfs-gateway must be an HTTP(S) URL without credentials, query, or fragment')
  }
}
