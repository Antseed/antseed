import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { statementRollupMigrationSql } from './statement-rollup-sql.js'
import { MIGRATIONS } from './store-migrations.js'
import { GatewayStore, type StatementLineRow } from './store.js'

const NO_LIMITS = { daily: null, weekly: null, monthly: null, total: null }
const HOUR = 3_600_000
/** Four hours before a month ends: requests and their spend fall on both sides of it. */
const BASE = Date.UTC(2026, 0, 31, 20)
const MONTHS = [Date.UTC(2025, 11, 1), Date.UTC(2026, 0, 1), Date.UTC(2026, 1, 1), Date.UTC(2026, 2, 1)]
const PEER_A = 'a'.repeat(40)
const PEER_B = 'b'.repeat(40)
const ROUTER = 'c'.repeat(40)
const IDENTITIES = ['default', 'team-a', 'shared']

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-statement-rollup-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A small seeded generator (mulberry32), so a failing workload replays the same. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!
}

interface Workload {
  random: () => number
  keys: string[]
  workspaces: string[]
  /** Requests whose outcome (the served model) is not recorded yet. */
  open: string[]
  started: Array<{ tag: string; keyId: string; startedAt: number }>
  next: number
}

function setUp(store: GatewayStore, seed: number): Workload {
  const team = store.createWorkspace({ name: 'Team', buyerIdentity: 'team-a' })
  const other = store.createWorkspace({ name: 'Other', buyerIdentity: 'shared' })
  const keys = [
    store.createKey({ label: 'one', limits: NO_LIMITS, expiresAt: null }).key.id,
    store.createKey({ label: 'team', workspaceId: team.id, limits: NO_LIMITS, expiresAt: null }).key.id,
    store.createKey({ label: 'other', workspaceId: other.id, limits: NO_LIMITS, expiresAt: null }).key.id,
  ]
  const workspaces = [...new Set(keys.map((keyId) => store.getKey(keyId)!.workspaceId!))]
  return { random: seeded(seed), keys, workspaces, open: [], started: [], next: 0 }
}

function spend(store: GatewayStore, w: Workload, target: { tag: string | null; keyId: string; startedAt: number }): void {
  const routingFee = w.random() < 0.1
  store.recordLedgerEntry({
    kind: 'spend',
    keyId: target.keyId,
    buyerIdentity: pick(w.random, IDENTITIES),
    amountUsdc: 1 + Math.floor(w.random() * 5_000),
    externalRef: `spend:${w.next++}`,
    requestTag: target.tag,
    sellerPeerId: routingFee ? ROUTER : pick(w.random, [PEER_A, PEER_B, null]),
    inputTokens: Math.floor(w.random() * 900),
    cachedInputTokens: Math.floor(w.random() * 300),
    outputTokens: Math.floor(w.random() * 400),
    // Spend reaches the ledger up to two hours after its request started, often in a later month.
    createdAt: target.startedAt + Math.floor(w.random() * 2 * HOUR),
    routingFee,
  })
}

/** A direct change of a ledger row, as no gateway path makes today: the rollup follows any update. */
function move(store: GatewayStore, w: Workload): void {
  const ids = store.database.prepare("SELECT id FROM ledger_entries WHERE kind = 'spend' ORDER BY id").pluck().all() as number[]
  if (ids.length === 0) return
  const id = pick(w.random, ids)
  const roll = w.random()
  if (roll < 0.3) store.database.prepare('UPDATE ledger_entries SET seller_peer_id = ? WHERE id = ?').run(pick(w.random, [PEER_A, PEER_B, null]), id)
  else if (roll < 0.5) store.database.prepare('UPDATE ledger_entries SET workspace_id = ? WHERE id = ?').run(pick(w.random, w.workspaces), id)
  else if (roll < 0.65) store.database.prepare('UPDATE ledger_entries SET created_at = created_at + ? WHERE id = ?').run(Math.floor((w.random() - 0.5) * 6 * HOUR), id)
  else if (roll < 0.8) store.database.prepare('UPDATE ledger_entries SET amount_usdc = -amount_usdc WHERE id = ?').run(id)
  else if (roll < 0.9) store.database.prepare('UPDATE ledger_entries SET request_tag = ? WHERE id = ?').run(pick(w.random, [...w.started.map((s) => s.tag), null]), id)
  else store.database.prepare('UPDATE ledger_entries SET output_tokens = output_tokens + 7, buyer_identity = ? WHERE id = ?').run(pick(w.random, IDENTITIES), id)
}

/** `count` steps of what a gateway writes: requests, spend (often several charges per request), outcomes that name the served model. */
function run(store: GatewayStore, w: Workload, count: number, startAt: number, span = 8 * HOUR): void {
  for (let step = 0; step < count; step += 1) {
    const roll = w.random()
    if (roll < 0.3 || w.started.length === 0) {
      const tag = `gw_${w.next++}`
      const keyId = pick(w.random, w.keys)
      const startedAt = startAt + Math.floor(w.random() * span)
      store.startRequest({ tag, keyId, buyerIdentity: 'default', method: 'POST', path: '/v1/responses', startedAt, model: pick(w.random, ['m1', 'm2', null]) })
      w.started.push({ tag, keyId, startedAt })
      w.open.push(tag)
    } else if (roll < 0.45 && w.open.length > 0) {
      const tag = w.open.splice(Math.floor(w.random() * w.open.length), 1)[0]!
      store.recordRequestOutcome(tag, { sellerPeerId: pick(w.random, [PEER_A, PEER_B]), servedModel: pick(w.random, [null, 'served-x', 'served-y']) })
    } else if (roll < 0.85) {
      spend(store, w, pick(w.random, w.started))
    } else if (roll < 0.9) {
      spend(store, w, { tag: null, keyId: pick(w.random, w.keys), startedAt: startAt + Math.floor(w.random() * span) })
    } else if (roll < 0.93) {
      store.recordLedgerEntry({
        kind: 'credit', keyId: pick(w.random, w.keys), buyerIdentity: 'default', amountUsdc: 10_000, externalRef: `credit:${w.next++}`,
        createdAt: startAt + Math.floor(w.random() * span),
      })
    } else {
      move(store, w)
    }
  }
}

const sorted = (lines: StatementLineRow[]) => [...lines].sort((a, b) =>
  String(a.sellerPeerId).localeCompare(String(b.sellerPeerId)) || String(a.model).localeCompare(String(b.model)) || Number(a.routingFee) - Number(b.routingFee))

/** Every statement read the rollup serves, against the same read from the ledger. */
function assertRollupMatchesLedger(store: GatewayStore, w: Workload): void {
  assert.equal(store.statementRollupReady(), true)
  let lines = 0
  for (const workspace of w.workspaces) {
    for (let month = 0; month + 1 < MONTHS.length; month += 1) {
      const fromRollup = sorted(store.statementLines(workspace, MONTHS[month]!, MONTHS[month + 1]!))
      assert.deepEqual(fromRollup, sorted(store.usageFromLog(() => store.statementLines(workspace, MONTHS[month]!, MONTHS[month + 1]!))),
        `statement lines of ${workspace} in ${new Date(MONTHS[month]!).toISOString().slice(0, 7)}`)
      lines += fromRollup.length
    }
  }
  assert.ok(lines > 0, 'the workload bought something')
  for (const identity of IDENTITIES) {
    for (const before of MONTHS) {
      assert.deepEqual(store.workspacesSpendingFrom(identity, before).sort(), store.usageFromLog(() => store.workspacesSpendingFrom(identity, before)).sort(),
        `workspaces paying from ${identity} before ${new Date(before).toISOString()}`)
    }
  }
}

test('the monthly statement rollup answers every statement read exactly as the ledger does', () => {
  for (const seed of [1, 2, 3]) {
    const { dir, cleanup } = tempDir()
    const store = new GatewayStore(dir, () => BASE + 8 * HOUR)
    try {
      const w = setUp(store, seed)
      run(store, w, 1_500, BASE)
      assertRollupMatchesLedger(store, w)
    } finally {
      store.close()
      cleanup()
    }
  }
})

test('a request charged several times counts once per statement line and month', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir, () => BASE + 8 * HOUR)
  try {
    const { key } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const workspaceId = store.getKey(key.id)!.workspaceId!
    store.startRequest({ tag: 'gw_1', keyId: key.id, buyerIdentity: 'default', method: 'POST', path: '/v1/videos', model: 'video', startedAt: BASE })
    const charge = (ref: string, createdAt: number) => store.recordLedgerEntry({
      kind: 'spend', keyId: key.id, buyerIdentity: 'default', amountUsdc: 1_000, externalRef: ref, requestTag: 'gw_1', sellerPeerId: PEER_A, createdAt,
    })
    charge('a', BASE + 60_000)
    charge('b', BASE + 120_000)
    charge('c', BASE + 5 * HOUR) // the next month
    const lines = (from: number, to: number) => store.statementLines(workspaceId, from, to).map((line) => [line.requests, line.spentUsdc])
    assert.deepEqual(lines(MONTHS[1]!, MONTHS[2]!), [[1, 2_000]])
    assert.deepEqual(lines(MONTHS[2]!, MONTHS[3]!), [[1, 1_000]])
    // Two months in one read come from the ledger, which counts the request once.
    assert.deepEqual(lines(MONTHS[1]!, MONTHS[3]!), [[1, 3_000]])
    // The model named after the spend moves every charge to the served model's line.
    store.recordRequestOutcome('gw_1', { servedModel: 'video-pro' })
    assert.deepEqual(store.statementLines(workspaceId, MONTHS[1]!, MONTHS[2]!).map((line) => [line.model, line.requests, line.spentUsdc]), [['video-pro', 1, 2_000]])
  } finally {
    store.close()
    cleanup()
  }
})

test('statements read the rollup: they keep their lines without the ledger rows they came from', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir, () => BASE + 8 * HOUR)
  try {
    const w = setUp(store, 7)
    run(store, w, 400, BASE)
    const workspace = w.workspaces[0]!
    const lines = store.statementLines(workspace, MONTHS[1]!, MONTHS[2]!)
    const paying = store.workspacesSpendingFrom('default', MONTHS[3]!)
    assert.ok(lines.length > 0 && paying.length > 0)
    // Gone from the ledger (no trigger follows a delete): a read that scanned it would now find nothing.
    store.database.exec('DELETE FROM ledger_entries')
    assert.deepEqual(store.statementLines(workspace, MONTHS[1]!, MONTHS[2]!), lines)
    assert.deepEqual(store.workspacesSpendingFrom('default', MONTHS[3]!), paying)
    // Other bounds read the ledger.
    assert.deepEqual(store.statementLines(workspace, MONTHS[1]!, BASE + HOUR), [])
    assert.deepEqual(store.statementLines(workspace, MONTHS[1]!, MONTHS[3]!), [])
  } finally {
    store.close()
    cleanup()
  }
})

/** Puts a rolled-up database back to how migration 20 finds an older one: every ledger row so far waits for the backfill. */
function forgetRollup(dir: string): void {
  const store = new GatewayStore(dir)
  store.database.exec(`
    DELETE FROM statement_monthly;
    UPDATE statement_rollup_state SET ledger_from = COALESCE((SELECT MAX(id) FROM ledger_entries), 0), ledger_cursor = 0;
  `)
  store.close()
}

test('the backfill rolls up older spend exactly while new spend, outcomes and changes keep arriving', async () => {
  for (const seed of [11, 12, 13]) {
    const { dir, cleanup } = tempDir()
    try {
      let store = new GatewayStore(dir, () => BASE + 8 * HOUR)
      const w = setUp(store, seed)
      run(store, w, 900, BASE)
      store.close()
      forgetRollup(dir)
      store = new GatewayStore(dir, () => BASE + 8 * HOUR)
      assert.equal(store.statementRollupReady(), false)
      // Between chunks: older requests get their served model, more charges arrive for them, and rows on both sides of the cursor change.
      let chunks = 0
      const done = await store.backfillStatementRollup({
        chunkSize: 13,
        shouldStop: () => {
          chunks += 1
          run(store, w, 4, BASE)
          return false
        },
      })
      assert.equal(done, true)
      assert.ok(chunks > 20, `the backfill ran in chunks (${chunks})`)
      run(store, w, 300, BASE)
      assertRollupMatchesLedger(store, w)
      store.close()
    } finally {
      cleanup()
    }
  }
})

test('a statement backfill stopped early resumes where it left off, reading the ledger until done', async () => {
  const { dir, cleanup } = tempDir()
  try {
    let store = new GatewayStore(dir, () => BASE + 8 * HOUR)
    const w = setUp(store, 21)
    run(store, w, 500, BASE)
    store.close()
    forgetRollup(dir)
    store = new GatewayStore(dir, () => BASE + 8 * HOUR)
    let calls = 0
    assert.equal(await store.backfillStatementRollup({ chunkSize: 10, shouldStop: () => ++calls >= 5 }), false)
    assert.equal(store.statementRollupReady(), false)
    const workspace = w.workspaces[0]!
    assert.deepEqual(sorted(store.statementLines(workspace, MONTHS[1]!, MONTHS[2]!)),
      sorted(store.usageFromLog(() => store.statementLines(workspace, MONTHS[1]!, MONTHS[2]!))), 'a partial rollup is never read')
    run(store, w, 50, BASE)
    store.close()
    store = new GatewayStore(dir, () => BASE + 8 * HOUR)
    assert.equal(await store.backfillStatementRollup({ chunkSize: 10 }), true)
    assertRollupMatchesLedger(store, w)
    store.close()
  } finally {
    cleanup()
  }
})

test('the migration takes a database from before it to the backfill, which rolls up its spend', async () => {
  const { dir, cleanup } = tempDir()
  try {
    let store = new GatewayStore(dir, () => BASE + 8 * HOUR)
    const w = setUp(store, 31)
    run(store, w, 600, BASE)
    // What migration 20 created, and the version: as a gateway from before it left the database.
    const migration = MIGRATIONS.indexOf(statementRollupMigrationSql())
    assert.equal(migration, MIGRATIONS.length - 1)
    const scratch = new Database(':memory:')
    for (const sql of MIGRATIONS.slice(0, migration)) scratch.exec(sql)
    const older = new Set((scratch.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").pluck().all() as string[]))
    scratch.exec(MIGRATIONS[migration]!)
    const added = scratch.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as Array<{ type: string; name: string }>
    scratch.close()
    for (const type of ['trigger', 'table']) {
      for (const object of added.filter((candidate) => candidate.type === type && !older.has(candidate.name))) store.database.exec(`DROP ${type} "${object.name}"`)
    }
    store.database.pragma(`user_version = ${migration}`)
    store.close()

    store = new GatewayStore(dir, () => BASE + 8 * HOUR)
    assert.equal(store.statementRollupReady(), false)
    run(store, w, 100, BASE)
    assert.equal(await store.backfillStatementRollup({ chunkSize: 50 }), true)
    assertRollupMatchesLedger(store, w)
    store.close()
  } finally {
    cleanup()
  }
})
