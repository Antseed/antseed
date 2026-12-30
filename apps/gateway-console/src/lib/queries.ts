import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type ApiClient, type UsageFilter } from '../api'
import type { Wallet, Workspace } from '../api/types'
import { isDepositPending, isPendingExact } from './channels'
import { usdcToBaseUnits } from './format'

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

/**
 * A workspace's channels, asked for again while the chain has not confirmed all of them or a reserve can still land.
 * With the wallet, always, as it is; `exact` says whether figures worked out from both are. The gateway reads the two apart,
 * so they must show the same balance, last changed at the same time: a top-up settles and reserves again without changing what is reserved.
 */
export function channelsQuery(workspaceId: string, all: boolean, wallet?: Pick<Wallet, 'available' | 'reserved' | 'lastActivityAt' | 'stale'>) {
  const balance = wallet && [usdcToBaseUnits(wallet.available), usdcToBaseUnits(wallet.reserved), wallet.lastActivityAt].filter((part) => part !== undefined).join(' ')
  return queryOptions({
    queryKey: qk.channels(workspaceId, all),
    queryFn: () => api.wallet.channels(workspaceId, all),
    refetchInterval: ({ state: { data } }) => (data?.unconfirmed ? 5_000 : wallet || data?.landing ? 30_000 : false),
    select: (data) => ({ ...data, exact: !data.unconfirmed && !data.landing && wallet !== undefined && !wallet.stale && (data.balance ?? balance) === balance && isPendingExact(data.channels, wallet.reserved) }),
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

/** A workspace's alert setup (workspace admins), read again every minute where a verifier runs. */
export function useAlertsConfig(workspaceId: string, includeVerifier = false, enabled = true) {
  return useQuery({
    queryKey: qk.alerts(workspaceId, includeVerifier),
    queryFn: () => api.alerts.get(workspaceId),
    enabled,
    refetchInterval: (query) => (query.state.data?.verifierAvailable ? 60_000 : false),
  })
}

/** A workspace's recent alert deliveries, kept apart by whether the viewer may see the verifier's. */
export function useAlertDeliveries(workspaceId: string, includeVerifier = false) {
  return useQuery({ queryKey: qk.alertDeliveries(workspaceId, includeVerifier), queryFn: () => api.alerts.deliveries(workspaceId), refetchInterval: 30_000 })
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
