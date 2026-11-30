import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isRoutingSelection, type RoutingSelection, type RoutingServiceTarget } from '@antseed/node'
import { acquirePidFileLock, LockHeldError, type FileLock } from '../pid-file-lock.js'
import { processExists } from '../process-exists.js'
import { isCursorEnvironmentSnippet, normalizeLegacySnippet } from './conversation-identity.js'

/**
 * File-backed store for tool conversations seen by the buyer proxy.
 *
 * Each record maps one tool chat session (identified on the wire — see
 * conversation-identity.ts) to an optional user-assigned label, a per-chat
 * routed-model affinity and spend counters. Persists as `conversations.json`
 * in the buyer data dir, written atomically (tmp + rename) with writes
 * serialized behind a queue, mirroring how buyer.state.json is handled. No
 * database involved.
 *
 * Every request touches its chat several times, so changes are coalesced into
 * at most one write per PERSIST_DELAY_MS; flush() writes at once.
 *
 * Buyers can share a data dir. A save takes a lock, reads the file and replays
 * this buyer's changes since its last save on what it read, so it never drops
 * what another buyer saved meanwhile.
 *
 * A record never holds request or response content. Older versions also
 * stored a `snippet` (the start of the chat's first prompt). Loading a file
 * never writes; a buyer rewrites it without the snippets when it starts (see
 * `cleanUpAfterOlderVersions`).
 */

export type ConversationRouterSelection = Extract<RoutingSelection, { kind: 'router' }> & { service: RoutingServiceTarget }

export type StoredConversation = {
  routingSelection: ConversationRouterSelection | null
  /** `${tool}:${sessionKey}` — unique per tool chat. */
  id: string
  tool: string
  sessionKey: string
  /** User-assigned name, for display. */
  label: string | null
  /** Per-chat route as `<peerId>@<service>`. Automatic routes are soft
      affinity; user-selected routes are hard pins. Null only until the
      chat's first resolved request. */
  pinnedModel: string | null
  /** How the route's peer was chosen. 'auto' means routing picked it (first
      request affinity, or the desktop re-pointing chats when a seller is
      pinned for the model); 'user' means the user chose this seller for this
      specific chat, which nothing overrides until they clear it. */
  peerSource: 'auto' | 'user'
  /** Model that served the most recent request (`<peerId>@<service>`), for display. */
  lastModel: string | null
  /** Routing service (`<peerId>@<serviceId>`) that chose the most recent turn's model; null when no router was used. */
  lastRouter: string | null
  /** USDC base units authorized for this chat's requests (bigint as string).
      Subagent traffic rolls up into the parent chat, same as everything else
      here. This is what the chat has cost, not what has settled on-chain. */
  spentUsdc: string
  /** Cumulative tokens across this chat's requests (bigint as string).
      `cachedInputTokens` is the cached SUBSET of `inputTokens`, not a separate
      bucket — fresh input is `inputTokens - cachedInputTokens`. */
  inputTokens: string
  cachedInputTokens: string
  outputTokens: string
  /** Requests whose spend was attributed to this chat. */
  requestCount: number
  createdAt: number
  lastActiveAt: number
}

export const CONVERSATIONS_FILE = 'conversations.json'
/** Held by a save from its read of the file to the rename that replaces it. */
const LOCK_FILE = `${CONVERSATIONS_FILE}.lock`
/** How long a save waits for another buyer's save to finish. */
const LOCK_WAIT_MS = 1_000
const LOCK_RETRY_MS = 25
/** A save holds the lock for one small write: a lock this old was left by a process that was killed. */
const LOCK_STALE_MS = 30_000
/** How soon the startup cleanup tries again when it could not have the lock. */
const LOCKED_CLEANUP_RETRY_MS = 1_000
/** How often the startup cleanup looks whether another buyer on the data dir has exited. */
const OTHER_BUYER_POLL_MS = 500
const TMP_FILE_PREFIX = `${CONVERSATIONS_FILE}.`
/** The temp file every write of an older version used. */
const LEGACY_TMP_FILE = `${TMP_FILE_PREFIX}tmp`
/** A write in progress is milliseconds old: at this age, the temp file of an older version was left behind. */
const LEGACY_TMP_FILE_LEFT_BEHIND_MS = 10_000
/** What follows the prefix in a write's own temp file: the process that writes it, then the write. */
const TMP_FILE_SUFFIX_PATTERN = /^(\d+)\.[0-9a-f-]+\.tmp$/
/** Changes kept for the next save while saves fail. Beyond it, the next save writes what this buyer holds. */
const MAX_UNSAVED_CHANGES = 10_000
/** LRU cap — oldest by lastActiveAt beyond this are pruned. */
const MAX_CONVERSATIONS = 50
/** Conversations idle longer than this are pruned. */
const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000
const PERSIST_DELAY_MS = 2_000
const MAX_LABEL_CHARS = 120
const LEGACY_DROID_TITLE_MAX_INPUT_TOKENS = 1_500n
const LEGACY_DROID_CHAT_MIN_INPUT_TOKENS = 5_000n

type Records = Map<string, StoredConversation>

/** One change this buyer made, kept until a save replays it on the file as it is then. */
type Change = (records: Records) => void

/** Says what failed without the file's contents: a file name and an error code at most. */
function warn(message: string, error?: unknown): void {
  const code = error === undefined ? '' : `: ${(error as NodeJS.ErrnoException).code ?? 'unknown error'}`
  console.warn(`[buyer-proxy] ${message}${code}`)
}

export function conversationId(tool: string, sessionKey: string): string {
  return `${tool}:${sessionKey}`
}

/** Reads a persisted bigint-as-string counter, healing anything unparseable to '0'. */
function sanitizeCounter(value: unknown): string {
  if (typeof value !== 'string') return '0'
  try {
    const parsed = BigInt(value)
    return parsed > 0n ? parsed.toString() : '0'
  } catch {
    return '0'
  }
}

/** True for a persisted row that still carries the removed `snippet` field. */
function hasLegacySnippet(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'snippet' in value
}

/** A row as loaded. A Droid row also has the `snippet` an older version
    stored beside it, in the form that version compared ('' when the row takes
    no part in the Droid cleanup). It is used once, on load, and is never kept
    or written. */
type LoadedConversation = { record: StoredConversation; legacySnippet: string }

function sanitizeRecord(value: unknown): LoadedConversation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const tool = typeof record.tool === 'string' ? record.tool : ''
  const sessionKey = typeof record.sessionKey === 'string' ? record.sessionKey : ''
  if (!tool || !sessionKey) return null
  const rawSnippet = typeof record.snippet === 'string' ? record.snippet : ''
  const normalizedTool = tool === 'public-tunnel' && isCursorEnvironmentSnippet(rawSnippet) ? 'cursor' : tool
  const count = record.requestCount
  const requestCount = typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0
  // A count no version could have written (a fraction, say) heals to 0, and
  // its row is left out of the Droid cleanup, which reasons from that count.
  const malformedCount = typeof count === 'number' && count > 0 && requestCount === 0
  const legacySnippet = normalizedTool === 'droid' && !malformedCount ? normalizeLegacySnippet(rawSnippet) : ''
  return { legacySnippet, record: {
    id: conversationId(normalizedTool, sessionKey),
    tool: normalizedTool,
    sessionKey,
    label: typeof record.label === 'string' && record.label.length > 0 ? record.label : null,
    pinnedModel: typeof record.pinnedModel === 'string' && record.pinnedModel.length > 0 ? record.pinnedModel : null,
    peerSource: record.peerSource === 'user' ? 'user' : 'auto',
    routingSelection: record.peerSource !== 'user' && isRoutingSelection(record.routingSelection)
      && record.routingSelection.kind === 'router' && record.routingSelection.service
      ? structuredClone(record.routingSelection) as ConversationRouterSelection : null,
    lastModel: typeof record.lastModel === 'string' && record.lastModel.length > 0 ? record.lastModel : null,
    lastRouter: typeof record.lastRouter === 'string' && record.lastRouter.length > 0 ? record.lastRouter : null,
    spentUsdc: sanitizeCounter(record.spentUsdc),
    inputTokens: sanitizeCounter(record.inputTokens),
    cachedInputTokens: sanitizeCounter(record.cachedInputTokens),
    outputTokens: sanitizeCounter(record.outputTokens),
    requestCount,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    lastActiveAt: typeof record.lastActiveAt === 'number' ? record.lastActiveAt : Date.now(),
  } }
}

/** Droid used to send its title helper under a separate synthetic session,
    leaving two persisted rows with the same snippet. Its body-derived helper
    key is reused across launches, so the two records may have distant creation
    times even though both are reactivated together.
    New requests are filtered before storage; this only heals those legacy
    pairs, using the captured helper/full-prompt average token sizes to avoid merging
    genuine chats that happen to start with the same text. The pairs can only
    be told apart while the file still has their snippets. */
function legacyDroidTitleDuplicateIds(loaded: LoadedConversation[]): Set<string> {
  const duplicateIds = new Set<string>()
  for (const { record: candidate, legacySnippet } of loaded) {
    if (candidate.tool !== 'droid' || !legacySnippet || candidate.label) continue
    const candidateRequests = BigInt(Math.max(candidate.requestCount, 1))
    if (BigInt(candidate.inputTokens) > LEGACY_DROID_TITLE_MAX_INPUT_TOKENS * candidateRequests) continue
    const matchingChat = loaded.some(({ record, legacySnippet: other }) => (
      record.id !== candidate.id
      && record.tool === 'droid'
      && other === legacySnippet
      && BigInt(record.inputTokens) >= LEGACY_DROID_CHAT_MIN_INPUT_TOKENS * BigInt(Math.max(record.requestCount, 1))
    ))
    if (matchingChat) duplicateIds.add(candidate.id)
  }
  return duplicateIds
}

/** The map's insertion order tracks recency (touch() re-inserts), so ties
    on lastActiveAt — e.g. many chats touched in the same millisecond —
    still evict oldest-first. */
function pruneRecords(records: Records): void {
  const cutoff = Date.now() - MAX_IDLE_MS
  for (const [id, record] of records) {
    if (record.lastActiveAt < cutoff) records.delete(id)
  }
  while (records.size > MAX_CONVERSATIONS) {
    const oldest = records.keys().next().value
    if (oldest === undefined) break
    records.delete(oldest)
  }
}

/**
 * What the file holds. A missing file holds no records; `records` is null for
 * a file that is there but cannot be read as conversations. `legacy`: it still
 * has what an older version stored.
 */
function readConversationsFile(file: string): { records: Records | null; legacy: boolean } {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    // First run: no file yet.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: new Map(), legacy: false }
    return { records: null, legacy: false }
  }
  try {
    const parsed = JSON.parse(raw) as { conversations?: unknown } | null
    const rows = Array.isArray(parsed?.conversations) ? parsed.conversations : []
    const legacy = rows.some(hasLegacySnippet)
    const loaded = rows
      .map(sanitizeRecord)
      .filter((row): row is LoadedConversation => row !== null)
      .sort((a, b) => a.record.lastActiveAt - b.record.lastActiveAt) // map order tracks recency
    const duplicates = legacy ? legacyDroidTitleDuplicateIds(loaded) : null
    const records: Records = new Map()
    for (const { record } of loaded) {
      if (!duplicates?.has(record.id)) records.set(record.id, record)
    }
    pruneRecords(records)
    return { records, legacy }
  } catch {
    return { records: null, legacy: false }
  }
}

/** Replaces the record `id` with `update(record)`; null when there is no such record. */
function updateRecord(
  records: Records,
  id: string,
  update: (record: StoredConversation) => StoredConversation,
): StoredConversation | null {
  const existing = records.get(id)
  if (!existing) return null
  const record = update(existing)
  records.set(id, record)
  return record
}

function touchRecord(records: Records, input: { tool: string; sessionKey: string; lastModel?: string | null }, now: number): StoredConversation {
  const id = conversationId(input.tool, input.sessionKey)
  const existing = records.get(id)
  const record: StoredConversation = existing
    ? {
        ...existing,
        lastActiveAt: now,
        lastModel: input.lastModel ?? existing.lastModel,
        pinnedModel: existing.pinnedModel ?? input.lastModel ?? null,
      }
    : {
        id,
        tool: input.tool,
        sessionKey: input.sessionKey,
        label: null,
        pinnedModel: input.lastModel ?? null,
        peerSource: 'auto',
        routingSelection: null,
        lastModel: input.lastModel ?? null,
        lastRouter: null,
        spentUsdc: '0',
        inputTokens: '0',
        cachedInputTokens: '0',
        outputTokens: '0',
        requestCount: 0,
        createdAt: now,
        lastActiveAt: now,
      }
  records.delete(id) // re-insert so map order tracks recency
  records.set(id, record)
  pruneRecords(records)
  return record
}

export class ConversationStore {
  private readonly _dir: string
  private readonly _file: string
  /** The file as this buyer last read or saved it, with its changes since. */
  private _byId: Records
  /** This buyer's changes since its last save, in order. */
  private _changes: Change[] = []
  /** Saves kept failing until there were too many changes to keep: the next save writes `_byId`. */
  private _saveWhatThisBuyerHolds = false
  private _lockHeldWarned = false
  private _writeQueue: Promise<void> = Promise.resolve()
  private _persistTimer: ReturnType<typeof setTimeout> | null = null
  private readonly _closing = new AbortController()

  constructor(dataDir: string) {
    this._dir = dataDir
    this._file = join(dataDir, CONVERSATIONS_FILE)
    // Never writes: see `cleanUpAfterOlderVersions`.
    this._byId = readConversationsFile(this._file).records ?? new Map()
  }

  /**
   * Removes what older versions left on disk: the snippets stored in the
   * file, and temp files of writes that never finished. A buyer calls it once
   * its proxy is listening. Loading never does this, because `buyer start`
   * hands over to a buyer that already holds the port and still uses the file.
   *
   * `otherBuyer` names another buyer that may still write to the data dir, or
   * null. It may be of an older version, which takes no lock and would write
   * the snippets back, so the cleanup waits until it has exited. Resolves when
   * the cleanup is done, or on close().
   */
  async cleanUpAfterOlderVersions(otherBuyer: () => Promise<number | null>): Promise<void> {
    const { signal } = this._closing
    try {
      for (;;) {
        while ((await otherBuyer()) !== null) await sleep(OTHER_BUYER_POLL_MS, undefined, { ref: false, signal })
        signal.throwIfAborted()
        // A temp file of an older version may be too young to tell from a write in progress: look again once it is not.
        const lookAgainInMs = await this._enqueue(() => this._cleanUp())
        if (lookAgainInMs === null || lookAgainInMs === undefined) return
        await sleep(lookAgainInMs, undefined, { ref: false, signal })
      }
    } catch (error) {
      if (!signal.aborted) warn('Could not clean up what an older version left beside the conversation store', error)
    }
  }

  /** Stops a cleanup that waits, and writes what is pending. Changes it could not save are reported. */
  async close(): Promise<void> {
    this._closing.abort()
    await this.flush()
    if (this._changes.length > 0 || this._saveWhatThisBuyerHolds) warn('Conversation changes could not be saved before stopping')
  }

  /** One pass of the cleanup. Returns when to look again, or null when done. */
  private async _cleanUp(): Promise<number | null> {
    // A save reads the file again, without what an older version stored in it.
    if (!(await this._save({ rewriteLegacy: true }))) return LOCKED_CLEANUP_RETRY_MS
    return this._removeLeftoverTempFiles()
  }

  /** Removes the temp files of writes that never finished; returns when to look again at one too young to tell, or null. */
  private async _removeLeftoverTempFiles(): Promise<number | null> {
    let lookAgainInMs: number | null = null
    for (const name of await readdir(this._dir).catch(() => [])) {
      if (!name.startsWith(TMP_FILE_PREFIX)) continue
      if (name === LEGACY_TMP_FILE) {
        // The one name of older versions names no process, so its age decides.
        const age = await stat(join(this._dir, name)).then((found) => Date.now() - found.mtimeMs, () => null)
        if (age === null) continue
        if (age < LEGACY_TMP_FILE_LEFT_BEHIND_MS) {
          lookAgainInMs = LEGACY_TMP_FILE_LEFT_BEHIND_MS - age
          continue
        }
      } else {
        // A write's own temp file is left behind once its process is gone.
        const writer = TMP_FILE_SUFFIX_PATTERN.exec(name.slice(TMP_FILE_PREFIX.length))
        if (!writer || processExists(Number(writer[1]))) continue
      }
      await rm(join(this._dir, name)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(`Could not remove the leftover temp file ${name}`, error)
      })
    }
    return lookAgainInMs
  }

  /** Takes the lock, waiting a moment for another buyer's save to finish. Null when it cannot be had. */
  private async _lockFile(): Promise<FileLock | null> {
    const giveUpAt = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        return await acquirePidFileLock(join(this._dir, LOCK_FILE), { staleAfterMs: LOCK_STALE_MS })
      } catch (error) {
        if (!(error instanceof LockHeldError) || Date.now() >= giveUpAt) return null
      }
      await sleep(LOCK_RETRY_MS)
    }
  }

  /**
   * Under the lock: reads the file, replays this buyer's changes on it and
   * writes the result. A file that cannot be read is replaced by what this
   * buyer holds. With `rewriteLegacy`, a file of an older version is rewritten
   * even with no change to save. False when the lock could not be had: the
   * file is then left as it is, and the changes wait for the next save.
   */
  private async _save(options: { rewriteLegacy?: boolean } = {}): Promise<boolean> {
    const lock = await this._lockFile()
    if (!lock) {
      if (!this._lockHeldWarned) warn(`${CONVERSATIONS_FILE} is locked by another process; changes to it wait for the next save`)
      this._lockHeldWarned = true
      if ((this._changes.length > 0 || this._saveWhatThisBuyerHolds) && !this._closing.signal.aborted) this._schedulePersist()
      return false
    }
    this._lockHeldWarned = false
    try {
      const changes = this._changes
      const found = readConversationsFile(this._file)
      const unsaved = changes.length > 0 || this._saveWhatThisBuyerHolds
      if (!unsaved && !(options.rewriteLegacy && found.legacy)) {
        // It is left for a person to repair or remove, until a conversation is next saved.
        if (!found.records) {
          if (options.rewriteLegacy) warn(`${CONVERSATIONS_FILE} cannot be read; the next saved conversation replaces it`)
        } else {
          this._byId = found.records
        }
        return true
      }
      let records: Records
      if (found.records && !this._saveWhatThisBuyerHolds) {
        records = found.records
        for (const change of changes) change(records)
        pruneRecords(records)
      } else {
        records = new Map(this._byId)
      }
      this._changes = []
      const savedWhatThisBuyerHolds = this._saveWhatThisBuyerHolds
      this._saveWhatThisBuyerHolds = false
      try {
        await this._replaceFile(records)
      } catch (error) {
        this._changes = [...changes, ...this._changes]
        this._saveWhatThisBuyerHolds ||= savedWhatThisBuyerHolds
        if (!this._closing.signal.aborted) this._schedulePersist()
        throw error
      }
      // Too many changes came in while the file was written: what this buyer holds is saved next.
      if (this._saveWhatThisBuyerHolds) return true
      // Changes made while the file was written wait for the next save.
      for (const change of this._changes) change(records)
      this._byId = records
      return true
    } finally {
      await lock.release().catch(() => { /* a lock whose process has exited is stale for the next one */ })
    }
  }

  private _enqueue<T>(task: () => Promise<T>): Promise<T | undefined> {
    const run = this._writeQueue.then(task)
    // A failed task stops nothing queued after it.
    this._writeQueue = run.then(() => undefined, () => undefined)
    return run.catch(() => undefined)
  }

  /** Each write has its own temp file, named after this process: two buyers on one data dir never share one. */
  private _tmpPath(): string {
    return join(this._dir, `${TMP_FILE_PREFIX}${process.pid}.${randomUUID()}.tmp`)
  }

  /** Start the batch timer; the change is written when it fires or on flush(). */
  private _schedulePersist(): void {
    if (this._persistTimer) return
    this._persistTimer = setTimeout(() => { void this.flush() }, PERSIST_DELAY_MS)
    this._persistTimer.unref?.()
  }

  /** Atomic replace of the file, in the mode of the file it replaces. */
  private async _replaceFile(records: Records): Promise<void> {
    const payload = JSON.stringify({ conversations: [...records.values()] }, null, 2)
    await mkdir(this._dir, { recursive: true })
    const mode = await stat(this._file).then((found) => found.mode & 0o777, () => undefined)
    const tmp = this._tmpPath()
    try {
      await writeFile(tmp, payload, { encoding: 'utf8', mode })
      await rename(tmp, this._file)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => { /* nothing to clean */ })
      throw err
    }
  }

  /** Write any pending change now and wait for it (tests / shutdown). */
  async flush(): Promise<void> {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer)
      this._persistTimer = null
      await this._enqueue(() => this._save())
    }
    await this._writeQueue
  }

  /** Applies a change to what this buyer sees, and keeps it for the next save. */
  private _change<T>(change: (records: Records) => T): T {
    const result = change(this._byId)
    if (this._changes.length >= MAX_UNSAVED_CHANGES) {
      this._changes = []
      this._saveWhatThisBuyerHolds = true
    }
    if (!this._saveWhatThisBuyerHolds) this._changes.push(change)
    this._schedulePersist()
    return result
  }

  /**
   * Record activity for a conversation, creating it on first sight.
   *
   * The first model that actually serves the chat becomes its pin: the
   * session default only steers chats that haven't resolved a request yet,
   * so changing the default never re-routes an existing conversation.
   */
  touch(input: { tool: string; sessionKey: string; lastModel?: string | null }): StoredConversation {
    const now = Date.now()
    return this._change((records) => touchRecord(records, input, now))
  }

  /**
   * Add one signed spend delta to a conversation. No-ops for unknown ids —
   * a chat pruned mid-request should not resurrect as a spend-only row.
   *
   * A single request can produce several deltas (the buyer- and seller-driven
   * auth paths both advance the cumulative), so `countRequest` is the caller's
   * to decide: it knows which delta was the first for a given request id.
   *
   * Scheduled like any other change, so a delta that lands after a write
   * still reaches disk. On a hard kill, deltas since the last write are lost.
   */
  addSpend(
    id: string,
    delta: { amountUsdc: string; inputTokens: string; cachedInputTokens: string; outputTokens: string },
    countRequest = true,
  ): void {
    if (!this._byId.has(id)) return
    let amount: bigint
    let input: bigint
    let cachedInput: bigint
    let output: bigint
    try {
      amount = BigInt(delta.amountUsdc || '0')
      input = BigInt(delta.inputTokens || '0')
      cachedInput = BigInt(delta.cachedInputTokens || '0')
      output = BigInt(delta.outputTokens || '0')
    } catch {
      return
    }
    // Cached input is a subset of input, so a delta reporting only cached
    // tokens is malformed — clamp rather than let the subset exceed the whole.
    if (cachedInput > input) cachedInput = input
    if (amount <= 0n && input <= 0n && output <= 0n) return
    this._change((records) => updateRecord(records, id, (existing) => ({
      ...existing,
      spentUsdc: (BigInt(existing.spentUsdc) + (amount > 0n ? amount : 0n)).toString(),
      inputTokens: (BigInt(existing.inputTokens) + (input > 0n ? input : 0n)).toString(),
      cachedInputTokens: (BigInt(existing.cachedInputTokens) + (cachedInput > 0n ? cachedInput : 0n)).toString(),
      outputTokens: (BigInt(existing.outputTokens) + (output > 0n ? output : 0n)).toString(),
      requestCount: existing.requestCount + (countRequest ? 1 : 0),
    })))
  }

  /** Newest-activity first (stable sort over reversed insertion order keeps
      same-millisecond ties in true recency order). */
  list(): StoredConversation[] {
    return [...this._byId.values()].reverse().sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }

  get(id: string): StoredConversation | null {
    return this._byId.get(id) ?? null
  }

  getPinnedModel(tool: string, sessionKey: string): string | null {
    return this._byId.get(conversationId(tool, sessionKey))?.pinnedModel ?? null
  }

  /** Record which routing service chose this turn's model, or null for a turn with no router. */
  setLastRouter(id: string, router: string | null): void {
    const existing = this._byId.get(id)
    if (!existing || existing.lastRouter === router) return
    this._change((records) => updateRecord(records, id, (record) => ({ ...record, lastRouter: router })))
  }

  /** `pinAtRouting`: the chat's pin when the request was routed. If it has
      changed since (switched mid-flight), the newer pin is kept. */
  recordRoutedModel(id: string, routedModel: string, pinAtRouting?: string | null): StoredConversation | null {
    if (!this._byId.has(id)) return null
    const now = Date.now()
    return this._change((records) => updateRecord(records, id, (existing) => ({
      ...existing,
      pinnedModel: (existing.peerSource === 'user' && existing.pinnedModel)
        || (pinAtRouting !== undefined && existing.pinnedModel !== pinAtRouting)
        ? existing.pinnedModel
        : routedModel,
      lastModel: routedModel,
      lastActiveAt: now,
    })))
  }

  setLabel(id: string, label: string | null): StoredConversation | null {
    if (!this._byId.has(id)) return null
    const clean = label?.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) || null
    return this._change((records) => updateRecord(records, id, (existing) => ({ ...existing, label: clean })))
  }

  setPinnedModel(id: string, pinnedModel: string | null, peerSource: 'auto' | 'user' = 'auto'): StoredConversation | null {
    if (!this._byId.has(id)) return null
    // A cleared pin has no peer to attribute, so the source resets with it.
    return this._change((records) => updateRecord(records, id, (existing) => ({
      ...existing,
      pinnedModel: pinnedModel || null,
      peerSource: pinnedModel ? peerSource : 'auto' as const,
      routingSelection: pinnedModel && peerSource === 'user' ? null : existing.routingSelection,
    })))
  }

  setRoutingSelection(id: string, selection: ConversationRouterSelection | null): StoredConversation | null {
    if (selection !== null && (!isRoutingSelection(selection) || selection.kind !== 'router' || !selection.service)) {
      throw new Error('Conversation routing requires a router and an exact routing-service target')
    }
    if (!this._byId.has(id)) return null
    const routingSelection = structuredClone(selection)
    return this._change((records) => updateRecord(records, id, (existing) => ({
      ...existing, routingSelection, pinnedModel: null, peerSource: 'auto',
    })))
  }

  remove(id: string): boolean {
    if (!this._byId.has(id)) return false
    this._change((records) => { records.delete(id) })
    return true
  }
}
