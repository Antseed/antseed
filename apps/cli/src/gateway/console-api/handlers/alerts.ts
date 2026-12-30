/**
 * A workspace's alerts (rules in `services/alerts.ts`, sending in `alerts/`).
 * Workspace admins only: destinations carry webhook URLs and bot tokens.
 */
import { emailConfigured } from '../../alerts/channels.js'
import {
  alertDeliveryView, alertDestinationView, alertSettingsView, createAlertDestination, deleteAlertDestination,
  requireManageableAlertDestination, rotateAlertSigningSecret, updateAlertDestination, updateAlertSettings,
} from '../../services/alerts.js'
import { canAccessVerifierAlerts, requestActor, requireWorkspaceAccess } from '../access.js'
import type { ConsoleDeps } from '../deps.js'
import type { WorkspaceRecord } from '../../store.js'
import { ConsoleError, respond, type ConsoleRequest, type ConsoleRouter } from '../router.js'
import { asObject } from '../serialize.js'
import type { AlertDelivery, AlertDestination, AlertDestinationCreated, AlertDestinationInput, AlertsConfig, AlertSettings, AlertSettingsInput, AlertTestResult } from '../types.js'

export function registerAlertRoutes(router: ConsoleRouter, deps: ConsoleDeps): void {
  const { store } = deps

  const workspace = (request: ConsoleRequest) => {
    const id = request.params['id'] ?? ''
    requireWorkspaceAccess(store, request.principal, id, 'admin')
    const found = store.getWorkspace(id)
    if (!found) throw new ConsoleError(404, 'not_found', 'Workspace not found.')
    return found
  }

  /** What the caller may do with verifier alerts, checked on every request. */
  const destinationAccess = (request: ConsoleRequest, ws: WorkspaceRecord) => ({ allowVerifier: canAccessVerifierAlerts(store, request.principal, ws) })

  /** The same for a read. `?verifier=omit` leaves verifier data out whatever the role: a console that asks as a workspace admin caches the answer as one. */
  const readAccess = (request: ConsoleRequest, ws: WorkspaceRecord) => (
    request.query.get('verifier') === 'omit' ? { allowVerifier: false } : destinationAccess(request, ws)
  )

  router.add('GET', '/workspaces/:id/alerts', async (request): Promise<AlertsConfig> => {
    const ws = workspace(request)
    const { allowVerifier } = readAccess(request, ws)
    const verifier = allowVerifier ? (await deps.alerts?.verifier?.() ?? null) : null
    return {
      settings: alertSettingsView(store.getAlertSettings(ws.id), { allowVerifier }),
      destinations: store.listAlertDestinations(ws.id).map((record) => alertDestinationView(record, { includeVerifierStatus: allowVerifier })),
      emailAvailable: deps.alerts ? deps.alerts.emailConfigured() : emailConfigured(process.env),
      canManageVerifier: allowVerifier,
      verifierAvailable: allowVerifier && verifier !== null,
      verifier,
    }
  })

  router.add('PUT', '/workspaces/:id/alerts/settings', async (request): Promise<AlertSettings> => {
    const ws = workspace(request)
    return updateAlertSettings(deps, requestActor(deps, request), ws, asObject(request.body) as Partial<AlertSettingsInput>, destinationAccess(request, ws))
  })

  router.add('POST', '/workspaces/:id/alerts/destinations', async (request) => {
    const ws = workspace(request)
    const created: AlertDestinationCreated = createAlertDestination(
      deps, requestActor(deps, request), ws, asObject(request.body) as Partial<AlertDestinationInput>,
      destinationAccess(request, ws),
    )
    return respond(201, created)
  })

  router.add('PATCH', '/workspaces/:id/alerts/destinations/:dest', async (request): Promise<AlertDestination> => {
    const ws = workspace(request)
    return updateAlertDestination(
      deps, requestActor(deps, request), ws, request.params['dest'] ?? '', asObject(request.body) as Partial<AlertDestinationInput>,
      destinationAccess(request, ws),
    )
  })

  router.add('POST', '/workspaces/:id/alerts/destinations/:dest/rotate-secret', async (request): Promise<AlertDestinationCreated> => {
    const ws = workspace(request)
    return rotateAlertSigningSecret(
      deps, requestActor(deps, request), ws, request.params['dest'] ?? '',
      destinationAccess(request, ws),
    )
  })

  router.add('POST', '/workspaces/:id/alerts/destinations/:dest/test', async (request): Promise<AlertTestResult> => {
    const ws = workspace(request)
    const destination = requireManageableAlertDestination(
      deps, ws, request.params['dest'] ?? '',
      destinationAccess(request, ws),
    )
    if (!deps.alerts) throw new ConsoleError(503, 'alerts_unavailable', 'Alerts are not running in this gateway.')
    return deps.alerts.sendTest(destination)
  })

  router.add('DELETE', '/workspaces/:id/alerts/destinations/:dest', async (request): Promise<{ ok: true }> => {
    const ws = workspace(request)
    deleteAlertDestination(
      deps, requestActor(deps, request), ws, request.params['dest'] ?? '',
      destinationAccess(request, ws),
    )
    return { ok: true }
  })

  router.add('GET', '/workspaces/:id/alerts/deliveries', async (request): Promise<AlertDelivery[]> => {
    const ws = workspace(request)
    const { allowVerifier } = readAccess(request, ws)
    return store.listAlertDeliveries(ws.id, { includeVerifier: allowVerifier }).map(alertDeliveryView)
  })
}
