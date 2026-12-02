import Database from 'better-sqlite3'
import { MIGRATIONS } from './store-migrations.js'
import type { GatewayStore } from './store.js'

/**
 * Takes migration `sql` and every later one out of `store`'s database (what they created, and the version), as a
 * gateway from before it left one; the next open migrates it again, and its rows stay. What they created is found
 * by running the migrations on a scratch database.
 */
export function restoreBeforeMigration(store: GatewayStore, sql: string): void {
  const migration = MIGRATIONS.indexOf(sql)
  if (migration === -1) throw new Error('not a migration of the gateway store')
  const scratch = new Database(':memory:')
  const created = () => scratch.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as Array<{ type: string; name: string }>
  for (const earlier of MIGRATIONS.slice(0, migration)) scratch.exec(earlier)
  const older = new Set(created().map((object) => object.name))
  for (const later of MIGRATIONS.slice(migration)) scratch.exec(later)
  const added = created().filter((object) => !older.has(object.name))
  scratch.close()
  for (const type of ['trigger', 'index', 'table']) {
    for (const object of added.filter((candidate) => candidate.type === type)) store.database.exec(`DROP ${type} IF EXISTS "${object.name}"`)
  }
  store.database.pragma(`user_version = ${migration}`)
}
