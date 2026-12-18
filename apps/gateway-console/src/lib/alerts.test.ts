import { describe, expect, it, vi } from 'vitest'
import { environmentManager, QueryClient, QueryObserver } from '@tanstack/react-query'
import type { AlertsConfig } from '../api/types'
import {
  alertGroupsFor, alertSettingsDraft, alertSettingsErrors, alertSettingsInput, destinationChanges, destinationReady, EMPTY_DESTINATION, newDestinationInput,
  verifierAttention, verifierStatusText,
} from './alerts'
import { ALERTS_VERIFIER_POLL_MS, ALERTS_VERIFIER_REDISCOVER_MS, alertsConfigQueryOptions, alertsRefetchInterval } from './queries'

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
      const observer = new QueryObserver(client, alertsConfigQueryOptions('ws_default', true, fetchAlerts))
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
      const legacy = new QueryObserver(client, alertsConfigQueryOptions('ws_legacy', true, legacyFetch))
      const unsubLegacy = legacy.subscribe(() => undefined)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(legacyFetch).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(ALERTS_VERIFIER_REDISCOVER_MS * 2)
        expect(legacyFetch).toHaveBeenCalledTimes(1)
      } finally {
        unsubLegacy()
      }
    } finally {
      client.clear()
      environmentManager.setIsServer(() => wasServer)
      vi.useRealTimers()
    }
  })

  it('mark the nav item only for open issues; an older gateway reports none', () => {
    expect(verifierAttention(undefined)).toBeNull()
    expect(verifierAttention({})).toBeNull()
    expect(verifierAttention({ verifierAvailable: true, verifier })).toBeNull()
    expect(verifierAttention({ verifierAvailable: true, verifier: { ...verifier, issues: [issue('Verifier run failed')] } })).toBe('Verifier run failed')
    expect(verifierAttention({ verifierAvailable: true, verifier: { ...verifier, issues: [issue('a'), issue('b')] } })).toBe('Verifier: 2 issues')
  })
})
