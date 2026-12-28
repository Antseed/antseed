import { join } from 'node:path'
import { z } from 'zod'
import { readJsonIfExists, writeTextAtomic } from '../atomic-files.js'
import { AuditorStateSchema } from './messages.js'
import { isNewer, SealedPostSchema } from './post.js'

const StoredPostSchema = z.object({
  /** `postId`. */
  id: z.string(),
  /** Unix seconds when the auditor posted it. */
  createdAt: z.number(),
  state: AuditorStateSchema,
})

const ChannelStoreSchema = z.object({
  version: z.literal(1),
  epoch: z.number(),
  /** Auditor to its newest post this epoch that opened. This auditor's own is the newest that another auditor holds. */
  posts: z.record(z.string(), StoredPostSchema),
  /** Auditor to its public key, learned from its posts or the chain. A post can only be encrypted for auditors in here. */
  publicKeys: z.record(z.string(), z.string()),
  /** Auditor to its newest post this epoch as it is passed on, also one that does not open here. */
  sealed: z.record(z.string(), SealedPostSchema),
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
  return { version: 1, epoch, posts: current?.posts ?? {}, publicKeys: data?.publicKeys ?? {}, sealed: current?.sealed ?? {} }
}

const updates = new Map<string, Promise<unknown>>()

/**
 * Changes the store on disk and returns it, one change after the other: several auditors may be swapping posts at once.
 * Only the process that holds the channel's network may change a store.
 */
export async function updateChannelStore(path: string, epoch: number, change: (store: ChannelStore) => void): Promise<ChannelStore> {
  const update = (updates.get(path) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const store = await loadChannelStore(path, epoch)
    change(store)
    await saveChannelStore(path, store)
    return store
  })
  updates.set(path, update)
  return update
}

/** For this user only: it holds the auditors' unpublished findings and the keys of their evidence files. */
async function saveChannelStore(path: string, store: ChannelStore): Promise<void> {
  await writeTextAtomic(path, JSON.stringify(store, null, 2), 0o600)
}

/** Takes a post over unless the one stored for this auditor is as new or newer. */
export function keepNewest(store: ChannelStore, auditor: string, post: ChannelPost): void {
  const current = store.posts[auditor]
  if (!current || isNewer(post, current)) store.posts[auditor] = post
}
