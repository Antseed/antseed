import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, isApiError, type ApiClient, type UsageFilter } from '../api'
import type { AlertsConfig, Workspace } from '../api/types'
import { isDepositPending } from './channels'

/**
 * Query keys. One key holds one shape: the first segment groups a resource
 * (so `invalidateQueries({ queryKey: ['workspaces'] })` refreshes all of
 * them), the second names the shape. Never cache a projection (e.g. only a
 * workspace's routing policy) under a full object's key: select it instead.
 */
const alertsScope = (workspaceId: string) => ['alerts', workspaceId] as const
const alertsKey = (workspaceId: string, includeVerifier = false) => [...alertsScope(workspaceId), includeVerifier ? 'verifier' : 'workspace'] as const

export const qk = {
  /** Every query of one resource group, for invalidation. */
  group: (name: 'workspaces' | 'members' | 'keys' | 'requests' | 'routing' | 'presets' | 'channels' | 'invites') => [name] as const,
  me: ['me'] as const,
  authConfig: ['auth-config'] as const,
  status: ['status'] as const,
  update: ['update'] as const,
  settings: ['settings'] as const,
  branding: ['branding'] as const,
  /** Client-only: a buyer restart pending after the Withdraw form turned auto-sweep off. */
  sweepRestart: ['settings', 'sweep-restart'] as const,
  workspaces: ['workspaces', 'list'] as const,
  workspace: (workspaceId: string) => ['workspaces', 'detail', workspaceId] as const,
  workspaceMembers: (workspaceId: string) => ['workspaces', 'members', workspaceId] as const,
  members: ['members', 'list'] as const,
  invites: ['invites'] as const,
  keys: (filter: object) => ['keys', 'list', filter] as const,
  usage: (filter: object) => ['usage', filter] as const,
  requests: (filter: object) => ['requests', 'list', filter] as const,
  request: (tag: string) => ['requests', 'detail', tag] as const,
  audit: (filter: object) => ['audit', filter] as const,
  wallet: (workspaceId: string) => ['wallet', workspaceId] as const,
  deposits: (workspaceId: string) => ['deposits', workspaceId] as const,
  billingProfile: (workspaceId: string) => ['billing-profile', workspaceId] as const,
  statements: (workspaceId: string) => ['statements', workspaceId] as const,
  alertsScope,
  alerts: alertsKey,
  alertDeliveries: (workspaceId: string, includeVerifier = false) => [...alertsKey(workspaceId, includeVerifier), 'deliveries'] as const,
  statement: (workspaceId: string, period: string) => ['statements', workspaceId, period] as const,
  channels: (workspaceId: string, all: boolean) => ['channels', workspaceId, all] as const,
  /** Authorized-wallet status of every workspace the viewer can open (markers). */
  operators: ['wallet-operators'] as const,
  rewards: (workspaceId: string) => ['rewards', workspaceId] as const,
  freeTier: (workspaceId: string) => ['free-tier', workspaceId] as const,
  /** Under `freeTier`, so adding or removing a code re-reads it. */
  freeTierStake: (workspaceId: string) => ['free-tier', workspaceId, 'stake'] as const,
  chain: ['chain'] as const,
  chatModels: (workspaceId: string) => ['chat-models', workspaceId] as const,
  chatContext: (workspaceId: string) => ['chat-context', workspaceId] as const,
  chatThreads: (workspaceId: string) => ['chat-threads', workspaceId] as const,
  chatThread: (workspaceId: string, threadId: string) => ['chat-thread', workspaceId, threadId] as const,
  peers: ['peers'] as const,
  models: ['models'] as const,
  routers: ['routers'] as const,
  favorites: ['favorites'] as const,
  peerLists: ['peer-lists'] as const,
  gatewayPolicy: ['routing', 'gateway'] as const,
  buyerLimits: ['routing', 'buyer-limits'] as const,
  routePreview: (query: object) => ['routing', 'preview', query] as const,
  presets: (workspaceId: string | null) => ['presets', workspaceId] as const,
  adminTokens: ['admin-tokens'] as const,
  sellerStatus: ['seller', 'status'] as const,
  sellerEvents: ['seller', 'events'] as const,
  sellerUsage: (days: number) => ['seller', 'usage', days] as const,
  sellerWorkers: ['seller', 'workers'] as const,
  sellerSettings: ['seller', 'settings'] as const,
  sellerMarket: ['seller', 'market'] as const,
  sellerReputation: ['seller', 'reputation'] as const,
  sellerPromote: ['seller', 'promote'] as const,
  sellerCard: ['seller', 'card'] as const,
  sellerLogs: (query: object) => ['seller', 'logs', query] as const,
  sellerLog: (id: string) => ['seller', 'log', id] as const,
}

/** Every resource group a routing-policy change can affect, including the chat's own route preview. */
export const POLICY_GROUPS = ['routing', 'workspaces', 'members', 'keys', 'presets', 'chat-route-preview'] as const

export function workspaceQuery(workspaceId: string, client: ApiClient = api) {
  return { queryKey: qk.workspace(workspaceId), queryFn: (): Promise<Workspace> => client.workspaces.get(workspaceId) }
}

export function useWorkspace(workspaceId: string, enabled = true) {
  return useQuery({ ...workspaceQuery(workspaceId), enabled })
}

export function usePeers(enabled = true) {
  return useQuery({ queryKey: qk.peers, queryFn: api.network.peers, staleTime: 30_000, enabled })
}

const ROUTERS_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000

/** Peer ids of the routing services that ranked requests in this scope over the last 90 days, most spend first. */
export function useUsedRouters(scope: UsageFilter) {
  return useQuery({
    queryKey: qk.usage({ ...scope, groupBy: 'router', routersUsed: true }),
    queryFn: async () => {
      const report = await api.usage.report({ ...scope, groupBy: 'router', from: Date.now() - ROUTERS_LOOKBACK_MS })
      return report.groups.map((group) => group.group).filter((peerId) => peerId !== '')
    },
    staleTime: 60_000,
  })
}

/** Every model on the network, with the sellers offering it. */
export function useModels(enabled = true) {
  return useQuery({ queryKey: qk.models, queryFn: api.network.models, staleTime: 30_000, enabled })
}

/** Every routing service on the network. An older gateway has no list: no routers, not an error. */
export function useRouters() {
  return useQuery({ queryKey: qk.routers, queryFn: () => api.network.routers().catch(() => []), staleTime: 30_000 })
}

/** The caller's starred model and router ids, oldest first; empty when the gateway keeps none (an older one, or an admin token). */
export function useFavorites() {
  return useQuery({ queryKey: qk.favorites, queryFn: () => api.favorites.list().then((body) => body.models).catch(() => [] as string[]), staleTime: 60_000 })
}

/** Stars or unstars a model or router, showing the change at once and undoing it if the save fails. */
export function useToggleFavorite() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, favorite }: { id: string; favorite: boolean }) => (favorite ? api.favorites.add(id) : api.favorites.remove(id)),
    onMutate: async ({ id, favorite }) => {
      await queryClient.cancelQueries({ queryKey: qk.favorites })
      const previous = queryClient.getQueryData<string[]>(qk.favorites)
      queryClient.setQueryData<string[]>(qk.favorites, (current = []) =>
        favorite ? [...current.filter((entry) => entry !== id), id] : current.filter((entry) => entry !== id))
      return { previous }
    },
    onError: (_error, _input, context) => { if (context?.previous) queryClient.setQueryData(qk.favorites, context.previous) },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: qk.favorites }) },
  })
}

export function usePeerLists(enabled = true) {
  return useQuery({ queryKey: qk.peerLists, queryFn: api.network.peerLists, staleTime: 30_000, enabled })
}

export function useWorkspaces() {
  return useQuery({ queryKey: qk.workspaces, queryFn: api.workspaces.list })
}

export function useWorkspaceMembers(workspaceId: string, enabled = true) {
  return useQuery({ queryKey: qk.workspaceMembers(workspaceId), queryFn: () => api.workspaces.members(workspaceId), enabled })
}

export function useMembers(enabled = true) {
  return useQuery({ queryKey: qk.members, queryFn: api.members.list, enabled })
}

export function useInvites() {
  return useQuery({ queryKey: qk.invites, queryFn: api.invites.list })
}

export function useKeys(filter: { workspace?: string; member?: string }, enabled = true) {
  return useQuery({ queryKey: qk.keys(filter), queryFn: () => api.keys.list(filter), enabled })
}

export function usePresets(workspaceId: string, enabled = true) {
  return useQuery({ queryKey: qk.presets(workspaceId), queryFn: () => api.presets.list(workspaceId), enabled })
}

export function useWallet(workspaceId: string, enabled = true) {
  return useQuery({
    queryKey: qk.wallet(workspaceId),
    queryFn: () => api.wallet.get(workspaceId),
    enabled,
    // While a payment is moving into the credits, check again until it lands, so nobody has to reload.
    refetchInterval: (query) => (query.state.data && isDepositPending(query.state.data) ? 5_000 : false),
  })
}

export function useGatewayPolicy() {
  return useQuery({ queryKey: qk.gatewayPolicy, queryFn: api.network.gatewayPolicy })
}

export function useBuyerLimits() {
  return useQuery({ queryKey: qk.buyerLimits, queryFn: api.network.buyerLimits })
}

export function useAdminTokens() {
  return useQuery({ queryKey: qk.adminTokens, queryFn: api.adminTokens.list })
}

export function useMe(enabled = true) {
  return useQuery({ queryKey: qk.me, queryFn: api.auth.me, enabled })
}

export function useAuthConfig(enabled = true) {
  return useQuery({ queryKey: qk.authConfig, queryFn: api.auth.config, enabled })
}

/** The operator's name and logo, refreshed on focus and every 5 minutes since another admin can change them. Older gateways and the seller dashboard answer 404: Antseed's own then. */
export function useBranding() {
  return useQuery({ queryKey: qk.branding, queryFn: api.settings.branding, staleTime: 60_000, refetchOnWindowFocus: true, refetchInterval: 5 * 60_000 })
}

export function useStatus() {
  return useQuery({ queryKey: qk.status, queryFn: api.settings.status, refetchInterval: 30_000 })
}

export const ALERTS_VERIFIER_POLL_MS = 60_000
export const ALERTS_VERIFIER_REDISCOVER_MS = 5 * 60_000

/** True when an alerts error means access was rejected or the workspace is gone, not a transient refresh blip. */
export function isTerminalAlertsError(error: unknown): boolean {
  return isApiError(error) && (error.status === 401 || error.status === 403 || error.status === 404)
}

/**
 * Poll every minute while a verifier is present, slower when a current gateway explicitly reports none
 * or when the initial request fails with a transient error (so a verifier started later or a gateway
 * recovering from an outage still appears), and stop on older gateways that omit `verifierAvailable`,
 * for a viewer who may not see the verifier, or after auth/permission/not-found errors.
 */
export function alertsRefetchInterval(
  data: Pick<AlertsConfig, 'canManageVerifier' | 'verifierAvailable'> | undefined,
  error?: unknown,
): number | false {
  if (isTerminalAlertsError(error) || data?.canManageVerifier === false) return false
  if (data?.verifierAvailable === true) return ALERTS_VERIFIER_POLL_MS
  if (data?.verifierAvailable === false) return ALERTS_VERIFIER_REDISCOVER_MS
  if (data === undefined && error) return ALERTS_VERIFIER_REDISCOVER_MS
  return false
}

export function alertsConfigQueryOptions(
  workspaceId: string,
  includeVerifier = false,
  enabled = true,
  fetchAlerts: (id: string, includeVerifier: boolean) => Promise<AlertsConfig> = api.alerts.get,
) {
  return queryOptions({
    queryKey: qk.alerts(workspaceId, includeVerifier),
    queryFn: () => fetchAlerts(workspaceId, includeVerifier),
    enabled,
    refetchInterval: (query) => alertsRefetchInterval(query.state.data, query.state.error),
  })
}

export function alertDeliveriesQueryOptions(
  workspaceId: string,
  includeVerifier = false,
  fetchDeliveries: (id: string, includeVerifier: boolean) => ReturnType<typeof api.alerts.deliveries> = api.alerts.deliveries,
) {
  return queryOptions({
    queryKey: qk.alertDeliveries(workspaceId, includeVerifier),
    queryFn: () => fetchDeliveries(workspaceId, includeVerifier),
    refetchInterval: 30_000,
  })
}

/** A workspace's alert setup (workspace admins); polls every minute with a verifier, slower without one on current gateways. */
export function useAlertsConfig(workspaceId: string, includeVerifier = false, enabled = true) {
  return useQuery(alertsConfigQueryOptions(workspaceId, includeVerifier, enabled))
}

/** A workspace's recent alert deliveries, scoped to the viewer's current verifier access. */
export function useAlertDeliveries(workspaceId: string, includeVerifier = false) {
  return useQuery(alertDeliveriesQueryOptions(workspaceId, includeVerifier))
}

/** Antseed updates (org admins): polls fast while an update runs, so the console notices the restart. */
export function useUpdate(enabled = true) {
  return useQuery({
    queryKey: qk.update,
    queryFn: api.update.get,
    enabled,
    retry: false,
    refetchInterval: (query) => {
      const progress = query.state.data?.progress?.state
      return progress === 'requested' || progress === 'running' ? 2_000 : 10 * 60_000
    },
  })
}

export function useChain(enabled = true) {
  return useQuery({ queryKey: qk.chain, queryFn: api.wallet.chain, staleTime: Infinity, enabled })
}

/** Every model offered on the network, for model pickers. */
export function modelsFromPeers(peers: Array<{ services: Array<{ service: string }> }> | undefined): string[] {
  const models = new Set<string>()
  for (const peer of peers ?? []) for (const service of peer.services) models.add(service.service)
  return [...models].sort()
}

/** The seller on this host. `live` polls every 10 s for the Seller page; the nav only needs it once. */
export function useSellerStatus(enabled = true, live = false) {
  return useQuery({ queryKey: qk.sellerStatus, queryFn: api.seller.status, enabled, refetchInterval: enabled && live ? 10_000 : false, staleTime: live ? 5_000 : 60_000 })
}

export function useSellerEvents(enabled = true) {
  return useQuery({ queryKey: qk.sellerEvents, queryFn: () => api.seller.events(100), enabled, refetchInterval: 30_000 })
}

export function useSellerUsage(days: number, enabled = true) {
  return useQuery({ queryKey: qk.sellerUsage(days), queryFn: () => api.seller.usage(days), enabled, refetchInterval: 60_000 })
}

export function useSellerWorkers(enabled = true) {
  return useQuery({ queryKey: qk.sellerWorkers, queryFn: api.seller.workers, enabled, refetchInterval: 15_000 })
}

export function useSellerSettings(enabled = true) {
  return useQuery({ queryKey: qk.sellerSettings, queryFn: api.seller.settings, enabled })
}

/** Polls faster while the server is still loading the network snapshot in the background. */
const whileRefreshing = (data: { network: { refreshing: boolean } } | undefined) => (data?.network.refreshing ? 3_000 : 60_000)

export function useSellerMarket(enabled = true) {
  return useQuery({ queryKey: qk.sellerMarket, queryFn: () => api.seller.market(), enabled, refetchInterval: (query) => whileRefreshing(query.state.data) })
}

export function useSellerReputation(enabled = true) {
  return useQuery({
    queryKey: qk.sellerReputation, queryFn: () => api.seller.reputation(), enabled,
    // The on-chain standing also loads in the background: poll until it is in (or failed).
    refetchInterval: (query) => (query.state.data && !query.state.data.standing && !query.state.data.standingError ? 3_000 : whileRefreshing(query.state.data)),
  })
}

export function useSellerPromote(enabled = true) {
  // The trust score and verification checks load in the background: poll until they are in, then slowly (a failed load retries on a read).
  return useQuery({ queryKey: qk.sellerPromote, queryFn: api.seller.promote, enabled, refetchInterval: (query) => (query.state.data?.pending ? 3_000 : 60_000) })
}

/** Keyed by the trust score it shows, so a score that comes in later redraws it. */
export function useSellerCard(trustScore: number | null, enabled = true) {
  return useQuery({ queryKey: [...qk.sellerCard, trustScore], queryFn: api.seller.card, enabled, placeholderData: (previous) => previous })
}
