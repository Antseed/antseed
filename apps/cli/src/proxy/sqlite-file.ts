import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { errorMessage } from '../gateway/errors.js'

/**
 * A database file in the buyer's data dir, or a temporary one when there is no
 * path or the file can't be opened (`onError` gets the reason). `check` throws
 * when the file is no use, before anything in it is changed.
 */
export function openSqliteFile(path: string | undefined, onError: (reason: string) => void, check?: (db: Database.Database) => void): Database.Database {
  if (path) {
    let db: Database.Database | undefined
    try {
      mkdirSync(dirname(path), { recursive: true })
      db = new Database(path)
      db.pragma('busy_timeout = 2000')
      check?.(db)
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      return db
    } catch (error) {
      db?.close()
      onError(errorMessage(error))
    }
  }
  return new Database('')
}
