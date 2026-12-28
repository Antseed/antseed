import { createHash } from 'node:crypto'
import { schnorr } from '@noble/curves/secp256k1.js'
import { computeAddress, getAddress, type SigningKey } from 'ethers'
import { z } from 'zod'

/** "Application data" (NIP-78): a relay keeps only the newest event per author and `d` tag. */
export const POST_KIND = 30_078

const NostrEventSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  pubkey: z.string().regex(/^[0-9a-f]{64}$/),
  created_at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  kind: z.number().int(),
  tags: z.array(z.array(z.string())),
  content: z.string(),
  sig: z.string().regex(/^[0-9a-f]{128}$/),
})

/** A Nostr event (NIP-01). */
export type NostrEvent = z.infer<typeof NostrEventSchema>

/** The `d` tag of every auditor's post on this chain and auditor registry. */
export function postTag(chainId: number, registry: string): string {
  return `antseed-auditor-channel/v1:${chainId}:${registry.toLowerCase()}`
}

export function signPost(key: SigningKey, tag: string, createdAt: number, content: string): NostrEvent {
  const secret = Buffer.from(key.privateKey.slice(2), 'hex')
  const event = {
    pubkey: Buffer.from(schnorr.getPublicKey(secret)).toString('hex'), created_at: createdAt, kind: POST_KIND, tags: [['d', tag]], content,
  }
  const id = eventId(event)
  return { id: id.toString('hex'), ...event, sig: Buffer.from(schnorr.sign(id, secret)).toString('hex') }
}

/** The value as a post with this tag, or null when it is something else. Its signature is not checked yet. */
export function parsePost(value: unknown, tag: string): NostrEvent | null {
  const { data: event } = NostrEventSchema.safeParse(value)
  return event && event.kind === POST_KIND && event.tags.some(([name, content]) => name === 'd' && content === tag) ? event : null
}

export function isSignedByAuthor(event: NostrEvent): boolean {
  try {
    const id = eventId(event)
    return id.toString('hex') === event.id
      && schnorr.verify(Buffer.from(event.sig, 'hex'), id, Buffer.from(event.pubkey, 'hex'))
  } catch {
    return false
  }
}

/**
 * The auditor behind a Nostr author, with its full public key, or null when it is none of `auditors`. The author is only
 * the x coordinate of the auditor's key, so both points with that x are tried against the addresses.
 */
export function auditorOfAuthor(author: string, auditors: readonly string[]): { address: string; publicKey: string } | null {
  for (const parity of ['02', '03']) {
    const publicKey = `0x${parity}${author}`
    try {
      const address = computeAddress(publicKey)
      if (auditors.some((auditor) => getAddress(auditor) === address)) return { address, publicKey }
    } catch {
      return null // No point of the curve has this x coordinate.
    }
  }
  return null
}

/** Whether a relay would keep `left` over `right`: the newer one, and of two from the same second the lower id. */
export function isNewer(left: { createdAt: number; id: string }, right: { createdAt: number; id: string }): boolean {
  return left.createdAt > right.createdAt || (left.createdAt === right.createdAt && left.id < right.id)
}

function eventId(event: Omit<NostrEvent, 'id' | 'sig'>): Buffer {
  return createHash('sha256')
    .update(JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]))
    .digest()
}
