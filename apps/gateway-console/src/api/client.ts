import type {
  AdminToken, AlertDelivery, AlertDestination, AlertDestinationCreated, AlertDestinationInput, AlertsConfig, AlertSettings, AlertSettingsInput, AlertTestResult, ApiKey, ApiKeyInput, AuditEntry, AuthConfig, BillingProfile, BillingProfileInput, Branding, BuyerLimits, BuyerSettingsInput, Channel, ChainInfo, DepositConfirmation, DepositWatch, Enrollment,
  GatewayStatus, GatewayUpdate, Invite, InviteInput, Member, MemberInput, MeResponse, ObservabilitySettings, OperatorAuthorization, OperatorState, WorkspaceOperatorSummary, ChatContext, ChatModel, ChatThread, ChatThreadDetail, FavoriteModels, NetworkModel, NetworkRouter, Peer, PeerList, Preset,
  FreeTierSharing, FreeTierStake, PurchaseStatement, RequestDetail, RequestLogEntry, Rewards, RoutePreview, RoutingPolicy, SellerAlertSettings, SellerAlertsPatch, SellerEventView, SellerLogDetail, SellerLogPage, SellerLogQuery, SellerMarket, SellerPromote, SellerReputation, SellerRestartView, SellerSettings, SellerVerificationsInput, SellerSettingsPatch, SellerStatus, SellerUsage, SellerWorkers, Settings, TelegramChat, SpendLimits, StatementSummary, UsageGroupBy, UsageReport, Wallet, Workspace,
  WorkspaceInput, WorkspaceRole,
} from './types'

export const API_BASE = '/console/api'
export const CSRF_HEADER = 'x-antseed-console'

/** An error response from the console API, `{ error: { code, message } }` plus the HTTP status. */
export class ConsoleApiError extends Error {
  /** The whole error body; some errors carry more than code and message (e.g. 409 `narrowed` returns the effective key). */
  readonly details: Record<string, unknown>
  constructor(readonly status: number, readonly code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ConsoleApiError'
    this.details = details
  }
}

export function isApiError(error: unknown, code?: string): error is ConsoleApiError {
  return error instanceof ConsoleApiError && (code === undefined || error.code === code)
}

/** Clearer copy for API error codes whose server message assumes too much context. */
export const ERROR_COPY: Record<string, string> = {
  buyer_policy_unsupported: 'The buyer behind this gateway cannot apply routing policies yet. Update Antseed on the buyer host and restart it.',
  restart_unsupported: 'The buyer cannot restart itself here. The change is saved; restart the buyer yourself to apply it.',
  reauth_required: 'For this action, sign in again first.',
  config_unreadable: 'The gateway could not read the buyer configuration file, so nothing was changed. Check the file on the gateway host.',
  operator_not_yours: 'That wallet is not one of your sign-in methods. Add it as a sign-in method first, then authorize it.',
  reauth_wrong_member: 'That passkey or wallet belongs to someone else. Confirm with one of your own sign-in methods.',
  reauth_unavailable: 'You are signed in through Cloudflare Access, which cannot confirm this action. Sign in with a passkey or wallet instead (add one under Your sign-in methods first if you have none), then retry.',
  access_reauth_required: 'Your Cloudflare Access sign-in is more than 5 minutes old. Sign out of Cloudflare Access, sign in again, then retry.',
  reauth_other_credential: 'Confirm with a different passkey or wallet than the one you are making the operator, then retry.',
  session_required: 'Only an organization admin signed in to the console can change the export endpoint or content logging. Management tokens cannot.',
  otlp_headers_required: 'You changed the endpoint, so the saved header values are not sent to it. Enter the header values again.',
  empty_allow_list: 'This allow list is empty, so no seller could serve. Confirm to save it anyway.',
  last_credential: 'You cannot remove your only sign-in method, or you could not sign in again. Add another passkey or wallet first.',
  credential_exists: 'This passkey or wallet is already registered.',
  update_unsupported: 'This gateway cannot update itself from the console. Run the update command on its host.',
  update_in_progress: 'An update is already running. Try again when it is done.',
  max_keys_reached: 'You already have as many keys as you are allowed. Revoke one, or ask an admin to raise your limit.',
}

export function errorMessage(error: unknown): string {
  if (error instanceof ConsoleApiError && Object.hasOwn(ERROR_COPY, error.code)) return ERROR_COPY[error.code]!
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'Something went wrong.'
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Policy writes: an allow list that lets no seller serve is refused (400
 * `empty_allow_list`) unless `confirmEmpty`; a policy or limit asking for
 * more than the levels above allow is refused (409 `narrowed`, nothing
 * stored) unless `acceptNarrowed`.
 */
export interface SaveOptions { confirmEmpty?: boolean; acceptNarrowed?: boolean }

export function withConfirm<T extends object>(body: T, options?: SaveOptions): T {
  return {
    ...body,
    ...(options?.confirmEmpty ? { confirmEmpty: true } : {}),
    ...(options?.acceptNarrowed ? { acceptNarrowed: true } : {}),
  }
}
type QueryValue = string | number | boolean | null | undefined
type Query = { [key: string]: QueryValue } | object

export function buildQuery(query: Query | undefined): string {
  if (!query) return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query) as Array<[string, QueryValue]>) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `?${text}` : ''
}

async function readError(response: Response): Promise<ConsoleApiError> {
  let code = `http_${response.status}`
  let message = response.statusText || `Request failed (${response.status})`
  let details: Record<string, unknown> = {}
  try {
    const body = await response.json() as { error?: { code?: unknown; message?: unknown } }
    if (body?.error && typeof body.error.code === 'string') code = body.error.code
    if (body?.error && typeof body.error.message === 'string') message = body.error.message
    if (body && typeof body === 'object') details = { ...(body.error as object), ...body }
  } catch { /* not JSON */ }
  return new ConsoleApiError(response.status, code, message, details)
}

export interface RequestOptions {
  query?: Query
  body?: unknown
  onResponse?: (response: Response) => void
}

/** One typed client for every console API route. Mutations carry the CSRF header. */
export function createApiClient(fetchImpl: FetchLike = (input, init) => fetch(input, init), base = API_BASE) {
  async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' }
    const mutating = method !== 'GET' && method !== 'HEAD'
    if (mutating) headers[CSRF_HEADER] = '1'
    let body: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }
    let response: Response
    try {
      response = await fetchImpl(`${base}${path}${buildQuery(options.query)}`, { method, headers, body, credentials: 'same-origin' })
    } catch {
      throw new ConsoleApiError(0, 'network_error', 'Could not reach the gateway.')
    }
    if (!response.ok) throw await readError(response)
    options.onResponse?.(response)
    if (response.status === 204) return undefined as T
    const type = response.headers.get('content-type') ?? ''
    if (!type.includes('json')) return await response.text() as T
    return await response.json() as T
  }

  const get = <T>(path: string, query?: Query) => request<T>('GET', path, { query })
  const post = <T>(path: string, body?: unknown) => request<T>('POST', path, { body: body ?? {} })
  const patch = <T>(path: string, body: unknown) => request<T>('PATCH', path, { body })
  const put = <T>(path: string, body: unknown) => request<T>('PUT', path, { body })
  const del = (path: string) => request<void>('DELETE', path)
  const id = encodeURIComponent

  return {
    request,
    auth: {
      config: () => get<AuthConfig>('/auth/config'),
      me: () => get<MeResponse>('/auth/me'),
      /** `antseed seller dashboard`: swaps the link's token for a session cookie. */
      sellerSession: (token: string) => post<void>('/auth/seller', { token }),
      setup: (token: string) => post<Enrollment>('/auth/setup', { token }),
      invite: (token: string) => post<Enrollment>('/auth/invite', { token }),
      passkeyRegisterOptions: (enrollment?: string) => post<unknown>('/auth/passkey/register/options', { enrollment }),
      passkeyRegisterVerify: (response: unknown, enrollment?: string) => post<MeResponse>('/auth/passkey/register/verify', { enrollment, response }),
      passkeyLoginOptions: () => post<unknown>('/auth/passkey/login/options', {}),
      passkeyLoginVerify: (response: unknown) => post<MeResponse>('/auth/passkey/login/verify', { response }),
      walletNonce: (address: string) => post<{ message: string }>('/auth/wallet/nonce', { address }),
      walletVerify: (message: string, signature: string, enrollment?: string) => post<MeResponse>('/auth/wallet/verify', { message, signature, enrollment }),
      oidcStartUrl: (enrollment?: string) => `${base}/auth/oidc/start${buildQuery({ enrollment })}`,
      /** Links the provider account to the signed-in member (needs a fresh sign-in; errors come back as /console/login?error=). */
      oidcLinkUrl: () => `${base}/auth/oidc/start?link=1`,
      reauthPasskeyOptions: () => post<unknown>('/auth/reauth/passkey/options', {}),
      reauthPasskeyVerify: (response: unknown) => post<MeResponse>('/auth/reauth/passkey/verify', { response }),
      reauthWalletNonce: (address: string) => post<{ message: string }>('/auth/reauth/wallet/nonce', { address }),
      reauthWalletVerify: (message: string, signature: string) => post<MeResponse>('/auth/reauth/wallet/verify', { message, signature }),
      apiKey: (key: string) => post<MeResponse>('/auth/api-key', { key }),
      logout: () => post<void>('/auth/logout'),
    },
    members: {
      list: () => get<Member[]>('/members'),
      update: (memberId: string, input: Partial<MemberInput>, options?: SaveOptions) => patch<Member>(`/members/${id(memberId)}`, withConfirm(input, options)),
      disable: (memberId: string) => post<Member>(`/members/${id(memberId)}/disable`),
      enable: (memberId: string) => post<Member>(`/members/${id(memberId)}/enable`),
      resendInvite: (memberId: string) => post<Invite>(`/members/${id(memberId)}/invite`),
      remove: (memberId: string) => del(`/members/${id(memberId)}`),
      removeCredential: (memberId: string, credentialId: string) => del(`/members/${id(memberId)}/credentials/${id(credentialId)}`),
    },
    invites: {
      list: () => get<Invite[]>('/invites'),
      create: (input: InviteInput) => post<Invite>('/invites', input),
      revoke: (inviteId: string) => del(`/invites/${id(inviteId)}`),
    },
    workspaces: {
      list: () => get<Workspace[]>('/workspaces'),
      get: (workspaceId: string) => get<Workspace>(`/workspaces/${id(workspaceId)}`),
      create: (input: WorkspaceInput, options?: SaveOptions) => post<Workspace>('/workspaces', withConfirm(input, options)),
      update: (workspaceId: string, input: WorkspacePatch, options?: SaveOptions) => patch<Workspace>(`/workspaces/${id(workspaceId)}`, withConfirm(input, options)),
      remove: (workspaceId: string) => del(`/workspaces/${id(workspaceId)}`),
      members: (workspaceId: string) => get<Array<{ member: Member; role: WorkspaceRole }>>(`/workspaces/${id(workspaceId)}/members`),
      setMember: (workspaceId: string, memberId: string, role: WorkspaceRole) => put<void>(`/workspaces/${id(workspaceId)}/members/${id(memberId)}`, { role }),
      removeMember: (workspaceId: string, memberId: string) => del(`/workspaces/${id(workspaceId)}/members/${id(memberId)}`),
    },
    keys: {
      list: (filter: { workspace?: string; member?: string } = {}) => get<ApiKey[]>('/keys', filter),
      create: (input: ApiKeyCreate, options?: SaveOptions) => post<{ key: ApiKey; secret: string }>('/keys', withConfirm(input, options)),
      /** May fail with 409 `narrowed` (details carry the effective key) when an owner's change was only partly applied. */
      update: (keyId: string, input: ApiKeyPatch, options?: SaveOptions) => patch<ApiKey>(`/keys/${id(keyId)}`, withConfirm(input, options)),
      rotate: (keyId: string) => post<{ key: ApiKey; secret: string }>(`/keys/${id(keyId)}/rotate`),
      revoke: (keyId: string) => post<ApiKey>(`/keys/${id(keyId)}/revoke`),
    },
    alerts: {
      get: (workspaceId: string) => get<AlertsConfig>(`/workspaces/${id(workspaceId)}/alerts`),
      saveSettings: (workspaceId: string, settings: AlertSettingsInput) => put<AlertSettings>(`/workspaces/${id(workspaceId)}/alerts/settings`, settings),
      createDestination: (workspaceId: string, input: AlertDestinationInput) => post<AlertDestinationCreated>(`/workspaces/${id(workspaceId)}/alerts/destinations`, input),
      updateDestination: (workspaceId: string, destinationId: string, changes: Partial<AlertDestinationInput>) =>
        patch<AlertDestination>(`/workspaces/${id(workspaceId)}/alerts/destinations/${id(destinationId)}`, changes),
      /** Webhooks: a new signing secret, shown once; the old one stops verifying. */
      rotateSecret: (workspaceId: string, destinationId: string) => post<AlertDestinationCreated>(`/workspaces/${id(workspaceId)}/alerts/destinations/${id(destinationId)}/rotate-secret`),
      test: (workspaceId: string, destinationId: string) => post<AlertTestResult>(`/workspaces/${id(workspaceId)}/alerts/destinations/${id(destinationId)}/test`),
      deleteDestination: (workspaceId: string, destinationId: string) => request<{ ok: true }>('DELETE', `/workspaces/${id(workspaceId)}/alerts/destinations/${id(destinationId)}`),
      deliveries: (workspaceId: string) => get<AlertDelivery[]>(`/workspaces/${id(workspaceId)}/alerts/deliveries`),
    },
    adminTokens: {
      list: () => get<AdminToken[]>('/admin-tokens'),
      /** `expiresInDays` defaults to 90 on the gateway; null (never) is owners only. */
      create: (label: string, scope: AdminToken['scope'], expiresInDays?: number | null) =>
        post<{ token: AdminToken; secret: string }>('/admin-tokens', { label, scope, ...(expiresInDays !== undefined ? { expiresInDays } : {}) }),
      revoke: (tokenId: string) => del(`/admin-tokens/${id(tokenId)}`),
    },
    usage: {
      /** `splitBy` adds per-group splits (e.g. per day, per model) in the same request. */
      report: (filter: UsageFilter & { groupBy?: UsageGroupBy; splitBy?: UsageGroupBy }) => get<UsageReport>('/usage', filter),
      requests: (filter: RequestQuery & { before?: string; limit?: number }) =>
        get<{ requests: RequestLogEntry[]; nextBefore: string | null }>('/requests', filter),
      request: (tag: string) => get<RequestDetail>(`/requests/${id(tag)}`),
      exportUrl: (filter: RequestQuery & { groupBy?: UsageGroupBy }) => `${base}/usage/export.csv${buildQuery(filter)}`,
    },
    favorites: {
      /** Model and router ids the caller starred, oldest first. */
      list: () => get<FavoriteModels>('/favorites'),
      add: (model: string) => request<void>('PUT', `/favorites/${id(model)}`),
      remove: (model: string) => del(`/favorites/${id(model)}`),
    },
    audit: {
      list: (filter: AuditQuery & { before?: string; limit?: number }) => get<{ entries: AuditEntry[]; nextBefore: string | null }>('/audit', filter),
    },
    wallet: {
      get: (workspaceId: string) => get<Wallet>(`/workspaces/${id(workspaceId)}/wallet`),
      cardLink: (workspaceId: string, amountUsd: number, provider: 'crossmint' | 'stripe') =>
        post<{ url: string }>(`/workspaces/${id(workspaceId)}/wallet/card-link`, { amountUsd, provider }),
      watch: (workspaceId: string, mode: 'active' | 'background') => post<DepositWatch>(`/workspaces/${id(workspaceId)}/wallet/watch`, { mode }),
      /** Deposits credited to the workspace wallet, with their approval (deposit confirmations). */
      deposits: (workspaceId: string) => get<DepositConfirmation[]>(`/workspaces/${id(workspaceId)}/deposits`),
      addDeposit: (workspaceId: string, txHash: string) => post<DepositConfirmation>(`/workspaces/${id(workspaceId)}/deposits`, { txHash }),
      approveDeposit: (workspaceId: string, txHash: string, note: string | null) =>
        put<DepositConfirmation>(`/workspaces/${id(workspaceId)}/deposits/${id(txHash)}/approval`, { note }),
      unapproveDeposit: (workspaceId: string, txHash: string) =>
        request<DepositConfirmation>('DELETE', `/workspaces/${id(workspaceId)}/deposits/${id(txHash)}/approval`),
      /** The company the workspace buys for, printed on its purchase statements; null when not set. */
      billingProfile: (workspaceId: string) => get<BillingProfile | null>(`/workspaces/${id(workspaceId)}/billing-profile`),
      setBillingProfile: (workspaceId: string, profile: BillingProfileInput) => put<BillingProfile>(`/workspaces/${id(workspaceId)}/billing-profile`, profile),
      deleteBillingProfile: (workspaceId: string) => request<{ ok: true }>('DELETE', `/workspaces/${id(workspaceId)}/billing-profile`),
      /** Monthly purchase statements, newest first. */
      statements: (workspaceId: string) => get<StatementSummary[]>(`/workspaces/${id(workspaceId)}/statements`),
      statement: (workspaceId: string, period: string) => get<PurchaseStatement>(`/workspaces/${id(workspaceId)}/statements/${id(period)}`),
      /** The authorized wallet (AntseedDeposits operator); `fresh` re-reads the chain (the gateway throttles it). */
      operator: (workspaceId: string, fresh = false) =>
        get<OperatorState>(`/workspaces/${id(workspaceId)}/wallet/operator`, { fresh: fresh ? 1 : undefined }),
      /** Authorized-wallet status of every workspace the caller can open (cached reads). */
      operators: () => get<WorkspaceOperatorSummary[]>('/wallet/operators'),
      /** Re-read after a confirmed transaction; the gateway audits a change the chain confirms. */
      operatorSync: (workspaceId: string, txHash?: string | null) =>
        post<OperatorState>(`/workspaces/${id(workspaceId)}/wallet/operator/sync`, txHash ? { txHash } : {}),
      /** Org owners only, after a fresh sign-in (`reauth_required` otherwise). */
      operatorAuth: (workspaceId: string, operator: string) =>
        post<OperatorAuthorization>(`/workspaces/${id(workspaceId)}/wallet/operator-auth`, { operator }),
      /** `fresh` re-reads the channels from the chain now (after a close request or withdrawal). */
      channels: async (workspaceId: string, all = false, fresh = false) => {
        /** `balance`: what the wallet had when they were read; absent without open ones and from an older gateway. */
        const read: { unconfirmed: boolean; landing: boolean; balance?: string } = { unconfirmed: false, landing: false }
        const channels = await request<Channel[]>('GET', `/workspaces/${id(workspaceId)}/channels`, {
          query: { all: all ? 1 : undefined, fresh: fresh ? 1 : undefined },
          onResponse: ({ headers }) => {
            const balance = headers.get('x-antseed-channels-balance')
            Object.assign(read, { unconfirmed: headers.has('x-antseed-channels-unconfirmed'), landing: headers.has('x-antseed-channels-landing'), ...(balance ? { balance } : {}) })
          },
        })
        return { channels, ...read }
      },
      closeChannel: (workspaceId: string, peerId: string, channelId: string) => post<{ ok: true }>(`/workspaces/${id(workspaceId)}/channels/close`, { peerId, channelId }),
      /** `fresh` re-reads the rewards from the chain now (after a claim). */
      rewards: (workspaceId: string, fresh = false) =>
        get<Rewards>(`/workspaces/${id(workspaceId)}/rewards`, { fresh: fresh ? 1 : undefined }),
      /** Stakers sharing their stake with the workspace buyer for staked free-tier allowances. */
      freeTier: (workspaceId: string) => get<FreeTierSharing>(`/workspaces/${id(workspaceId)}/free-tier`),
      freeTierStake: (workspaceId: string) => get<FreeTierStake>(`/workspaces/${id(workspaceId)}/free-tier/stake`),
      addFreeTierCode: (workspaceId: string, code: string) => post<FreeTierSharing>(`/workspaces/${id(workspaceId)}/free-tier`, { code }),
      removeFreeTierStaker: (workspaceId: string, staker: string) =>
        request<FreeTierSharing>('DELETE', `/workspaces/${id(workspaceId)}/free-tier/${id(staker)}`),
      chain: () => get<ChainInfo>('/chain'),
    },
    chat: {
      /** Text models for the chat, tool-capable first, each with the peers offering it. */
      models: (workspaceId: string) => get<ChatModel[]>('/chat/models', { workspace: workspaceId }),
      /** The API key that pays for the caller's chat in the workspace, with its limits and usage. */
      context: (workspaceId: string) => get<ChatContext>('/chat/context', { workspace: workspaceId }),
      /** The caller's conversations in the workspace, newest first. */
      threads: (workspaceId: string) => get<ChatThread[]>('/chat/threads', { workspace: workspaceId }),
      thread: (workspaceId: string, threadId: string) => get<ChatThreadDetail>(`/chat/threads/${id(threadId)}`, { workspace: workspaceId }),
      deleteThread: (workspaceId: string, threadId: string) => del(`/chat/threads/${id(threadId)}${buildQuery({ workspace: workspaceId })}`),
    },
    network: {
      peers: () => get<Peer[]>('/peers'),
      /** Every model on the network, unfiltered, with the sellers offering it. */
      models: () => get<NetworkModel[]>('/models'),
      /** Every routing service on the network, one per seller offering it. */
      routers: () => get<NetworkRouter[]>('/routers'),
      routePreview: (query: { model: string; workspace?: string; key?: string; member?: string; preset?: string }) => get<RoutePreview>('/route-preview', query),
      /** Org admins: forget what the buyer has seen of a seller, so automatic routing gives it a fresh start. */
      resetSellerHistory: (peerId: string) => post<{ ok: true }>('/routing/seller-history/reset', { peerId }),
      gatewayPolicy: () => get<RoutingPolicy>('/routing'),
      buyerLimits: () => get<BuyerLimits>('/routing/buyer-limits'),
      /** The body is the policy itself, so save flags go in the query string. */
      setGatewayPolicy: (policy: RoutingPolicy, options?: SaveOptions) => request<RoutingPolicy>('PUT', '/routing', {
        body: policy, query: { confirmEmpty: options?.confirmEmpty ? 1 : undefined, acceptNarrowed: options?.acceptNarrowed ? 1 : undefined },
      }),
      peerLists: () => get<PeerList[]>('/peer-lists'),
      createPeerList: (input: PeerListInput) => post<PeerList>('/peer-lists', input),
      updatePeerList: (listId: string, input: Partial<PeerListInput>) => patch<PeerList>(`/peer-lists/${id(listId)}`, input),
      removePeerList: (listId: string) => del(`/peer-lists/${id(listId)}`),
    },
    presets: {
      list: (workspace?: string) => get<Preset[]>('/presets', { workspace }),
      create: (input: PresetInput, options?: SaveOptions) => post<Preset>('/presets', withConfirm(input, options)),
      update: (presetId: string, input: Partial<PresetInput>, options?: SaveOptions) => patch<Preset>(`/presets/${id(presetId)}`, withConfirm(input, options)),
      remove: (presetId: string) => del(`/presets/${id(presetId)}`),
    },
    /** A seller on the gateway host (org admins), or the seller `antseed seller dashboard` serves. */
    seller: {
      status: () => get<SellerStatus>('/seller/status'),
      events: (limit = 100) => get<{ events: SellerEventView[] }>('/seller/events', { limit }),
      usage: (days = 14) => get<SellerUsage>('/seller/usage', { days }),
      workers: () => get<SellerWorkers>('/seller/workers'),
      settings: () => get<SellerSettingsResponse>('/seller/settings'),
      updateSettings: (input: SellerSettingsPatch) => patch<SellerSettingsResponse & { changed: string[] }>('/seller/settings', input),
      /** Drops the settings saved from the dashboard over a read-only config.json. */
      resetOverrides: () => request<SellerSettingsResponse>('DELETE', '/seller/settings/overrides'),
      /** Stops the seller cleanly; its supervisor starts it again with the saved settings. */
      restart: () => post<{ restarting: true }>('/seller/restart'),
      updateAlerts: (input: SellerAlertsPatch) => patch<SellerSettingsResponse & { changed: string[] }>('/seller/alerts', input),
      testAlert: (channel: 'telegram' | 'webhook') => post<{ sent: string[]; errors: string[] }>('/seller/alerts/test', { channel }),
      telegramChats: (botToken?: string) => post<{ chats: TelegramChat[] }>('/seller/alerts/telegram/chats', botToken ? { botToken } : {}),
      market: (refresh = false) => get<SellerMarket>('/seller/market', { refresh: refresh ? 1 : undefined }),
      reputation: (refresh = false) => get<SellerReputation>('/seller/reputation', { refresh: refresh ? 1 : undefined }),
      promote: () => get<SellerPromote>('/seller/promote'),
      /** The shareable seller card, SVG text (rendered by the same service the CLI uses). */
      card: () => get<string>('/seller/promote/card'),
      logs: (query: SellerLogQuery) => get<SellerLogPage>('/seller/logs', {
        cursor: query.cursor ?? undefined, limit: query.limit, service: query.service ?? undefined, buyer: query.buyer ?? undefined,
        from: query.from ?? undefined, errors: query.errorsOnly ? 1 : undefined,
      }),
      logDetail: (id: string) => get<SellerLogDetail>(`/seller/logs/${encodeURIComponent(id)}`),
      checkVerifications: () => post<SellerPromote>('/seller/promote/check'),
      saveVerifications: (input: SellerVerificationsInput) => put<SellerPromote>('/seller/promote/verifications', input),
    },
    settings: {
      status: () => get<GatewayStatus>('/status'),
      get: () => get<Settings>('/settings'),
      updateBuyer: (input: BuyerSettingsInput) => patch<SettingsResult>('/settings/buyer', input),
      setObservability: (input: ObservabilitySettings) => put<SettingsResult>('/settings/observability', input),
      setTelemetry: (enabled: boolean) => put<SettingsResult>('/settings/telemetry', { enabled }),
      /** Public: the sign-in page shows it too. */
      branding: () => get<Branding>('/branding'),
      setBranding: (input: Branding) => put<Branding>('/settings/branding', input),
    },
    update: {
      get: () => get<GatewayUpdate>('/update'),
      check: () => post<GatewayUpdate>('/update/check'),
      /** `download` fetches the new version; `install` switches to it and restarts. */
      apply: (action: 'download' | 'install') => post<GatewayUpdate>('/update', { action }),
    },
  }
}

export interface UsageFilter {
  workspace?: string
  key?: string
  member?: string
  /** Only requests this routing service ranked (its peer id). */
  router?: string
  from?: number
  to?: number
}

export interface RequestQuery extends UsageFilter {
  model?: string
  status?: string
  /** Free-text search over model, key, end user, path and error. */
  q?: string
}

export interface AuditQuery {
  actor?: string
  action?: string
}

/** PATCH /workspaces/:id. `orgRoutingPolicy` and `limits` are set by org admins only. */
export type WorkspacePatch = Partial<WorkspaceInput>

/** Settings writes may report that the buyer needs a restart to pick the change up. */
export type SettingsResult = Settings & { restartRequired?: boolean }

export interface PeerListInput {
  name: string
  description: string | null
  peerIds: string[]
}

export type PresetInput = Pick<Preset, 'slug' | 'name' | 'workspaceId' | 'model' | 'routingPolicy' | 'systemPrompt' | 'params'>

/**
 * A key has two restriction layers: the admin layer (`limits`,
 * `routingPolicy`; workspace admins) and the owner layer (`ownerLimits`,
 * `ownerRoutingPolicy`; the key's owner). Both apply. Gateways without the
 * owner layer omit those fields.
 */
export interface KeyOwnerLayer {
  ownerLimits?: SpendLimits
  ownerRoutingPolicy?: RoutingPolicy | null
}
export type KeyWithLayers = ApiKey & KeyOwnerLayer
export type ApiKeyCreate = ApiKeyInput & KeyOwnerLayer
export type ApiKeyPatch = Partial<ApiKeyInput> & KeyOwnerLayer

export function hasOwnerLayer(key: ApiKey | null | undefined): key is KeyWithLayers {
  return !!key && 'ownerRoutingPolicy' in key
}

export interface SellerSettingsResponse { settings: SellerSettings; alerts: SellerAlertSettings; restart: SellerRestartView }

export type ApiClient = ReturnType<typeof createApiClient>
