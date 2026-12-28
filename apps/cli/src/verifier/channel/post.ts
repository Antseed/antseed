import { createHash } from 'node:crypto'
import { computeAddress, SigningKey } from 'ethers'
import { z } from 'zod'

/** One auditor's encrypted state, signed by it, so that any auditor can pass it on to the others. */
export const SealedPostSchema = z.object({
  /** Unix seconds when the auditor posted it. */
  createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** What `sealBox` returned, in base64. With the most auditors it is 65 KB long. */
  box: z.string().max(70_000),
  signature: z.string().regex(/^0x[0-9a-f]{130}$/),
}).strict()

export type SealedPost = z.infer<typeof SealedPostSchema>

/** Where a post counts: on this chain, for this auditor registry and in this epoch. */
export interface PostScope {
  chainId: number
  /** Address of the auditor registry. */
  registry: string
  epoch: number
}

export function signPost(key: SigningKey, scope: PostScope, createdAt: number, box: Buffer): SealedPost {
  const post = { createdAt, box: box.toString('base64') }
  return { ...post, signature: key.sign(postId(scope, post)).serialized }
}

/** Who signed the post for this scope. A post that was changed or is from another scope yields some unknown address. */
export function postAuthor(scope: PostScope, post: SealedPost): { address: string; publicKey: string } | null {
  try {
    const publicKey = SigningKey.recoverPublicKey(postId(scope, post), post.signature)
    return { address: computeAddress(publicKey), publicKey: SigningKey.computePublicKey(publicKey, true) }
  } catch {
    return null
  }
}

export function postId(scope: PostScope, { createdAt, box }: Pick<SealedPost, 'createdAt' | 'box'>): string {
  const signed = ['antseed-auditor-post/v1', scope.chainId, scope.registry.toLowerCase(), scope.epoch, createdAt, box].join(':')
  return `0x${createHash('sha256').update(signed).digest('hex')}`
}

/** Of two posts from the same second the one with the lower id counts, so that all auditors keep the same one. */
export function isNewer(left: { createdAt: number; id: string }, right: { createdAt: number; id: string }): boolean {
  return left.createdAt > right.createdAt || (left.createdAt === right.createdAt && left.id < right.id)
}
