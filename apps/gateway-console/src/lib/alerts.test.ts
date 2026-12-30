import { describe, expect, it } from 'vitest'
import { ConsoleApiError } from '../api/client'
import {
  alertGroupsFor, alertSettingsDraft, alertSettingsErrors, alertSettingsInput, destinationChanges, destinationLocked, destinationReady, EMPTY_DESTINATION, newDestinationInput,
  verifierAttention, verifierStatusText,
} from './alerts'
import { isTerminalAlertsError } from './api-errors'
import { canManageVerifierAlerts } from './nav'
import { qk } from './queries'

describe('alert settings form', () => {
  it('carries the verifier reminder only for a caller the gateway shows it to', () => {
    const settings = { lowBalance: null, topupTarget: null, limitWarnPercent: null, repeatMinutes: 60 }
    expect(alertSettingsInput(alertSettingsDraft(settings))).not.toHaveProperty('verifierRepeatMinutes')
    const draft = alertSettingsDraft({ ...settings, verifierRepeatMinutes: null })
    expect(alertSettingsInput(draft)).toMatchObject({ repeatMinutes: 60, verifierRepeatMinutes: null })
    expect(alertSettingsInput({ ...draft, repeatMinutes: '', verifierRepeatMinutes: '360' })).toMatchObject({ repeatMinutes: null, verifierRepeatMinutes: 360 })
  })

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
    // A watch from an older CLI, known only by its lock.
    expect(verifierStatusText({ ...verifier, unmonitored: true, lastTickAt: null, epoch: null })).toBe('Verifier running, not monitored')
    expect(verifierStatusText({ ...verifier, running: false, issues: [issue('a'), issue('b')] })).toBe('Verifier stopped')
    expect(verifierStatusText({ ...verifier, running: false, notStarted: true, lastTickAt: null, epoch: null, issues: [] })).toBe('Verifier not started yet')
    expect(verifierStatusText({ ...verifier, running: false, notStarted: true, issues: [issue('a')] })).toBe('Verifier: 1 issue')
    expect(verifierStatusText({ ...verifier, running: false, idle: true, issues: [] })).toBe('Verifier idle')
    expect(verifierStatusText({ ...verifier, running: false, idle: true, issues: [issue('a')] })).toBe('Verifier: 1 issue')
    expect(verifierStatusText({ ...verifier, running: false, readError: 'cannot read', issues: [issue('Verifier monitoring unavailable')] }))
      .toBe('Verifier monitoring unavailable')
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
    // Live server capability revocation clears the nav dot even before /me refreshes.
    expect(verifierAttention({ ...withIssue, canManageVerifier: false })).toBeNull()
  })

  it('belong to organization admins in the default workspace, whose cached answers nobody else reads', () => {
    const orgAdmin = { orgRole: 'admin' as const, workspaceRole: 'admin' as const }
    const workspaceAdmin = { orgRole: 'member' as const, workspaceRole: 'admin' as const }
    expect(canManageVerifierAlerts(orgAdmin, { isDefault: true })).toBe(true)
    expect(canManageVerifierAlerts(workspaceAdmin, { isDefault: true })).toBe(false)
    expect(canManageVerifierAlerts(orgAdmin, { isDefault: false })).toBe(false)
    expect(qk.alerts('ws', true)).not.toEqual(qk.alerts('ws', false))
    expect(qk.alertDeliveries('ws', true)).not.toEqual(qk.alertDeliveries('ws', false))
    const verifiers = { events: ['balance' as const, 'verifier' as const] }
    expect([destinationLocked(verifiers, false), destinationLocked(verifiers, true), destinationLocked({ events: ['balance'] }, false)]).toEqual([true, false, false])
  })
})
