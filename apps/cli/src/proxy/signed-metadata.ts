import { bytesToHex, type PeerMetadata } from '@antseed/node'
import { encodeMetadata } from '@antseed/node/discovery'

/**
 * The hex (no `0x`) of `metadata` as signed (`encodeMetadata`: body and signature), or null when it is unsigned or
 * does not encode, such as the partial metadata an older state file rebuilt.
 */
export function signedMetadataHex(metadata: PeerMetadata | undefined): string | null {
  if (!metadata?.signature) return null
  try {
    return bytesToHex(encodeMetadata(metadata))
  } catch {
    return null
  }
}
