import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { acquirePidFileLock, LockHeldError, readJsonIfExists, writeTextAtomic, type FileLock } from '../atomic-files.js'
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
  /** Auditor to its public key, learned when they connect or from its posts. A post can only be encrypted for auditors in here. */
  publicKeys: z.record(z.string(), z.string()),
  /** Auditor to the address where posts were last swapped with it. */
  addresses: z.record(z.string(), z.object({ host: z.string(), port: z.number() })),
  /** Auditor to its newest post this epoch as it is passed on, also one that does not open here. */
  sealed: z.record(z.string(), SealedPostSchema),
  /** Evidence hash of every audit seen in a post this epoch, to when it was shared. Kept once the audit is on-chain. */
  sharedAt: z.record(z.string(), z.number()).default({}),
})

export type ChannelPost = z.infer<typeof StoredPostSchema>
/** What this machine has read from the channel, kept on disk for `verifier run` and `submit`. */
export type ChannelStore = z.infer<typeof ChannelStoreSchema>

export function channelStorePath(dataDir: string, chainId: number, registry: string): string {
  return join(dataDir, 'verifier', 'channel', `${chainId}-${registry.toLowerCase()}.json`)
}

/** The stored posts of `epoch`; empty without a readable file. Public keys and addresses carry over from earlier epochs. */
export async function loadChannelStore(path: string, epoch: number): Promise<ChannelStore> {
  const stored = await readJsonIfExists(path).catch(() => null)
  const { data } = ChannelStoreSchema.safeParse(stored)
  const current = data?.epoch === epoch ? data : null
  return {
    version: 1, epoch, posts: current?.posts ?? {}, publicKeys: data?.publicKeys ?? {}, addresses: data?.addresses ?? {}, sealed: current?.sealed ?? {},
    sharedAt: current?.sharedAt ?? {},
  }
}

/** Far longer than one change takes. */
const LOCK_WAIT_MS = 30_000

/**
 * Changes the store on disk and returns it, one change after the other: posts are swapped with several auditors at once,
 * and `verifier watch` answers callers while another process of the same auditor posts.
 */
export async function updateChannelStore(path: string, epoch: number, change: (store: ChannelStore) => void): Promise<ChannelStore> {
  const lock = await lockStore(path)
  try {
    const store = await loadChannelStore(path, epoch)
    change(store)
    await saveChannelStore(path, store)
    return store
  } finally {
    await lock.release()
  }
}

async function lockStore(path: string): Promise<FileLock> {
  for (const until = Date.now() + LOCK_WAIT_MS; ;) {
    try {
      return await acquirePidFileLock(`${path}.lock`, { heldMessage: 'the auditor channel is being updated' })
    } catch (error) {
      if (!(error instanceof LockHeldError) || Date.now() >= until) throw error
      await delay(10 + Math.random() * 20)
    }
  }
}

/** For this user only: it holds the auditors' unpublished findings and the keys of their evidence files. */
async function saveChannelStore(path: string, store: ChannelStore): Promise<void> {
  await writeTextAtomic(path, JSON.stringify(store, null, 2), 0o600)
}

/** Takes a post over unless the one stored for this auditor is as new or newer. */
export function keepNewest(store: ChannelStore, auditor: string, post: ChannelPost): void {
  const current = store.posts[auditor]
  if (current && !isNewer(post, current)) return
  store.posts[auditor] = post
  for (const audit of post.state.audits) store.sharedAt[audit.evidenceHash] = audit.finishedAt
}
