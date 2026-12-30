import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { MAX_ALERT_DESTINATIONS } from '../../services/alerts.js'
import { ALERT_DELIVERIES_KEPT, type AlertDestinationRecord } from '../../store.js'
import { FakeConsoleAuth, addActiveMember, call, memberPrincipal, startConsole, tempDataDir, testDeps } from '../test-support.js'
import type { AlertDelivery, AlertDestination, AlertDestinationCreated, AlertsConfig, AlertSettings, VerifierAlertSummary } from '../types.js'
import { registerAlertRoutes } from './alerts.js'

const temp = tempDataDir()
const { store } = temp
const auth = new FakeConsoleAuth()
const tested: AlertDestinationRecord[] = []
let verifier: VerifierAlertSummary | null = null
let server: { port: number; close: () => Promise<void> }
let base: string

before(async () => {
  const owner = store.createOwner({ label: 'Dana', email: 'dana@example.com' })
  const workspaceId = store.defaultWorkspace().id
  const member = addActiveMember(store, 'Sam', { workspaces: [{ workspaceId, role: 'member' }] })
  auth.as('owner', memberPrincipal(store, owner.id))
  auth.as('member', memberPrincipal(store, member.id))
  base = `/console/api/workspaces/${workspaceId}/alerts`
  server = await startConsole(testDeps(store, temp.dir, {
    alerts: {
      sendTest: async (destination) => {
        tested.push(destination)
        return { ok: false, error: 'The webhook answered HTTP 404.' }
      },
      emailConfigured: () => true,
      verifier: async () => verifier,
    },
  }), auth, [registerAlertRoutes])
})

after(async () => {
  await server.close()
  temp.cleanup()
})

test('workspace members who are not admins cannot read or change alerts', async () => {
  assert.equal((await call(server.port, 'GET', base, { who: 'member' })).status, 403)
  assert.equal((await call(server.port, 'POST', `${base}/destinations`, { who: 'member', body: { kind: 'email', label: 'x', target: 'a@example.com', events: ['balance'] } })).status, 403)
})

test('settings round-trip in USD, and a top-up target must be above the threshold', async () => {
  const empty = await call(server.port, 'GET', base, { who: 'owner' })
  assert.equal(empty.status, 200)
  const config = empty.body as AlertsConfig
  assert.deepEqual(config.settings, { lowBalance: null, topupTarget: null, limitWarnPercent: null, repeatMinutes: null, verifierRepeatMinutes: null })
  assert.equal(config.emailAvailable, true)

  const saved = await call(server.port, 'PUT', `${base}/settings`, { who: 'owner', body: { lowBalanceUsd: '10', topupTargetUsd: '50.5', limitWarnPercent: 80, repeatMinutes: null } })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body as AlertSettings, { lowBalance: '10.000000', topupTarget: '50.500000', limitWarnPercent: 80, repeatMinutes: null, verifierRepeatMinutes: null })

  const bad = await call(server.port, 'PUT', `${base}/settings`, { who: 'owner', body: { lowBalanceUsd: '10', topupTargetUsd: '5' } })
  assert.equal(bad.status, 400)
  assert.equal((await call(server.port, 'PUT', `${base}/settings`, { who: 'owner', body: { limitWarnPercent: 120 } })).status, 400)
})

test('the verifier is reported only where one runs, and destinations can subscribe to it', async () => {
  const without = (await call(server.port, 'GET', base, { who: 'owner' })).body as AlertsConfig
  assert.deepEqual([without.verifierAvailable, without.verifier], [false, null])
  verifier = { running: false, lastTickAt: null, epoch: '7', issues: [{ code: 'verifier.stopped', severity: 'critical', title: 'Verifier stopped', message: 'x' }] }
  const withOne = (await call(server.port, 'GET', base, { who: 'owner' })).body as AlertsConfig
  assert.deepEqual([withOne.verifierAvailable, withOne.verifier], [true, verifier])
  const created = await call(server.port, 'POST', `${base}/destinations`, { who: 'owner', body: { kind: 'email', label: 'Verifier', target: 'ops@example.com', events: ['verifier'] } })
  assert.equal(created.status, 201)
  const { destination } = created.body as AlertDestinationCreated
  assert.deepEqual(destination.events, ['verifier'])
  assert.equal((await call(server.port, 'DELETE', `${base}/destinations/${destination.id}`, { who: 'owner' })).status, 200)
})

test('a webhook shows its signing secret once and its URL masked after', async () => {
  const created = await call(server.port, 'POST', `${base}/destinations`, {
    who: 'owner', body: { kind: 'webhook', label: 'Auto top-up', target: 'https://hooks.example.test/topup?token=abc', events: ['balance'] },
  })
  assert.equal(created.status, 201)
  const { destination, signingSecret } = created.body as AlertDestinationCreated
  assert.match(signingSecret ?? '', /^whsec_/)
  assert.equal(destination.target, 'https://hooks.example.test/…')
  assert.equal(destination.secretHint, `…${signingSecret!.slice(-4)}`)
  assert.equal(store.getAlertDestination(destination.id)!.target, 'https://hooks.example.test/topup?token=abc')

  const listed = (await call(server.port, 'GET', base, { who: 'owner' })).body as AlertsConfig
  assert.equal(JSON.stringify(listed).includes(signingSecret!), false)
  assert.equal(JSON.stringify(listed).includes('token=abc'), false)

  const rotated = (await call(server.port, 'POST', `${base}/destinations/${destination.id}/rotate-secret`, { who: 'owner' })).body as AlertDestinationCreated
  assert.notEqual(rotated.signingSecret, signingSecret)
  assert.equal(store.getAlertDestination(destination.id)!.secret, rotated.signingSecret)

  const tried = await call(server.port, 'POST', `${base}/destinations/${destination.id}/test`, { who: 'owner' })
  assert.deepEqual(tried.body, { ok: false, error: 'The webhook answered HTTP 404.' })
  assert.equal(tested.at(-1)?.id, destination.id)
})

test('telegram needs a bot token and a chat id; the token is kept on edits that leave it out', async () => {
  const missing = await call(server.port, 'POST', `${base}/destinations`, { who: 'owner', body: { kind: 'telegram', label: 'TG', target: '-100123', events: ['limits'] } })
  assert.equal(missing.status, 400)
  const badChat = await call(server.port, 'POST', `${base}/destinations`, { who: 'owner', body: { kind: 'telegram', label: 'TG', target: 'not a chat', botToken: '123456:AAbbccddeeffgghhiijjkkll', events: ['limits'] } })
  assert.equal(badChat.status, 400)

  const created = await call(server.port, 'POST', `${base}/destinations`, {
    who: 'owner', body: { kind: 'telegram', label: 'TG', target: '-100123', botToken: '123456:AAbbccddeeffgghhiijjkkll', events: ['limits', 'gateway'] },
  })
  assert.equal(created.status, 201)
  const { destination, signingSecret } = created.body as AlertDestinationCreated
  assert.equal(signingSecret, null)
  assert.equal(destination.secretHint, '…kkll')

  const edited = await call(server.port, 'PATCH', `${base}/destinations/${destination.id}`, { who: 'owner', body: { label: 'Ops chat', enabled: false } })
  assert.equal(edited.status, 200)
  assert.equal((edited.body as AlertDestination).enabled, false)
  assert.equal(store.getAlertDestination(destination.id)!.secret, '123456:AAbbccddeeffgghhiijjkkll')

  assert.equal((await call(server.port, 'DELETE', `${base}/destinations/${destination.id}`, { who: 'owner' })).status, 200)
  assert.equal(store.getAlertDestination(destination.id), null)
  assert.equal((await call(server.port, 'DELETE', `${base}/destinations/${destination.id}`, { who: 'owner' })).status, 404)
})

test('email validates addresses; the delivery log lists newest first', async () => {
  const bad = await call(server.port, 'POST', `${base}/destinations`, { who: 'owner', body: { kind: 'email', label: 'Mail', target: 'not-an-email', events: ['balance'] } })
  assert.equal(bad.status, 400)
  const noEvents = await call(server.port, 'POST', `${base}/destinations`, { who: 'owner', body: { kind: 'email', label: 'Mail', target: 'ops@example.com', events: [] } })
  assert.equal(noEvents.status, 400)
  const created = (await call(server.port, 'POST', `${base}/destinations`, {
    who: 'owner', body: { kind: 'email', label: 'Mail', target: 'ops@example.com,cfo@example.com', events: ['balance'] },
  })).body as AlertDestinationCreated
  assert.equal(created.destination.target, 'ops@example.com, cfo@example.com')

  const workspaceId = store.defaultWorkspace().id
  store.recordAlertDelivery({ workspaceId, destinationId: created.destination.id, eventId: 'evt_1', eventType: 'balance.low', summary: 'low', ok: false, error: 'x' })
  store.recordAlertDelivery({ workspaceId, destinationId: created.destination.id, eventId: 'evt_1', eventType: 'balance.low', summary: 'low', ok: true, error: null })
  const log = (await call(server.port, 'GET', `${base}/deliveries`, { who: 'owner' })).body as AlertDelivery[]
  assert.deepEqual(log.map((entry) => entry.ok), [true, false])
})

test('host verifier alerts and status are restricted to org admins in the default workspace', async () => {
  const defaultWorkspaceId = store.defaultWorkspace().id
  const other = store.createWorkspace({ name: 'Team', buyerIdentity: 'team' })
  const otherBase = `/console/api/workspaces/${other.id}/alerts`
  const wsAdmin = addActiveMember(store, 'Morgan', {
    orgRole: 'member',
    workspaces: [
      { workspaceId: defaultWorkspaceId, role: 'admin' },
      { workspaceId: other.id, role: 'admin' },
    ],
  })
  auth.as('wsAdmin', memberPrincipal(store, wsAdmin.id))
  const savedVerifier = verifier
  verifier = { running: true, lastTickAt: 1_000, epoch: '9', issues: [] }
  try {
    // Non-default workspace never exposes host verifier status or subscriptions, even to an org owner.
    const ownerOther = (await call(server.port, 'GET', otherBase, { who: 'owner' })).body as AlertsConfig
    assert.deepEqual([ownerOther.canManageVerifier, ownerOther.verifierAvailable, ownerOther.verifier], [false, false, null])
    assert.equal(
      (await call(server.port, 'POST', `${otherBase}/destinations`, {
        who: 'owner', body: { kind: 'email', label: 'Other V', target: 'ops@example.com', events: ['verifier'] },
      })).status,
      403,
    )
    const otherDest = (await call(server.port, 'POST', `${otherBase}/destinations`, {
      who: 'owner', body: { kind: 'email', label: 'Other B', target: 'ops@example.com', events: ['balance'] },
    })).body as AlertDestinationCreated
    assert.equal(
      (await call(server.port, 'PATCH', `${otherBase}/destinations/${otherDest.destination.id}`, {
        who: 'owner', body: { events: ['balance', 'verifier'] },
      })).status,
      403,
    )

    // Delegated workspace admin sees no host verifier on either workspace and cannot create or tamper with verifier destinations.
    for (const path of [base, otherBase]) {
      const cfg = (await call(server.port, 'GET', path, { who: 'wsAdmin' })).body as AlertsConfig
      assert.deepEqual([cfg.canManageVerifier, cfg.verifierAvailable, cfg.verifier], [false, false, null])
      assert.equal(
        (await call(server.port, 'POST', `${path}/destinations`, {
          who: 'wsAdmin', body: { kind: 'webhook', label: 'Sneaky', target: 'https://hooks.example.test/v', events: ['verifier'] },
        })).status,
        403,
      )
    }

    // Org owner creates both a mixed destination and a verifier-only destination on the default workspace.
    const ownerVerifierDest = (await call(server.port, 'POST', `${base}/destinations`, {
      who: 'owner', body: { kind: 'webhook', label: 'Ops Verifier', target: 'https://hooks.example.test/ops', events: ['balance', 'verifier'] },
    })).body as AlertDestinationCreated
    const destId = ownerVerifierDest.destination.id
    const verifierOnlyDest = (await call(server.port, 'POST', `${base}/destinations`, {
      who: 'owner', body: { kind: 'webhook', label: 'Verifier Only', target: 'https://hooks.example.test/vonly', events: ['verifier'] },
    })).body as AlertDestinationCreated
    const verifierOnlyId = verifierOnlyDest.destination.id
    assert.equal((await call(server.port, 'PATCH', `${base}/destinations/${destId}`, { who: 'wsAdmin', body: { target: 'https://hooks.example.test/hijack' } })).status, 403)
    assert.equal((await call(server.port, 'PATCH', `${base}/destinations/${destId}`, { who: 'wsAdmin', body: { events: ['balance'] } })).status, 403)
    assert.equal((await call(server.port, 'POST', `${base}/destinations/${destId}/rotate-secret`, { who: 'wsAdmin' })).status, 403)
    assert.equal((await call(server.port, 'POST', `${base}/destinations/${destId}/test`, { who: 'wsAdmin' })).status, 403)
    assert.equal((await call(server.port, 'DELETE', `${base}/destinations/${destId}`, { who: 'wsAdmin' })).status, 403)

    // Delivery log hides verifier.* entries from delegated admins BEFORE applying the 100-row limit,
    // and destination lastSentAt/lastError only reflect non-verifier outcomes for callers without verifier access.
    store.recordAlertDelivery({ workspaceId: defaultWorkspaceId, destinationId: destId, eventId: 'evt_b', eventType: 'balance.low', summary: 'balance low retained', ok: true, error: null })
    store.markAlertDestination(destId, { ok: true, error: null })
    store.recordAlertDelivery({ workspaceId: defaultWorkspaceId, destinationId: verifierOnlyId, eventId: 'evt_vo_1', eventType: 'verifier.stopped', summary: 'stopped', ok: true, error: null })
    store.markAlertDestination(verifierOnlyId, { ok: true, error: null, verifier: true })
    store.recordAlertDelivery({ workspaceId: defaultWorkspaceId, destinationId: verifierOnlyId, eventId: 'evt_vo_2', eventType: 'verifier.stopped', summary: 'stopped', ok: false, error: 'HTTP 502 verifier' })
    store.markAlertDestination(verifierOnlyId, { ok: false, error: 'HTTP 502 verifier', verifier: true })
    for (let i = 0; i < 105; i += 1) {
      store.recordAlertDelivery({ workspaceId: defaultWorkspaceId, destinationId: destId, eventId: `evt_v_${i}`, eventType: 'verifier.gas_low', summary: 'gas low', ok: false, error: 'HTTP 500 verifier' })
    }
    store.markAlertDestination(destId, { ok: false, error: 'HTTP 500 verifier', verifier: true })

    const ownerConfig = (await call(server.port, 'GET', base, { who: 'owner' })).body as AlertsConfig
    const adminConfig = (await call(server.port, 'GET', base, { who: 'wsAdmin' })).body as AlertsConfig
    assert.equal(ownerConfig.canManageVerifier, true)
    assert.equal(adminConfig.canManageVerifier, false)
    assert.equal(ownerConfig.destinations.find((d) => d.id === verifierOnlyId)!.lastError, 'HTTP 502 verifier')
    assert.notEqual(ownerConfig.destinations.find((d) => d.id === verifierOnlyId)!.lastSentAt, null)
    assert.equal(ownerConfig.destinations.find((d) => d.id === destId)!.lastError, 'HTTP 500 verifier')

    const adminVerifierOnly = adminConfig.destinations.find((d) => d.id === verifierOnlyId)!
    assert.deepEqual([adminVerifierOnly.lastSentAt, adminVerifierOnly.lastError], [null, null], 'verifier-only destination leaks no send time or error')
    const adminMixed = adminConfig.destinations.find((d) => d.id === destId)!
    assert.notEqual(adminMixed.lastSentAt, null, 'ordinary balance delivery timestamp stays visible on mixed destination')
    assert.equal(adminMixed.lastError, null, 'later verifier transport error is hidden on mixed destination')

    const ownerLog = (await call(server.port, 'GET', `${base}/deliveries`, { who: 'owner' })).body as AlertDelivery[]
    const adminLog = (await call(server.port, 'GET', `${base}/deliveries`, { who: 'wsAdmin' })).body as AlertDelivery[]
    assert.equal(ownerLog.length, 100)
    assert.ok(ownerLog.every((entry) => entry.eventType === 'verifier.gas_low'))
    assert.ok(!adminLog.some((entry) => entry.eventType.startsWith('verifier.')))
    assert.ok(adminLog.some((entry) => entry.summary === 'balance low retained' && entry.eventType === 'balance.low'))

    // Even after verifier is removed from a destination AND delivery history rolls past the 500-row retention cap,
    // former verifier timestamps and errors stay private to org admins and never reappear to delegated admins.
    assert.equal(
      (await call(server.port, 'PATCH', `${base}/destinations/${verifierOnlyId}`, { who: 'owner', body: { events: ['balance'] } })).status,
      200,
    )
    const regular = await call(server.port, 'POST', `${base}/destinations`, {
      who: 'wsAdmin', body: { kind: 'email', label: 'Billing', target: 'billing@example.com', events: ['balance'] },
    })
    assert.equal(regular.status, 201)
    const regularId = (regular.body as AlertDestinationCreated).destination.id
    for (let i = 0; i < ALERT_DELIVERIES_KEPT + 10; i += 1) {
      store.recordAlertDelivery({
        workspaceId: defaultWorkspaceId, destinationId: regularId, eventId: `evt_prune_${i}`, eventType: 'balance.low', summary: 'pruning filler', ok: true, error: null,
      })
    }
    const adminAfterPrune = (await call(server.port, 'GET', base, { who: 'wsAdmin' })).body as AlertsConfig
    const formerVerifier = adminAfterPrune.destinations.find((d) => d.id === verifierOnlyId)!
    assert.deepEqual([formerVerifier.lastSentAt, formerVerifier.lastError], [null, null], 'pruned verifier delivery never leaks after events change')
    const mixedAfterPrune = adminAfterPrune.destinations.find((d) => d.id === destId)!
    assert.notEqual(mixedAfterPrune.lastSentAt, null, 'non-verifier timestamp survives delivery-history pruning')
    assert.equal(mixedAfterPrune.lastError, null, 'verifier error stays hidden after delivery-history pruning')
    const ownerAfterPrune = (await call(server.port, 'GET', base, { who: 'owner' })).body as AlertsConfig
    assert.equal(ownerAfterPrune.destinations.find((d) => d.id === verifierOnlyId)!.lastError, 'HTTP 502 verifier')

    // Delegated admin can still manage regular non-verifier destinations (and cannot add verifier).
    const patchedFormer = await call(server.port, 'PATCH', `${base}/destinations/${verifierOnlyId}`, { who: 'wsAdmin', body: { label: 'Reassigned' } })
    assert.equal(patchedFormer.status, 200)
    assert.deepEqual([(patchedFormer.body as AlertDestination).lastSentAt, (patchedFormer.body as AlertDestination).lastError], [null, null])
    assert.equal((await call(server.port, 'PATCH', `${base}/destinations/${regularId}`, { who: 'wsAdmin', body: { events: ['balance', 'verifier'] } })).status, 403)
    assert.equal((await call(server.port, 'DELETE', `${base}/destinations/${regularId}`, { who: 'wsAdmin' })).status, 200)
    assert.equal((await call(server.port, 'DELETE', `${base}/destinations/${verifierOnlyId}`, { who: 'owner' })).status, 200)
    assert.equal((await call(server.port, 'DELETE', `${base}/destinations/${destId}`, { who: 'owner' })).status, 200)
    // When verifier health cannot be read, authorized org admins see the read-error state while delegated admins stay blind.
    verifier = {
      running: false,
      readError: 'The gateway cannot read the verifier health snapshot.',
      lastTickAt: null,
      epoch: null,
      issues: [{ code: 'verifier.unreadable', severity: 'warning', title: 'Verifier monitoring unavailable', message: 'Cannot read.' }],
    }
    const ownerUnreadable = (await call(server.port, 'GET', base, { who: 'owner' })).body as AlertsConfig
    assert.equal(ownerUnreadable.verifierAvailable, true)
    assert.equal(ownerUnreadable.verifier?.readError, 'The gateway cannot read the verifier health snapshot.')
    const adminUnreadable = (await call(server.port, 'GET', base, { who: 'wsAdmin' })).body as AlertsConfig
    assert.deepEqual([adminUnreadable.canManageVerifier, adminUnreadable.verifierAvailable, adminUnreadable.verifier], [false, false, null])
  } finally {
    verifier = savedVerifier
  }
})

test('a workspace has at most twenty alert destinations', async () => {
  const workspaceId = store.defaultWorkspace().id
  const create = (index: number) => call(server.port, 'POST', `${base}/destinations`, {
    who: 'owner', body: { kind: 'email', label: `Mail ${index}`, target: `ops${index}@example.com`, events: ['balance'] },
  })
  for (let index = store.countAlertDestinations(workspaceId); index < MAX_ALERT_DESTINATIONS; index += 1) {
    assert.equal((await create(index)).status, 201)
  }
  assert.equal(store.countAlertDestinations(workspaceId), MAX_ALERT_DESTINATIONS)
  const over = await create(MAX_ALERT_DESTINATIONS)
  assert.equal(over.status, 400)
  assert.equal(store.countAlertDestinations(workspaceId), MAX_ALERT_DESTINATIONS)
})

test('a console that asks as a workspace admin gets no verifier data, whatever role the caller has by then', async () => {
  const ws = store.defaultWorkspace()
  const member = addActiveMember(store, 'Riley', { orgRole: 'member', workspaces: [{ workspaceId: ws.id, role: 'admin' }] })
  const savedVerifier = verifier
  verifier = { running: true, lastTickAt: 1_000, epoch: '9', issues: [] }
  try {
    store.recordAlertDelivery({ workspaceId: ws.id, destinationId: 'gone', eventId: 'evt_role', eventType: 'verifier.stopped', summary: 'stopped', ok: true, error: null })
    const read = async (query: string) => {
      const config = (await call(server.port, 'GET', `${base}${query}`, { who: 'riley' })).body as AlertsConfig
      const log = (await call(server.port, 'GET', `${base}/deliveries${query}`, { who: 'riley' })).body as AlertDelivery[]
      return [config.canManageVerifier, config.verifier?.epoch ?? null, log.some((entry) => entry.eventType.startsWith('verifier.'))]
    }
    const hidden = [false, null, false]
    auth.as('riley', memberPrincipal(store, member.id))
    assert.deepEqual([await read(''), await read('?verifier=omit')], [hidden, hidden])
    store.updateMember(member.id, { orgRole: 'admin' })
    auth.as('riley', memberPrincipal(store, member.id))
    assert.deepEqual([await read(''), await read('?verifier=omit')], [[true, '9', true], hidden], 'promoted: only an explicit read as one shows it')
    store.updateMember(member.id, { orgRole: 'member' })
    auth.as('riley', memberPrincipal(store, member.id))
    assert.deepEqual(await read(''), hidden, 'a full read still needs the role')
  } finally {
    verifier = savedVerifier
  }
})

test('only an organization admin in the default workspace sees and changes verifier reminders, and an ordinary save keeps them', async () => {
  const ws = store.defaultWorkspace()
  const other = store.createWorkspace({ name: 'Reminders', buyerIdentity: 'reminders' })
  const admin = addActiveMember(store, 'Morgan', { orgRole: 'member', workspaces: [{ workspaceId: ws.id, role: 'admin' }] })
  auth.as('morgan', memberPrincipal(store, admin.id))
  const thresholds = { lowBalanceUsd: null, topupTargetUsd: null, limitWarnPercent: null, repeatMinutes: null }
  const save = (who: string, body: object, path = base) => call(server.port, 'PUT', `${path}/settings`, { who, body: { ...thresholds, ...body } })
  const saved = () => { const { repeatMinutes, verifierRepeatMinutes } = store.getAlertSettings(ws.id); return [repeatMinutes, verifierRepeatMinutes] }

  const set = await save('owner', { repeatMinutes: 60, verifierRepeatMinutes: 1440 })
  assert.deepEqual([set.status, (set.body as AlertSettings).verifierRepeatMinutes], [200, 1440])
  const ordinary = await save('morgan', { repeatMinutes: null })
  assert.deepEqual([ordinary.status, 'verifierRepeatMinutes' in (ordinary.body as AlertSettings), saved()], [200, false, [null, 1440]])
  for (const verifierRepeatMinutes of [null, 60]) {
    assert.equal((await save('morgan', { repeatMinutes: 360, verifierRepeatMinutes })).status, 403)
  }
  assert.deepEqual(saved(), [null, 1440], 'a refused save changes nothing')
  assert.equal('verifierRepeatMinutes' in ((await call(server.port, 'GET', base, { who: 'morgan' })).body as AlertsConfig).settings, false)
  assert.equal('verifierRepeatMinutes' in ((await call(server.port, 'GET', `${base}?verifier=omit`, { who: 'owner' })).body as AlertsConfig).settings, false)
  assert.equal((await save('owner', { verifierRepeatMinutes: 60 }, `/console/api/workspaces/${other.id}/alerts`)).status, 403)
  assert.equal((await save('owner', { verifierRepeatMinutes: 1 })).status, 400)
  assert.equal((await save('owner', { verifierRepeatMinutes: null })).status, 200)
  assert.deepEqual(saved(), [null, null])
})
