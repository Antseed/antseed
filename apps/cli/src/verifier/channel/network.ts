import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { DEFAULT_DHT_CONFIG, DHTNode, isForbiddenIp, type DHTNodeConfig, type DHTPeerEndpoint } from '@antseed/node/discovery'
import { NatTraversal } from '@antseed/node/p2p'
import { toPeerId } from '@antseed/node'
import type { Wallet } from 'ethers'
import { answerAuditor, callAuditor, newReplayGuard, type Session } from './session.js'

/** Connections without an auditor's hello yet; one more closes the oldest. A real caller's hello comes right away. */
const MAX_STRANGERS = 64
/** Connections from one IP address; one more closes its oldest, those without a hello first. */
const MAX_CONNECTIONS_PER_HOST = 16
const MAX_CONNECTIONS = 512
/** Addresses called for one auditor in one meeting. Anyone can add wrong ones to an auditor's topic. */
const MAX_ADDRESSES = 1_024
/** How many of them at the same time. */
const MAX_CALLS = 64
/**
 * How long a meeting waits in all: for the DHT, the calls and the announcement. What is not done by then goes on without it,
 * so an auditor behind many wrong addresses or slow DHT nodes is still found, and nobody can hold up a post with those.
 * Without a port nothing goes on after a one-shot `exchange`, so until a first contact it waits for the DHT before this.
 */
const MAX_WAIT_MS = 10_000
/** Half of the time the router keeps the port open. */
const PORT_RENEWAL_MS = 60 * 60_000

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

/** An auditor that calling did not reach. It may still call by itself, as one without an open port does. */
export interface OutOfReach {
  auditor: string
  /** `not found`: no address of it is known, in the DHT or from before. `no answer`: none of them led to it so far. */
  reason: 'not found' | 'no answer'
}

export interface Meeting {
  /** This auditor's. */
  wallet: Wallet
  /** The other current auditors. */
  auditors: readonly string[]
  /** Where an auditor announces its address in the DHT. */
  topicOf: (auditor: string) => Buffer
  swap: (session: Session) => Promise<void>
  /** Where auditors were reached before, so that wrong DHT entries only matter for a first contact. */
  addresses: Readonly<Record<string, DHTPeerEndpoint>>
  /** Called after posts were swapped with an auditor at this address. */
  reached: (auditor: string, address: DHTPeerEndpoint) => Promise<void>
}

/**
 * How auditors reach each other: each one with an open port announces it in Antseed's DHT under its public address, and
 * the others connect directly. Opening, meeting and closing never throw. What does not work right now is in `warnings`;
 * the rest works without it, and every meeting tries it again.
 *
 * The IP address is public: anyone can look up which one belongs to which auditor. Audits must reach sellers from another
 * IP address and wallet.
 */
export class ChannelNetwork {
  private readonly problems = new Map<'dht' | 'port' | 'router', string>()
  private readonly dht: DHTNode
  private readonly sockets = new Set<Socket>()
  /** Those who called, the oldest first. */
  private readonly callers = new Set<Socket>()
  /** The callers without an auditor's hello yet, the oldest first. */
  private readonly strangers = new Set<Socket>()
  private readonly replays = newReplayGuard()
  private server: Server | null = null
  /** The library's own renewal does not work. */
  private readonly nat = new NatTraversal({ autoUpdate: false })
  private routerOpenedAt = -Infinity
  private opening: Promise<void> | null = null
  private closed = false
  private meeting: Meeting | null = null
  /** Whether calling has reached any auditor yet. */
  private inTouch = false

  private constructor(private readonly options: ChannelNetworkOptions) {
    // The DHT never uses this id.
    this.dht = new DHTNode({ ...DEFAULT_DHT_CONFIG, ...options.dht, peerId: toPeerId('0'.repeat(40)), port: 0 })
  }

  static async open(options: ChannelNetworkOptions): Promise<ChannelNetwork> {
    const network = new ChannelNetwork(options)
    await Promise.all([
      network.dht.start().catch((error: Error) => { network.problems.set('dht', `the DHT did not start: ${error.message}`) }),
      network.openPort(),
    ])
    return network
  }

  get warnings(): string[] {
    return [...this.problems.values()]
  }

  /** The TCP port this auditor listens on, or null. */
  get port(): number | null {
    return (this.server?.address() as AddressInfo | null)?.port ?? null
  }

  /**
   * Calls every other auditor and swaps posts with it. From now on, only these auditors are answered. Returns those not
   * reached in time (`MAX_WAIT_MS`); the calls to them go on until the next meeting.
   */
  async meet(meeting: Meeting): Promise<OutOfReach[]> {
    this.meeting = meeting
    const { wallet, auditors, topicOf } = meeting
    const lookup = this.dht.lookupEach(auditors.map(topicOf)).catch(() => [])
    const outOfReach = new Map<string, OutOfReach>()
    let contacted!: () => void
    const contact = new Promise<void>((resolve) => { contacted = resolve })
    const calls = auditors.map(async (auditor, index) => {
      const last = meeting.addresses[auditor]
      outOfReach.set(auditor, { auditor, reason: last ? 'no answer' : 'not found' })
      const found = lookup.then((all) => {
        const addresses = (all[index] ?? []).filter(({ host }) => this.options.dht.allowPrivateIPs || !isForbiddenIp(host))
        if (addresses.length > 0 && outOfReach.has(auditor)) outOfReach.set(auditor, { auditor, reason: 'no answer' })
        return addresses
      })
      if (!await this.call(meeting, auditor, last ? [last] : [], found)) return
      outOfReach.delete(auditor)
      this.inTouch = true
      contacted()
    })
    const announced = this.openPort().then(() => this.announce(topicOf(wallet.address)))
    const done = Promise.all([...calls, announced])
    if (this.options.port === null && !this.inTouch) await Promise.race([lookup, contact, done])
    let timer: NodeJS.Timeout | undefined
    const waited = new Promise((resolve) => { timer = setTimeout(resolve, MAX_WAIT_MS) })
    await Promise.race([done, waited])
    clearTimeout(timer)
    return [...outOfReach.values()]
  }

  async close(): Promise<void> {
    this.closed = true
    const { server } = this
    const stopped = server ? new Promise((resolve) => { server.close(resolve) }) : null
    for (const socket of this.sockets) socket.destroy()
    await Promise.all([stopped, this.nat.cleanup(), this.dht.stop().catch(() => {})])
  }

  /** Announcing fails when no DHT node answers; the next meeting tries again. */
  private async announce(topic: Buffer): Promise<void> {
    if (this.port !== null) await this.dht.announce(topic, this.port).catch(() => {})
  }

  /** Listens and has the router open the port, as far as that is not done or has to be renewed. Never throws. */
  private openPort(): Promise<void> {
    this.opening ??= this.listen().then(() => this.askRouter()).finally(() => { this.opening = null })
    return this.opening
  }

  private async listen(): Promise<void> {
    if (this.options.port === null || this.server || this.closed) return
    const server = createServer({ noDelay: true }, (socket) => { void this.answer(socket) })
    server.maxConnections = MAX_CONNECTIONS
    const error = await new Promise<Error | null>((resolve) => {
      server.on('error', resolve)
      server.listen(this.options.port!, this.options.bindHost ?? '0.0.0.0', () => resolve(null))
    })
    if (error) {
      this.problems.set('port', `other auditors cannot call this one: ${error.message}`)
      return
    }
    this.problems.delete('port')
    if (this.closed) server.close()
    else this.server = server
  }

  private async askRouter(): Promise<void> {
    const { port } = this
    if (port === null || this.closed || this.options.natTraversal === false || Date.now() - this.routerOpenedAt < PORT_RENEWAL_MS) return
    const { success } = await this.nat.mapPorts([{ port, protocol: 'TCP' }])
    this.routerOpenedAt = success ? Date.now() : -Infinity
    if (success) this.problems.delete('router')
    else this.problems.set('router', `the router did not open TCP port ${port}; unless it is reachable already, this auditor only calls the others`)
  }

  private async answer(socket: Socket): Promise<void> {
    const sameHost = [...this.callers].filter(({ remoteAddress }) => remoteAddress === socket.remoteAddress)
    if (sameHost.length >= MAX_CONNECTIONS_PER_HOST) this.dropCaller(sameHost.find((caller) => this.strangers.has(caller)) ?? sameHost[0]!)
    if (this.strangers.size >= MAX_STRANGERS) this.dropCaller([...this.strangers][0]!)
    this.track(socket)
    this.callers.add(socket)
    this.strangers.add(socket)
    try {
      const { meeting } = this
      if (!meeting) return
      const connectTimeoutMs = this.options.connectTimeoutMs ?? 10_000
      const session = await this.within(connectTimeoutMs, socket, answerAuditor(socket, meeting.wallet, meeting.auditors, this.replays))
      this.strangers.delete(socket)
      // Someone in between could have passed the hello on. Only the auditor itself has the keys for a first message.
      await this.within(connectTimeoutMs, socket, session.receive())
      await this.swap(meeting, session)
    } catch {
      // A stranger, or an auditor whose connection broke: it calls again.
    } finally {
      this.callers.delete(socket)
      this.strangers.delete(socket)
      socket.destroySoon()
    }
  }

  private dropCaller(socket: Socket): void {
    this.callers.delete(socket)
    this.strangers.delete(socket)
    socket.destroy()
  }

  /**
   * Calls the `last` addresses at once and the `found` ones as soon as they are there, until posts were swapped at one of
   * them, and returns whether they were. That the auditor itself answers is not enough: someone in between can pass its
   * answer on and then nothing more.
   */
  private async call(meeting: Meeting, auditor: string, last: readonly DHTPeerEndpoint[], found: Promise<DHTPeerEndpoint[]>): Promise<boolean> {
    const sockets = new Set<Socket>()
    const addresses = [...last]
    let swapped = false
    let finish!: (swapped: true) => void
    const finished = new Promise<true>((resolve) => { finish = resolve })
    const callNext = async (): Promise<void> => {
      // The next meeting calls this auditor itself.
      while (!swapped && !this.closed && this.meeting === meeting) {
        const address = addresses.shift()
        if (!address) return
        const socket = this.track(connect({ ...address, noDelay: true }))
        sockets.add(socket)
        const session = await this.within(this.options.connectTimeoutMs ?? 10_000, socket, callAuditor(socket, meeting.wallet, auditor)).catch(() => null)
        try {
          if (!session) continue
          await this.swap(meeting, session)
          if (swapped) return
          swapped = true
          for (const other of sockets) if (other !== socket) other.destroy()
          await meeting.reached(auditor, address)
          finish(true)
        } catch {
          // Someone in between, or the connection broke: the next address.
        } finally {
          sockets.delete(socket)
          socket.destroySoon()
        }
      }
    }
    const callAll = () => Promise.all(Array.from({ length: Math.min(MAX_CALLS, addresses.length) }, callNext))
    const tried = Promise.all([callAll(), found.then((others) => {
      addresses.push(...callOrder(last, others).slice(last.length))
      return callAll()
    })])
    return Promise.race([finished, tried.then(() => swapped)])
  }

  private swap(meeting: Meeting, session: Session): Promise<void> {
    return this.within(this.options.swapTimeoutMs ?? 60_000, session.socket, meeting.swap(session))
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

/**
 * The addresses to call: `last` first, then every host's first port before any host's second. So one host that announces
 * many ports does not hide the others.
 */
export function callOrder(last: readonly DHTPeerEndpoint[], found: readonly DHTPeerEndpoint[]): DHTPeerEndpoint[] {
  const shuffled = found.map((address) => ({ address, at: Math.random() })).sort((left, right) => left.at - right.at).map(({ address }) => address)
  const unique = new Map([...last, ...shuffled].map((address) => [`${address.host}:${address.port}`, address]))
  const ports = new Map<string, number>()
  const ranked = [...unique.values()].map((address) => {
    const rank = ports.get(address.host) ?? 0
    ports.set(address.host, rank + 1)
    return { address, rank }
  })
  return ranked.sort((left, right) => left.rank - right.rank).slice(0, MAX_ADDRESSES).map(({ address }) => address)
}
