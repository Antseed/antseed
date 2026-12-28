import { join } from 'node:path'
import { z } from 'zod'
import { readJsonIfExists, writeTextAtomic } from '../atomic-files.js'
import { AuditorStateSchema } from './messages.js'
import { isNewer } from './nostr.js'

const StoredPostSchema = z.object({
  /** Nostr event id. */
  id: z.string(),
  /** Unix seconds when the auditor posted it. */
  createdAt: z.number(),
  state: AuditorStateSchema,
})

const ChannelStoreSchema = z.object({
  version: z.literal(1),
  epoch: z.number(),
  /** Auditor to the newest post read from it this epoch, this auditor's own among them. */
  posts: z.record(z.string(), StoredPostSchema),
  /** Auditor to its public key, learned from its posts or the chain. A post can only be encrypted for auditors in here. */
  publicKeys: z.record(z.string(), z.string()),
  /** Evidence hash of every audit seen in a post this epoch, to when it was shared. Kept once the audit is on-chain. */
  sharedAt: z.record(z.string(), z.number()).default({}),
})

export type ChannelPost = z.infer<typeof StoredPostSchema>
/** What this machine has read from the channel, kept on disk for `verifier run` and `submit`. */
export type ChannelStore = z.infer<typeof ChannelStoreSchema>

export function channelStorePath(dataDir: string, chainId: number, registry: string): string {
  return join(dataDir, 'verifier', 'channel', `${chainId}-${registry.toLowerCase()}.json`)
}

/** The stored posts of `epoch`; empty without a readable file. Public keys carry over from earlier epochs. */
export async function loadChannelStore(path: string, epoch: number): Promise<ChannelStore> {
  const stored = await readJsonIfExists(path).catch(() => null)
  const { data } = ChannelStoreSchema.safeParse(stored)
  const current = data?.epoch === epoch ? data : null
  return { version: 1, epoch, posts: current?.posts ?? {}, publicKeys: data?.publicKeys ?? {}, sharedAt: current?.sharedAt ?? {} }
}

/** For this user only: it holds the auditors' unpublished findings and the keys of their evidence files. */
export async function saveChannelStore(path: string, store: ChannelStore): Promise<void> {
  await writeTextAtomic(path, JSON.stringify(store, null, 2), 0o600)
}

/** Takes a post over unless the one stored for this auditor is as new or newer. */
export function keepNewest(store: ChannelStore, auditor: string, post: ChannelPost): void {
  const current = store.posts[auditor]
  if (current && !isNewer(post, current)) return
  store.posts[auditor] = post
  for (const audit of post.state.audits) store.sharedAt[audit.evidenceHash] = audit.finishedAt
}
