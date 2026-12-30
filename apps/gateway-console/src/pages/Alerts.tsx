import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, DataTable, Modal, TextField, useToast } from '@antseed/ui'
import { api, errorMessage } from '../api'
import type { AlertDelivery, AlertDestination, AlertsConfig, AlertSettings, VerifierAlertSummary } from '../api/types'
import { useConsole } from '../app/context'
import { Icon } from '../components/icons'
import { Badge, CodeBlock, ConfirmDialog, EmptyState, ErrorAlert, Mono, PageHeader, Panel, QueryView, SecretReveal, Segmented, SelectField, Switch } from '../components/ui'
import {
  ALERT_GROUPS, alertGroupsFor, alertSettingsDraft, alertSettingsErrors, alertSettingsInput, destinationChanges, destinationLocked, destinationReady, EMPTY_DESTINATION, KIND_LABELS,
  newDestinationInput, openDestination, permittedDraft, REPEAT_OPTIONS, TARGET_FIELD, verifierStatusText, WEBHOOK_VERIFY_SNIPPET, type AlertSettingsDraft, type DestinationDraft,
} from '../lib/alerts'
import { isTerminalAlertsError } from '../lib/api-errors'
import { formatDateTime, formatRelative } from '../lib/format'
import { useConsoleMutation } from '../lib/mutations'
import { canManageVerifierAlerts } from '../lib/nav'
import { qk, useAlertDeliveries, useAlertsConfig } from '../lib/queries'

/** The verifier on the gateway's host: one line, then what needs its operator. */
function VerifierStatus({ verifier }: { verifier: VerifierAlertSummary }) {
  const status = verifierStatusText(verifier)
  const details = [
    verifier.epoch === null ? null : `epoch ${verifier.epoch}`,
    verifier.lastTickAt === null ? null : `last tick ${formatRelative(verifier.lastTickAt)}`,
  ].filter(Boolean).join(' · ')
  const hasIssues = verifier.issues.length > 0
  const dotClass = hasIssues ? 'gc-attention' : (verifier.notStarted || verifier.idle || verifier.unmonitored) ? 'gc-attention gc-attention--idle' : 'gc-attention gc-attention--ok'
  return (
    <div className="gc-stack gc-stack--tight gc-verifier-status" role="status">
      <span className={`gc-status-line gc-status-line--${hasIssues ? 'attention' : 'ok'}`}>
        <span className={dotClass} aria-hidden="true" />
        {status}
        {details && <span className="gc-fineprint">{details}</span>}
      </span>
      {!hasIssues && verifier.notStarted && (
        <span className="gc-verifier-status__text">Run antseed verifier watch to start auditing and submitting.</span>
      )}
      {verifier.unmonitored && (
        <span className="gc-verifier-status__text">This antseed verifier watch is from an older CLI, so nothing is alerted when it stops. Update the CLI and restart it.</span>
      )}
      {hasIssues && (
        <ul className="gc-list">
          {verifier.issues.map((issue) => (
            <li key={`${issue.code}:${issue.title}`} className="gc-verifier-status__text">{issue.title === status ? null : <strong>{issue.title}. </strong>}{issue.message}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Thresholds({ workspaceId, settings, verifierAvailable }: { workspaceId: string; settings: AlertSettings; verifierAvailable: boolean }) {
  const [draft, setDraft] = useState<AlertSettingsDraft>(() => alertSettingsDraft(settings))
  useEffect(() => setDraft(alertSettingsDraft(settings)), [settings])
  const errors = alertSettingsErrors(draft)
  const dirty = JSON.stringify(draft) !== JSON.stringify(alertSettingsDraft(settings))
  const save = useConsoleMutation({
    mutationFn: () => api.alerts.saveSettings(workspaceId, alertSettingsInput(draft)),
    invalidate: [qk.alertsScope(workspaceId)],
    toast: 'Alert settings saved',
  })
  const set = (field: keyof AlertSettingsDraft) => (value: string) => setDraft((current) => ({ ...current, [field]: value }))
  return (
    <Panel title="When to alert" description="Leave a field empty to turn that alert off. A spend limit that is reached always alerts.">
      <form className="gc-stack" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
        <div className="gc-grid gc-grid--2">
          <TextField label="Low credits below (USD)" inputMode="decimal" placeholder="e.g. 10" value={draft.lowBalanceUsd}
            onChange={(event) => set('lowBalanceUsd')(event.target.value)} error={errors.lowBalanceUsd}
            hint="Checked every few minutes against the credits the workspace wallet can spend." />
          <TextField label="Top up to (USD)" inputMode="decimal" placeholder="e.g. 50" value={draft.topupTargetUsd}
            onChange={(event) => set('topupTargetUsd')(event.target.value)} error={errors.topupTargetUsd}
            hint="Alerts suggest the amount that brings the credits back here; a webhook can send it." />
          <TextField label="Warn at % of a spend limit" inputMode="numeric" placeholder="e.g. 80" value={draft.limitWarnPercent}
            onChange={(event) => set('limitWarnPercent')(event.target.value)} error={errors.limitWarnPercent}
            hint="For every key, member and workspace limit in this workspace." />
          <SelectField label="Repeat an open alert" value={draft.repeatMinutes} onChange={set('repeatMinutes')} options={REPEAT_OPTIONS}
            hint="Until it is resolved, e.g. the credits are topped up." />
          {verifierAvailable && draft.verifierRepeatMinutes !== undefined && (
            <SelectField label="Repeat an open verifier alert" value={draft.verifierRepeatMinutes} onChange={set('verifierRepeatMinutes')} options={REPEAT_OPTIONS}
              hint="Until the verifier recovers. Only organization admins see and change this." />
          )}
        </div>
        {save.error ? <ErrorAlert error={save.error} title="Could not save" /> : null}
        <div className="gc-actions">
          <Button type="submit" disabled={!dirty || save.isPending || Object.keys(errors).length > 0}>Save</Button>
        </div>
      </form>
    </Panel>
  )
}

function DestinationDialog({ workspaceId, emailAvailable, canManageVerifier, verifierAvailable, editing, onClose, onSecret }: {
  workspaceId: string
  emailAvailable: boolean
  canManageVerifier: boolean
  verifierAvailable: boolean
  editing: AlertDestination | null
  onClose: () => void
  onSecret: (secret: string) => void
}) {
  const [typed, setDraft] = useState<DestinationDraft>(() => (editing
    ? { kind: editing.kind, label: editing.label, target: editing.kind === 'webhook' ? '' : editing.target, botToken: '', events: editing.events }
    : EMPTY_DESTINATION))
  const draft = permittedDraft(typed, canManageVerifier)
  // Dropped for good: access that comes back does not choose the verifier's alerts again.
  useEffect(() => { if (draft !== typed) setDraft(draft) }, [draft, typed])
  const field = TARGET_FIELD[draft.kind]
  const save = useConsoleMutation({
    mutationFn: async () => {
      if (editing) {
        await api.alerts.updateDestination(workspaceId, editing.id, destinationChanges(draft, editing))
        return null
      }
      const created = await api.alerts.createDestination(workspaceId, newDestinationInput(draft))
      return created.signingSecret
    },
    onSuccess: (secret) => {
      onClose()
      if (secret) onSecret(secret)
    },
    invalidate: [qk.alertsScope(workspaceId)],
    toast: editing ? 'Destination saved' : 'Destination added',
  })
  const toggle = (group: DestinationDraft['events'][number], on: boolean) =>
    setDraft((current) => ({ ...current, events: on ? [...current.events, group] : current.events.filter((entry) => entry !== group) }))
  return (
    <Modal isOpen onClose={onClose} title={editing ? `Edit ${editing.label}` : 'Add a destination'}>
      <form className="gc-stack" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
        {!editing && (
          <Segmented label="Destination type" value={draft.kind} onChange={(kind) => setDraft((current) => ({ ...current, kind, target: '' }))} options={[
            { value: 'webhook', label: 'Webhook' },
            { value: 'telegram', label: 'Telegram' },
            { value: 'email', label: 'Email', disabled: !emailAvailable, title: emailAvailable ? undefined : 'Set ANTSEED_GATEWAY_SMTP_URL and ANTSEED_GATEWAY_SMTP_FROM on the gateway host' },
          ]} />
        )}
        {!editing && !emailAvailable && (
          <p className="gc-fineprint">Email needs an SMTP server on the gateway host: set ANTSEED_GATEWAY_SMTP_URL and ANTSEED_GATEWAY_SMTP_FROM, then restart it.</p>
        )}
        <TextField label="Name" required value={draft.label} placeholder={draft.kind === 'webhook' ? 'e.g. Auto top-up' : 'e.g. Ops'}
          onChange={(event) => setDraft((current) => ({ ...current, label: event.target.value }))} />
        <TextField label={field.label} mono={draft.kind !== 'email'} required={!editing} value={draft.target} placeholder={editing?.kind === 'webhook' ? editing.target : field.placeholder}
          hint={editing?.kind === 'webhook' ? 'Leave empty to keep the saved URL.' : field.hint}
          onChange={(event) => setDraft((current) => ({ ...current, target: event.target.value }))} />
        {draft.kind === 'telegram' && (
          <TextField label="Bot token" mono type="password" autoComplete="off" required={!editing} value={draft.botToken}
            placeholder={editing?.secretHint ? `Saved (${editing.secretHint})` : '123456789:AA…'}
            hint={editing ? 'Leave empty to keep the saved token.' : 'Create a bot with @BotFather. The token stays on the gateway.'}
            onChange={(event) => setDraft((current) => ({ ...current, botToken: event.target.value }))} />
        )}
        <div className="gc-stack gc-stack--tight">
          {alertGroupsFor(verifierAvailable, editing?.events ?? [], draft.events).map((group) => (
            <Switch key={group.id} label={group.label} description={group.description} checked={draft.events.includes(group.id)}
              onChange={(on) => toggle(group.id, on)} />
          ))}
        </div>
        {save.error ? <ErrorAlert error={save.error} title="Could not save the destination" /> : null}
        <div className="gc-actions">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={save.isPending || !destinationReady(draft, editing !== null)}>{editing ? 'Save' : 'Add destination'}</Button>
        </div>
      </form>
    </Modal>
  )
}

function lastDelivery(destination: AlertDestination) {
  if (!destination.enabled) return <Badge>Paused</Badge>
  if (destination.lastError) return <span className="gc-fineprint" title={destination.lastError}>Failed: {destination.lastError}</span>
  if (destination.lastSentAt) return <span className="gc-fineprint">Sent {formatRelative(destination.lastSentAt)}</span>
  return <span className="gc-fineprint">Nothing sent yet</span>
}

function Destinations({ workspaceId, config, canManageVerifier }: { workspaceId: string; config: AlertsConfig; canManageVerifier: boolean }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [dialog, setDialog] = useState<{ editing: AlertDestination | null } | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<AlertDestination | null>(null)
  const [rotating, setRotating] = useState<AlertDestination | null>(null)
  // What is open is checked against the latest list and access: a dialog that may no longer be used closes.
  const editing = openDestination(dialog?.editing ?? null, config.destinations, canManageVerifier)
  const rotatingNow = openDestination(rotating, config.destinations, canManageVerifier)
  const deletingNow = openDestination(deleting, config.destinations, canManageVerifier)
  const shut = dialog?.editing && !editing ? dialog.editing : rotating && !rotatingNow ? rotating : deleting && !deletingNow ? deleting : null
  useEffect(() => {
    if (!shut) return
    setDialog(null)
    setRotating(null)
    setDeleting(null)
    toast(`${shut.label} was removed or can no longer be changed by you`)
  }, [shut, toast])
  const invalidate = [qk.alertsScope(workspaceId)]
  const onWriteError = (error: Error) => {
    toast(errorMessage(error), 'danger')
    void queryClient.invalidateQueries({ queryKey: qk.alertsScope(workspaceId) })
  }
  const test = useConsoleMutation({
    mutationFn: (destination: AlertDestination) => api.alerts.test(workspaceId, destination.id),
    onSuccess: (result, destination) => toast(result.ok ? `Test alert sent to ${destination.label}` : `Test to ${destination.label} failed: ${result.error}`, result.ok ? 'success' : 'danger'),
    onError: onWriteError,
    invalidate,
  })
  const enable = useConsoleMutation({
    mutationFn: (destination: AlertDestination) => api.alerts.updateDestination(workspaceId, destination.id, { enabled: !destination.enabled }),
    onError: onWriteError,
    invalidate,
  })
  const rotate = useConsoleMutation({
    mutationFn: (destination: AlertDestination) => api.alerts.rotateSecret(workspaceId, destination.id),
    onSuccess: (result) => { setRotating(null); setSecret(result.signingSecret) },
    invalidate,
  })
  const remove = useConsoleMutation({
    mutationFn: (destination: AlertDestination) => api.alerts.deleteDestination(workspaceId, destination.id),
    onSuccess: () => setDeleting(null),
    invalidate,
    toast: 'Destination removed',
  })
  return (
    <Panel flush title="Destinations" description="Where this workspace's alerts go. A webhook can trigger an automatic top-up."
      actions={<Button size="sm" variant="brand" leadingIcon={<Icon.plus size={14} />} onClick={() => setDialog({ editing: null })}>Add destination</Button>}>
      <DataTable<AlertDestination> label="Alert destinations" rows={config.destinations} rowKey={(row) => row.id} rowLabel={(row) => row.label}
        empty={<EmptyState icon={<Icon.alerts size={18} />} title="No destinations yet" body="Add a webhook, a Telegram chat or an email address to start getting alerts." />}
        actions={(row) => {
          const verifierLocked = destinationLocked(row, canManageVerifier)
          return [
            { label: 'Send a test alert', onSelect: () => test.mutate(row), disabled: verifierLocked || test.isPending || !row.enabled },
            { label: 'Edit', onSelect: () => setDialog({ editing: row }), disabled: verifierLocked },
            row.kind === 'webhook' && { label: 'New signing secret', onSelect: () => setRotating(row), disabled: verifierLocked },
            { label: row.enabled ? 'Pause' : 'Resume', onSelect: () => enable.mutate(row), disabled: verifierLocked },
            { label: 'Remove', tone: 'danger' as const, onSelect: () => setDeleting(row), disabled: verifierLocked },
          ]
        }}
        columns={[
          { key: 'label', header: 'Name', render: (row) => <span>{row.label} <Badge>{KIND_LABELS[row.kind]}</Badge></span> },
          { key: 'target', header: 'Sends to', secondary: true, render: (row) => <Mono>{row.target}</Mono> },
          { key: 'events', header: 'Alerts', render: (row) => ALERT_GROUPS.filter((group) => row.events.includes(group.id)).map((group) => group.label).join(', ') },
          { key: 'status', header: 'Last delivery', render: lastDelivery },
        ]} />
      {dialog && (editing || !dialog.editing) && (
        <DestinationDialog workspaceId={workspaceId} emailAvailable={config.emailAvailable} canManageVerifier={canManageVerifier}
          verifierAvailable={canManageVerifier && config.verifierAvailable === true} editing={editing}
          onClose={() => setDialog(null)} onSecret={setSecret} />
      )}
      <Modal isOpen={secret !== null} onClose={() => setSecret(null)} title="Webhook signing secret">
        {secret && (
          <div className="gc-stack">
            <SecretReveal secret={secret} />
            <p className="gc-fineprint">
              Each delivery carries an <code>x-antseed-signature</code> header. Check it before acting on an alert, for example before an automatic top-up:
            </p>
            <CodeBlock code={WEBHOOK_VERIFY_SNIPPET} />
            <div className="gc-actions"><Button onClick={() => setSecret(null)}>Done</Button></div>
          </div>
        )}
      </Modal>
      <ConfirmDialog isOpen={rotatingNow !== null} busy={rotate.isPending} error={rotate.error} onClose={() => setRotating(null)}
        onConfirm={() => rotatingNow && rotate.mutate(rotatingNow)} title="Make a new signing secret?" confirmLabel="Make new secret"
        body={`Deliveries to ${rotatingNow?.label ?? 'this webhook'} are signed with the new secret at once; the old one stops verifying.`} />
      <ConfirmDialog isOpen={deletingNow !== null} busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)}
        onConfirm={() => deletingNow && remove.mutate(deletingNow)} title="Remove this destination?" confirmLabel="Remove"
        body={`${deletingNow?.label ?? 'It'} stops getting alerts.`} />
    </Panel>
  )
}

const EVENT_LABELS: Record<string, string> = {
  'balance.low': 'Credits low',
  'balance.empty': 'Out of credits',
  'balance.ok': 'Credits topped up',
  'limit.near': 'Spend limit near',
  'limit.reached': 'Spend limit reached',
  'spend_tracking.down': 'Spend tracking down',
  'spend_tracking.ok': 'Spend tracking recovered',
  'verifier.stopped': 'Verifier stopped',
  'verifier.running': 'Verifier running again',
  'verifier.deposit_shortfall': 'Verifier deposit too low',
  'verifier.deposit_ok': 'Verifier deposit recovered',
  'verifier.gas_low': 'Auditor ETH low',
  'verifier.gas_out': 'Auditor out of ETH',
  'verifier.gas_ok': 'Auditor ETH topped up',
  'verifier.run_failed': 'Verifier run failed',
  'verifier.run_ok': 'Verifier runs recovered',
  'verifier.submit_failed': 'Verifier submit failed',
  'verifier.submit_ok': 'Verifier submits recovered',
  'verifier.deadline_risk': 'Verifier deadline close',
  'verifier.deadline_ok': 'Verifier deadline risk over',
  test: 'Test',
}

function Deliveries({ workspaceId, destinations, canManageVerifier }: {
  workspaceId: string
  destinations: AlertDestination[]
  canManageVerifier: boolean
}) {
  const deliveries = useAlertDeliveries(workspaceId, canManageVerifier)
  const names = new Map(destinations.map((destination) => [destination.id, destination.label]))
  return (
    <Panel flush title="Recent deliveries" description="The latest alerts sent from this workspace, with each retry.">
      <QueryView query={deliveries}>
        {(rows) => (
          <DataTable<AlertDelivery> label="Alert deliveries" rows={rows} rowKey={(row) => String(row.id)}
            empty={<EmptyState icon={<Icon.alerts size={18} />} title="No alerts sent yet" />}
            columns={[
              { key: 'at', header: 'Time', render: (row) => formatDateTime(row.at) },
              { key: 'event', header: 'Alert', render: (row) => <span title={row.summary}>{EVENT_LABELS[row.eventType] ?? row.eventType}</span> },
              { key: 'destination', header: 'Destination', secondary: true, render: (row) => names.get(row.destinationId) ?? 'Removed' },
              { key: 'result', header: 'Result', render: (row) => row.ok ? <Badge tone="success">Delivered</Badge> : <span className="gc-fineprint" title={row.error ?? ''}>Failed: {row.error}</span> },
            ]} />
        )}
      </QueryView>
    </Panel>
  )
}

export default function Alerts() {
  const { workspace, viewer } = useConsole()
  const canManageVerifier = canManageVerifierAlerts(viewer, workspace)
  const config = useAlertsConfig(workspace.id, canManageVerifier)
  return (
    <div className="gc-page">
      <PageHeader title="Alerts" description={`Hear about low credits and spend limits in ${workspace.name} before requests start failing.`} />
      <QueryView query={config} keepDataOnError={!isTerminalAlertsError(config.error)} refreshErrorTitle="Could not refresh alerts">
        {(data) => {
          const liveCanManageVerifier = canManageVerifier && data.canManageVerifier !== false
          return (
            <>
              {liveCanManageVerifier && data.verifierAvailable && data.verifier && <VerifierStatus verifier={data.verifier} />}
              <div className="gc-stack">
                <Destinations workspaceId={workspace.id} config={data} canManageVerifier={liveCanManageVerifier} />
                <Thresholds workspaceId={workspace.id} settings={data.settings} verifierAvailable={liveCanManageVerifier && data.verifierAvailable === true} />
                <Deliveries workspaceId={workspace.id} destinations={data.destinations} canManageVerifier={liveCanManageVerifier} />
              </div>
            </>
          )
        }}
      </QueryView>
    </div>
  )
}
