import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ReplyReader } from './derived-affinity.js'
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

/**
 * Which seller stored a response, so a request that names it goes there. Kept
 * in a file, so it outlives the buyer: the sellers still hold the responses
 * after a restart. Nothing of a prompt or an answer is in it. The oldest are
 * dropped past a limit. A direct call may then name a response to a seller that
 * doesn't hold it, and one with a gateway API key is refused.
 */
export class StoredResponses {
  private readonly db: Database.Database
  private readonly find: Database.Statement
  private readonly save: (key: string, change: (known: StoredOwner[]) => StoredOwner[]) => void

  /** Without a `path` it lives as long as this object. */
  constructor(path?: string, private readonly onLog: (message: string) => void = () => {}) {
    this.db = openSqliteFile(path, (reason) => onLog(`cannot open ${path} (${reason}); which seller stored a response will not survive a restart`))
    // A row that is replaced gets a new `seq`, so the lowest one is the oldest.
    this.db.exec('CREATE TABLE IF NOT EXISTS stored_responses (seq INTEGER PRIMARY KEY AUTOINCREMENT, response_key TEXT NOT NULL UNIQUE, owners TEXT NOT NULL)')
    this.find = this.db.prepare('SELECT owners FROM stored_responses WHERE response_key = ?')
    const put = this.db.prepare('INSERT OR REPLACE INTO stored_responses (response_key, owners) VALUES (?, ?)')
    const dropOldest = this.db.prepare(`
      DELETE FROM stored_responses WHERE seq = (SELECT MIN(seq) FROM stored_responses)
        AND (SELECT COUNT(*) FROM stored_responses) > ${MAX_STORED_RESPONSES}
    `)
    this.save = this.db.transaction((key: string, change: (known: StoredOwner[]) => StoredOwner[]) => {
      put.run(key, JSON.stringify(change(this.read(key))))
      dropOldest.run()
    }).immediate
  }

  /** The only routes that can continue a stored response `responseId` of this holder, each its own one; none when this buyer doesn't know it. */
  ownersOf(holder: ResponseHolder, responseId: string): readonly StoredOwner[] {
    return this.guarded(() => this.read(responseKey(holder, responseId))) ?? []
  }

  /** Remembers that `route` stored the response in its `reply`, if it did, for the `session` of the holder that got it. */
  record(holder: ResponseHolder, session: string | null, reply: ReplyReader, { peerId, provider }: SellerRoute): void {
    const { responseId } = reply
    if (!responseId) return
    // The provider's upstream holds a stored response, whichever model continues it.
    const owner: StoredOwner = { peerId, provider, serviceId: null, session }
    this.guarded(() => this.save(responseKey(holder, responseId),
      (known) => [...known.filter((other) => !isSameProvider(other, owner)), owner].slice(-MAX_OWNERS_PER_RESPONSE)))
  }

  close(): void {
    this.db.close()
  }

  private read(key: string): StoredOwner[] {
    const row = this.find.get(key) as { owners: string } | undefined
    return row ? JSON.parse(row.owners) as StoredOwner[] : []
  }

  /** A file that fails (a full disk, say) forgets a response; it never costs the client its reply. */
  private guarded<T>(use: () => T): T | undefined {
    if (!this.db.open) return undefined
    try {
      return use()
    } catch (error) {
      this.onLog(`stored responses: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
}
