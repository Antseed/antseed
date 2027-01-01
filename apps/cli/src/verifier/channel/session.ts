import type { Socket } from 'node:net'
import { peerIdToAddress, toPeerId, type PeerId } from '@antseed/node'
import {
  buildConnectionAuthEnvelope, buildTcpEncAck, createTransportCrypto, deriveSessionKeys, generateEphemeralKeyPair, NonceReplayGuard,
  verifyConnectionAuthEnvelope, verifyTcpEncAck, type ConnectionAuthEnvelope, type TcpEncAckMessage, type TransportCrypto,
} from '@antseed/node/p2p'
import { getAddress, type Wallet } from 'ethers'

/**
 * An encrypted connection between two auditors, with the handshake of Antseed's nodes: one signed line from each side,
 * then the frames of `secure-channel`, the caller's `READY` first. `ConnectionManager` itself does not fit: it keeps one
 * connection per peer and closes that one for a newer hello, which anyone who stores a wrong address in the DHT gets to
 * pass on.
 */
const PROTOCOL = 'antseed-auditor-channel/v1'
const READY = 'ready'
const MAX_LINE_BYTES = 2_048
/** How far two auditors' clocks may differ. Within that time a hello counts once. */
const MAX_CLOCK_SKEW_MS = 10 * 60_000
/** Most bytes taken from one connection: more than the posts of the 256 auditors the registry allows. */
const MAX_SESSION_BYTES = 32 * 1024 * 1024

interface Hello { auth: ConnectionAuthEnvelope; encPub: string }

export function newReplayGuard(): NonceReplayGuard {
  return new NonceReplayGuard(2 * MAX_CLOCK_SKEW_MS)
}

/** Calls `auditor`. Throws when someone else is there. */
export async function callAuditor(socket: Socket, wallet: Wallet, auditor: string): Promise<Session> {
  const incoming = new Incoming(socket)
  const [self, peer] = [peerIdOf(wallet.address), peerIdOf(auditor)]
  const { privateKey, publicKeyHex: encPub } = generateEphemeralKeyPair()
  const auth = buildConnectionAuthEnvelope('intro', self, wallet, Date.now(), { capabilities: [PROTOCOL, peer], encPub })
  socket.write(`${JSON.stringify({ auth, encPub } satisfies Hello)}\n`)
  const ack = await incoming.line() as TcpEncAckMessage
  const { ok, reason } = verifyTcpEncAck({ ack, expectedPeerId: peer, initiatorNonce: auth.nonce, maxSkewMs: MAX_CLOCK_SKEW_MS })
  if (!ok) throw new Error(reason)
  const session = new Session(socket, auditor, incoming, createTransportCrypto(deriveSessionKeys(privateKey, ack.pub, {
    initiatorPeerId: self, responderPeerId: peer, initiatorNonce: auth.nonce, responderNonce: ack.nonce, initiatorPubHex: encPub, responderPubHex: ack.pub,
  }, true)))
  session.send(READY)
  return session
}

/** Answers a caller that is one of `auditors`. Throws for anyone else, who gets no answer. */
export async function answerAuditor(socket: Socket, wallet: Wallet, auditors: readonly string[], replayGuard: NonceReplayGuard): Promise<Session> {
  const incoming = new Incoming(socket)
  const { auth, encPub } = await incoming.line() as Hello
  const [self, peer] = [peerIdOf(wallet.address), toPeerId(auth.peerId)]
  const auditor = getAddress(peerIdToAddress(peer))
  if (!auditors.includes(auditor)) throw new Error('not an auditor')
  const { ok, reason } = verifyConnectionAuthEnvelope({
    type: 'intro', auth, wireCapabilities: [PROTOCOL, self], wireEncPub: encPub, maxSkewMs: MAX_CLOCK_SKEW_MS, replayGuard,
  })
  if (!ok) throw new Error(reason)
  const { privateKey, publicKeyHex } = generateEphemeralKeyPair()
  const ack = buildTcpEncAck(wallet, self, publicKeyHex, auth.nonce)
  const crypto = createTransportCrypto(deriveSessionKeys(privateKey, encPub, {
    initiatorPeerId: peer, responderPeerId: self, initiatorNonce: auth.nonce, responderNonce: ack.nonce, initiatorPubHex: encPub, responderPubHex: publicKeyHex,
  }, false))
  socket.write(`${JSON.stringify(ack)}\n`)
  return new Session(socket, auditor, incoming, crypto)
}

function peerIdOf(address: string): PeerId {
  return toPeerId(address.slice(2).toLowerCase())
}

/** JSON messages over an authenticated connection. */
export class Session {
  private readonly messages: Uint8Array[] = []

  /** `auditor` is the address of the other side. */
  constructor(readonly socket: Socket, readonly auditor: string, private readonly incoming: Incoming, private readonly crypto: TransportCrypto) {}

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

  /** The JSON of the first line. */
  async line(): Promise<unknown> {
    let taken = Buffer.alloc(0)
    while (!taken.includes('\n')) {
      if (taken.length > MAX_LINE_BYTES) throw new Error('the first line is too long')
      taken = Buffer.concat([taken, await this.next()])
    }
    const end = taken.indexOf('\n')
    this.rest = taken.subarray(end + 1)
    return JSON.parse(taken.subarray(0, end).toString('utf8'))
  }
}
