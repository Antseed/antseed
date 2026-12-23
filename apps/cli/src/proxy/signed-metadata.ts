import { bytesToHex, hexToBytes, verifySignature, type PeerMetadata } from '@antseed/node'
import { encodeMetadata, encodeMetadataForSigning } from '@antseed/node/discovery'

/**
 * The hex (no `0x`) of `metadata` as signed (`encodeMetadata`: body and signature), in whichever of the two service
 * orders its signature holds for (`PeerLookup.verifyMetadataSignature` accepts both), or null when it is unsigned or
 * does not encode, such as the partial metadata an older state file rebuilt.
 */
export function signedMetadataHex(metadata: PeerMetadata | undefined): string | null {
  if (!metadata?.signature) return null
  try {
    const encoded = bytesToHex(encodeMetadata(metadata))
    const codeUnit = bytesToHex(encodeMetadata(metadata, { serviceOrder: 'code-unit' }))
    // The signature is checked only where the orders differ, which takes a seller on a host of another locale.
    if (encoded === codeUnit) return encoded
    return verifySignature(metadata.peerId, hexToBytes(metadata.signature), encodeMetadataForSigning(metadata)) ? encoded : codeUnit
  } catch {
    return null
  }
}
