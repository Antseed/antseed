import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashApiKey } from './keys.js'
import { MIGRATIONS } from './store-migrations.js'
import { ALERT_DELIVERIES_KEPT, GatewayStore, MAX_USER_GROUPS, OTHER_USERS_GROUP } from './store.js'

const NO_LIMITS = { daily: null, weekly: null, monthly: null, total: null }

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-gateway-data-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A database as the gateway left it before the console (schema v2), with one request and its spend. */
function createV2Database(dir: string): void {
  mkdirSync(join(dir, 'gateway'), { recursive: true })
  const db = new Database(join(dir, 'gateway', 'gateway.db'))
  db.exec(MIGRATIONS[0]!)
  db.exec(MIGRATIONS[1]!)
  db.pragma('user_version = 2')
  db.prepare(`INSERT INTO api_keys (id, label, key_hash, key_hint, buyer_identity, source, created_at)
    VALUES ('key_team', 'Team', ?, 'antseed_…', 'team-a', 'created', 1)`).run(hashApiKey('antseed_team_secret_value'))
  db.prepare("INSERT INTO gateway_requests (tag, key_id, buyer_identity, method, path, model, started_at) VALUES ('gw_1', 'key_team', 'team-a', 'POST', '/v1/responses', 'm1', 5)").run()
  db.prepare(`INSERT INTO ledger_entries (kind, key_id, buyer_identity, amount_usdc, external_ref, request_tag, created_at)
    VALUES ('spend', 'key_team', 'team-a', -250000, 'spend:x:1', 'gw_1', 6)`).run()
  db.close()
}

function start(store: GatewayStore, tag: string, keyId: string, startedAt: number, extra: { model?: string; endUser?: string | null } = {}): void {
  store.startRequest({ tag, keyId, buyerIdentity: 'default', method: 'POST', path: '/v1/responses', model: extra.model ?? 'm1', startedAt, endUser: extra.endUser ?? null })
}

test('eighteen processes opening a v2 database at once migrate it exactly once', async () => {
  const { dir, cleanup } = tempDir()
  try {
    createV2Database(dir)
    const script = `
      const { GatewayStore } = await import(process.env.STORE_URL)
      const { AuthDb } = await import(process.env.AUTH_URL)
      while (Date.now() < Number(process.env.START_AT)) {}
      const store = new GatewayStore(process.env.DATA_DIR)
      new AuthDb(store.database, () => Date.now())
      store.close()
    `
    const env = {
      ...process.env,
      STORE_URL: new URL('./store.js', import.meta.url).href,
      AUTH_URL: new URL('./auth/db.js', import.meta.url).href,
      DATA_DIR: dir,
      // Every child starts migrating at the same instant, after all have loaded.
      START_AT: String(Date.now() + 3_000),
    }
    const runs = Array.from({ length: 18 }, () => new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
      child.on('close', (code) => resolve({ code, stderr }))
    }))
    for (const result of await Promise.all(runs)) assert.equal(result.code, 0, result.stderr)

    const store = new GatewayStore(dir)
    try {
      assert.equal(store.database.pragma('user_version', { simple: true }), MIGRATIONS.length)
      assert.equal(MIGRATIONS.length, 24, 'the console schema, chat history, free-seller requests, deposits, pinned-model splitting, response speed, video jobs, video commitments, routed requests, favorite models, route selections, transfer deposits, purchase statements, billing notes, video prices, the hourly usage rollup, alerts, the monthly statement rollup, member join times, joins of enabled members, x402 top-ups handed to relayers and non-verifier destination status are twenty-two migrations on top of the two that shipped')
      assert.equal(store.spendByPeriod({ keyId: 'key_team' }).total, 250_000, 'rollups were backfilled once')
      assert.deepEqual(store.listWorkspaces().map((ws) => ws.buyerIdentity), ['default', 'team-a'])
      assert.equal((store.database.prepare('SELECT COUNT(*) AS n FROM auth_schema_version').get() as { n: number }).n, 1)
    } finally {
      store.close()
    }
  } finally {
    cleanup()
  }
})

test('migration v3 attributes existing ledger rows to the workspace of their request', () => {
  const { dir, cleanup } = tempDir()
  try {
    createV2Database(dir)
    const store = new GatewayStore(dir)
    try {
      const row = store.database.prepare("SELECT workspace_id, member_id, model FROM ledger_entries WHERE external_ref = 'spend:x:1'").get()
      assert.deepEqual(row, { workspace_id: 'ws_team-a', member_id: null, model: 'm1' })
      assert.equal(store.spendByPeriod({ workspaceId: 'ws_team-a' }).total, 250_000)
    } finally {
      store.close()
    }
  } finally {
    cleanup()
  }
})

test('the gateway directory and database files are owner-only', { skip: process.platform === 'win32' }, () => {
  const { dir, cleanup } = tempDir()
  try {
    const store = new GatewayStore(dir)
    try {
      store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
      assert.equal(statSync(join(dir, 'gateway')).mode & 0o777, 0o700)
      assert.equal(statSync(join(dir, 'gateway', 'gateway.db')).mode & 0o777, 0o600)
      assert.equal(statSync(join(dir, 'gateway', 'gateway.db-wal')).mode & 0o777, 0o600)
    } finally {
      store.close()
    }
  } finally {
    cleanup()
  }
})

test('spend stays with the workspace and member it was spent under when the key moves', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const owner = store.createOwner({ label: 'O', email: null })
    const a = store.createWorkspace({ name: 'A', buyerIdentity: 'ws-a' })
    const b = store.createWorkspace({ name: 'B', buyerIdentity: 'ws-b' })
    const { key } = store.createKey({ label: 'k', workspaceId: a.id, ownerMemberId: owner.id, limits: NO_LIMITS, expiresAt: null })
    const now = Date.now()
    start(store, 'gw_1', key.id, now, { model: 'm1', endUser: 'u1' })
    store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'ws-a', amountUsdc: 100, externalRef: 'r1', requestTag: 'gw_1', createdAt: now })
    // The key changes hands and workspaces afterwards.
    store.updateKey(key.id, { ownerMemberId: null })
    store.database.prepare('UPDATE api_keys SET workspace_id = ? WHERE id = ?').run(b.id, key.id)
    store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'ws-b', amountUsdc: 40, externalRef: 'r2', createdAt: now })

    assert.equal(store.spendByPeriod({ workspaceId: a.id }).total, 100)
    assert.equal(store.spendByPeriod({ workspaceId: b.id }).total, 40)
    assert.equal(store.spendByPeriod({ memberId: owner.id }).daily, 100)
    assert.equal(store.spendByPeriod({ keyId: key.id }).total, 140)
    const byWorkspace = store.usageReport({}, 'workspace').groups.map((g) => [g.group, g.spentUsdc, g.requests])
    assert.deepEqual(byWorkspace, [[a.id, 100, 1], [b.id, 40, 0]])
    const byUser = store.usageReport({}, 'user').groups.map((g) => [g.group, g.spentUsdc])
    assert.deepEqual(byUser, [['u1', 100], [null, 40]])
    // Only the asked periods are summed.
    assert.deepEqual(store.spendByPeriod({ keyId: key.id }, now, ['monthly']), { daily: 0, weekly: 0, monthly: 140, total: 0 })
  } finally {
    store.close()
    cleanup()
  }
})

test('the request log pages by (startedAt, tag), searches, and reads bodies only for one request', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const { key } = store.createKey({ label: 'Research bot', limits: NO_LIMITS, expiresAt: null })
    const { key: other } = store.createKey({ label: 'Other', limits: NO_LIMITS, expiresAt: null })
    // Seven requests in the same millisecond, then one later.
    for (let index = 0; index < 7; index += 1) start(store, `gw_${index}`, key.id, 1_000, { model: index === 3 ? 'open-model-x' : 'm1', endUser: index === 4 ? 'alice@example.test' : null })
    start(store, 'gw_later', other.id, 2_000)
    store.recordRequestOutcome('gw_later', { sellerPeerId: 'feedface' })
    store.recordRequestContent('gw_0', { requestBody: '{"in":1}', responseBody: '{"out":1}' })

    const seen: string[] = []
    let before: { startedAt: number; tag: string } | null = null
    for (let page = 0; page < 10; page += 1) {
      const rows = store.listRequests({ before, limit: 3 })
      if (rows.length === 0) break
      seen.push(...rows.map((row) => row.tag))
      before = { startedAt: rows.at(-1)!.startedAt, tag: rows.at(-1)!.tag }
    }
    assert.deepEqual(seen, ['gw_later', 'gw_6', 'gw_5', 'gw_4', 'gw_3', 'gw_2', 'gw_1', 'gw_0'])
    assert.equal('requestBody' in store.listRequests({})[0]!, false, 'listings never read bodies')

    const tags = (q: string) => store.listRequests({ q }).map((row) => row.tag)
    assert.deepEqual(tags('MODEL-X'), ['gw_3'])
    assert.deepEqual(tags('alice@'), ['gw_4'])
    assert.deepEqual(tags('feedf'), ['gw_later'])
    assert.equal(tags('research').length, 7, 'key label')
    assert.deepEqual(tags('gw_6'), ['gw_6'])
    assert.deepEqual(tags('%'), [], 'LIKE wildcards are literal')
    assert.deepEqual(store.listRequests({ from: 1_500 }).map((row) => row.tag), ['gw_later'])
    assert.equal(store.listRequests({ to: 1_500 }).length, 7)

    const detail = store.getRequest('gw_0')!
    assert.equal(detail.requestBody, '{"in":1}')
    assert.equal(detail.responseBody, '{"out":1}')
    assert.equal(store.getRequest('gw_0', [other.id]), null, 'outside the caller\'s keys')

    store.finishRequest('gw_1', { status: 429, buyerRequestId: null, error: { code: 'rate_limited', message: 'x'.repeat(900) } })
    const failed = store.getRequest('gw_1')!
    assert.equal(failed.errorCode, 'rate_limited')
    assert.equal(failed.errorMessage!.length, 500)
  } finally {
    store.close()
    cleanup()
  }
})

test('requests still in flight are not failures; pruning in chunks keeps request counts', async () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const { key } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const base = Date.UTC(2026, 0, 5, 10)
    const statuses = [200, 200, 500, 502, null, 200]
    statuses.forEach((status, index) => {
      start(store, `gw_${index}`, key.id, base + index * 1_000, { model: index < 3 ? 'm1' : 'm2' })
      if (status !== null) store.finishRequest(`gw_${index}`, { status, buyerRequestId: null })
    })
    const totals = () => store.usageReport({ from: base - 3_600_000, to: base + 3_600_000 }, null).totals
    assert.deepEqual([totals().requests, totals().failedRequests], [6, 2])
    assert.deepEqual(store.listRequests({ status: 'error' }).map((row) => row.tag).sort(), ['gw_2', 'gw_3'])

    assert.equal(await store.pruneRequests(base + 10_000, 4), 6)
    assert.equal(store.listRequests({}).length, 0)
    assert.deepEqual([totals().requests, totals().failedRequests], [6, 2])
    assert.deepEqual(store.usageReport({}, 'model').groups.map((g) => [g.group, g.requests, g.failedRequests]).sort(), [['m1', 3, 1], ['m2', 3, 1]])
    assert.deepEqual(store.usageReport({}, 'day').groups.map((g) => [g.group, g.requests]), [['2026-01-05', 6]])
    assert.equal(store.usageStats(key.id).requests, 6)
    assert.equal(store.usageStats(key.id).failedRequests, 2)

    // The grouped summary for key listings agrees with usageStats, rollups and all.
    const { key: idle } = store.createKey({ label: 'idle', limits: NO_LIMITS, expiresAt: null })
    start(store, 'gw_late', key.id, base + 20_000)
    store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'default', amountUsdc: 300, externalRef: 'old', createdAt: base })
    store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'default', amountUsdc: 200, externalRef: 'new', createdAt: base + 20_000 })
    const summaries = store.keyUsageSummaries([key.id, idle.id], base + 10_000)
    assert.deepEqual(summaries.get(key.id), {
      requests: store.usageStats(key.id).requests,
      spentUsdc: store.usageStats(key.id).spentUsdc,
      spentSinceUsdc: store.usageStats(key.id, base + 10_000).spentUsdc,
    })
    assert.deepEqual(summaries.get(key.id), { requests: 7, spentUsdc: 500, spentSinceUsdc: 200 })
    assert.deepEqual(summaries.get(idle.id), { requests: 0, spentUsdc: 0, spentSinceUsdc: 0 })
    assert.equal(store.usageReport({ keyIds: [] }, null).totals.requests, 0, 'rollups honour the visibility scope')
  } finally {
    store.close()
    cleanup()
  }
})

test('a key\'s request count leaves out reads that call no model, before and after pruning', async () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const { key } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const base = Date.UTC(2026, 0, 5, 10)
    // An app polling the model list, then one prompt.
    for (let index = 0; index < 5; index += 1) {
      store.startRequest({ tag: `gw_list_${index}`, keyId: key.id, buyerIdentity: 'default', method: 'GET', path: '/v1/models', model: null, startedAt: base + index, endUser: null })
      store.finishRequest(`gw_list_${index}`, { status: 200, buyerRequestId: null })
    }
    assert.equal(store.usageStats(key.id).requests, 0, 'model listings alone are no usage')
    assert.equal(store.keyUsageSummaries([key.id], 0).get(key.id)?.requests, 0)
    start(store, 'gw_prompt', key.id, base + 100)
    store.finishRequest('gw_prompt', { status: 200, buyerRequestId: null })
    assert.equal(store.usageStats(key.id).requests, 1)
    assert.equal(store.listRequests({}).length, 6, 'the request log keeps every call')
    assert.equal(await store.pruneRequests(base + 10_000, 4), 6)
    assert.equal(store.usageStats(key.id).requests, 1, 'rolled-up listings stay out too')
    assert.equal(store.keyUsageSummaries([key.id], 0).get(key.id)?.requests, 1)
  } finally {
    store.close()
    cleanup()
  }
})

test('a report by end user keeps the largest users and folds the rest into one row', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const { key } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    const users = MAX_USER_GROUPS + 5
    for (let index = 0; index < users; index += 1) {
      start(store, `gw_${index}`, key.id, Date.now(), { endUser: `user-${index}` })
      store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'default', amountUsdc: 1_000 + index, externalRef: `r${index}`, requestTag: `gw_${index}`, createdAt: Date.now() })
    }
    const report = store.usageReport({}, 'user', 'model')
    assert.equal(report.groups.length, MAX_USER_GROUPS + 1)
    assert.equal(report.groups[0]!.group, `user-${users - 1}`, 'largest spender first')
    const other = report.groups.at(-1)!
    assert.deepEqual([other.group, other.others, other.requests, other.spentUsdc], [OTHER_USERS_GROUP, 5, 5, 1_000 * 5 + 0 + 1 + 2 + 3 + 4])
    assert.equal(report.groups.reduce((sum, group) => sum + group.requests, 0), users, 'nothing is dropped')
    assert.equal(report.totals.requests, users)
    assert.equal(store.usageReport({}, 'model', 'user').groups[0]!.splits!.length, MAX_USER_GROUPS + 1, 'splits by user are capped too')
  } finally {
    store.close()
    cleanup()
  }
})

test('a gateway already on schema 21 counts members enabled before it as joined', () => {
  const { dir, cleanup } = tempDir()
  try {
    mkdirSync(join(dir, 'gateway'), { recursive: true })
    const db = new Database(join(dir, 'gateway', 'gateway.db'))
    for (const sql of MIGRATIONS.slice(0, 21)) db.exec(sql)
    db.pragma('user_version = 21')
    const member = db.prepare("INSERT INTO members (id, label, email, org_role, status, created_at) VALUES (?, ?, NULL, 'member', 'disabled', ?)")
    // Enabled before joining, signed in through Cloudflare Access (no record of its own), disabled again.
    member.run('mem_access', 'Access', 6)
    db.prepare("INSERT INTO invites (id, token_hash, member_id, label, org_role, expires_at, used_at, created_at) VALUES ('inv_access', 'h4', 'mem_access', 'x', 'member', 50, NULL, 5)").run()
    db.prepare("INSERT INTO audit_log (id, at, actor_kind, action, target_kind, target_id) VALUES ('aud_1', 20, 'cli', 'member.enable', 'member', 'mem_access')").run()
    member.run('mem_pending', 'Pending', 7)
    db.close()
    const store = new GatewayStore(dir)
    try {
      assert.equal(store.getMember('mem_access')!.joinedAt, 20)
      assert.equal(store.memberNeverJoined('mem_access'), false)
      assert.equal(store.getMember('mem_pending')!.joinedAt, null)
    } finally {
      store.close()
    }
  } finally {
    cleanup()
  }
})

test('upgrading records when existing members joined: used invites, audited sign-ins, enabled members and the first owner did, invitees did not', () => {
  const { dir, cleanup } = tempDir()
  try {
    mkdirSync(join(dir, 'gateway'), { recursive: true })
    const db = new Database(join(dir, 'gateway', 'gateway.db'))
    for (const sql of MIGRATIONS.slice(0, 20)) db.exec(sql)
    db.pragma('user_version = 20')
    const member = db.prepare("INSERT INTO members (id, label, email, org_role, status, created_at) VALUES (?, ?, NULL, ?, ?, ?)")
    const invite = db.prepare("INSERT INTO invites (id, token_hash, member_id, label, org_role, expires_at, used_at, created_at) VALUES (?, ?, ?, 'x', 'member', 50, ?, 5)")
    member.run('mem_owner', 'Owner', 'owner', 'disabled', 1)
    member.run('mem_joined', 'Joined', 'member', 'disabled', 2)
    invite.run('inv_used', 'h1', 'mem_joined', 40)
    member.run('mem_pending', 'Pending', 'member', 'invited', 3)
    invite.run('inv_open', 'h2', 'mem_pending', null)
    // Disabled before joining, its invite since revoked: only the audit log says an invite made it.
    member.run('mem_revoked', 'Revoked', 'member', 'disabled', 4)
    db.prepare("INSERT INTO audit_log (id, at, actor_kind, action, target_kind, target_id) VALUES ('aud_1', 4, 'cli', 'invite.create', 'member', 'mem_revoked')").run()
    // Enabled before joining, signed in with a recovery link, then lost every sign-in method and was disabled:
    // the invite is still unused, but the audit log shows they signed in.
    member.run('mem_recovered', 'Recovered', 'member', 'disabled', 5)
    invite.run('inv_unused', 'h3', 'mem_recovered', null)
    db.prepare("INSERT INTO audit_log (id, at, actor_kind, action, target_kind, target_id) VALUES ('aud_2', 5, 'cli', 'invite.create', 'member', 'mem_recovered')").run()
    db.prepare("INSERT INTO audit_log (id, at, actor_kind, actor_id, action, target_kind, target_id) VALUES ('aud_3', 30, 'member', 'mem_recovered', 'auth.credential_add', 'member', 'mem_recovered')").run()
    db.prepare("INSERT INTO audit_log (id, at, actor_kind, actor_id, action, target_kind, target_id) VALUES ('aud_4', 31, 'member', 'mem_recovered', 'auth.sign_in', NULL, NULL)").run()
    // Enabled by an admin before joining, then signed in through Cloudflare Access by email (no credential, no
    // sign-in record) and disabled again: the enable is what shows they could have joined.
    member.run('mem_access', 'Access', 'member', 'disabled', 6)
    invite.run('inv_access', 'h4', 'mem_access', null)
    db.prepare("INSERT INTO audit_log (id, at, actor_kind, action, target_kind, target_id) VALUES ('aud_5', 6, 'cli', 'invite.create', 'member', 'mem_access')").run()
    db.prepare("INSERT INTO audit_log (id, at, actor_kind, action, target_kind, target_id) VALUES ('aud_6', 20, 'cli', 'member.enable', 'member', 'mem_access')").run()
    db.close()
    const store = new GatewayStore(dir)
    try {
      assert.equal(store.getMember('mem_owner')!.joinedAt, 1)
      assert.equal(store.getMember('mem_joined')!.joinedAt, 40)
      assert.equal(store.getMember('mem_pending')!.joinedAt, null)
      assert.equal(store.getMember('mem_revoked')!.joinedAt, null)
      assert.equal(store.getMember('mem_recovered')!.joinedAt, 30, 'their first sign-in method, from the audit log')
      assert.equal(store.memberNeverJoined('mem_owner'), false)
      assert.equal(store.memberNeverJoined('mem_revoked'), true)
      assert.equal(store.memberNeverJoined('mem_recovered'), false)
      assert.equal(store.getMember('mem_access')!.joinedAt, 20, 'enabled before the upgrade')
      assert.equal(store.memberNeverJoined('mem_access'), false)
    } finally {
      store.close()
    }
  } finally {
    cleanup()
  }
})

test('a v1 database (before top-ups) upgrades straight to the current schema', () => {
  const { dir, cleanup } = tempDir()
  try {
    mkdirSync(join(dir, 'gateway'), { recursive: true })
    const db = new Database(join(dir, 'gateway', 'gateway.db'))
    db.exec(MIGRATIONS[0]!)
    db.pragma('user_version = 1')
    db.prepare(`INSERT INTO api_keys (id, label, key_hash, key_hint, buyer_identity, source, created_at)
      VALUES ('key_old', 'Old', ?, 'antseed_…', 'default', 'created', 1)`).run(hashApiKey('antseed_old_secret_value'))
    db.close()
    const store = new GatewayStore(dir)
    try {
      assert.equal(store.database.pragma('user_version', { simple: true }), MIGRATIONS.length)
      const key = store.getKey('key_old')!
      assert.equal(key.topupEnabled, false)
      assert.equal(key.workspaceId, 'ws_default')
      assert.deepEqual(key.ownerLimits, NO_LIMITS)
      assert.equal(key.ownerRoutingPolicy, null)
    } finally {
      store.close()
    }
  } finally {
    cleanup()
  }
})

test('spend rollups follow every ledger insert, per key, member and workspace, by UTC day', () => {
  const { dir, cleanup } = tempDir()
  const now = Date.UTC(2026, 9, 7, 12)
  const store = new GatewayStore(dir, () => now)
  try {
    const owner = store.createOwner({ label: 'O', email: null })
    const { key } = store.createKey({ label: 'k', ownerMemberId: owner.id, limits: { daily: null, monthly: null, total: null }, expiresAt: null })
    const spend = (ref: string, amount: number, at: number) => store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'default', amountUsdc: amount, externalRef: ref, createdAt: at })
    spend('a', 100, now)
    spend('b', 200, Date.UTC(2026, 9, 5, 1)) // Monday, this week
    spend('c', 400, Date.UTC(2026, 9, 1, 0)) // this month, last week
    spend('d', 800, Date.UTC(2026, 8, 30, 23, 59)) // last month
    assert.equal(spend('a', 100, now), false, 'a duplicate is not counted twice')
    store.recordLedgerEntry({ kind: 'credit', keyId: key.id, buyerIdentity: 'default', amountUsdc: 5_000, externalRef: 'top', createdAt: now })
    const expected = { daily: 100, weekly: 300, monthly: 700, total: 1_500 }
    for (const scope of [{ keyId: key.id }, { memberId: owner.id }, { workspaceId: key.workspaceId }]) {
      assert.deepEqual(store.spendByPeriod(scope, now), expected)
    }
    // Same as summing the ledger.
    const ledger = store.database.prepare("SELECT -SUM(amount_usdc) AS total FROM ledger_entries WHERE kind = 'spend' AND key_id = ?").get(key.id) as { total: number }
    assert.equal(ledger.total, expected.total)
    assert.deepEqual(store.spendByPeriod({ keyId: key.id }, now, ['daily']), { daily: 100, weekly: 0, monthly: 0, total: 0 })
  } finally {
    store.close()
    cleanup()
  }
})

test('last-used writes are throttled to once a minute and settings are cached until written', () => {
  const { dir, cleanup } = tempDir()
  let now = 1_000_000
  const store = new GatewayStore(dir, () => now)
  try {
    const { key } = store.createKey({ label: 'k', limits: { daily: null, monthly: null, total: null }, expiresAt: null })
    store.touchKey(key.id)
    assert.equal(store.getKey(key.id)!.lastUsedAt, 1_000_000)
    now += 30_000
    store.touchKey(key.id)
    assert.equal(store.getKey(key.id)!.lastUsedAt, 1_000_000, 'within a minute: no write')
    now += 31_000
    store.touchKey(key.id)
    assert.equal(store.getKey(key.id)!.lastUsedAt, 1_061_000)

    const { token } = store.createAdminToken({ label: 't', scope: 'read', createdBy: null })
    store.touchAdminToken(token.id)
    now += 1_000
    store.touchAdminToken(token.id)
    assert.equal(store.getAdminToken(token.id)!.lastUsedAt, 1_061_000)

    store.setSetting('observability', { logContent: true })
    assert.deepEqual(store.getSetting('observability'), { logContent: true })
    // Another process writing directly is seen once the cache expires; this store's own writes at once.
    store.database.prepare("UPDATE settings SET value = '{\"logContent\":false}' WHERE key = 'observability'").run()
    assert.deepEqual(store.getSetting('observability'), { logContent: true })
    store.setSetting('observability', { retentionDays: 3 })
    assert.deepEqual(store.getSetting('observability'), { retentionDays: 3 })
    const read = store.getSetting<{ retentionDays: number }>('observability')!
    read.retentionDays = 99
    assert.deepEqual(store.getSetting('observability'), { retentionDays: 3 }, 'callers get their own copy')
  } finally {
    store.close()
    cleanup()
  }
})

/** A video job: a create, a poll that delivered the file, and spend on the delivery; plus unrelated traffic and ledger rows. */
function seedVideoJob(store: GatewayStore, keyId: string, jobId: string, prefix: string, startedAt: number, spend: number[]): { create: string; delivery: string } {
  const create = `${prefix}_create`
  const delivery = `${prefix}_delivery`
  store.startRequest({ tag: create, keyId, buyerIdentity: 'default', method: 'POST', path: '/api/v1/video/queue', model: 'm1', startedAt, endUser: null, video: { action: 'create', jobId } })
  store.startRequest({ tag: delivery, keyId, buyerIdentity: 'default', method: 'POST', path: '/api/v1/video/retrieve', model: 'm1', startedAt: startedAt + 1, endUser: null, video: { action: 'poll', jobId } })
  store.recordRequestOutcome(delivery, { videoDelivered: true })
  spend.forEach((amount, index) => store.recordLedgerEntry({ kind: 'spend', keyId, buyerIdentity: 'default', amountUsdc: amount, externalRef: `${prefix}:${index}`, requestTag: delivery, createdAt: startedAt + 2 }))
  return { create, delivery }
}

test('a video create shows the spend of its own delivery only, summed over every entry', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const { key } = store.createKey({ label: 'a', limits: NO_LIMITS, expiresAt: null })
    const { key: other } = store.createKey({ label: 'b', limits: NO_LIMITS, expiresAt: null })
    const job = seedVideoJob(store, key.id, 'job-1', 'gw_a', 1_000, [300_000, 30_000])
    // Same job ID under another key, and a second job of the same key: neither is this create's charge.
    seedVideoJob(store, other.id, 'job-1', 'gw_b', 2_000, [999_000])
    seedVideoJob(store, key.id, 'job-2', 'gw_c', 3_000, [111_000])
    // A create whose job never delivered has no charge.
    store.startRequest({ tag: 'gw_pending', keyId: key.id, buyerIdentity: 'default', method: 'POST', path: '/api/v1/video/queue', model: 'm1', startedAt: 4_000, endUser: null, video: { action: 'create', jobId: 'job-3' } })

    const charged = (tag: string) => store.listRequests({ keyId: key.id }).find((row) => row.tag === tag)!.video?.chargedUsdc ?? null
    assert.equal(charged(job.create), 330_000)
    assert.equal(charged('gw_c_create'), 111_000)
    assert.equal(charged('gw_pending'), null)
    assert.equal(store.getRequest(job.create)!.video?.chargedUsdc, 330_000, 'the detail read agrees with the list')
    assert.equal(store.getRequest(job.create, [key.id])!.video?.chargedUsdc, 330_000, 'also when limited to a key')
    assert.equal(store.getRequest(job.delivery)!.spentUsdc, 330_000)
    assert.equal(store.getRequest(job.delivery)!.video?.action, 'delivery')
  } finally {
    store.close()
    cleanup()
  }
})

test('reading one request never scans the whole ledger, with or without statistics', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const { key } = store.createKey({ label: 'k', limits: NO_LIMITS, expiresAt: null })
    for (let index = 0; index < 400; index += 1) {
      start(store, `gw_${index}`, key.id, 10_000 + index)
      store.recordLedgerEntry({ kind: 'spend', keyId: key.id, buyerIdentity: 'default', amountUsdc: 1_000, externalRef: `r${index}`, requestTag: `gw_${index}`, createdAt: 10_000 + index })
    }
    seedVideoJob(store, key.id, 'job-1', 'gw_v', 20_000, [330_000])

    // The statement a detail read prepares, taken from the store itself so the test follows the real SQL.
    const prepared: string[] = []
    const database = store.database
    const prepare = database.prepare.bind(database)
    database.prepare = ((sql: string) => { prepared.push(sql); return prepare(sql) }) as typeof database.prepare
    store.getRequest('gw_v_create', [key.id])
    database.prepare = prepare as typeof database.prepare
    const sql = prepared.find((statement) => statement.includes('WITH page AS'))
    assert.ok(sql, 'a detail read prepares the request page statement')

    const plan = (): string[] => (database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(JSON.stringify([key.id]), 'gw_v_create', 1) as Array<{ detail: string }>).map((step) => step.detail)
    const scansLedger = (steps: string[]): string[] => steps.filter((step) => /^SCAN l\b/.test(step) || /^SCAN ledger_entries\b/.test(step))
    assert.deepEqual(scansLedger(plan()), [], `no step walks every ledger entry: ${plan().join(' | ')}`)
    database.exec('ANALYZE')
    assert.deepEqual(scansLedger(plan()), [], `nor does it after ANALYZE: ${plan().join(' | ')}`)
  } finally {
    store.close()
    cleanup()
  }
})

for (const from of [20, 21, 22, 23]) test(`migration v24 from v${from} copies each destination's last delivery, and a verifier delivery after it stays separate`, () => {
  const { dir, cleanup } = tempDir()
  try {
    mkdirSync(join(dir, 'gateway'), { recursive: true })
    const db = new Database(join(dir, 'gateway', 'gateway.db'))
    for (const sql of MIGRATIONS.slice(0, from)) db.exec(sql)
    db.pragma(`user_version = ${from}`)
    db.prepare("INSERT INTO members (id, label, email, org_role, status, created_at) VALUES ('mem_owner', 'Owner', NULL, 'owner', 'active', 1)").run()
    if (from >= 21) db.prepare('UPDATE members SET joined_at = 7').run()
    db.prepare(`INSERT OR IGNORE INTO workspaces (id, name, buyer_identity, is_default, created_at)
      VALUES ('ws_default', 'Default', 'default', 1, 1)`).run()
    db.prepare(`INSERT INTO alert_destinations
      (id, workspace_id, kind, label, target, secret, events, enabled, created_at, last_sent_at, last_error)
      VALUES ('dest_plain', 'ws_default', 'webhook', 'Plain', 'https://hooks.example.test', NULL, '["balance"]', 1, 1, 100, 'HTTP 500 balance')`).run()
    db.prepare("INSERT INTO alert_settings (workspace_id, repeat_minutes, updated_at) VALUES ('ws_default', 60, 1)").run()
    db.close()

    const store = new GatewayStore(dir)
    try {
      assert.equal(store.database.pragma('user_version', { simple: true }), 24)
      assert.equal(store.getMember('mem_owner')!.joinedAt, from >= 21 ? 7 : 1, 'the join times of v21 are filled in once')
      const { repeatMinutes, verifierRepeatMinutes } = store.getAlertSettings('ws_default')
      assert.deepEqual([repeatMinutes, verifierRepeatMinutes], [60, null])
      store.markAlertDestination('dest_plain', { ok: false, error: 'HTTP 502 verifier', verifier: true })
      const plain = store.getAlertDestination('dest_plain')!
      assert.deepEqual([plain.lastSentAt, plain.lastError], [100, 'HTTP 502 verifier'])
      assert.deepEqual([plain.nonVerifierLastSentAt, plain.nonVerifierLastError], [100, 'HTTP 500 balance'])
    } finally {
      store.close()
    }
  } finally {
    cleanup()
  }
})

test('verifier and ordinary alert deliveries are kept apart, so neither pushes out the other\'s history', () => {
  const { dir, cleanup } = tempDir()
  const store = new GatewayStore(dir)
  try {
    const workspaceId = store.defaultWorkspace().id
    const record = (eventType: string, summary: string) => store.recordAlertDelivery({
      workspaceId, destinationId: 'dest', eventId: summary, eventType, summary, ok: true, error: null,
    })
    record('balance.low', 'ordinary')
    record('verifier.gas_low', 'oldest verifier')
    for (let i = 0; i < ALERT_DELIVERIES_KEPT; i += 1) record('verifier.gas_low', `verifier ${i}`)
    assert.deepEqual(store.listAlertDeliveries(workspaceId, { includeVerifier: false }).map((row) => row.summary), ['ordinary'])
    const all = store.listAlertDeliveries(workspaceId, { limit: 2 * ALERT_DELIVERIES_KEPT })
    assert.equal(all.length, ALERT_DELIVERIES_KEPT + 1)
    assert.ok(!all.some((row) => row.summary === 'oldest verifier'))
  } finally {
    store.close()
    cleanup()
  }
})
