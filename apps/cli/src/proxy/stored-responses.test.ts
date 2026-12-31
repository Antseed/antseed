import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { sessionDigest, StoredResponses, type ResponseHolder } from './stored-responses.js'

const holder: ResponseHolder = { buyerIdentity: 'team-wallet', keyScope: 'scope-of-key-1' }

function tempFile(t: TestContext): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-stored-responses-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, path: join(dir, 'stored-responses.db') }
}

test('stored responses outlive the buyer, within the same limits, for the same holder only', (t) => {
  const { path } = tempFile(t)
  const session = sessionDigest('chat-1')
  const before = new StoredResponses(path)
  for (let n = 0; n < 10; n += 1) before.record(holder, session, 'resp_shared', { peerId: `seller-${n}`, provider: 'openai', serviceId: 'example-model' })
  before.close()

  const after = new StoredResponses(path)
  t.after(() => after.close())
  const owners = after.ownersOf(holder, 'resp_shared')
  assert.deepEqual(owners.map(({ peerId }) => peerId), Array.from({ length: 8 }, (_, n) => `seller-${n + 2}`))
  assert.deepEqual(owners[0], { peerId: 'seller-2', provider: 'openai', serviceId: null, session })
  for (const other of [{ ...holder, keyScope: 'scope-of-key-2' }, { ...holder, keyScope: null }, { ...holder, buyerIdentity: null }]) {
    assert.deepEqual(after.ownersOf(other, 'resp_shared'), [])
  }
  // The limit counts what was there before the restart; the oldest go first.
  after.record(holder, null, 'resp_first', { peerId: 'seller', provider: 'openai', serviceId: null })
  after.record(holder, null, 'resp_shared', { peerId: 'seller', provider: 'openai', serviceId: null })
  for (let n = 0; n < 9_999; n += 1) after.record(holder, null, `resp_${n}`, { peerId: 'seller', provider: 'openai', serviceId: null })
  assert.deepEqual(['resp_first', 'resp_shared', 'resp_0', 'resp_9998'].map((id) => after.ownersOf(holder, id).length > 0), [false, true, true, true])
})

test('the file names no response, key, wallet or session', (t) => {
  const { dir, path } = tempFile(t)
  const responses = new StoredResponses(path)
  t.after(() => responses.close())
  responses.record(holder, sessionDigest('jane@example.com'), 'resp_secret', { peerId: 'seller', provider: 'openai', serviceId: 'example-model' })
  const written = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'latin1')).join('')
  assert.equal(written.includes('seller'), true)
  for (const secret of ['resp_secret', 'jane@', 'team-wallet', 'scope-of-key-1']) assert.equal(written.includes(secret), false, secret)
})

test('a file that can\'t be used costs what it held, not the replies', (t) => {
  const { path } = tempFile(t)
  writeFileSync(path, 'this is no database, and is long enough to be read as a broken one'.repeat(20))
  const logs: string[] = []
  const responses = new StoredResponses(path, (message) => logs.push(message))
  assert.match(logs[0] ?? '', /will not survive a restart/)
  const route = { peerId: 'seller', provider: 'openai', serviceId: null }
  responses.record(holder, null, 'resp_1', route)
  assert.equal(responses.ownersOf(holder, 'resp_1').length, 1)
  // A reply that ends after the buyer stopped.
  responses.close()
  responses.record(holder, null, 'resp_2', route)
  assert.deepEqual(responses.ownersOf(holder, 'resp_1'), [])
})

test('a file with another table by that name is left as it is, and the buyer remembers without it', (t) => {
  const route = { peerId: 'seller', provider: 'openai', serviceId: null }
  for (const columns of ['id TEXT', 'response_key TEXT, owners TEXT']) {
    const { path } = tempFile(t)
    const file = new Database(path)
    file.exec(`CREATE TABLE stored_responses (${columns}); INSERT INTO stored_responses DEFAULT VALUES`)
    file.close()

    const logs: string[] = []
    const responses = new StoredResponses(path, (message) => logs.push(message))
    responses.record(holder, null, 'resp_1', route)
    assert.equal(responses.ownersOf(holder, 'resp_1').length, 1, columns)
    responses.close()
    assert.equal(logs.length, 1, columns)
    assert.match(logs[0]!, /cannot use .*stored-responses\.db \(.*other columns.*will not survive a restart/, columns)

    const after = new Database(path, { readonly: true })
    t.after(() => after.close())
    assert.deepEqual(after.prepare('SELECT COUNT(*) AS rows, (SELECT sql FROM sqlite_master WHERE name = \'stored_responses\') AS sql FROM stored_responses').get(),
      { rows: 1, sql: `CREATE TABLE stored_responses (${columns})` })
  }
})

const route = { peerId: 'seller', provider: 'openai', serviceId: null }
const COLUMNS = 'seq INTEGER PRIMARY KEY AUTOINCREMENT, response_key TEXT NOT NULL UNIQUE, owners TEXT NOT NULL'

/** A closed file with one response in it, `damage`d. */
function damagedFile(t: TestContext, damage: (path: string) => void): string {
  const { path } = tempFile(t)
  const before = new StoredResponses(path)
  before.record(holder, null, 'resp_old', route)
  before.close()
  damage(path)
  return path
}

function inFile(path: string, use: (db: Database.Database) => void): void {
  const db = new Database(path)
  use(db)
  db.close()
}

/** Overwrites the first byte of the page the table, or its index, starts at. */
const breakPage = (type: 'table' | 'index') => (path: string): void => {
  let at = 0
  inFile(path, (db) => {
    const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE tbl_name = 'stored_responses' AND type = ?").get(type) as { rootpage: number }
    at = (rootpage - 1) * (db.pragma('page_size', { simple: true }) as number)
  })
  const bytes = readFileSync(path)
  bytes[at] = 0xff
  writeFileSync(path, bytes)
}

test('a file that opens but can\'t be written or read costs what it held, not the next response', (t) => {
  const recreate = (columns: string) => (path: string): void => inFile(path, (db) => db.exec(`DROP TABLE stored_responses; CREATE TABLE stored_responses (${columns})`))
  const cases: Record<string, (path: string) => void> = {
    'read-only': (path) => chmodSync(path, 0o444),
    'a broken table': breakPage('table'),
    'a broken index': breakPage('index'),
    'a column more': recreate(`${COLUMNS}, extra TEXT NOT NULL`),
    'no unique key': recreate(COLUMNS.replace(' UNIQUE', '')),
    'an entry that is no list': (path) => inFile(path, (db) => db.exec("UPDATE stored_responses SET owners = '{'")),
  }
  for (const [name, damage] of Object.entries(cases)) {
    // Written first, and read first.
    for (const readFirst of [false, true]) {
      const path = damagedFile(t, damage)
      const logs: string[] = []
      const responses = new StoredResponses(path, (message) => logs.push(message))
      if (readFirst) responses.ownersOf(holder, 'resp_old')
      for (const id of ['resp_old', 'resp_new', 'resp_newer']) responses.record(holder, null, id, route)
      assert.deepEqual(['resp_old', 'resp_new', 'resp_newer'].map((id) => responses.ownersOf(holder, id).length), [1, 1, 1], name)
      responses.close()
      assert.equal(logs.length, 1, `${name}: ${logs.join('; ')}`)
      assert.match(logs[0]!, /cannot use .*will not survive a restart/, name)
    }
  }
})

test('an entry that is no list of sellers names none, and costs what the file held', (t) => {
  const owner = { ...route, session: null }
  for (const owners of [{}, null, 1, 'seller', [null], ['seller'], [[]], [{}], [owner, {}], [{ ...owner, peerId: 1 }], [{ ...owner, provider: null }], [{ ...owner, serviceId: 1 }], [{ ...owner, session: {} }], [route]]) {
    const name = JSON.stringify(owners)
    const path = damagedFile(t, (file) => inFile(file, (db) => db.prepare('UPDATE stored_responses SET owners = ?').run(name)))
    const logs: string[] = []
    const responses = new StoredResponses(path, (message) => logs.push(message))
    assert.deepEqual(responses.ownersOf(holder, 'resp_old'), [], name)
    responses.record(holder, null, 'resp_old', route)
    assert.deepEqual(responses.ownersOf(holder, 'resp_old'), [owner], name)
    responses.close()
    assert.equal(logs.length, 1, name)
    assert.match(logs[0]!, /cannot use .*no list of sellers.*will not survive a restart/, name)
  }
})

test('a file that stops working while the buyer runs is left once, and one that is only busy is kept', (t) => {
  const { path } = tempFile(t)
  const logs: string[] = []
  const responses = new StoredResponses(path, (message) => logs.push(message))
  t.after(() => responses.close())
  responses.record(holder, null, 'resp_1', route)

  const other = new Database(path)
  other.exec('BEGIN IMMEDIATE')
  responses.record(holder, null, 'resp_busy', route)
  other.exec('ROLLBACK')
  assert.deepEqual([logs.length, /busy|locked/.test(logs[0] ?? '')], [1, true])
  responses.record(holder, null, 'resp_2', route)
  assert.deepEqual(['resp_1', 'resp_busy', 'resp_2'].map((id) => responses.ownersOf(holder, id).length), [1, 0, 1])
  assert.equal((other.prepare('SELECT COUNT(*) AS rows FROM stored_responses').get() as { rows: number }).rows, 2)

  other.exec('DROP TABLE stored_responses; CREATE TABLE stored_responses (id TEXT)')
  other.close()
  for (const id of ['resp_3', 'resp_4']) responses.record(holder, null, id, route)
  assert.deepEqual(['resp_1', 'resp_3', 'resp_4'].map((id) => responses.ownersOf(holder, id).length), [0, 1, 1])
  assert.equal(logs.length, 2)
  assert.match(logs[1]!, /cannot use .*will not survive a restart/)
})

test('a file that is not used keeps its journal mode, and is closed', (t) => {
  /** Bytes 18 and 19 of the header: 1 for a rollback journal, 2 for WAL. */
  const journal = (path: string): number[] => [...readFileSync(path).subarray(18, 20)]
  const rollback = (path: string): void => inFile(path, (db) => { db.pragma('journal_mode = DELETE') })
  const cases: Record<string, (path: string) => void> = {
    'another table': (path) => { rollback(path); inFile(path, (db) => db.exec('DROP TABLE stored_responses; CREATE TABLE stored_responses (id TEXT)')) },
    'a table without its key': (path) => { rollback(path); inFile(path, (db) => db.exec('DROP TABLE stored_responses; CREATE TABLE stored_responses (response_key TEXT, owners TEXT)')) },
    'read-only': (path) => { rollback(path); chmodSync(path, 0o444) },
    'a damaged header': (path) => { rollback(path); const bytes = readFileSync(path); bytes[0] = 0xff; writeFileSync(path, bytes) },
  }
  const opened = new Set<Database.Database>()
  const pragma = Database.prototype.pragma
  t.mock.method(Database.prototype, 'pragma', function (this: Database.Database, ...args: Parameters<typeof pragma>) {
    opened.add(this)
    return pragma.apply(this, args)
  })
  for (const [name, damage] of Object.entries(cases)) {
    const path = damagedFile(t, damage)
    opened.clear()
    const logs: string[] = []
    const responses = new StoredResponses(path, (message) => logs.push(message))
    responses.record(holder, null, 'resp_new', route)
    assert.deepEqual([responses.ownersOf(holder, 'resp_new').length, logs.length], [1, 1], name)
    responses.close()
    assert.deepEqual([...opened].map((db) => db.open), [false], name)
    assert.deepEqual(journal(path), [1, 1], name)
  }
})

test('a response can be forgotten for the provider that took it back only', (t) => {
  const { path } = tempFile(t)
  const responses = new StoredResponses(path)
  t.after(() => responses.close())
  const other = { ...route, provider: 'other' }
  for (const by of [route, other]) responses.record(holder, null, 'resp_1', by)
  responses.forget({ ...holder, keyScope: null }, 'resp_1', route)
  assert.equal(responses.ownersOf(holder, 'resp_1').length, 2)
  responses.forget(holder, 'resp_1', route)
  assert.deepEqual(responses.ownersOf(holder, 'resp_1').map(({ provider }) => provider), ['other'])
  responses.forget(holder, 'resp_1', other)
  assert.deepEqual(responses.ownersOf(holder, 'resp_1'), [])
  inFile(path, (db) => assert.equal((db.prepare('SELECT COUNT(*) AS rows FROM stored_responses').get() as { rows: number }).rows, 0))
})
