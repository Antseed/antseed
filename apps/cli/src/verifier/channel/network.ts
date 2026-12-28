import { randomInt } from 'node:crypto'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { DEFAULT_DHT_CONFIG, DHTNode, isForbiddenIp, type DHTNodeConfig, type DHTPeerEndpoint } from '@antseed/node/discovery'
import { NatTraversal } from '@antseed/node/p2p'
import { toPeerId } from '@antseed/node'
import { answerAuditor, callAuditor, newReplayGuard, type Pair, type Session } from './session.js'

/** Connections that have not proven an auditor's key yet; one more closes the oldest. */
const MAX_STRANGERS = 64
/** Together with the strangers. */
const MAX_CONNECTIONS = 512
/** Addresses called for one auditor. Anyone who stores DHT entries can add wrong ones to a topic. */
const MAX_ADDRESSES = 16

export interface ChannelNetworkOptions {
  /** TCP port the other auditors reach this one on; null only calls them. */
  port: number | null
  /** Ask the router to open the port. Default: true. */
  natTraversal?: boolean
  /** Local address of the TCP port. Default: all. */
  bindHost?: string
  /** `allowPrivateIPs` also lets auditors be called on private addresses. */
  dht: Pick<DHTNodeConfig, 'bootstrapNodes'> & Partial<Omit<DHTNodeConfig, 'peerId' | 'port'>>
  /** How long a connection may take until both sides have proven their keys. */
  connectTimeoutMs?: number
  /** How long two auditors may take to swap their posts. */
  swapTimeoutMs?: number
}

export interface MeetResult {
  auditor: string
  /** Why nothing was swapped with this auditor on a call to it, or null when it was. It may still call by itself. */
  error: string | null
}

/**
 * How auditors reach each other: they look each other up in Antseed's DHT and connect directly. Opening, meeting and
 * closing never throw. What did not start is in `warnings`, and the rest works without it.
 */
export class ChannelNetwork {
  readonly warnings: string[] = []
  private readonly dht: DHTNode
  private readonly sockets = new Set<Socket>()
  /** The oldest first. */
  private readonly strangers = new Set<Socket>()
  private readonly replays = newReplayGuard()
  /** Where an auditor was reached last. */
  private readonly lastAddress = new Map<string, DHTPeerEndpoint>()
  private server: Server | null = null
  private nat: NatTraversal | null = null
  private closed = false
  private pairs: readonly Pair[] = []
  private talk: (session: Session) => Promise<void> = async () => {}

  private constructor(private readonly options: ChannelNetworkOptions) {
    // The DHT never shows this id to anyone, so it says nothing about the auditor.
    this.dht = new DHTNode({ ...DEFAULT_DHT_CONFIG, ...options.dht, peerId: toPeerId('0'.repeat(40)), port: 0 })
  }

  static async open(options: ChannelNetworkOptions): Promise<ChannelNetwork> {
    const network = new ChannelNetwork(options)
    await Promise.all([
      network.dht.start().catch((error: Error) => { network.warnings.push(`the DHT did not start: ${error.message}`) }),
      network.listen(),
    ])
    return network
  }

  /** The TCP port this auditor listens on, or null. */
  get port(): number | null {
    return (this.server?.address() as AddressInfo | null)?.port ?? null
  }

  /** Calls the auditor of every pair and has `talk` swap posts with it. From now on, only these auditors are answered. */
  async meet(pairs: readonly Pair[], talk: (session: Session) => Promise<void>): Promise<MeetResult[]> {
    this.pairs = pairs
    this.talk = talk
    if (this.closed) return pairs.map(({ auditor }) => ({ auditor, error: 'the channel is closed' }))
    const topics = pairs.map(({ topic }) => topic)
    const found = await this.dht.lookupEach(topics).catch(() => topics.map(() => []))
    const { port } = this
    const [results] = await Promise.all([
      Promise.all(pairs.map(async (pair, index) => ({ auditor: pair.auditor, error: await this.call(pair, found[index]!) }))),
      // Fails when no DHT node answers; the next meeting tries again.
      port === null ? null : Promise.allSettled(topics.map((topic) => this.dht.announce(topic, port))),
    ])
    return results
  }

  async close(): Promise<void> {
    this.closed = true
    const { server } = this
    const stopped = server ? new Promise((resolve) => { server.close(resolve) }) : null
    for (const socket of this.sockets) socket.destroy()
    await Promise.all([stopped, this.nat?.cleanup(), this.dht.stop().catch(() => {})])
  }

  private async listen(): Promise<void> {
    if (this.options.port === null) return
    const server = createServer({ noDelay: true }, (socket) => { void this.answer(socket) })
    server.maxConnections = MAX_CONNECTIONS
    const error = await new Promise<Error | null>((resolve) => {
      server.on('error', resolve)
      server.listen(this.options.port!, this.options.bindHost ?? '0.0.0.0', () => resolve(null))
    })
    if (error) {
      this.warnings.push(`other auditors cannot call this one: ${error.message}`)
      return
    }
    this.server = server
    if (this.options.natTraversal === false) return
    this.nat = new NatTraversal()
    const { success } = await this.nat.mapPorts([{ port: this.port!, protocol: 'TCP' }])
    if (!success) this.warnings.push(`the router did not open TCP port ${this.port}; unless it is reachable already, this auditor only calls the others`)
  }

  private async answer(socket: Socket): Promise<void> {
    this.track(socket)
    this.strangers.add(socket)
    if (this.strangers.size > MAX_STRANGERS) {
      const [oldest] = this.strangers
      this.strangers.delete(oldest!)
      oldest!.destroy()
    }
    try {
      const session = await this.within(this.options.connectTimeoutMs ?? 10_000, socket, answerAuditor(socket, () => this.pairs, this.replays))
      this.strangers.delete(socket)
      await this.swap(session)
    } catch {
      // A stranger, or an auditor whose connection broke: it calls again.
    } finally {
      this.strangers.delete(socket)
      socket.destroySoon()
    }
  }

  /** Swaps posts at the first address where the auditor itself answers. Returns why that failed, or null. */
  private async call(pair: Pair, found: readonly DHTPeerEndpoint[]): Promise<string | null> {
    const addresses = this.addressesOf(pair.auditor, found)
    if (addresses.length === 0) return 'not found in the DHT'
    if (this.closed) return 'the channel is closed'
    const calls = addresses.map((address) => {
      const socket = this.track(connect({ ...address, noDelay: true }))
      return { address, socket, session: this.within(this.options.connectTimeoutMs ?? 10_000, socket, callAuditor(socket, pair)) }
    })
    let session: Session
    try {
      session = await Promise.any(calls.map((call) => call.session))
    } catch {
      return 'did not answer'
    } finally {
      for (const { socket } of calls) if (socket !== session!?.socket) socket.destroy()
    }
    this.lastAddress.set(pair.auditor, calls.find(({ socket }) => socket === session.socket)!.address)
    try {
      await this.swap(session)
      return null
    } catch (error) {
      return (error as Error).message
    } finally {
      session.socket.destroySoon()
    }
  }

  private addressesOf(auditor: string, found: readonly DHTPeerEndpoint[]): DHTPeerEndpoint[] {
    const last = this.lastAddress.get(auditor)
    const addresses = new Map([...(last ? [last] : []), ...shuffled(found)]
      .filter(({ host }) => this.options.dht.allowPrivateIPs || !isForbiddenIp(host))
      .map((address) => [`${address.host}:${address.port}`, address]))
    return [...addresses.values()].slice(0, MAX_ADDRESSES)
  }

  private swap(session: Session): Promise<void> {
    return this.within(this.options.swapTimeoutMs ?? 60_000, session.socket, this.talk(session))
  }

  /** `work` on a socket that is cut off after `ms`, which ends the work. */
  private async within<T>(ms: number, socket: Socket, work: Promise<T>): Promise<T> {
    const timer = setTimeout(() => socket.destroy(), ms)
    try {
      return await work
    } catch (error) {
      socket.destroy()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private track(socket: Socket): Socket {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    // Reading from the socket reports the error.
    socket.on('error', () => {})
    if (this.closed) socket.destroy()
    return socket
  }
}

function shuffled<T>(values: readonly T[]): T[] {
  const result = [...values]
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1)
    ;[result[index], result[other]] = [result[other]!, result[index]!]
  }
  return result
}
