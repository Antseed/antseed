/** Test helpers shared by the usage and statement rollup tests: replayable workloads and older databases. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { MIGRATIONS } from './store-migrations.js'
import type { GatewayStore } from './store.js'

export function tempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A small seeded generator (mulberry32), so a failing workload replays the same. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

export function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!
}

/**
 * Takes migration `sql` and every later one out of `store`'s database (what they created, and the version), as a
 * gateway from before it left one; the next open migrates it again, and its rows stay. What they created is found
 * by running the migrations on a scratch database. Undoes added tables, indexes, triggers and columns added to
 * existing tables; row updates are not undone.
 */
export function removeAdditiveMigrations(store: GatewayStore, sql: string): void {
  const migration = MIGRATIONS.indexOf(sql)
  if (migration === -1) throw new Error('not a migration of the gateway store')
  const scratch = new Database(':memory:')
  const created = () => scratch.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as Array<{ type: string; name: string }>
  const columnsOf = (tables: readonly string[]) => new Map(tables.map((table) => [
    table,
    new Set((scratch.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((column) => column.name)),
  ]))
  for (const earlier of MIGRATIONS.slice(0, migration)) scratch.exec(earlier)
  const before = created()
  const older = new Set(before.map((object) => object.name))
  const olderTables = before.filter((object) => object.type === 'table').map((object) => object.name)
  const olderColumns = columnsOf(olderTables)
  for (const later of MIGRATIONS.slice(migration)) scratch.exec(later)
  const added = created().filter((object) => !older.has(object.name))
  const afterColumns = columnsOf(olderTables)
  scratch.close()
  for (const type of ['trigger', 'index', 'table']) {
    for (const object of added.filter((candidate) => candidate.type === type)) store.database.exec(`DROP ${type} IF EXISTS "${object.name}"`)
  }
  for (const table of olderTables) {
    const existing = olderColumns.get(table)!
    for (const column of afterColumns.get(table) ?? []) {
      if (!existing.has(column)) store.database.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`)
    }
  }
  store.database.pragma(`user_version = ${migration}`)
}
