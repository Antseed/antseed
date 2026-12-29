import { topicToInfoHash } from '@antseed/node/discovery'
import { computeAddress, getAddress, Wallet, type SigningKey } from 'ethers'
import { z } from 'zod'
import { decodeState, encodeState, type AuditorState } from './messages.js'
import type { ChannelNetwork, OutOfReach } from './network.js'
import { isNewer, postAuthor, postId, SealedPostSchema, signPost, type PostScope, type SealedPost } from './post.js'
import { openBox, sealBox } from './seal.js'
import type { Session } from './session.js'
import { channelStorePath, keepNewest, loadChannelStore, updateChannelStore, type ChannelPost, type ChannelStore } from './store.js'

/**
 * The auditor channel: each auditor's full state, encrypted for the other current auditors and signed. Auditors connect
 * directly (`network.ts`) and on every connection swap the newest post of every auditor they hold. So one auditor that
 * the others can reach is enough for all, and one that was offline catches up from any other. Whoever passes a post on
 * can hold it back, never change or invent one.
 */
export interface AuditorChannel extends PostScope {
  /** The key the auditor's reports are signed with. */
  key: SigningKey
  /** The current auditors. Only they are talked to, can read a post, and have theirs read. */
  auditors: readonly string[]
  dataDir: string
  network: ChannelNetwork
}

/** A post from further ahead than this is refused, or a wrong clock would block an auditor's later posts. */
const MAX_CLOCK_AHEAD_SECONDS = 10 * 60
/** The auditor registry's own limit. */
const MAX_AUDITORS = 256

const HeldSchema = z.object({ held: z.array(z.string()).max(MAX_AUDITORS) }).strict()
const FirstSchema = HeldSchema.extend({ publicKey: z.string() })
const PostSchema = z.union([z.object({ post: SealedPostSchema }).strict(), z.object({ end: z.literal(true) }).strict()])

export interface PostResult {
  /** The other auditors that calling did not reach this time, and why, whether or not they were in touch before. */
  outOfReach: OutOfReach[]
  /** Entries left out because the state was too large. */
  dropped: number
  /** Current auditors who cannot read this post, since neither they nor a post of theirs reached this one yet. */
  unreached: string[]
}

/**
 * Posts this auditor's state and swaps posts with everyone in reach. `now` is in Unix seconds. The post is kept and
 * passed on at later swaps too; it is in the store's `posts` once another auditor holds it.
 */
export async function postState(channel: AuditorChannel, state: AuditorState, now: number): Promise<PostResult> {
  const { bytes, dropped } = encodeState(state)
  // A state the readers would refuse is a bug here, not something to post.
  decodeState(bytes, selfOf(channel), channel.epoch)
  await updateStore(channel, (store) => seal(channel, store, bytes, now))
  const { store, outOfReach } = await readPosts(channel, now)
  return { outOfReach, dropped, unreached: othersOf(channel).filter((auditor) => !store.publicKeys[auditor]) }
}

/** Swaps posts with everyone in reach and returns all of this epoch's. */
export async function readPosts(channel: AuditorChannel, now: number): Promise<{ store: ChannelStore; outOfReach: OutOfReach[] }> {
  const auditors = auditorsOf(channel)
  const { addresses } = await updateStore(channel, (store) => {
    store.posts = Object.fromEntries(Object.entries(store.posts).filter(([auditor]) => auditors.has(auditor)))
    store.sealed = Object.fromEntries(Object.entries(store.sealed).filter(([auditor]) => auditors.has(auditor)))
  })
  // The same handler answers those who call later, when `now` has moved on.
  const ahead = now - Date.now() / 1_000
  const outOfReach = await channel.network.meet({
    wallet: new Wallet(channel.key),
    auditors: othersOf(channel),
    topicOf: (auditor) => auditorTopic(channel, auditor),
    swap: (session) => swapWith(channel, session, () => Math.floor(Date.now() / 1_000 + ahead)),
    addresses,
    reached: async (auditor, address) => {
      const last = addresses[auditor]
      if (last?.host === address.host && last.port === address.port) return
      await updateStore(channel, (store) => { store.addresses[auditor] = address })
    },
  })
  return { store: await loadChannelStore(storePath(channel), channel.epoch), outOfReach }
}

/** Where an auditor announces its address in the DHT. Anyone can compute it. */
export function auditorTopic({ chainId, registry }: Pick<PostScope, 'chainId' | 'registry'>, auditor: string): Buffer {
  return topicToInfoHash(`antseed:auditor:${chainId}:${registry.toLowerCase()}:${auditor.toLowerCase()}`)
}

/** Makes `bytes` this auditor's post, for every current auditor whose key is known. */
function seal(channel: AuditorChannel, store: ChannelStore, bytes: Buffer, now: number): void {
  const self = selfOf(channel)
  const last = store.sealed[self]?.createdAt ?? 0
  // Always newer than the last one, unless that was posted with a clock far ahead and nobody took it.
  const createdAt = last >= now && last < now + MAX_CLOCK_AHEAD_SECONDS ? last + 1 : now
  const recipients = [channel.key.compressedPublicKey, ...othersOf(channel).flatMap((auditor) => store.publicKeys[auditor] ?? [])]
  store.sealed[self] = signPost(channel.key, channel, createdAt, sealBox(bytes, channel.key, recipients, binding(channel, self, createdAt)))
}

/** Keeps another auditor's key and, when it is new, seals this auditor's own post again so that the other can read it. */
function learnKey(channel: AuditorChannel, store: ChannelStore, auditor: string, publicKey: string, now: number): void {
  const self = selfOf(channel)
  if (auditor === self || store.publicKeys[auditor]) return
  store.publicKeys[auditor] = publicKey
  const own = store.sealed[self]
  const post = own && openPost(channel, { address: self, publicKey: channel.key.compressedPublicKey }, own)
  if (post) seal(channel, store, encodeState(post.state).bytes, now)
}

/** Both sides do the same: say which posts they hold, send the ones the other lacks, and say again which they hold. */
async function swapWith(channel: AuditorChannel, session: Session, now: () => number): Promise<void> {
  const self = selfOf(channel)
  const { sealed: before } = await loadChannelStore(storePath(channel), channel.epoch)
  session.send({ publicKey: channel.key.compressedPublicKey, held: heldIds(channel, before) })
  const { publicKey, held } = FirstSchema.parse(await session.receive())
  if (computeAddress(publicKey) !== session.auditor) throw new Error('the public key is not the peer\'s')
  const { sealed } = await updateStore(channel, (store) => learnKey(channel, store, session.auditor, publicKey, now()))
  for (const post of Object.values(sealed)) if (!held.includes(postId(channel, post))) session.send({ post })
  session.send({ end: true })

  const received: SealedPost[] = []
  for (;;) {
    const message = PostSchema.parse(await session.receive())
    if ('end' in message) break
    received.push(message.post)
    if (received.length > MAX_AUDITORS) throw new Error('the peer sent too many posts')
  }
  const store = await updateStore(channel, (current) => takePosts(channel, current, received, now()))
  session.send({ held: heldIds(channel, store.sealed) })

  const own = sealed[self]
  const taken = HeldSchema.parse(await session.receive()).held
  if (!own || !taken.includes(postId(channel, own))) return
  const post = openPost(channel, { address: self, publicKey: channel.key.compressedPublicKey }, own)
  if (post) await updateStore(channel, (current) => keepNewest(current, self, post))
}

/** Takes over the posts that current auditors signed for this epoch and that are newer than the ones held. */
function takePosts(channel: AuditorChannel, store: ChannelStore, posts: readonly SealedPost[], now: number): void {
  const auditors = auditorsOf(channel)
  for (const sealed of posts) {
    if (sealed.createdAt > now + MAX_CLOCK_AHEAD_SECONDS) continue
    const author = postAuthor(channel, sealed)
    if (!author || !auditors.has(author.address)) continue
    learnKey(channel, store, author.address, author.publicKey, now)
    const current = store.sealed[author.address]
    if (!current || isNewer(newness(channel, sealed), newness(channel, current))) store.sealed[author.address] = sealed
    const post = openPost(channel, author, sealed)
    if (post) keepNewest(store, author.address, post)
  }
}

function openPost(channel: AuditorChannel, author: { address: string; publicKey: string }, sealed: SealedPost): ChannelPost | null {
  try {
    const bytes = openBox(Buffer.from(sealed.box, 'base64'), channel.key, author.publicKey, binding(channel, author.address, sealed.createdAt))
    return { ...newness(channel, sealed), state: decodeState(bytes, author.address, channel.epoch) }
  } catch {
    return null // Not for this auditor, or from a CLI that posts another format.
  }
}

function heldIds(channel: AuditorChannel, sealed: ChannelStore['sealed']): string[] {
  return Object.values(sealed).map((post) => postId(channel, post))
}

function newness(scope: PostScope, post: SealedPost): { id: string; createdAt: number } {
  return { id: postId(scope, post), createdAt: post.createdAt }
}

function binding({ chainId, registry, epoch }: PostScope, sender: string, createdAt: number) {
  return { chainId, registry, sender, epoch, createdAt }
}

function selfOf(channel: AuditorChannel): string {
  return computeAddress(channel.key.publicKey)
}

function auditorsOf(channel: AuditorChannel): Set<string> {
  return new Set(channel.auditors.map((auditor) => getAddress(auditor)))
}

function othersOf(channel: AuditorChannel): string[] {
  const self = selfOf(channel)
  return [...auditorsOf(channel)].filter((auditor) => auditor !== self)
}

function updateStore(channel: AuditorChannel, change: (store: ChannelStore) => void): Promise<ChannelStore> {
  return updateChannelStore(storePath(channel), channel.epoch, change)
}

function storePath(channel: AuditorChannel): string {
  return channelStorePath(channel.dataDir, channel.chainId, channel.registry)
}
