import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

/** A database file in the buyer's data dir, or a temporary one when there is no path or the file can't be opened (`onError` gets the reason). */
export function openSqliteFile(path: string | undefined, onError: (reason: string) => void): Database.Database {
  if (path) {
    try {
      mkdirSync(dirname(path), { recursive: true })
      const db = new Database(path)
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      db.pragma('busy_timeout = 2000')
      return db
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }
  return new Database('')
}
