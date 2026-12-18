import { describe, expect, it, vi } from 'vitest'
import { environmentManager, QueryClient, QueryObserver } from '@tanstack/react-query'
import { ConsoleApiError } from '../api/client'
import type { AlertsConfig, Me } from '../api/types'
import { pickWorkspace } from '../app/context'
import {
  alertGroupsFor, alertSettingsDraft, alertSettingsErrors, alertSettingsInput, destinationChanges, destinationReady, EMPTY_DESTINATION, newDestinationInput,
  verifierAttention, verifierStatusText,
} from './alerts'
import { canManageVerifierAlerts } from './nav'
import {
  ALERTS_VERIFIER_POLL_MS, ALERTS_VERIFIER_REDISCOVER_MS, alertDeliveriesQueryOptions, alertsConfigQueryOptions, alertsRefetchInterval,
  isTerminalAlertsError,
} from './queries'
import { formatConsolePath, loginPathFor, parseLocation, safeReturnPath } from './router'

describe('alert settings form', () => {
  it('shows saved USD amounts without trailing zeros and sends them back as typed', () => {
    const draft = alertSettingsDraft({ lowBalance: '10.000000', topupTarget: '50.500000', limitWarnPercent: 80, repeatMinutes: 1440 })
    expect(draft).toEqual({ lowBalanceUsd: '10', topupTargetUsd: '50.5', limitWarnPercent: '80', repeatMinutes: '1440' })
    expect(alertSettingsInput({ ...draft, topupTargetUsd: '$60' })).toEqual({ lowBalanceUsd: '10', topupTargetUsd: '60', limitWarnPercent: 80, repeatMinutes: 1440 })
    expect(alertSettingsInput({ lowBalanceUsd: '', topupTargetUsd: ' ', limitWarnPercent: '', repeatMinutes: '' }))
      .toEqual({ lowBalanceUsd: null, topupTargetUsd: null, limitWarnPercent: null, repeatMinutes: null })
  })

  it('flags amounts, percents and a top-up target at or under the threshold', () => {
    expect(alertSettingsErrors({ lowBalanceUsd: '10', topupTargetUsd: '50', limitWarnPercent: '80', repeatMinutes: '' })).toEqual({})
    expect(alertSettingsErrors({ lowBalanceUsd: '0', topupTargetUsd: '', limitWarnPercent: '', repeatMinutes: '' })).toHaveProperty('lowBalanceUsd')
    expect(alertSettingsErrors({ lowBalanceUsd: '10', topupTargetUsd: '10', limitWarnPercent: '', repeatMinutes: '' })).toHaveProperty('topupTargetUsd')
    expect(alertSettingsErrors({ lowBalanceUsd: '', topupTargetUsd: '', limitWarnPercent: '100', repeatMinutes: '' })).toHaveProperty('limitWarnPercent')
    expect(alertSettingsErrors({ lowBalanceUsd: 'ten', topupTargetUsd: '', limitWarnPercent: '', repeatMinutes: '' })).toHaveProperty('lowBalanceUsd')
  })
})

describe('destination form', () => {
  it('sends the bot token only for Telegram on create', () => {
    expect(newDestinationInput({ ...EMPTY_DESTINATION, label: ' Hook ', target: 'https://x.test/h' }))
      .toEqual({ kind: 'webhook', label: 'Hook', target: 'https://x.test/h', events: ['balance', 'limits'] })
    expect(newDestinationInput({ kind: 'telegram', label: 'TG', target: '-1', botToken: '1:abc', events: ['limits'] })).toHaveProperty('botToken', '1:abc')
  })

  it('an edit sends only what changed; blank URL and token keep the saved ones', () => {
    const editing = { label: 'Ops', target: 'https://x.test/…', events: ['limits', 'balance'] as const }
    expect(destinationChanges({ kind: 'webhook', label: 'Ops', target: '', botToken: '', events: ['balance', 'limits'] }, { ...editing, events: [...editing.events] })).toEqual({})
    expect(destinationChanges({ kind: 'webhook', label: 'Ops 2', target: 'https://y.test/h', botToken: '', events: ['balance'] }, { ...editing, events: [...editing.events] }))
      .toEqual({ label: 'Ops 2', target: 'https://y.test/h', events: ['balance'] })
  })

  it('is ready once it names, targets and subscribes to something', () => {
    expect(destinationReady(EMPTY_DESTINATION, false)).toBe(false)
    expect(destinationReady({ ...EMPTY_DESTINATION, label: 'a', target: 'https://x.test' }, false)).toBe(true)
    expect(destinationReady({ ...EMPTY_DESTINATION, kind: 'telegram', label: 'a', target: '-1' }, false)).toBe(false)
    expect(destinationReady({ ...EMPTY_DESTINATION, label: 'a', events: [] }, true)).toBe(false)
    expect(destinationReady({ ...EMPTY_DESTINATION, label: 'a' }, true)).toBe(true)
  })
})

describe('verifier alerts', () => {
  const issue = (title: string) => ({ code: 'verifier.run_failed', severity: 'critical' as const, title, message: 'why' })
  const verifier = { running: true, lastTickAt: 1, epoch: '7', issues: [] as ReturnType<typeof issue>[] }

  it('are offered only with a verifier on the host, or while already saved or selected in the draft', () => {
    const ids = (
      available: boolean,
      saved: Parameters<typeof alertGroupsFor>[1],
      selected?: Parameters<typeof alertGroupsFor>[2],
    ) => alertGroupsFor(available, saved, selected).map((group) => group.id)
    expect(ids(false, ['balance'])).toEqual(['balance', 'limits', 'gateway'])
    expect(ids(true, [])).toEqual(['balance', 'limits', 'gateway', 'verifier'])
    expect(ids(false, ['verifier'])).toContain('verifier')
    // If availability drops while a new destination draft has Verifier checked, keep it visible until unchecked.
    expect(ids(false, [], ['balance', 'verifier'])).toContain('verifier')
    expect(ids(false, [], ['balance'])).toEqual(['balance', 'limits', 'gateway'])
  })

  it('say how the verifier is doing in one line', () => {
    expect(verifierStatusText(verifier)).toBe('Verifier running')
    expect(verifierStatusText({ ...verifier, issues: [issue('a')] })).toBe('Verifier: 1 issue')
    expect(verifierStatusText({ ...verifier, running: false, issues: [issue('a'), issue('b')] })).toBe('Verifier stopped')
    expect(verifierStatusText({ ...verifier, running: false, notStarted: true, lastTickAt: null, epoch: null, issues: [] })).toBe('Verifier not started yet')
    expect(verifierStatusText({ ...verifier, running: false, notStarted: true, issues: [issue('a')] })).toBe('Verifier: 1 issue')
    expect(verifierStatusText({ ...verifier, running: false, idle: true, issues: [] })).toBe('Verifier idle')
    expect(verifierStatusText({ ...verifier, running: false, idle: true, issues: [issue('a')] })).toBe('Verifier: 1 issue')
  })

  it('keeps polling slowly when a current gateway reports no verifier and discovers one started later', async () => {
    expect(alertsRefetchInterval(undefined)).toBe(false)
    expect(alertsRefetchInterval({})).toBe(false)
    expect(alertsRefetchInterval({ verifierAvailable: false })).toBe(ALERTS_VERIFIER_REDISCOVER_MS)
    expect(alertsRefetchInterval({ verifierAvailable: true })).toBe(ALERTS_VERIFIER_POLL_MS)
    expect(alertsRefetchInterval(undefined, new Error('network down'))).toBe(ALERTS_VERIFIER_REDISCOVER_MS)
    expect(alertsRefetchInterval(undefined, new ConsoleApiError(502, 'bad_gateway', 'gateway down'))).toBe(ALERTS_VERIFIER_REDISCOVER_MS)
    expect(alertsRefetchInterval(undefined, new ConsoleApiError(401, 'unauthorized', 'sign in'))).toBe(false)
    expect(alertsRefetchInterval(undefined, new ConsoleApiError(403, 'forbidden', 'no access'))).toBe(false)
    expect(alertsRefetchInterval(undefined, new ConsoleApiError(404, 'not_found', 'missing'))).toBe(false)
    // A 401/403/404 stops polling even when cached availability data exists from an earlier poll.
    expect(alertsRefetchInterval({ verifierAvailable: true }, new ConsoleApiError(401, 'unauthorized', 'expired'))).toBe(false)
    expect(alertsRefetchInterval({ verifierAvailable: true }, new ConsoleApiError(403, 'forbidden', 'revoked'))).toBe(false)
    expect(alertsRefetchInterval({ verifierAvailable: false }, new ConsoleApiError(404, 'not_found', 'gone'))).toBe(false)
    // Transient 5xx after a cached response keeps polling at the cached interval.
    expect(alertsRefetchInterval({ verifierAvailable: true }, new ConsoleApiError(502, 'bad_gateway', 'busy'))).toBe(ALERTS_VERIFIER_POLL_MS)
    // A successful legacy response never starts polling even if a later error happens.
    expect(alertsRefetchInterval({}, new Error('later error'))).toBe(false)

    vi.useFakeTimers()
    const wasServer = environmentManager.isServer()
    environmentManager.setIsServer(() => false)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    try {
      const base: AlertsConfig = {
        settings: { lowBalance: null, topupTarget: null, limitWarnPercent: null, repeatMinutes: null },
        destinations: [],
        emailAvailable: false,
      }
      const responses: AlertsConfig[] = [
        { ...base, verifierAvailable: false, verifier: null },
        { ...base, verifierAvailable: true, verifier },
        { ...base, verifierAvailable: true, verifier: { ...verifier, epoch: '8' } },
      ]
      let calls = 0
      const fetchAlerts = vi.fn(async () => responses[Math.min(calls++, responses.length - 1)]!)
      const observer = new QueryObserver(client, alertsConfigQueryOptions('ws_default', true, true, fetchAlerts))
      const unsubscribe = observer.subscribe(() => undefined)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(fetchAlerts).toHaveBeenCalledTimes(1)
        expect(observer.getCurrentResult().data?.verifierAvailable).toBe(false)

        // Still polls at the slower rediscovery interval while verifierAvailable is false.
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_REDISCOVER_MS)
        expect(fetchAlerts).toHaveBeenCalledTimes(2)
        expect(observer.getCurrentResult().data?.verifierAvailable).toBe(true)

        // Once discovered, switches to the 1-minute verifier poll interval.
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_POLL_MS)
        expect(fetchAlerts).toHaveBeenCalledTimes(3)
        expect(observer.getCurrentResult().data?.verifier?.epoch).toBe('8')
      } finally {
        unsubscribe()
      }

      // Older gateway omitting verifierAvailable never schedules another poll.
      const legacyFetch = vi.fn(async () => base)
      const legacy = new QueryObserver(client, alertsConfigQueryOptions('ws_legacy', true, true, legacyFetch))
      const unsubLegacy = legacy.subscribe(() => undefined)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(legacyFetch).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_REDISCOVER_MS * 2)
        expect(legacyFetch).toHaveBeenCalledTimes(1)
      } finally {
        unsubLegacy()
      }

      // Initial transient server failure still schedules rediscovery and finds the verifier once the gateway recovers.
      let outageCalls = 0
      const outageFetch = vi.fn(async () => {
        outageCalls += 1
        if (outageCalls === 1) throw new ConsoleApiError(502, 'bad_gateway', 'temporary outage')
        return { ...base, verifierAvailable: true, verifier }
      })
      const outageObserver = new QueryObserver(client, alertsConfigQueryOptions('ws_outage', true, true, outageFetch))
      const unsubOutage = outageObserver.subscribe(() => undefined)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(outageFetch).toHaveBeenCalledTimes(1)
        expect(outageObserver.getCurrentResult().data).toBeUndefined()
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_REDISCOVER_MS)
        expect(outageFetch).toHaveBeenCalledTimes(2)
        expect(outageObserver.getCurrentResult().data?.verifierAvailable).toBe(true)
      } finally {
        unsubOutage()
      }

      // An initial 403 authorization error does not schedule background rediscovery polls.
      const forbiddenFetch = vi.fn(async () => { throw new ConsoleApiError(403, 'forbidden', 'denied') })
      const forbiddenObserver = new QueryObserver(client, alertsConfigQueryOptions('ws_forbidden', true, true, forbiddenFetch))
      const unsubForbidden = forbiddenObserver.subscribe(() => undefined)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(forbiddenFetch).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_REDISCOVER_MS * 2)
        expect(forbiddenFetch).toHaveBeenCalledTimes(1)
      } finally {
        unsubForbidden()
      }

      // A successful fetch followed by a 403 permission loss stops polling despite cached verifierAvailable data.
      let revokedCalls = 0
      const revokedFetch = vi.fn(async () => {
        revokedCalls += 1
        if (revokedCalls === 1) return { ...base, verifierAvailable: true, verifier }
        throw new ConsoleApiError(403, 'forbidden', 'access revoked')
      })
      const revokedObserver = new QueryObserver(client, alertsConfigQueryOptions('ws_revoked', true, true, revokedFetch))
      const unsubRevoked = revokedObserver.subscribe(() => undefined)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(revokedFetch).toHaveBeenCalledTimes(1)
        expect(revokedObserver.getCurrentResult().data?.verifierAvailable).toBe(true)
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_POLL_MS)
        expect(revokedFetch).toHaveBeenCalledTimes(2)
        expect(revokedObserver.getCurrentResult().data?.verifierAvailable).toBe(true)
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_REDISCOVER_MS * 2)
        expect(revokedFetch).toHaveBeenCalledTimes(2)
      } finally {
        unsubRevoked()
      }
    } finally {
      client.clear()
      environmentManager.setIsServer(() => wasServer)
      vi.useRealTimers()
    }
  })

  it('mark the nav item only for open issues; terminal access errors clear stale status', () => {
    expect(verifierAttention(undefined)).toBeNull()
    expect(verifierAttention({})).toBeNull()
    expect(verifierAttention({ verifierAvailable: true, verifier })).toBeNull()
    const withIssue = { verifierAvailable: true, verifier: { ...verifier, issues: [issue('Verifier run failed')] } }
    expect(verifierAttention(withIssue)).toBe('Verifier run failed')
    expect(verifierAttention({ verifierAvailable: true, verifier: { ...verifier, issues: [issue('a'), issue('b')] } })).toBe('Verifier: 2 issues')

    // Terminal 401/403/404 errors suppress cached alerts and attention dots, while transient 5xx keeps them.
    expect(isTerminalAlertsError(new ConsoleApiError(401, 'unauthorized', 'expired'))).toBe(true)
    expect(isTerminalAlertsError(new ConsoleApiError(403, 'forbidden', 'revoked'))).toBe(true)
    expect(isTerminalAlertsError(new ConsoleApiError(404, 'not_found', 'deleted'))).toBe(true)
    expect(isTerminalAlertsError(new ConsoleApiError(502, 'bad_gateway', 'busy'))).toBe(false)
    expect(isTerminalAlertsError(new Error('network'))).toBe(false)

    expect(verifierAttention(withIssue, new ConsoleApiError(401, 'unauthorized', 'expired'))).toBeNull()
    expect(verifierAttention(withIssue, new ConsoleApiError(403, 'forbidden', 'revoked'))).toBeNull()
    expect(verifierAttention(withIssue, new ConsoleApiError(404, 'not_found', 'deleted'))).toBeNull()
    expect(verifierAttention(withIssue, new ConsoleApiError(502, 'bad_gateway', 'busy'))).toBe('Verifier run failed')
  })

  it('formats console paths consistently with segments, query strings and hashes', () => {
    expect(formatConsolePath({ page: 'alerts', rest: [], query: new URLSearchParams('tab=all'), hash: 'top' })).toBe('alerts?tab=all#top')
    expect(formatConsolePath({ page: 'requests', rest: ['a/b'], query: new URLSearchParams() })).toBe('requests/a%2Fb')
    expect(formatConsolePath({ page: '', rest: [], query: new URLSearchParams() })).toBe('')
  })

  it('preserves a verifier notification link and requested workspace through sign-in while blocking unsafe redirects', () => {
    const me = {
      workspaces: [
        { workspace: { id: 'ws_default', name: 'Default', isDefault: true }, role: 'admin' },
        { workspace: { id: 'ws_team', name: 'Team', isDefault: false }, role: 'admin' },
      ],
    } as Me
    // Signed-out visitor opens an alert link while another workspace was remembered.
    const opened = parseLocation('/console/alerts', '?workspace=ws_default')
    const loginPath = loginPathFor(opened)
    expect(loginPath).toBe('login?next=alerts%3Fworkspace%3Dws_default')

    // After sign-in, LoginPage restores the validated return path and MemberConsole switches to Default.
    const loginLocation = parseLocation(`/console/${loginPath.split('?')[0]}`, `?${loginPath.split('?')[1]}`)
    const restored = safeReturnPath(loginLocation.query.get('next'))
    expect(restored).toBe('alerts?workspace=ws_default')
    const [restoredPage, restoredSearch] = restored!.split('?')
    const afterLogin = parseLocation(`/console/${restoredPage}`, `?${restoredSearch}`)
    expect(afterLogin.page).toBe('alerts')
    expect(pickWorkspace(me, 'ws_team', afterLogin.query.get('workspace'))?.id).toBe('ws_default')

    // An inaccessible workspace falls back to the remembered one.
    expect(pickWorkspace(me, 'ws_team', 'ws_other')?.id).toBe('ws_team')

    // External URLs, protocol-relative paths, raw/encoded traversals and auth pages are rejected.
    expect(safeReturnPath('https://evil.example/alerts')).toBeNull()
    expect(safeReturnPath('//evil.example/alerts')).toBeNull()
    expect(safeReturnPath('javascript:alert(1)')).toBeNull()
    expect(safeReturnPath('alerts/../settings')).toBeNull()
    expect(safeReturnPath('alerts/%2e%2e/settings')).toBeNull()
    expect(safeReturnPath('alerts/%2E%2E/settings')).toBeNull()
    expect(safeReturnPath('alerts/%2e/settings')).toBeNull()
    expect(safeReturnPath('alerts/%2e%2e')).toBeNull()
    expect(safeReturnPath('alerts/%5csettings')).toBeNull()
    expect(safeReturnPath('login?next=alerts')).toBeNull()
    expect(safeReturnPath('\\evil')).toBeNull()
  })

  it('immediately hides cached verifier issues, destination status and deliveries when an org admin is demoted', () => {
    const defaultWorkspace = { isDefault: true }
    const orgAdmin = { orgRole: 'admin' as const, workspaceRole: 'admin' as const }
    const wsAdmin = { orgRole: 'member' as const, workspaceRole: 'admin' as const }
    expect(canManageVerifierAlerts(orgAdmin, defaultWorkspace)).toBe(true)
    expect(canManageVerifierAlerts(wsAdmin, defaultWorkspace)).toBe(false)
    expect(canManageVerifierAlerts(orgAdmin, { isDefault: false })).toBe(false)

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    try {
      const privilegedConfig: AlertsConfig = {
        settings: { lowBalance: null, topupTarget: null, limitWarnPercent: null, repeatMinutes: null },
        destinations: [{
          id: 'dest_1', kind: 'webhook', label: 'Ops', target: 'https://hooks.example.test/…', secretHint: null,
          events: ['balance', 'verifier'], enabled: true, createdAt: 1, lastSentAt: 100, lastError: 'HTTP 502 verifier',
        }],
        emailAvailable: false,
        verifierAvailable: true,
        verifier: { ...verifier, issues: [issue('Verifier stopped')] },
      }
      const privilegedDeliveries = [{
        id: 1, destinationId: 'dest_1', eventType: 'verifier.stopped', summary: 'Default: verifier stopped',
        ok: false, error: 'HTTP 502 verifier', at: 100,
      }]

      // Org admin populates privileged alert config and delivery caches in the Default workspace.
      const privilegedConfigOpts = alertsConfigQueryOptions('ws_default', true, true, async () => privilegedConfig)
      const privilegedDeliveriesOpts = alertDeliveriesQueryOptions('ws_default', true, async () => privilegedDeliveries)
      client.setQueryData(privilegedConfigOpts.queryKey, privilegedConfig)
      client.setQueryData(privilegedDeliveriesOpts.queryKey, privilegedDeliveries)
      expect(verifierAttention(client.getQueryData(privilegedConfigOpts.queryKey))).toBe('Verifier stopped')

      // Viewer is demoted to Default workspace admin without changing workspaces.
      // Before any refetch completes, all three surfaces (sidebar, Alerts page config/destinations, deliveries)
      // must hide the privileged cached verifier data.
      const canManageAfterDemotion = canManageVerifierAlerts(wsAdmin, defaultWorkspace)
      expect(canManageAfterDemotion).toBe(false)

      const pendingConfig = new Promise<AlertsConfig>(() => undefined)
      const pendingDeliveries = new Promise<typeof privilegedDeliveries>(() => undefined)
      const restrictedConfigObs = new QueryObserver(client, alertsConfigQueryOptions('ws_default', canManageAfterDemotion, true, () => pendingConfig))
      const restrictedDeliveriesObs = new QueryObserver(client, alertDeliveriesQueryOptions('ws_default', canManageAfterDemotion, () => pendingDeliveries))

      const sidebarAttention = canManageAfterDemotion ? verifierAttention(restrictedConfigObs.getCurrentResult().data) : null
      expect(sidebarAttention).toBeNull()
      expect(restrictedConfigObs.getCurrentResult().data).toBeUndefined()
      expect(restrictedDeliveriesObs.getCurrentResult().data).toBeUndefined()
    } finally {
      client.clear()
    }
  })
})
