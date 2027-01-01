import type {
  DaemonStateSnapshot,
  GatewayStatus,
  LogEvent,
  RuntimeProcessState,
} from '../types/bridge';
import type { ChatMessage } from '../ui/components/chat/chat-shared';
import type { ChatModel, ChatPermissionMode, GatewayPrivacyMode, RawChatAttachment, TeePolicyBlock, ToolApprovalRequest } from '../types/bridge';
import type { ChatPrivacyRecord } from '../modules/chat/private-history';

/** A queued draft that a privacy check refused, and why. */
export type RefusedDraft = { id: string; conversationId: string; text: string; attachments: RawChatAttachment[]; mode: 'text' | 'image'; reason: string };

export type BadgeTone = 'active' | 'idle' | 'warn' | 'bad';

export type BadgeState = {
  tone: BadgeTone;
  label: string;
};

export type PeerEntry = {
  peerId: string;
  displayName: string | null;
  host: string;
  port: number;
  providers: string[];
  services: string[];
  /** Services this peer serves for $0 per its fetched pricing matrix — empty
      until the peer's metadata has actually been resolved. */
  freeServices: string[];
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  capacityMsgPerHour: number;
  reputation: number;
  onChainReputationScore: number | null;
  lastSeen: number;
  lastReachedAt: number | null;
  source: string;
  online: boolean;
};

export type ConfigFormData = {
  proxyPort: number;
  peerRefreshIntervalMs: number;
  maxInputUsdPerMillion: number;
  maxOutputUsdPerMillion: number;
  minRep: number;
  disableMetadataV2Services: boolean;
  paymentMethod: string;
  devMode: boolean;
  cryptoChainId: string;
};

export type RendererUiState = {
  // --- Process / runtime state ---
  processes: RuntimeProcessState[];
  /** The gateway's last health probe; null until the first poll answers. */
  gatewayStatus: GatewayStatus | null;
  daemonState: DaemonStateSnapshot | null;

  // --- Runtime display ---
  connectBadge: BadgeState;

  // --- Logs ---
  logs: LogEvent[];

  // --- Network reachability alert ---
  /** 'blocked' = internet up but DHT unreachable (firewall/VPN dropping UDP);
      'no-peers' = on the DHT but discovery sweeps keep coming back empty. */
  networkAlert: 'none' | 'no-internet' | 'blocked' | 'no-peers';
  /** Live DHT routing-table size from the buyer's status poll — the first
      network signal that moves during startup, so the setup screen can show
      bootstrap progress before any peer or service is discovered. */
  dhtNodeCount: number;

  // --- Overview display ---
  ovPeers: string;
  ovDhtHealth: string;
  ovServiceCount: string;

  // --- Peers display ---
  lastPeers: PeerEntry[];
  lastDebugKey: string;

  // --- Connection display ---
  connectionMeta: BadgeState;
  connectionStatus: string;
  connectionNetwork: string;
  connectionSources: string;
  connectionNotes: string;

  // --- Config display ---
  configMessage: { text: string; type: 'success' | 'error' | 'info' } | null;
  configFormData: ConfigFormData | null;
  configSaving: boolean;
  devMode: boolean;

  // --- Credits / Payments ---
  /** Unreserved deposits — what a new channel reserve or a withdrawal draws on.
      Payment gating reads this; the headline balance does not. */
  creditsAvailableUsdc: string;
  creditsReservedUsdc: string;
  /** Everything on deposit (available + reserved). */
  creditsTotalUsdc: string;
  /** Signed but not yet settled on-chain — spent in every sense but the ledger's. */
  creditsPendingUsdc: string;
  /** Deposits minus pending spend; used for spending and low-funds decisions. */
  creditsSpendableUsdc: string;
  /** USDC waiting in the buyer wallet before it can be swept into deposits. */
  creditsWalletUsdc: string;
  /** Spendable deposits plus wallet USDC. Used by balance headlines. */
  creditsTotalOwnedUsdc: string;
  creditsCreditLimitUsdc: string;
  /** Contract floor for the first deposit (net of the relay fee). */
  creditsMinFirstDepositUsdc: string;
  /** Relay fee taken from each wallet sweep into credits. */
  creditsDepositFeeUsdc: string;
  /** False until the deposits balance has been read; the amounts are placeholders until then. */
  creditsBalanceKnown: boolean;
  creditsEvmAddress: string | null;
  creditsOperatorAddress: string | null;

  // --- Agent access / tool approval ---
  chatPermissionMode: ChatPermissionMode;
  chatToolApprovalRequests: ToolApprovalRequest[];
  chatToolApprovalRequest: ToolApprovalRequest | null;

  // --- Chat display ---
  chatActiveConversation: string | null;
  chatOpeningConversationId: string | null;
  chatConversations: unknown[];
  chatConversationsLoaded: boolean;
  chatMessages: unknown[];
  /** The chat `chatMessages` was read from: not the open one while that is loading, or when its read failed. */
  chatMessagesConversationId: string | null;
  chatStreamingMessage: ChatMessage | null;
  chatSending: boolean;
  chatSendingConversationId: string | null;
  /** IDs of all conversations currently running a request, across the whole app. */
  chatSendingConversationIds: string[];
  /** Chats with a message sent under Sealed or Private (failed sends too), with the strictest of them; kept across launches. */
  chatPrivacyByConversation: ChatPrivacyRecord;
  chatError: string | null;
  /**
   * The last request failed because the gateway could not pay for it (HTTP
   * 402 / insufficient funds). Rendered as a calm notice, not an error;
   * `canAddFunds` is false for a key spend limit, which funding won't lift.
   */
  chatFundsNotice: { message: string; canAddFunds: boolean } | null;
  /**
   * The last request was refused because no seller of `model` met the TEE level it asked for (`block.promptSent`: an
   * earlier step of it may have gone out). `modelChanged`: the chat is on another model since, and Try again uses that one.
   */
  /** `pinned`: it went to one seller alone, and only that one refused it. */
  chatTeeNotice: { model: string; block: TeePolicyBlock; modelChanged?: true; pinned?: boolean } | null;
  /** Prompts taken back before they went out, by chat, for the composer to show again. */
  chatUnsentDrafts: Record<string, string>;
  /** Queued drafts whose privacy check refused them, oldest first: each waits for the user to try it again or remove it. */
  chatRefusedDrafts: RefusedDraft[];
  /** Gateway models for the chat picker, one row per model id. */
  chatModels: ChatModel[];
  /** The privacy mode `chatModels`' sellers and prices are for; null when not known. */
  chatModelsPrivacyMode: GatewayPrivacyMode | null;
  chatModelsLoading: boolean;
  /** Why the last model list failed (gateway unreachable, 401, not configured); null when it loaded. */
  chatModelsError: string | null;
  /** Text model the composer sends with: the open conversation's, else the new-chat default. */
  chatSelectedModelId: string;
  /** Image model picked in the dropdown; while set, Send generates an image. */
  chatImageModelId: string | null;
  chatInputDisabled: boolean;
  chatSendDisabled: boolean;
  chatAbortVisible: boolean;

  // --- Browser preview ---
  browserPreviewUrl: string | null;
  browserPreviewRequestId: number;
  chatWorkspacePath: string;
  chatWorkspaceDefaultPath: string;
  /** A first message is still creating its chat, which takes the current workspace: it can't change until then. */
  chatWorkspaceLocked: boolean;

  // --- Streaming indicator ---
  chatWaitingForStream: boolean;
  chatThinkingPhase: string | null;
  /** When the open chat's request started (ms); the walking ant's timer counts from it. */
  chatThinkingStartedAt: number | null;
  /**
   * Since when the open chat's request has waited on its provider for output
   * (ms): from each agent turn's start until that turn's first non-blank text
   * or reasoning delta, or the start of a tool call. Null before the first
   * turn (the send's own steps, like a privacy switch, are not the
   * provider's), once output arrives, or with no request.
   */
  chatProviderWaitStartedAt: number | null;
  /**
   * Advances each time a request finishes with a reply (text or image) in
   * the open chat, not when it is stopped, fails or is cut off. It is never
   * reset, so it carries across chat switches: Studio's box ant looks happy
   * when it advances, and the number itself means nothing.
   */
  chatReplyCompletionVersion: number;

  // --- First-run setup ---
  appSetupStatusKnown: boolean;
  appSetupNeeded: boolean;
  appSetupComplete: boolean;
  appSetupStep: string;
};

const MAX_LOGS = 2000;

export function createInitialUiState(): RendererUiState {
  return {
    // Process / runtime
    processes: [],
    gatewayStatus: null,
    daemonState: null,

    // Runtime display
    connectBadge: { tone: 'bad', label: 'Stopped' },

    // Logs
    logs: [],

    // Network reachability alert
    networkAlert: 'none',
    dhtNodeCount: 0,

    // Overview
    ovPeers: '0',
    ovDhtHealth: 'Down',
    ovServiceCount: '0',

    // Peers
    lastPeers: [],
    lastDebugKey: '',

    // Connection
    connectionMeta: { tone: 'idle', label: 'No data' },
    connectionStatus: 'No status data.',
    connectionNetwork: 'No network stats.',
    connectionSources: 'No data source info.',
    connectionNotes: 'No notes.',

    // Config
    configMessage: null,
    configFormData: null,
    configSaving: false,
    devMode: false,

    // Credits / Payments
    creditsAvailableUsdc: '0',
    creditsReservedUsdc: '0',
    creditsTotalUsdc: '0',
    creditsPendingUsdc: '0',
    creditsSpendableUsdc: '0',
    creditsWalletUsdc: '0',
    creditsTotalOwnedUsdc: '0',
    creditsCreditLimitUsdc: '0',
    creditsMinFirstDepositUsdc: '1',
    creditsDepositFeeUsdc: '0.05',
    creditsBalanceKnown: false,
    creditsEvmAddress: null,
    creditsOperatorAddress: null,

    // Agent access / tool approval
    chatPermissionMode: 'manual',
    chatToolApprovalRequests: [],
    chatToolApprovalRequest: null,

    // Chat
    chatActiveConversation: null,
    chatOpeningConversationId: null,
    chatConversations: [],
    chatConversationsLoaded: false,
    chatMessages: [],
    chatMessagesConversationId: null,
    chatStreamingMessage: null,
    chatSending: false,
    chatSendingConversationId: null,
    chatSendingConversationIds: [],
    chatPrivacyByConversation: {},
    chatError: null,
    chatFundsNotice: null,
    chatTeeNotice: null,
    chatUnsentDrafts: {},
    chatRefusedDrafts: [],
    chatModels: [],
    chatModelsPrivacyMode: null,
    chatModelsLoading: false,
    chatModelsError: null,
    chatSelectedModelId: '',
    chatImageModelId: null,
    chatInputDisabled: false,
    chatSendDisabled: false,
    chatAbortVisible: false,

    // Browser preview
    browserPreviewUrl: null,
    browserPreviewRequestId: 0,
    chatWorkspacePath: '',
    chatWorkspaceDefaultPath: '',
    chatWorkspaceLocked: false,

    // Streaming indicator
    chatWaitingForStream: false,
    chatThinkingPhase: null,
    chatThinkingStartedAt: null,
    chatProviderWaitStartedAt: null,
    chatReplyCompletionVersion: 0,

    // First-run setup
    appSetupStatusKnown: false,
    appSetupNeeded: false,
    appSetupComplete: false,
    appSetupStep: '',
  };
}

export function appendLogEntry(state: RendererUiState, entry: LogEvent): void {
  state.logs = [...state.logs.slice(-(MAX_LOGS - 1)), entry];
}

export function replaceLogEntries(state: RendererUiState, entries: LogEvent[]): void {
  state.logs = entries.slice(-MAX_LOGS);
}
