import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { errorMessage } from '../gateway/errors.js'
import { isSameProvider, type SellerRoute } from './seller-route.js'
import { openSqliteFile } from './sqlite-file.js'

/** The database file in the buyer's data dir. */
export const STORED_RESPONSES_DB_FILE = 'stored-responses.db'

const MAX_STORED_RESPONSES = 10_000
/** Providers remembered per response id: each upstream makes its own ids, so two can make the same one. */
const MAX_OWNERS_PER_RESPONSE = 8

/** Whose stored responses these are: two wallets, or two of a gateway's API keys, never share one. */
export type ResponseHolder = { buyerIdentity: string | null; keyScope: string | null }

/** Who stored a response, and the session that got it (`sessionDigest`); null when its client named none. */
export type StoredOwner = SellerRoute & { session: string | null }

/** A session's name as it is remembered: clients pick it, so it can say anything. */
export const sessionDigest = (session: string): string => createHash('sha256').update(session).digest('base64')

/** Hashed, so the file names no response, wallet or key, and what a seller calls its responses takes no more room. */
const responseKey = ({ buyerIdentity, keyScope }: ResponseHolder, responseId: string): string =>
  createHash('sha256').update(JSON.stringify([buyerIdentity, keyScope, responseId])).digest('base64')

type OwnersTable = {
  read: (key: string) => StoredOwner[]
  save: (key: string, change: (known: StoredOwner[]) => StoredOwner[]) => void
}

/** A row that is replaced gets a new `seq`, so the lowest one is the oldest. */
const TABLE = 'stored_responses (seq INTEGER PRIMARY KEY AUTOINCREMENT, response_key TEXT NOT NULL UNIQUE, owners TEXT NOT NULL)'

/** Throws when another table has the name of this one, or the file can't be read. Changes nothing. */
function checkTable(db: Database.Database): void {
  const known = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'stored_responses'").get() as { sql: string | null } | undefined
  if (known && known.sql !== `CREATE TABLE ${TABLE}`) throw new Error('its stored_responses table has other columns')
}

/** Errors that may pass: another process holds the file, or the disk is full or failing. After any other one, the file is of no more use. */
const PASSING_ERROR = /^SQLITE_(BUSY|LOCKED|FULL|IOERR|NOMEM|INTERRUPT)/

function isStoredOwner(entry: unknown): entry is StoredOwner {
  const { peerId, provider, serviceId, session } = (entry ?? {}) as Record<string, unknown>
  return typeof peerId === 'string' && typeof provider === 'string'
    && (serviceId === null || typeof serviceId === 'string') && (session === null || typeof session === 'string')
}

/** The `owners` of a row. Throws when they are none this buyer wrote, as for any other damage to the file. */
function parseOwners(json: string): StoredOwner[] {
  const owners: unknown = JSON.parse(json)
  if (!Array.isArray(owners) || !owners.every(isStoredOwner)) throw new Error('one of its entries is no list of sellers')
  return owners
}

/** The table in `db`, made when it isn't there. */
function ownersTable(db: Database.Database): OwnersTable {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}`)
  const find = db.prepare('SELECT owners FROM stored_responses WHERE response_key = ?')
  const put = db.prepare('INSERT OR REPLACE INTO stored_responses (response_key, owners) VALUES (?, ?)')
  const dropOldest = db.prepare(`
    DELETE FROM stored_responses WHERE seq = (SELECT MIN(seq) FROM stored_responses)
      AND (SELECT COUNT(*) FROM stored_responses) > ${MAX_STORED_RESPONSES}
  `)
  const read = (key: string): StoredOwner[] => {
    const row = find.get(key) as { owners: string } | undefined
    return row ? parseOwners(row.owners) : []
  }
  const drop = db.prepare('DELETE FROM stored_responses WHERE response_key = ?')
  const save = db.transaction((key: string, change: (known: StoredOwner[]) => StoredOwner[]) => {
    const owners = change(read(key))
    if (owners.length === 0) drop.run(key)
    else put.run(key, JSON.stringify(owners))
    dropOldest.run()
  }).immediate
  return { read, save }
}

/**
 * Which seller stored a response, so a request that names it goes there. Kept
 * in a file, so it outlives the buyer: the sellers still hold the responses
 * after a restart. Nothing of a prompt or an answer is in it. The oldest are
 * dropped past a limit. A direct call may then name a response to a seller that
 * doesn't hold it, and one with a gateway API key is refused.
 */
export class StoredResponses {
  private db: Database.Database
  private table: OwnersTable

  /** Without a `path`, or once its file can't be used, it lives as long as this object. */
  constructor(private readonly path?: string, private readonly onLog: (message: string) => void = () => {}) {
    this.db = openSqliteFile(path, this.logUnusable, checkTable)
    try {
      this.table = ownersTable(this.db)
    } catch (error) {
      this.table = this.leaveFile(error)
    }
  }

  /** The only routes that can continue a stored response `responseId` of this holder, each its own one; none when this buyer doesn't know it. */
  ownersOf(holder: ResponseHolder, responseId: string): readonly StoredOwner[] {
    return this.guarded(() => this.table.read(responseKey(holder, responseId))) ?? []
  }

  /** Remembers that `route` stored the response `responseId` (null when it stored none), for the `session` of the holder that got it. */
  record(holder: ResponseHolder, session: string | null, responseId: string | null, { peerId, provider }: SellerRoute): void {
    if (!responseId) return
    // The provider's upstream holds a stored response, whichever model continues it.
    const owner: StoredOwner = { peerId, provider, serviceId: null, session }
    this.guarded(() => this.table.save(responseKey(holder, responseId),
      (known) => [...known.filter((other) => !isSameProvider(other, owner)), owner].slice(-MAX_OWNERS_PER_RESPONSE)))
  }

  /** Forgets that `route` stored the response `responseId`. */
  forget(holder: ResponseHolder, responseId: string, route: SellerRoute): void {
    this.guarded(() => this.table.save(responseKey(holder, responseId), (known) => known.filter((owner) => !isSameProvider(owner, route))))
  }

  close(): void {
    this.db.close()
  }

  private readonly logUnusable = (reason: string): void =>
    this.onLog(`cannot use ${this.path} (${reason}); which seller stored a response will not survive a restart`)

  /** Goes on with an empty temporary table. The file is left as it is, and nothing more is read from it. */
  private leaveFile(error: unknown): OwnersTable {
    this.db.close()
    this.logUnusable(errorMessage(error))
    this.db = openSqliteFile(undefined, this.logUnusable)
    return ownersTable(this.db)
  }

  /**
   * Whatever fails, it never costs the client its reply. A full disk, say,
   * forgets one response. A file that can't be used any more is left, and `use`
   * runs again without it.
   */
  private guarded<T>(use: () => T): T | undefined {
    if (!this.db.open) return undefined
    try {
      return use()
    } catch (error) {
      if (!this.db.memory && !PASSING_ERROR.test((error as { code?: string }).code ?? '')) {
        this.table = this.leaveFile(error)
        return this.guarded(use)
      }
      this.onLog(`stored responses: ${errorMessage(error)}`)
      return undefined
    }
  }
}
