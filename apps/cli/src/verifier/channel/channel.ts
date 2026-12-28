import { computeAddress, getAddress, type SigningKey } from 'ethers'
import { decodeState, encodeState, type AuditorState } from './messages.js'
import { auditorOfAuthor, isNewer, isSignedByAuthor, parsePost, postTag, signPost, type NostrEvent } from './nostr.js'
import { publishToRelays, readFromRelays, type RelayResult } from './relays.js'
import { openBox, sealBox } from './seal.js'
import { channelStorePath, keepNewest, loadChannelStore, saveChannelStore, type ChannelPost, type ChannelStore } from './store.js'

/**
 * The auditor channel: every hour each auditor leaves its full state, encrypted for the other current auditors, on
 * public Nostr relays, and reads theirs. Auditors trust each other; relays and everyone else learn only that an auditor
 * posted. A relay can hold a post back or serve an old one, never change or invent one.
 *
 * Read before posting: a post is encrypted for the auditors whose public key is known, and those are learned by reading,
 * from the chain or from the relays. Anyone can fill the relays with posts under the same tag, so an auditor that has
 * sent no transaction yet may stay unknown there.
 */
export interface AuditorChannel {
  /** The key the auditor's reports are signed with. */
  key: SigningKey
  chainId: number
  /** Address of the auditor registry. */
  registry: string
  epoch: number
  /** The current auditors. Only they can read a post, and only their posts are read. */
  auditors: readonly string[]
  relays: readonly string[]
  /** An auditor's public key from the chain (`publicKeyFromTransactions`), or null when it shows none. */
  publicKeyOf: (auditor: string) => Promise<string | null>
  dataDir: string
  relayTimeoutMs?: number
}

/** A post from further ahead than this is refused, or a wrong clock would block an auditor's later posts. */
const MAX_CLOCK_AHEAD_SECONDS = 10 * 60
const SECONDS_PER_HOUR = 60 * 60

export interface PostResult {
  relays: RelayResult[]
  /** Entries left out because the state was too large. */
  dropped: number
  /** Current auditors who cannot read this post, since neither the chain nor a post has shown their key yet. */
  unreached: string[]
}

/** Posts this auditor's state. `now` is in Unix seconds. Relay failures are in the result. */
export async function postState(channel: AuditorChannel, state: AuditorState, now: number): Promise<PostResult> {
  const sender = computeAddress(channel.key.publicKey)
  const { bytes, dropped } = encodeState(state)
  // A state the readers would refuse is a bug here, not something to post.
  decodeState(bytes, sender, channel.epoch)
  const { publicKeys } = await loadChannelStore(storePath(channel), channel.epoch)
  const others = channel.auditors.map((auditor) => getAddress(auditor)).filter((auditor) => auditor !== sender)
  const reached = others.filter((auditor) => publicKeys[auditor])
  const box = sealBox(bytes, channel.key, [channel.key.compressedPublicKey, ...reached.map((auditor) => publicKeys[auditor]!)], binding(channel, sender, now))
  const event = signPost(channel.key, postTag(channel.chainId, channel.registry), now, box.toString('base64'))
  return {
    relays: await publishToRelays(channel.relays, event, channel.relayTimeoutMs),
    dropped,
    unreached: others.filter((auditor) => !publicKeys[auditor]),
  }
}

/** Reads the auditors' newest posts, keeps them on disk and returns all of this epoch's. */
export async function readPosts(channel: AuditorChannel, now: number): Promise<{ store: ChannelStore; relays: RelayResult[] }> {
  const path = storePath(channel)
  const store = await loadChannelStore(path, channel.epoch)
  const auditors = new Set(channel.auditors.map((auditor) => getAddress(auditor)))
  store.posts = Object.fromEntries(Object.entries(store.posts).filter(([auditor]) => auditors.has(auditor)))

  const self = computeAddress(channel.key.publicKey)
  if (auditors.has(self)) store.publicKeys[self] = channel.key.compressedPublicKey
  await Promise.all([...auditors].filter((auditor) => !store.publicKeys[auditor]).map(async (auditor) => {
    const publicKey = await channel.publicKeyOf(auditor).catch(() => null)
    if (publicKey) store.publicKeys[auditor] = publicKey
  }))

  const known = [...auditors].flatMap((auditor) => store.publicKeys[auditor] ?? [])
  const read = await readFromRelays(channel.relays, {
    tag: postTag(channel.chainId, channel.registry),
    authors: known.map((publicKey) => publicKey.slice(4)),
    discover: known.length < auditors.size,
  }, channel.relayTimeoutMs)
  for (const { auditor, publicKey, post } of newestPosts(channel, read.events, now)) {
    store.publicKeys[auditor] = publicKey
    if (post) keepNewest(store, auditor, post)
  }
  await saveChannelStore(path, store)
  return { store, relays: read.relays }
}

/** Each auditor's newest valid post among the relays' events; without one, `post` is null and only its key is learned. */
function newestPosts(channel: AuditorChannel, events: readonly unknown[], now: number) {
  const tag = postTag(channel.chainId, channel.registry)
  const byAuthor = new Map<string, Map<string, NostrEvent>>()
  for (const value of events) {
    const event = parsePost(value, tag)
    if (!event || event.created_at > now + MAX_CLOCK_AHEAD_SECONDS) continue
    const posts = byAuthor.get(event.pubkey) ?? new Map<string, NostrEvent>()
    // By id and signature: a copy with a broken signature must not stand in for the real one.
    byAuthor.set(event.pubkey, posts.set(event.id + event.sig, event))
  }
  return [...byAuthor].flatMap(([author, posts]) => {
    const auditor = auditorOfAuthor(author, channel.auditors)
    if (!auditor) return []
    const signed = [...posts.values()].filter(isSignedByAuthor)
      .sort((left, right) => (isNewer(newness(left), newness(right)) ? -1 : 1))
    if (signed.length === 0) return []
    let post: ChannelPost | null = null
    for (const event of signed) {
      post = openPost(channel, auditor, event)
      if (post) break
    }
    return [{ auditor: auditor.address, publicKey: auditor.publicKey, post }]
  })
}

function openPost(channel: AuditorChannel, auditor: { address: string; publicKey: string }, event: NostrEvent): ChannelPost | null {
  try {
    const bytes = openBox(Buffer.from(event.content, 'base64'), channel.key, auditor.publicKey, binding(channel, auditor.address, event.created_at))
    return { ...newness(event), state: decodeState(bytes, auditor.address, channel.epoch) }
  } catch {
    return null // Not for this auditor or epoch, damaged, or from a CLI that posts another format.
  }
}

function newness(event: NostrEvent): { id: string; createdAt: number } {
  return { id: event.id, createdAt: event.created_at }
}

function binding(channel: AuditorChannel, sender: string, createdAt: number) {
  return { chainId: channel.chainId, registry: channel.registry, sender, epoch: channel.epoch, hour: Math.floor(createdAt / SECONDS_PER_HOUR) }
}

function storePath(channel: AuditorChannel): string {
  return channelStorePath(channel.dataDir, channel.chainId, channel.registry)
}
