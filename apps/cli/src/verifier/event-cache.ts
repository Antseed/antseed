import { join } from 'node:path'
import { getAddress } from 'ethers'
import type { AuditorRolesSetEvent, ModelAuditedEvent, VerifierVerdict } from '@antseed/node/payments'
import { readJsonIfExists, writeJsonAtomic } from './atomic-files.js'
import { SerialOperationQueue } from './audit-concurrency.js'
import type { ReportEvent } from './pending-confirmations.js'

/**
 * The KBF V2 audits contract's `ServiceAudited` and `ModelAudited` events (plus the auditor registry's
 * `AuditorRolesSet` events), kept in `<dataDir>/verifier/chain-cache/` with the block range they cover,
 * so a scan only reads blocks no earlier scan of the data dir has read.
 *
 * Base mines a block every 200 ms, so scanning one 7-day epoch is thousands of `eth_getLogs` windows.
 * `verifier run`, `verifier submit`, and `verifier watch` refresh reports multiple times per epoch;
 * caching previously scanned ranges and only re-reading the reorg tail (`REORG_BLOCKS`) avoids repeated
 * full-epoch scans before every transaction.
 */
export const REORG_BLOCKS = 600

export interface RawV2EventSource {
  readonly contractAddress: string
  readonly auditorRegistryAddress?: string
  readonly deploymentBlock: number | undefined
  queryServiceAudits(fromBlock?: number, toBlock?: number | 'latest'): Promise<ReportEvent[]>
  queryModelAudits(filter: { model?: string | null; auditor?: string | null }, fromBlock?: number, toBlock?: number | 'latest'): Promise<ModelAuditedEvent[]>
  queryAuditorRolesSet?(fromBlock?: number, toBlock?: number | 'latest'): Promise<AuditorRolesSetEvent[]>
  firstBlockAtOrAfter(timestamp: number, floor?: number): Promise<number>
  latestBlockNumber(): Promise<number>
  readonly provider: { getBlock(block: number): Promise<{ timestamp: number; hash?: string | null } | null> }
}

interface Range<T> {
  from: number
  through: number
  events: T[]
  throughHash?: string | null
}

type Stored<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] }

interface EventCacheFileV2 {
  version: 2
  contract: string
  auditorRegistry?: string
  service: Range<Stored<ReportEvent>> | null
  model: Range<Stored<ModelAuditedEvent>> | null
  roles: Range<Stored<AuditorRolesSetEvent>> | null
  firstBlocks: Record<string, number>
}

export function eventCachePath(dataDir: string, contract: string): string {
  return join(dataDir, 'verifier', 'chain-cache', `kbf-v2-events-${getAddress(contract).toLowerCase()}.json`)
}

let caches = new WeakMap<object, Map<string, VerifierEventCache>>()

/** The process's cache for `path` (null: memory only), scoped per provider instance. */
export function sharedEventCache(raw: RawV2EventSource, path: string | null, log?: (message: string) => void): VerifierEventCache {
  if (!path) return new VerifierEventCache(raw, null, log)
  let byPath = caches.get(raw.provider)
  if (!byPath) {
    byPath = new Map()
    caches.set(raw.provider, byPath)
  }
  const key = `${path}:${raw.auditorRegistryAddress ? getAddress(raw.auditorRegistryAddress).toLowerCase() : ''}`
  let cache = byPath.get(key)
  if (!cache) {
    cache = new VerifierEventCache(raw, path, log)
    byPath.set(key, cache)
  }
  return cache
}

/** For tests: forget the process's caches. */
export function resetSharedEventCaches(): void {
  caches = new WeakMap()
}

export class VerifierEventCache {
  private service: Range<ReportEvent> | null = null
  private model: Range<ModelAuditedEvent> | null = null
  private roles: Range<AuditorRolesSetEvent> | null = null
  private firstBlocks: Record<string, number> = {}
  private loaded: Promise<void> | null = null
  private readonly queue = new SerialOperationQueue()
  /** eth_getLogs ranges read, for diagnostics and tests. */
  readonly stats = { serviceRanges: 0, modelRanges: 0, roleRanges: 0 }

  constructor(
    private readonly raw: RawV2EventSource,
    private readonly path: string | null,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  async serviceAudits(fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<ReportEvent[]> {
    const { events, from, to } = await this.queue.run(() => this.ensure('service', fromBlock, toBlock))
    return (events as ReportEvent[]).filter((event) => event.blockNumber >= from && event.blockNumber <= to)
  }

  async modelAudits(
    filter: { model?: string | null; auditor?: string | null } = {}, fromBlock?: number, toBlock: number | 'latest' = 'latest',
  ): Promise<ModelAuditedEvent[]> {
    const { events, from, to } = await this.queue.run(() => this.ensure('model', fromBlock, toBlock))
    const model = filter.model ? filter.model.toLowerCase() : null
    const auditor = filter.auditor ? getAddress(filter.auditor) : null
    return (events as ModelAuditedEvent[]).filter((event) => (
      event.blockNumber >= from && event.blockNumber <= to
      && (model === null || event.modelHash.toLowerCase() === model)
      && (auditor === null || getAddress(event.auditor) === auditor)
    ))
  }

  async auditorRolesSet(fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<AuditorRolesSetEvent[]> {
    if (!this.raw.queryAuditorRolesSet) return []
    const { events, from, to } = await this.queue.run(() => this.ensure('roles', fromBlock, toBlock))
    return (events as AuditorRolesSetEvent[]).filter((event) => event.blockNumber >= from && event.blockNumber <= to)
  }

  async firstBlockAtOrAfter(timestamp: number, floor = 0): Promise<number> {
    await this.load()
    const known = this.firstBlocks[String(timestamp)]
    if (known !== undefined && known >= floor) return known
    const block = await this.raw.firstBlockAtOrAfter(timestamp, floor)
    const [found, before] = await Promise.all([
      this.raw.provider.getBlock(block).catch(() => null),
      block > floor ? this.raw.provider.getBlock(block - 1).catch(() => null) : Promise.resolve({ timestamp: -Infinity }),
    ])
    if (found && found.timestamp >= timestamp && before && before.timestamp < timestamp) {
      this.firstBlocks[String(timestamp)] = block
      await this.queue.run(() => this.persist())
    }
    return block
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      if (!this.path) return
      const file = await readJsonIfExists<EventCacheFileV2>(this.path).catch(() => null)
      if (!file || file.version !== 2 || file.contract !== getAddress(this.raw.contractAddress)) return
      const expectedReg = this.raw.auditorRegistryAddress ? getAddress(this.raw.auditorRegistryAddress) : undefined
      if (!await this.sameChain([file.service, file.model, file.roles])) {
        this.log(`The chain event cache ${this.path} was read from another chain or an older fork; reading the events again`)
        return
      }
      this.service = file.service ? { ...file.service, events: file.service.events.map(reviveService) } : null
      this.model = file.model ? { ...file.model, events: file.model.events.map(reviveModel) } : null
      this.roles = file.roles && file.auditorRegistry === expectedReg
        ? { ...file.roles, events: file.roles.events.map(reviveRole) }
        : null
      this.firstBlocks = { ...file.firstBlocks }
    })()
    return this.loaded
  }

  private async sameChain(ranges: Array<Range<unknown> | null | undefined>): Promise<boolean> {
    for (const range of ranges) {
      if (!range?.throughHash) continue
      const block = await this.raw.provider.getBlock(range.through).catch(() => undefined)
      if (block === undefined) continue
      if (block === null) {
        const head = await this.raw.latestBlockNumber().catch(() => null)
        if (head !== null && head < range.through - REORG_BLOCKS) return false
        continue
      }
      if (block.hash && block.hash.toLowerCase() !== range.throughHash.toLowerCase()) return false
    }
    return true
  }

  private async blockHash(block: number): Promise<string | null> {
    return (await this.raw.provider.getBlock(block).catch(() => null))?.hash ?? null
  }

  private async ensure(
    kind: 'service' | 'model' | 'roles', fromBlock: number | undefined, toBlock: number | 'latest',
  ): Promise<{ events: Array<ReportEvent | ModelAuditedEvent | AuditorRolesSetEvent>; from: number; to: number }> {
    await this.load()
    const from = fromBlock ?? this.raw.deploymentBlock
    if (from === undefined) throw new Error('verification contract deployment block is unknown; pass an explicit fromBlock to query events')
    const to = toBlock === 'latest' ? await this.raw.latestBlockNumber() : toBlock
    let range = (kind === 'service' ? this.service : kind === 'model' ? this.model : this.roles) as Range<ReportEvent | ModelAuditedEvent | AuditorRolesSetEvent> | null
    let changed = false
    if (!range || range.through < range.from) {
      range = { from, through: to, events: await this.read(kind, from, to) }
      changed = true
    } else {
      if (from < range.from) {
        const older = await this.read(kind, from, range.from - 1)
        range = { from, through: range.through, events: [...older, ...range.events] }
        changed = true
      }
      const latest = toBlock === 'latest'
      if (latest || to > range.through - REORG_BLOCKS) {
        const refetchFrom = Math.max(range.from, Math.min(range.through, to) - REORG_BLOCKS + 1)
        const newer = await this.read(kind, refetchFrom, to)
        const above = latest ? [] : range.events.filter((event) => event.blockNumber > to)
        range = {
          from: range.from,
          through: latest ? to : Math.max(range.through, to),
          events: [...range.events.filter((event) => event.blockNumber < refetchFrom), ...newer, ...above],
        }
        changed = true
      }
    }
    if (changed) range.throughHash = await this.blockHash(range.through)
    if (kind === 'service') this.service = range as Range<ReportEvent>
    else if (kind === 'model') this.model = range as Range<ModelAuditedEvent>
    else this.roles = range as Range<AuditorRolesSetEvent>
    if (changed) await this.persist()
    return { events: range.events, from, to }
  }

  private async read(kind: 'service' | 'model' | 'roles', from: number, to: number): Promise<Array<ReportEvent | ModelAuditedEvent | AuditorRolesSetEvent>> {
    if (from > to) return []
    if (kind === 'service') {
      this.stats.serviceRanges += 1
      return this.raw.queryServiceAudits(from, to)
    }
    if (kind === 'model') {
      this.stats.modelRanges += 1
      const events = await this.raw.queryModelAudits({}, from, to)
      return [...events].sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex)
    }
    this.stats.roleRanges += 1
    const events = await this.raw.queryAuditorRolesSet!(from, to)
    return [...events].sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex)
  }

  private async persist(): Promise<void> {
    if (!this.path) return
    try {
      await writeJsonAtomic(this.path, {
        version: 2,
        contract: getAddress(this.raw.contractAddress),
        ...(this.raw.auditorRegistryAddress ? { auditorRegistry: getAddress(this.raw.auditorRegistryAddress) } : {}),
        service: this.service ? { ...this.service, events: this.service.events.map(storeService) } : null,
        model: this.model ? { ...this.model, events: this.model.events.map(storeModel) } : null,
        roles: this.roles ? { ...this.roles, events: this.roles.events.map(storeRole) } : null,
        firstBlocks: this.firstBlocks,
      } satisfies EventCacheFileV2)
    } catch (error) {
      this.log(`Could not write the chain event cache ${this.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function storeService(event: ReportEvent): Stored<ReportEvent> {
  return { ...event, agentId: event.agentId.toString() }
}

function reviveService(event: Stored<ReportEvent>): ReportEvent {
  return { ...event, agentId: BigInt(event.agentId), verdict: event.verdict as VerifierVerdict }
}

function storeModel(event: ModelAuditedEvent): Stored<ModelAuditedEvent> {
  return { ...event, epoch: event.epoch.toString() }
}

function reviveModel(event: Stored<ModelAuditedEvent>): ModelAuditedEvent {
  return { ...event, epoch: BigInt(event.epoch) }
}

function storeRole(event: AuditorRolesSetEvent): Stored<AuditorRolesSetEvent> {
  return { ...event, revocationNonce: event.revocationNonce.toString() }
}

function reviveRole(event: Stored<AuditorRolesSetEvent>): AuditorRolesSetEvent {
  return { ...event, revocationNonce: BigInt(event.revocationNonce) }
}
