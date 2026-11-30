import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
/** Held while a buyer replaces the file, and from read to replace when it rewrites an older version's file. */
const LOCK_FILE = `${CONVERSATIONS_FILE}.lock`
/** How long a buyer waits for another one to be done with the file. */
const LOCK_WAIT_MS = 1_000
const LOCK_RETRY_MS = 25
const TMP_FILE_PREFIX = `${CONVERSATIONS_FILE}.`
/** The temp file every write of an older version used. */
const LEGACY_TMP_FILE = `${TMP_FILE_PREFIX}tmp`
/** A write in progress is milliseconds old: at this age, the temp file of an older version was left behind. */
const LEGACY_TMP_FILE_LEFT_BEHIND_MS = 10_000
/** What follows the prefix in a write's own temp file: the process that writes it, then the write. */
const TMP_FILE_SUFFIX_PATTERN = /^(\d+)\.[0-9a-f-]+\.tmp$/
/** LRU cap — oldest by lastActiveAt beyond this are pruned. */
const MAX_CONVERSATIONS = 50
/** Conversations idle longer than this are pruned. */
const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000
const PERSIST_DELAY_MS = 2_000
const MAX_LABEL_CHARS = 120
const LEGACY_DROID_TITLE_MAX_INPUT_TOKENS = 1_500n
const LEGACY_DROID_CHAT_MIN_INPUT_TOKENS = 5_000n

/** What a load found on disk; a missing file is `current`. */
type LoadedFile = 'current' | 'legacy' | 'unparseable'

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

export class ConversationStore {
  private readonly _dir: string
  private readonly _file: string
  private readonly _byId = new Map<string, StoredConversation>()
  private _writeQueue: Promise<void> = Promise.resolve()
  private _persistTimer: ReturnType<typeof setTimeout> | null = null
  /** This process has changed the store since it loaded the file, so its next write replaces the file. */
  private _changedSinceLoad = false

  constructor(dataDir: string) {
    this._dir = dataDir
    this._file = join(dataDir, CONVERSATIONS_FILE)
    this._loadSync()
  }

  /** Reads the file into memory. Never writes: see `cleanUpAfterOlderVersions`. */
  private _loadSync(): LoadedFile {
    this._byId.clear()
    let raw: string
    try {
      raw = readFileSync(this._file, 'utf8')
    } catch {
      return 'current' // first run — no file yet
    }
    let parsed: { conversations?: unknown } | null
    try {
      parsed = JSON.parse(raw) as { conversations?: unknown } | null
    } catch {
      return 'unparseable'
    }
    let legacy = false
    try {
      const rows = Array.isArray(parsed?.conversations) ? parsed.conversations : []
      legacy = rows.some(hasLegacySnippet)
      const loaded = rows
        .map(sanitizeRecord)
        .filter((row): row is LoadedConversation => row !== null)
        .sort((a, b) => a.record.lastActiveAt - b.record.lastActiveAt) // map order tracks recency
      const duplicates = legacy ? legacyDroidTitleDuplicateIds(loaded) : null
      for (const { record } of loaded) {
        if (!duplicates?.has(record.id)) this._byId.set(record.id, record)
      }
    } catch {
      // Rows that cannot be read are no reason to replace a file that parses.
      this._byId.clear()
      return 'current'
    }
    this._prune()
    return legacy ? 'legacy' : 'current'
  }

  /**
   * Removes what older versions left on disk: the snippets stored in the file,
   * and temp files of writes that never finished. A buyer calls it once its
   * proxy is listening, and only when no other buyer runs on the data dir: one
   * of an older version does not take the lock, and its temp file names no
   * process.
   *
   * Loading never does this, because `buyer start` hands over to a buyer that
   * already holds the port, and that buyer is still using the file.
   */
  cleanUpAfterOlderVersions(): Promise<void> {
    // Queued behind this buyer's own writes, so that flush() waits for it.
    return this._enqueue(async () => {
      await this._rewriteLegacyFile()
      await this._removeLeftoverTempFiles()
    })
  }

  private async _rewriteLegacyFile(): Promise<void> {
    // Under the lock every save takes, so no buyer's save lands between the read and the replace.
    const lock = await this._lockFile()
    try {
      // A store this process has changed is saved as it is, now instead of when
      // the batch timer fires. Asked with the lock in hand: a request may have
      // changed the store while this waited for it.
      if (this._changedSinceLoad) {
        await this._replaceFile()
        return
      }
      if (!lock) {
        warn(`Could not lock ${CONVERSATIONS_FILE}, so what an older version stored in it stays until the next start`)
        return
      }
      // Read again: another buyer may have saved since this one loaded.
      const found = this._loadSync()
      if (found === 'legacy') await this._replaceFile()
      // It is left for a person to repair or remove, until a conversation is next saved.
      else if (found === 'unparseable') warn(`${CONVERSATIONS_FILE} cannot be parsed; the next saved conversation replaces it`)
    } catch (error) {
      warn(`Could not rewrite ${CONVERSATIONS_FILE} without what an older version stored in it`, error)
    } finally {
      await lock?.release().catch(() => { /* a lock whose process has exited is stale for the next one */ })
    }
  }

  private async _removeLeftoverTempFiles(): Promise<void> {
    const names = await readdir(this._dir).catch(() => [])
    for (const name of names) {
      if (!(await this._isLeftoverTempFile(name))) continue
      await rm(join(this._dir, name)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(`Could not remove the leftover temp file ${name}`, error)
      })
    }
  }

  private async _isLeftoverTempFile(name: string): Promise<boolean> {
    if (!name.startsWith(TMP_FILE_PREFIX)) return false
    // The one name of older versions names no process, so its age decides.
    if (name === LEGACY_TMP_FILE) {
      const modifiedAt = await stat(join(this._dir, name)).then((found) => found.mtimeMs, () => null)
      return modifiedAt !== null && Date.now() - modifiedAt >= LEGACY_TMP_FILE_LEFT_BEHIND_MS
    }
    // A write's own temp file is left behind once its process is gone.
    const writer = TMP_FILE_SUFFIX_PATTERN.exec(name.slice(TMP_FILE_PREFIX.length))
    return writer !== null && !processExists(Number(writer[1]))
  }

  /** Takes the lock, waiting a moment for another buyer to be done with the file. Null when it cannot be had. */
  private async _lockFile(): Promise<FileLock | null> {
    const giveUpAt = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        return await acquirePidFileLock(join(this._dir, LOCK_FILE))
      } catch (error) {
        if (!(error instanceof LockHeldError) || Date.now() >= giveUpAt) return null
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }

  private _prune(): void {
    const cutoff = Date.now() - MAX_IDLE_MS
    for (const [id, record] of this._byId) {
      if (record.lastActiveAt < cutoff) this._byId.delete(id)
    }
    while (this._byId.size > MAX_CONVERSATIONS) {
      const oldest = this._byId.keys().next().value
      if (oldest === undefined) break
      this._byId.delete(oldest)
    }
  }

  private _enqueue(task: () => Promise<void>): Promise<void> {
    this._writeQueue = this._writeQueue.then(task).catch(() => { /* keep the queue alive after a failed task */ })
    return this._writeQueue
  }

  private _payload(): string {
    return JSON.stringify({ conversations: [...this._byId.values()] }, null, 2)
  }

  /** Each write has its own temp file, named after this process: two buyers on one data dir never share one. */
  private _tmpPath(): string {
    return join(this._dir, `${TMP_FILE_PREFIX}${process.pid}.${randomUUID()}.tmp`)
  }

  /** Start the batch timer; the change is written when it fires or on flush(). */
  private _schedulePersist(): void {
    this._changedSinceLoad = true
    if (this._persistTimer) return
    this._persistTimer = setTimeout(() => { void this.flush() }, PERSIST_DELAY_MS)
    this._persistTimer.unref?.()
  }

  /** Atomic replace of the file with the current records, in the mode of the file it replaces. */
  private async _replaceFile(): Promise<void> {
    const payload = this._payload()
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

  private async _write(): Promise<void> {
    // Without the lock the save goes ahead, as saves did before there was one.
    const lock = await this._lockFile()
    try {
      await this._replaceFile()
    } finally {
      await lock?.release().catch(() => { /* a lock whose process has exited is stale for the next one */ })
    }
  }

  /** Write any pending change now and wait for it (tests / shutdown). */
  flush(): Promise<void> {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer)
      this._persistTimer = null
      return this._enqueue(() => this._write())
    }
    return this._writeQueue
  }

  /**
   * Record activity for a conversation, creating it on first sight.
   *
   * The first model that actually serves the chat becomes its pin: the
   * session default only steers chats that haven't resolved a request yet,
   * so changing the default never re-routes an existing conversation.
   */
  touch(input: { tool: string; sessionKey: string; lastModel?: string | null }): StoredConversation {
    const id = conversationId(input.tool, input.sessionKey)
    const existing = this._byId.get(id)
    const now = Date.now()
    let record: StoredConversation
    if (existing) {
      record = {
        ...existing,
        lastActiveAt: now,
        lastModel: input.lastModel ?? existing.lastModel,
        pinnedModel: existing.pinnedModel ?? input.lastModel ?? null,
      }
    } else {
      record = {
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
    }
    this._byId.delete(id) // re-insert so map order tracks recency
    this._byId.set(id, record)
    this._prune()
    this._schedulePersist()
    return record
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
    const existing = this._byId.get(id)
    if (!existing) return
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
    this._byId.set(id, {
      ...existing,
      spentUsdc: (BigInt(existing.spentUsdc) + (amount > 0n ? amount : 0n)).toString(),
      inputTokens: (BigInt(existing.inputTokens) + (input > 0n ? input : 0n)).toString(),
      cachedInputTokens: (BigInt(existing.cachedInputTokens) + (cachedInput > 0n ? cachedInput : 0n)).toString(),
      outputTokens: (BigInt(existing.outputTokens) + (output > 0n ? output : 0n)).toString(),
      requestCount: existing.requestCount + (countRequest ? 1 : 0),
    })
    this._schedulePersist()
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

  /** `pinAtRouting`: the chat's pin when the request was routed. If it has
      changed since (switched mid-flight), the newer pin is kept. */
  /** Record which routing service chose this turn's model, or null for a turn with no router. */
  setLastRouter(id: string, router: string | null): void {
    const existing = this._byId.get(id)
    if (!existing || existing.lastRouter === router) return
    this._byId.set(id, { ...existing, lastRouter: router })
    this._schedulePersist()
  }

  recordRoutedModel(id: string, routedModel: string, pinAtRouting?: string | null): StoredConversation | null {
    const existing = this._byId.get(id)
    if (!existing) return null
    const record = {
      ...existing,
      pinnedModel: (existing.peerSource === 'user' && existing.pinnedModel)
        || (pinAtRouting !== undefined && existing.pinnedModel !== pinAtRouting)
        ? existing.pinnedModel
        : routedModel,
      lastModel: routedModel,
      lastActiveAt: Date.now(),
    }
    this._byId.set(id, record)
    this._schedulePersist()
    return record
  }

  setLabel(id: string, label: string | null): StoredConversation | null {
    const existing = this._byId.get(id)
    if (!existing) return null
    const clean = label?.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) || null
    const record = { ...existing, label: clean }
    this._byId.set(id, record)
    this._schedulePersist()
    return record
  }

  setPinnedModel(id: string, pinnedModel: string | null, peerSource: 'auto' | 'user' = 'auto'): StoredConversation | null {
    const existing = this._byId.get(id)
    if (!existing) return null
    // A cleared pin has no peer to attribute, so the source resets with it.
    const record = {
      ...existing,
      pinnedModel: pinnedModel || null,
      peerSource: pinnedModel ? peerSource : 'auto' as const,
      routingSelection: pinnedModel && peerSource === 'user' ? null : existing.routingSelection,
    }
    this._byId.set(id, record)
    this._schedulePersist()
    return record
  }

  setRoutingSelection(id: string, selection: ConversationRouterSelection | null): StoredConversation | null {
    if (selection !== null && (!isRoutingSelection(selection) || selection.kind !== 'router' || !selection.service)) {
      throw new Error('Conversation routing requires a router and an exact routing-service target')
    }
    const existing = this._byId.get(id)
    if (!existing) return null
    const record: StoredConversation = {
      ...existing, routingSelection: structuredClone(selection), pinnedModel: null, peerSource: 'auto',
    }
    this._byId.set(id, record)
    this._schedulePersist()
    return record
  }

  remove(id: string): boolean {
    const removed = this._byId.delete(id)
    if (removed) this._schedulePersist()
    return removed
  }
}
