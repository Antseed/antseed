import { createHash, hkdfSync } from 'node:crypto'
import type { Socket } from 'node:net'
import {
  createTransportCrypto, deriveSessionKeys, generateEphemeralKeyPair, NonceReplayGuard, type TransportCrypto,
} from '@antseed/node/p2p'
import type { SigningKey } from 'ethers'
import type { PostScope } from './post.js'
import { decrypt, encrypt, sharedSecret } from './seal.js'

/**
 * An encrypted connection between two auditors. Both prove themselves with a key only the two of them can derive, the
 * caller first: whoever else calls gets no byte back, and whoever else is called sees only random bytes.
 *
 * Caller: encrypted (Unix ms (8) | X25519 key (32)). Answer: encrypted X25519 key (32). Then the frames of `secure-channel`,
 * the caller's `READY` first.
 */
const HELLO_BYTES = 12 + 8 + 32 + 16
const ANSWER_BYTES = 12 + 32 + 16
const READY = 'ready'
/** How far two auditors' clocks may differ. Within that time a hello counts once. */
const MAX_CLOCK_SKEW_MS = 10 * 60_000
/** Most bytes taken from one connection: more than the posts of the 256 auditors the registry allows. */
const MAX_SESSION_BYTES = 32 * 1024 * 1024

/** What this auditor shares with one other auditor in one epoch, and nobody else can compute. */
export interface Pair {
  self: string
  /** The other auditor's address. */
  auditor: string
  /** Where the two find each other in the DHT. */
  topic: Buffer
  handshakeKey: Buffer
}

export function pairWith(key: SigningKey, self: string, other: { auditor: string; publicKey: string }, scope: PostScope): Pair {
  const secret = sharedSecret(key, other.publicKey)
  const derive = (purpose: string, bytes: number) => {
    const info = ['antseed-auditor-pair/v1', purpose, scope.chainId, scope.registry.toLowerCase(), scope.epoch].join(':')
    return Buffer.from(hkdfSync('sha256', secret, '', info, bytes))
  }
  return { self, auditor: other.auditor, topic: derive('topic', 20), handshakeKey: derive('handshake', 32) }
}

export function newReplayGuard(): NonceReplayGuard {
  return new NonceReplayGuard(2 * MAX_CLOCK_SKEW_MS)
}

/** Calls the auditor of `pair`. Throws when someone else is there. */
export async function callAuditor(socket: Socket, pair: Pair): Promise<Session> {
  const incoming = new Incoming(socket)
  const ephemeral = generateEphemeralKeyPair()
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Date.now()))
  const hello = encrypt(pair.handshakeKey, Buffer.concat([time, Buffer.from(ephemeral.publicKeyHex, 'hex')]), helloFrom(pair.self))
  socket.write(hello)
  const answer = await incoming.take(ANSWER_BYTES)
  const theirKey = decrypt(pair.handshakeKey, answer, answerTo(hello)).toString('hex')
  const session = new Session(socket, incoming, createTransportCrypto(deriveSessionKeys(ephemeral.privateKey, theirKey, {
    initiatorPeerId: pair.self, responderPeerId: pair.auditor, initiatorNonce: hello.toString('hex'), responderNonce: answer.toString('hex'),
    initiatorPubHex: ephemeral.publicKeyHex, responderPubHex: theirKey,
  }, true)))
  session.send(READY)
  return session
}

/**
 * Answers a caller that is one of `pairs`. For anyone else it stays silent until the socket is closed, then throws.
 * `helloOpened` is called once an auditor's hello arrived, which someone in between can only have passed on.
 */
export async function answerAuditor(
  socket: Socket, pairs: () => readonly Pair[], replays: NonceReplayGuard, helloOpened: () => void,
): Promise<Session> {
  const incoming = new Incoming(socket)
  const hello = await incoming.take(HELLO_BYTES)
  const caller = openHello(hello, pairs(), replays)
  if (!caller) return incoming.discard()
  helloOpened()
  const { pair, theirKey } = caller
  const ephemeral = generateEphemeralKeyPair()
  const answer = encrypt(pair.handshakeKey, Buffer.from(ephemeral.publicKeyHex, 'hex'), answerTo(hello))
  socket.write(answer)
  const session = new Session(socket, incoming, createTransportCrypto(deriveSessionKeys(ephemeral.privateKey, theirKey, {
    initiatorPeerId: pair.auditor, responderPeerId: pair.self, initiatorNonce: hello.toString('hex'), responderNonce: answer.toString('hex'),
    initiatorPubHex: theirKey, responderPubHex: ephemeral.publicKeyHex,
  }, false)))
  // Someone could be sending a hello recorded elsewhere. Only the auditor itself has the keys for a first message.
  await session.receive()
  return session
}

function openHello(hello: Buffer, pairs: readonly Pair[], replays: NonceReplayGuard): { pair: Pair; theirKey: string } | null {
  for (const pair of pairs) {
    let opened: Buffer
    try {
      opened = decrypt(pair.handshakeKey, hello, helloFrom(pair.auditor))
    } catch {
      continue
    }
    const now = Date.now()
    if (Math.abs(Number(opened.readBigUInt64BE()) - now) > MAX_CLOCK_SKEW_MS) return null
    if (!replays.checkAndRemember(pair.auditor, hello.toString('hex'), now)) return null
    return { pair, theirKey: opened.subarray(8).toString('hex') }
  }
  return null
}

/** Names the caller, so that an auditor's own hello sent back to it does not open. */
function helloFrom(caller: string): Buffer {
  return Buffer.from(`hello:${caller.toLowerCase()}`)
}

function answerTo(hello: Buffer): Buffer {
  return Buffer.concat([Buffer.from('answer:'), createHash('sha256').update(hello).digest()])
}

/** JSON messages over an authenticated connection. */
export class Session {
  private readonly messages: Uint8Array[] = []

  constructor(readonly socket: Socket, private readonly incoming: Incoming, private readonly crypto: TransportCrypto) {}

  send(message: unknown): void {
    this.socket.write(this.crypto.encryptor.encrypt(Buffer.from(JSON.stringify(message))))
  }

  /** Throws once the connection is closed. */
  async receive(): Promise<unknown> {
    while (this.messages.length === 0) this.messages.push(...this.crypto.decryptor.push(await this.incoming.next()))
    return JSON.parse(Buffer.from(this.messages.shift()!).toString('utf8'))
  }
}

class Incoming {
  private readonly chunks: AsyncIterator<Buffer>
  private rest = Buffer.alloc(0)
  private received = 0

  constructor(socket: Socket) {
    this.chunks = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  }

  async next(): Promise<Buffer> {
    if (this.rest.length > 0) {
      const { rest } = this
      this.rest = Buffer.alloc(0)
      return rest
    }
    const { value, done } = await this.chunks.next()
    if (done) throw new Error('the connection was closed')
    this.received += value.length
    if (this.received > MAX_SESSION_BYTES) throw new Error('the peer sent too much')
    return value
  }

  async take(length: number): Promise<Buffer> {
    let taken = Buffer.alloc(0)
    while (taken.length < length) taken = Buffer.concat([taken, await this.next()])
    this.rest = taken.subarray(length)
    return taken.subarray(0, length)
  }

  async discard(): Promise<never> {
    for (;;) await this.next()
  }
}
