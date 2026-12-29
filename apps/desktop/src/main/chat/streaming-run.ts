/**
 * One turn of the chat agent: prompt in, streamed assistant reply out.
 *
 * Every model call goes to the gateway (`getGatewayEndpoint()`) as a plain
 * API client: base URL + bearer key + model id. The gateway picks sellers and
 * pays them; the chat only surfaces its errors (a 402 becomes the calm
 * "Add funds" notice in the renderer). The context object below is the
 * complete set of engine state this run touches.
 */
import { classifyReplyEndCandidate, REPLY_CUT_OFF_MESSAGE } from './stream-stop.js';
import { trackChatRun } from './served-peer.js';
import { lastServingSeller } from './auto-seller.js';
import { PendingRuns, registerActiveRun } from './pending-runs.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { AgentSessionEvent, ExtensionAPI, ToolDefinition } from '@mariozechner/pi-coding-agent';
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  SettingsManager,
} from '@mariozechner/pi-coding-agent';
import type { AssistantMessage, AssistantMessageEvent, Message, UserMessage } from '@mariozechner/pi-ai';
import { createBrowserPreviewTool, createStartDevServerTool } from './dev-tools.js';
import { webFetchTool } from './web-fetch.js';
import {
  createChatImagePathTool,
  createChatVideoPathTool,
  createShowMediaTool,
  GET_CHAT_IMAGE_PATH_TOOL_NAME,
  GET_CHAT_VIDEO_PATH_TOOL_NAME,
  resolveBundledChatSkillPaths,
  SHOW_MEDIA_TOOL_NAME,
} from './media-tools.js';
import { buildVprSystemPrompt } from './system-prompt.js';
import {
  classifyChatStreamFailure,
  cancelFreeTierRetry,
  formatChatStreamStopForLog,
  toGatewayStopReason,
  type ChatStreamStopReason,
} from './stream-stop.js';
import {
  allowToolForModel,
  effectiveToolApprovalDecision,
  getModelPermissionMode,
  isToolAllowedForModel,
  normalizePermissionMode,
  type ChatPermissionMode,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from './permissions.js';
import {
  effectivePermissionMode,
  describeToolApproval,
  isToolCallPreapproved,
  requiresToolApproval,
} from './tool-policy.js';
import {
  buildAttachmentPromptText,
  extractAttachmentImages,
  type PreparedChatAttachment,
} from './attachments/prepare.js';
import { getCurrentChatWorkspaceDir } from './workspace.js';
import { normalizeServiceId } from './normalize.js';
import { asErrorMessage } from '../utils.js';
import {
  GATEWAY_PROVIDER_ID,
  chatTokenLimits,
  justRefusedAsTooLong,
  lastTextReply,
  makeGatewayModel,
  needsSummary,
  planSummary,
  repliesSinceSummary,
  setChatModel,
  type ChatModel,
} from './gateway-model.js';
import { joinPinnedModel, modelAcceptsImages, modelReasons, normalizeSellerId, routeModeOf, splitPinnedModel } from '../../shared/pinned-model.js';
import { cutReplyGuard } from './cut-reply-guard.js';
import { endedBy, registerGatewayProvider } from './gateway-provider.js';
import { createGatewayBashTool } from './gateway-bash-tool.js';
import { grantShellGateway } from './gateway-shell-relay.js';
import { resolveSystemPrompt } from './system-prompt.js';
import { sessionServiceId } from './legacy-seller-pin.js';
import {
  convertAssistantMessageForUi,
  convertUserMessageForUi,
  extractToolCallFromPartial,
  isToolArgumentsObject,
  mergeAssistantMessagesForUi,
  parseAssistantMetaFromSessionEvent,
  toToolOutputString,
} from './message-projection.js';
import { CHAT_AGENT_DIR, PiConversationStore } from './conversation-store.js';
import {
  attemptCountBucket,
  classifyServiceCategory,
  durationBucket,
  httpStatusBucket,
  modelPricingSnapshot,
  offerPricingKind,
  offersAvailableBucket,
  publicModelId,
  secsSinceAppStartBucket,
  telemetryHttpStatus,
  ttftBucket,
  type TelemetryEventProperties,
} from '../telemetry/events.js';
import {
  chatFailureHttpStatus,
  classifyChatFailureReason,
  classifyChatRequestFailure,
} from '../telemetry/classify.js';
import {
  generateConversationTitleWithModel,
  getMessageText,
  shouldGenerateConversationTitleForSession,
} from './conversation-title.js';
import type { AiChatMessage, AiMessageMeta } from './conversation-types.js';
import type { ActiveRun, ChatStreamErrorPayload } from './engine-types.js';
import type { GatewayEndpoint } from '../gateway/service.js';
import { passPrivacyGate, requiresPrivate, type PrivacyGate } from './privacy-gate.js';
import type { ChatAiStreamDonePayload, OutgoingPrivacy, UnfinishedReplyReason } from '../../shared/chat-gateway-types.js';
import { runEventEmitter, sendTagOf } from './send-options.js';

/** What a stopped run's tools answer instead of running. */
const STOPPED = 'Stopped by the user.';

/** What the engine knows about a gateway model, for one send. */
export type ResolvedChatModel = {
  /** Null when the gateway's list could not be read or does not list the id. */
  model: ChatModel | null;
  /** Seller offers the gateway reported for the model (telemetry pricing only). */
  offers: Parameters<typeof modelPricingSnapshot>[0];
  /** In Auto, the seller the chat asks the gateway to prefer (its protocol is the model's `protocol`). */
  preferredPeerId: string | null;
};

/**
 * Everything a streaming run reaches for outside its own arguments. Passing it
 * explicitly keeps the run honest about the engine state it mutates.
 */
export type StreamingRunContext = {
  /** A seller's display name, when the model list has it. */
  sellerName: (peerId: string) => string | null;
  /** Waits out a privacy switch and says which mode a send goes out under. */
  privacy?: PrivacyGate;
  store: PiConversationStore;
  activeRunsByConversation: Map<string, ActiveRun>;
  /**
   * Runs still in preflight (privacy gate, gateway, model, session setup),
   * before they are an ActiveRun. Abort cancels these too, so a Stop during
   * preflight keeps the prompt from going out.
   */
  pendingRuns?: PendingRuns;
  configPath: string;
  sendToRenderer: (channel: string, payload: unknown) => void;
  appendSystemLog: (line: string) => void;
  getEndpoint: () => Promise<GatewayEndpoint>;
  /** `lastSeller`: the seller that answered the chat last, preferred again in Auto. */
  resolveModel: (endpoint: GatewayEndpoint, modelId: string, lastSeller?: string | null) => Promise<ResolvedChatModel>;
  requestToolApproval: (request: ToolApprovalRequest) => Promise<ToolApprovalDecision>;
  emitChatStreamError: (payload: ChatStreamErrorPayload) => void;
  clearActiveRun: (run: ActiveRun | null) => void;
  abortAndClearActiveRun: (run: ActiveRun | null) => Promise<void>;
  recordFirstChatStarted?: StreamingRunContextTelemetry['recordFirstChatStarted'];
  recordChatRequestStarted?: StreamingRunContextTelemetry['recordChatRequestStarted'];
  recordChatRequestFinished?: StreamingRunContextTelemetry['recordChatRequestFinished'];
  getChatSendTelemetryContext?: StreamingRunContextTelemetry['getChatSendTelemetryContext'];
  recordPremiumBlocked?: StreamingRunContextTelemetry['recordPremiumBlocked'];
};

type StreamingRunContextTelemetry = Pick<
  import('./engine-types.js').RegisterPiChatHandlersOptions,
  | 'recordFirstChatStarted'
  | 'recordChatRequestStarted'
  | 'recordChatRequestFinished'
  | 'getChatSendTelemetryContext'
  | 'recordPremiumBlocked'
>;

export type StreamingRunResult = { ok: boolean; error?: string; stopReason?: ChatStreamStopReason };
type StreamingRunArgs = [
  conversationId: string,
  userMessage: string,
  modelOverride?: string,
  attachments?: PreparedChatAttachment[],
  permissionModeInput?: unknown,
  options?: OutgoingPrivacy,
];

export function createStreamingRunner(ctx: StreamingRunContext) {
  const {
    store,
    activeRunsByConversation,
    configPath,
    sendToRenderer,
    appendSystemLog,
    getEndpoint,
    resolveModel,
    requestToolApproval,
    emitChatStreamError: emitStreamError,
    clearActiveRun,
    abortAndClearActiveRun,
    recordFirstChatStarted,
    recordChatRequestStarted,
    recordChatRequestFinished,
    sellerName,
    getChatSendTelemetryContext,
    recordPremiumBlocked,
  } = ctx;

  /** Classify a failure the way a gateway client should present it. */
  const classifyGatewayFailure = (
    error: unknown,
    message: string,
    stopReason: 'error' | 'aborted',
  ): ChatStreamStopReason => toGatewayStopReason(classifyChatStreamFailure({ error, message, stopReason }), message);

  const runStreamingPromptOnce = async (
    revokers: Array<() => void>,
    signal: AbortSignal,
    conversationId: string,
    userMessage: string,
    modelOverride?: string,
    attachments?: PreparedChatAttachment[],
    permissionModeInput?: unknown,
    options: OutgoingPrivacy = {},
  ): Promise<StreamingRunResult> => {
    // Terminal events name the send they end, so a late one can't end a newer send.
    const sendTag = sendTagOf(options);
    const emitChatStreamError = (payload: ChatStreamErrorPayload): void => emitStreamError({ ...payload, ...sendTag });
    // Every event of this run's reply names its send too, so a stopped run's
    // late block, delta or tool event can't land in a newer send's reply.
    const emitRunEvent = runEventEmitter(sendToRenderer, options);
    const trimmedMessage = userMessage.trim();
    const requestedPermissionMode: ChatPermissionMode | null = (
      permissionModeInput === 'manual' || permissionModeInput === 'full'
        ? normalizePermissionMode(permissionModeInput)
        : null
    );
    const attachmentPromptText = buildAttachmentPromptText(attachments);
    const attachmentImages = extractAttachmentImages(attachments);
    if (trimmedMessage.length === 0 && attachmentPromptText.length === 0 && attachmentImages.length === 0) {
      return { ok: false, error: 'Empty message' };
    }

    const existingRun = activeRunsByConversation.get(conversationId);
    if (existingRun) {
      appendSystemLog(
        `Cancelling existing in-flight chat request for conversation ${existingRun.conversationId.slice(0, 8)}...`,
      );
      await abortAndClearActiveRun(existingRun);
    }

    // Nothing goes out under a policy that is still changing, and a chat sent
    // in Private doesn't go out once Private is off.
    const priorMessages = (await store.get(conversationId))?.messages ?? [];
    const mustBePrivate = requiresPrivate(options, priorMessages);
    const refused = await passPrivacyGate(ctx.privacy, mustBePrivate);
    if (signal.aborted) return stoppedBeforeSend(conversationId, options);
    if (refused) return { ok: false, error: refused };

    // Starts the local gateway on demand; a remote gateway without a URL or
    // key throws a readable error the renderer shows as-is.
    // A Private run asks for TEE sellers with each of its requests (follow-ups
    // and the title too), so a switch to Anonymous mid-run can't widen it.
    // Read once: the request's TEE requirement and the privacy its replies are
    // saved with come from the same moment, whatever a switch does meanwhile.
    const modeAtSend = ctx.privacy?.mode() ?? null;
    const protect = mustBePrivate || modeAtSend === 'private';
    let endpoint: GatewayEndpoint;
    try {
      endpoint = { ...await getEndpoint(), ...(protect ? { requireTee: true } : {}) };
    } catch (error) {
      if (signal.aborted) return stoppedBeforeSend(conversationId, options);
      const message = asErrorMessage(error);
      appendSystemLog(`Chat could not reach the gateway: ${message}`);
      return { ok: false, error: message };
    }

    if (signal.aborted) return stoppedBeforeSend(conversationId, options);

    let revokeShellGateway = (): void => undefined;
    const sessionManager = await store.openSessionManager(conversationId);
    if (!sessionManager) {
      return { ok: false, error: 'Conversation not found' };
    }

    const serviceId = normalizeServiceId(modelOverride) || sessionServiceId(sessionManager);
    if (!serviceId) {
      return { ok: false, error: 'Choose a model for this chat.' };
    }

    const { model: chatModel, offers, preferredPeerId } = await resolveModel(endpoint, serviceId, lastServingSeller(priorMessages));
    if (chatModel && chatModel.type !== 'text') {
      return {
        ok: false,
        error: `"${chatModel.label}" is a ${chatModel.type} model and cannot be used for text chat. Choose a text model.`,
      };
    }
    if (chatModel && !chatModel.protocol) {
      return { ok: false, error: `"${chatModel.label}" does not offer a chat API. Choose another model.` };
    }
    // A model the list does not describe (plain OpenAI-compatible gateway, or
    // the list failed) is spoken to over chat completions, text only.
    const protocol = chatModel?.protocol ?? 'openai-chat-completions';
    const supportsImages = chatModel ? modelAcceptsImages(chatModel, serviceId) : false;
    const reasoning = chatModel ? modelReasons(chatModel, serviceId) : false;
    const modelLabel = chatModel?.label ?? serviceId;

    // Permissions belong to the model, whichever seller serves it.
    const { peerId: pinnedPeerId, modelId: permissionModel } = splitPinnedModel(serviceId);
    const persistedPermissionMode = await getModelPermissionMode(permissionModel);
    const permissionMode: ChatPermissionMode = effectivePermissionMode(persistedPermissionMode, requestedPermissionMode);

    const droppedImageCount = supportsImages ? 0 : attachmentImages.length;
    if (droppedImageCount > 0) {
      appendSystemLog(
        `Dropping ${String(droppedImageCount)} image attachment(s): model "${serviceId}" does not accept image input. `
        + 'Other attachment types (pdf/docs/text) are unaffected.',
      );
    }
    const effectiveAttachmentImages = supportsImages ? attachmentImages : [];
    const tokenLimits = chatTokenLimits(chatModel, serviceId);
    const gatewayModel = makeGatewayModel({
      modelId: serviceId,
      endpoint,
      protocol,
      supportsImages,
      reasoning,
      conversationId,
      preferredPeerId,
      ...tokenLimits,
    });

    const authStorage = AuthStorage.inMemory();
    authStorage.setRuntimeApiKey(GATEWAY_PROVIDER_ID, endpoint.apiKey);
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerGatewayProvider(modelRegistry, gatewayModel.api);

    // Pass the system prompt via resourceLoader so it is applied on every turn.
    // (agent-session rebuilds _baseSystemPrompt from the loader each turn, so a
    // one-shot session.agent.setSystemPrompt call would be overridden.)
    const userSystemPrompt = await resolveSystemPrompt(configPath);
    const sessionWorkspaceDir = sessionManager.getCwd()?.trim();
    const chatWorkspaceDir = sessionWorkspaceDir && existsSync(sessionWorkspaceDir)
      ? sessionWorkspaceDir
      : getCurrentChatWorkspaceDir();
    if (sessionWorkspaceDir && sessionWorkspaceDir !== chatWorkspaceDir) {
      appendSystemLog(
        `Conversation workspace is no longer available: ${sessionWorkspaceDir}. `
        + `Using current workspace instead: ${chatWorkspaceDir}`,
      );
    }
    const settingsManager = SettingsManager.create(chatWorkspaceDir, CHAT_AGENT_DIR);
    const cutReplies = cutReplyGuard(gatewayModel.maxTokens);
    const toolApprovalExtension = (pi: ExtensionAPI) => {
      // A Stop before pi's summary can be aborted, which is a moment after it starts.
      pi.on('session_before_compact', () => (signal.aborted ? { cancel: true } : undefined));
      pi.on('message_end', (event) => {
        if (event.message.role === 'assistant') cutReplies.replyEnded(event.message.stopReason);
      });
      pi.on('tool_call', async (event, { signal: stopped }) => {
        // Before approval: the user is never asked about a call whose arguments are cut off.
        const cut = cutReplies.toolCall();
        if (cut) return cut;
        // A stopped run still goes through the other tools of its reply: none runs, and nobody is asked about them.
        if (stopped?.aborted) return { block: true, reason: STOPPED };
        if (!requiresToolApproval(permissionMode, event.toolName)) {
          return undefined;
        }
        const input = event.input && typeof event.input === 'object'
          ? event.input as Record<string, unknown>
          : {};
        const description = describeToolApproval(event.toolName, input, permissionModel);
        if (await isToolCallPreapproved(description, (key) => isToolAllowedForModel(permissionModel, key))) {
          return undefined;
        }

        // Again: a Stop during that lookup found no approval to cancel.
        if (stopped?.aborted) return { block: true, reason: STOPPED };
        const decision = effectiveToolApprovalDecision(await requestToolApproval({
          id: randomUUID(),
          conversationId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input,
          workspacePath: chatWorkspaceDir,
          modelId: serviceId,
          modelName: modelLabel,
          ...description,
        }), description.canAlwaysAllow);

        if (decision === 'always_allow') {
          try {
            await allowToolForModel(permissionModel, description.permissionKey);
          } catch (error) {
            appendSystemLog(`Failed to save model-scoped tool approval rule: ${asErrorMessage(error)}`);
          }
          return undefined;
        }
        if (decision === 'allow_once') {
          return undefined;
        }
        return {
          block: true,
          reason: 'Tool execution was denied by the user.',
        };
      });
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd: chatWorkspaceDir,
      agentDir: CHAT_AGENT_DIR,
      settingsManager,
      additionalSkillPaths: resolveBundledChatSkillPaths(),
      extensionFactories: [toolApprovalExtension],
      systemPrompt: buildVprSystemPrompt(userSystemPrompt, chatWorkspaceDir, permissionMode),
    });
    await resourceLoader.reload();

    const shellGateway = await grantShellGateway(endpoint);
    revokeShellGateway = shellGateway.revoke;
    // Revoked however the run ends, a failure while setting up the session included.
    revokers.push(shellGateway.revoke);
    // From here on the chat's file is written: a deleted chat would come back.
    if (signal.aborted) return stoppedBeforeSend(conversationId, options);
    const { session } = await createAgentSession({
      cwd: chatWorkspaceDir,
      agentDir: CHAT_AGENT_DIR,
      sessionManager,
      // The session's own settings, where `setChatModel` sets the compaction reserve.
      settingsManager,
      authStorage,
      modelRegistry,
      model: gatewayModel,
      customTools: [
        // Registered under the built-in's name, so it takes that tool's place.
        createGatewayBashTool(chatWorkspaceDir, shellGateway, settingsManager.getShellCommandPrefix()),
        webFetchTool,
        createBrowserPreviewTool(sendToRenderer),
        createStartDevServerTool(sendToRenderer),
        createShowMediaTool(conversationId, chatWorkspaceDir),
        createChatImagePathTool(conversationId),
        createChatVideoPathTool(conversationId),
      ].map((tool): ToolDefinition => ({
        ...tool,
        // Let through, then stopped while another tool of the same reply waited for its approval. pi's own tools check this too.
        execute: async (id, params, stopped, ...rest) => {
          if (stopped?.aborted) throw new Error(STOPPED);
          return tool.execute(id, params, stopped, ...rest);
        },
      })),
      resourceLoader,
    });

    // Again: the chat's model is saved next.
    if (signal.aborted) {
      session.dispose();
      return stoppedBeforeSend(conversationId, options);
    }

    // Activate all tools. Pi defaults to only [read, bash, edit, write] —
    // without this, other tools are missing from the API tool list, causing
    // the model to emit raw XML tool calls instead of structured tool_use.
    session.setActiveToolsByName([
      'read', 'bash', 'edit', 'write', 'grep', 'find', 'ls',
      'web_fetch', 'open_browser_preview', 'start_dev_server',
      SHOW_MEDIA_TOOL_NAME, GET_CHAT_IMAGE_PATH_TOOL_NAME, GET_CHAT_VIDEO_PATH_TOOL_NAME,
    ]);

    await setChatModel(session, gatewayModel);
    // pi also checks the chat's length after a reply or a refusal, when this run has let go of the chat: Stop can't
    // reach that summary, written late it hides newer messages, and the reply to a refused message is lost.
    // So pi's check is off. `needsSummary` replaces it before a message, `justRefusedAsTooLong` after a refusal.
    const compaction = settingsManager.getCompactionSettings();
    settingsManager.applyOverrides({ compaction: { enabled: false } });
    session.agent.sessionId = conversationId;

    const firstUserMessageText = getMessageText(session.messages.find((message) => message.role === 'user')) || trimmedMessage;
    const shouldGenerateConversationTitle = shouldGenerateConversationTitleForSession(
      session.sessionName,
      firstUserMessageText,
    );

    let finalAssistantCreatedAt: number | undefined;
    // Why the last reply, which is kept, may not have finished (see `classifyReplyEndCandidate`). Set
    // when it ends; a cut-off is only a candidate until the stream is checked after the run.
    const replyEnd: { candidate?: UnfinishedReplyReason } = {};
    let servedPeer: { peerId: string; peerName?: string; servedModel?: string } | null = null;
    const sentUnder = protect ? 'private' : modeAtSend;
    const routeMeta = (): AiMessageMeta => ({ ...(servedPeer ?? {}), ...(sentUnder ? { privacy: sentUnder } : {}) });
    const replyModel = permissionModel;
    const toolArgsById = new Map<string, Record<string, unknown>>();

    let turnIndex = 0;
    let userPersisted = false;
    let streamDone = false;
    let pendingAssistantMessage: AiChatMessage | null = null;
    let terminalStreamError: string | null = null;
    let terminalStreamFailure: ChatStreamStopReason | null = null;
    let automaticRetryAttempted = false;
    let automaticRetrySucceeded = false;
    let hadPartialOutput = false;
    let telemetryFinished = false;
    // Per-attempt state: an automatic retry starts a fresh attempt, so the
    // final outcome, partial-output split and TTFT describe the last attempt.
    let attemptCount = 1;
    let attemptHadOutput = false;
    let attemptStartedAt = Date.now();
    let firstTokenMs: number | null = null;
    let answeringPeerId: string | null = null;
    const requestId = randomUUID();
    const requestStartedAt = Date.now();
    const pricing = modelPricingSnapshot(offers);
    const sendContext = (() => {
      try {
        return getChatSendTelemetryContext?.() ?? null;
      } catch {
        return null;
      }
    })();
    const preferredPeerAtSend = pinnedPeerId ?? null;
    // Counts only, never the peers themselves.
    const sellersKnown = offers.length;
    const freeSellersKnown = offers.filter((offer) => offerPricingKind(offer) === 'free').length;
    const markFirstToken = (): void => {
      attemptHadOutput = true;
      if (firstTokenMs === null) firstTokenMs = Math.max(0, Date.now() - attemptStartedAt);
    };
    const finishTelemetry = (
      outcome: TelemetryEventProperties['chat_request_finished']['outcome'],
      reason?: ChatStreamStopReason,
      rawMessage = '',
    ): void => {
      if (telemetryFinished || !recordChatRequestFinished) return;
      telemetryFinished = true;
      const failure = reason
        ? classifyChatRequestFailure(reason, rawMessage)
        : { failureCode: 'none' as const, failureStage: 'none' as const, retryable: false };
      const failureReason = reason && outcome === 'failed'
        ? classifyChatFailureReason(reason, rawMessage, {
          hadPartialOutput: attemptHadOutput,
          peersDiscoveredAtSend: sellersKnown > 0,
          sellersKnown,
          freeSellersKnown,
          ...(sendContext?.buyerBalanceZero !== undefined ? { buyerBalanceZero: sendContext.buyerBalanceZero } : {}),
        })
        : 'none' as const;
      const httpStatus = reason && outcome === 'failed'
        ? telemetryHttpStatus(chatFailureHttpStatus(reason, rawMessage))
        : undefined;
      // Which sellers the proxy tried, the seller that answered, whether it
      // fell back and their tier come from the buyer's own
      // `buyer_request_finished`, which sees every attempt; the desktop only
      // sees the ends.
      const answeredByOther = answeringPeerId !== null
        && preferredPeerAtSend !== null
        && answeringPeerId !== preferredPeerAtSend;
      const payload: TelemetryEventProperties['chat_request_finished'] = {
        request_id: requestId,
        outcome,
        failure_code: failure.failureCode,
        failure_stage: failure.failureStage,
        public_model_id: publicModelId(replyModel, chatModel !== null),
        service_category: classifyServiceCategory(replyModel),
        route_mode: routeModeOf(serviceId),
        offers_available_bucket: offersAvailableBucket(offers.length),
        http_status_bucket: httpStatusBucket(failure.statusCode ?? reason?.statusCode),
        retryable: failure.retryable,
        automatic_retry_attempted: automaticRetryAttempted,
        automatic_retry_succeeded: automaticRetrySucceeded,
        had_partial_output: hadPartialOutput,
        duration_bucket: durationBucket(Date.now() - requestStartedAt),
        has_attachments: (attachments?.length ?? 0) > 0,
        failure_reason: failureReason,
        ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
        attempt_count: attemptCountBucket(attemptCount),
        answered_by_different_seller: automaticRetryAttempted && answeredByOther,
        secs_since_app_start: secsSinceAppStartBucket(sendContext?.msSinceAppStart ?? 0),
        peers_discovered_at_send: sellersKnown > 0,
        sellers_known_bucket: offersAvailableBucket(sellersKnown),
        free_sellers_known_bucket: offersAvailableBucket(freeSellersKnown),
        ...(sendContext?.buyerBalanceZero !== undefined ? { buyer_balance_zero: sendContext.buyerBalanceZero } : {}),
        ttft_bucket: ttftBucket(firstTokenMs),
      };
      try {
        void Promise.resolve(recordChatRequestFinished(payload)).catch(() => {});
        if (failureReason === 'model_needs_paid' && recordPremiumBlocked) {
          void Promise.resolve(recordPremiumBlocked({
            public_model_id: payload.public_model_id,
            service_category: payload.service_category,
          })).catch(() => {});
        }
      } catch {
        // Telemetry must never affect the chat request.
      }
    };

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'turn_start') {
        emitRunEvent('chat:ai-stream-start', { conversationId, turn: turnIndex });
        emitRunEvent('chat:ai-reply-meta', { conversationId, meta: { service: replyModel, ...routeMeta() } });
        turnIndex += 1;
        return;
      }

      if (event.type === 'message_update') {
        const message = event.message as Message;
        if (message.role !== 'assistant') {
          return;
        }
        const update = event.assistantMessageEvent as AssistantMessageEvent;
        if (update.type === 'text_start') {
          emitRunEvent('chat:ai-stream-block-start', {
            conversationId,
            index: update.contentIndex,
            blockType: 'text',
          });
          return;
        }
        if (update.type === 'text_delta') {
          if (update.delta.length > 0) {
            hadPartialOutput = true;
            markFirstToken();
          }
          emitRunEvent('chat:ai-stream-delta', {
            conversationId,
            index: update.contentIndex,
            blockType: 'text',
            text: update.delta,
          });
          return;
        }
        if (update.type === 'text_end') {
          emitRunEvent('chat:ai-stream-block-stop', {
            conversationId,
            index: update.contentIndex,
            blockType: 'text',
          });
          return;
        }
        if (update.type === 'thinking_start') {
          emitRunEvent('chat:ai-stream-block-start', {
            conversationId,
            index: update.contentIndex,
            blockType: 'thinking',
          });
          return;
        }
        if (update.type === 'thinking_delta') {
          if (update.delta.length > 0) markFirstToken();
          emitRunEvent('chat:ai-stream-delta', {
            conversationId,
            index: update.contentIndex,
            blockType: 'thinking',
            text: update.delta,
          });
          return;
        }
        if (update.type === 'thinking_end') {
          emitRunEvent('chat:ai-stream-block-stop', {
            conversationId,
            index: update.contentIndex,
            blockType: 'thinking',
          });
          return;
        }
        if (update.type === 'toolcall_start') {
          markFirstToken();
          const tool = extractToolCallFromPartial(update.partial, update.contentIndex);
          if (isToolArgumentsObject(tool.arguments)) {
            toolArgsById.set(tool.id, tool.arguments);
          }
          emitRunEvent('chat:ai-stream-block-start', {
            conversationId,
            index: update.contentIndex,
            blockType: 'tool_use',
            toolId: tool.id,
            toolName: tool.name,
          });
          return;
        }
        if (update.type === 'toolcall_end') {
          const toolInput = isToolArgumentsObject(update.toolCall.arguments)
            ? update.toolCall.arguments
            : {};
          toolArgsById.set(update.toolCall.id, toolInput);
          emitRunEvent('chat:ai-stream-block-stop', {
            conversationId,
            index: update.contentIndex,
            blockType: 'tool_use',
            toolId: update.toolCall.id,
            toolName: update.toolCall.name,
            input: toolInput,
          });
        }
        return;
      }

      if (event.type === 'tool_execution_start') {
        const eventArgs = isToolArgumentsObject(event.args) ? event.args : undefined;
        if (eventArgs) {
          toolArgsById.set(event.toolCallId, eventArgs);
        }
        emitRunEvent('chat:ai-tool-executing', {
          conversationId,
          toolUseId: event.toolCallId,
          name: event.toolName,
          input: eventArgs ?? toolArgsById.get(event.toolCallId) ?? {},
        });
        return;
      }

      if (event.type === 'tool_execution_update') {
        const eventArgs = isToolArgumentsObject(event.args) ? event.args : undefined;
        emitRunEvent('chat:ai-tool-update', {
          conversationId,
          toolUseId: event.toolCallId,
          name: event.toolName,
          input: eventArgs ?? toolArgsById.get(event.toolCallId) ?? {},
          output: toToolOutputString(event.partialResult),
          details:
            event.partialResult &&
            typeof event.partialResult === 'object' &&
            'details' in event.partialResult &&
            event.partialResult.details &&
            typeof event.partialResult.details === 'object'
              ? (event.partialResult.details as Record<string, unknown>)
              : undefined,
        });
        return;
      }

      if (event.type === 'tool_execution_end') {
        toolArgsById.delete(event.toolCallId);
        const details =
          event.result &&
          typeof event.result === 'object' &&
          'details' in event.result &&
          event.result.details &&
          typeof event.result.details === 'object'
            ? (event.result.details as Record<string, unknown>)
            : undefined;
        emitRunEvent('chat:ai-tool-result', {
          conversationId,
          toolUseId: event.toolCallId,
          output: toToolOutputString(event.result),
          isError: Boolean(event.isError),
          details,
        });
        return;
      }

      if (event.type === 'message_end') {
        const message = event.message as Message | (AssistantMessage & { meta?: AiMessageMeta });
        if (message.role === 'user' && !userPersisted) {
          userPersisted = true;
          emitRunEvent('chat:ai-user-persisted', {
            conversationId,
            message: convertUserMessageForUi(message),
          });
          return;
        }
        if (message.role === 'assistant') {
          // Before it's saved, so a reply that was stopped still names its seller when reopened.
          (message as AssistantMessage & { meta?: AiMessageMeta }).meta = routeMeta();
          if (message.stopReason === 'error' || message.stopReason === 'aborted') {
            const errorMessage = typeof message.errorMessage === 'string' ? message.errorMessage : '';
            const rawContent = Array.isArray(message.content)
              ? message.content.map((block) => ('text' in block ? String(block.text ?? '') : '')).join('')
              : '';
            terminalStreamError = errorMessage || rawContent || (message.stopReason === 'aborted'
              ? 'Request aborted'
              : 'The request ended unexpectedly.');
            terminalStreamFailure = classifyGatewayFailure(message, terminalStreamError, message.stopReason);
            return;
          }

          const assistantMessage = message as AssistantMessage & { meta?: AiMessageMeta };
          finalAssistantCreatedAt = assistantMessage.timestamp;
          replyEnd.candidate = classifyReplyEndCandidate(assistantMessage);
          assistantMessage.meta = { ...parseAssistantMetaFromSessionEvent(message, undefined), ...routeMeta() };
          pendingAssistantMessage = mergeAssistantMessagesForUi(
            pendingAssistantMessage,
            convertAssistantMessageForUi(assistantMessage),
          );
        }
        return;
      }

      if (event.type === 'auto_retry_start') {
        const reason = classifyGatewayFailure(event.errorMessage, event.errorMessage, 'error');
        // Neither an exhausted free tier nor an empty balance clears on retry.
        if (cancelFreeTierRetry(reason, session)) {
          appendSystemLog(`AI stream stopped without retrying [${formatChatStreamStopForLog(reason)}]`);
          return;
        }
        automaticRetryAttempted = true;
        // Telemetry-only per-attempt state. The failed attempt's terminal
        // error is deliberately kept: what the user sees after a retry is
        // unchanged here (see automatic_retry_succeeded on the finished event).
        attemptCount += 1;
        attemptHadOutput = false;
        firstTokenMs = null;
        attemptStartedAt = Date.now() + Math.max(0, event.delayMs);
        appendSystemLog(
          `AI stream interrupted. Retrying in ${(event.delayMs / 1000).toFixed(1)}s `
          + `(${String(event.attempt)}/${String(event.maxAttempts)}) `
          + `[${formatChatStreamStopForLog(reason)}]`,
        );
        return;
      }

      if (event.type === 'auto_retry_end') {
        if (event.success) {
          automaticRetrySucceeded = true;
          appendSystemLog(`AI stream retry succeeded on attempt ${String(event.attempt)}.`);
        } else if (event.finalError) {
          const reason = classifyGatewayFailure(event.finalError, event.finalError, 'error');
          appendSystemLog(`AI stream retry exhausted: ${formatChatStreamStopForLog(reason)}`);
        }
      }
    });

    const run: ActiveRun = { conversationId, session, unsubscribe };
    if (!registerActiveRun(activeRunsByConversation, run, signal)) {
      // Stopped during session setup: a newer run may own this chat now, so
      // this one tears down only what it made and sends nothing.
      try {
        unsubscribe();
      } catch {
        // Ignore listener cleanup failures.
      }
      try {
        session.dispose();
      } catch {
        // Ignore disposal races.
      }
      revokeShellGateway();
      return stoppedBeforeSend(conversationId, options);
    }

    if (recordChatRequestStarted) {
      try {
        void Promise.resolve(recordChatRequestStarted({
          request_id: requestId,
          public_model_id: publicModelId(replyModel, chatModel !== null),
          service_category: classifyServiceCategory(replyModel),
          route_mode: routeModeOf(serviceId),
          pricing_tier: pricing.pricingTier,
          has_free_eligible_offer: pricing.hasFreeEligibleOffer,
          offers_available_bucket: pricing.eligibleOfferCountBucket,
          has_attachments: (attachments?.length ?? 0) > 0,
        })).catch(() => {});
      } catch {
        // Telemetry must never affect the chat request.
      }
    }

    // Capture only after every local preflight and session-construction step
    // succeeded. The telemetry service gates the lazy balance read and keeps it
    // off the chat critical path.
    if (recordFirstChatStarted) {
      void Promise.resolve(recordFirstChatStarted({
        serviceCategory: classifyServiceCategory(serviceId),
        hasAttachments: (attachments?.length ?? 0) > 0,
      })).catch(() => {});
    }

    try {
      // The last check before anything is sent or any tool can run: a Stop
      // during session setup lands here.
      if (signal.aborted) throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
      const promptText = [trimmedMessage, attachmentPromptText].filter((part) => part.length > 0).join('\n\n');
      const images = effectiveAttachmentImages.length > 0 ? effectiveAttachmentImages : undefined;
      // The question, counted before it is sent, and saved when it isn't, with the privacy mode a stopped reply would name.
      const question = (): UserMessage => Object.assign({ role: 'user' as const, content: [{ type: 'text' as const, text: promptText || ' ' }, ...(images ?? [])], timestamp: Date.now() }, { meta: routeMeta() });
      let summaryFailed = false;
      /** Summarizes the chat so that `next` fits after it, or without it the turn that was just refused, if a summary can do that. */
      const summarize = async (next?: typeof question): Promise<ReturnType<typeof planSummary>> => {
        let plan: ReturnType<typeof planSummary> = 'nothing';
        const stop = () => {
          session.abortCompaction();
          // The question stays in the chat, as after any Stop. Saved right away: later it could hide a newer message.
          if (next) sessionManager.appendMessage(next());
        };
        // Who writes the summary: the model chosen now, or the one that gave the last reply if its window is larger.
        const summaryModel = async () => {
          const last = lastTextReply(session);
          const reply = last.reply as (AssistantMessage & { meta?: AiMessageMeta }) | undefined;
          if (!reply || reply.model === serviceId) return gatewayModel;
          const seller = splitPinnedModel(reply.model).peerId ?? (reply.meta?.peerId && normalizeSellerId(reply.meta.peerId));
          // With a pinned seller, another one gets only what it already has: the chat up to its own reply,
          // and no interrupted reply, which a summary includes and a message leaves out.
          const interrupted = session.messages.some((message) => message.role === 'assistant' && ['error', 'aborted'].includes(message.stopReason) && message.content.length > 0);
          if (pinnedPeerId && seller !== pinnedPeerId && !(seller && last.sinceSummary && session.messages.at(-1) === reply && !interrupted)) return gatewayModel;
          const modelId = pinnedPeerId ? joinPinnedModel(reply.model, seller) : reply.model;
          const { model, preferredPeerId: preferred } = await resolveModel(endpoint, modelId, reply.meta?.peerId ?? null);
          if (!model?.protocol) return gatewayModel;
          const previous = makeGatewayModel({ modelId, endpoint, protocol: model.protocol, supportsImages: false, reasoning: modelReasons(model, modelId), conversationId, preferredPeerId: preferred, ...chatTokenLimits(model, modelId) });
          if (previous.contextWindow <= gatewayModel.contextWindow) return gatewayModel;
          registerGatewayProvider(modelRegistry, previous.api);
          return previous;
        };
        const summarizeOn = async (model: typeof gatewayModel) => {
          const attempt = new AbortController();
          // On the agent only: the session's own `setModel` would save it as the chat's model.
          session.agent.setModel(endedBy(model, attempt.signal));
          try {
            if (!signal.aborted) await session.compact();
          } finally {
            attempt.abort();
          }
        };
        signal.addEventListener('abort', stop, { once: true });
        try {
          const model = await summaryModel().catch(() => gatewayModel);
          if (!signal.aborted) plan = planSummary(session, model, next?.());
          if (typeof plan === 'number') {
            settingsManager.applyOverrides({ compaction: { keepRecentTokens: plan } });
            await summarizeOn(model).catch(async (error) => {
              if (signal.aborted || model === gatewayModel) throw error;
              // It is listed, but could not summarize. What a summary replaces may fit the chosen model when the whole chat does not.
              appendSystemLog(`Could not summarize the chat on its previous model, trying the chosen one: ${asErrorMessage(error)}`);
              await summarizeOn(gatewayModel);
            });
          }
        } catch (error) {
          summaryFailed = true;
          if (!signal.aborted) appendSystemLog(`Could not summarize the chat${next ? ', sending all of it' : ''}: ${asErrorMessage(error)}`);
        } finally {
          session.agent.setModel(gatewayModel);
          settingsManager.applyOverrides({ compaction: { keepRecentTokens: compaction.keepRecentTokens } });
          signal.removeEventListener('abort', stop);
        }
        if (signal.aborted) throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
        return plan;
      };
      if (needsSummary(session, compaction, question()) && await summarize(question) === 'too long') {
        const error = `This chat is too long for ${modelLabel}, even with a summary. Choose a model with a larger context window, or send a shorter message.`;
        // Kept in the chat as any refused message.
        sessionManager.appendMessage(question());
        sessionManager.appendMessage({
          role: 'assistant', content: [], api: gatewayModel.api, provider: gatewayModel.provider, model: gatewayModel.id, stopReason: 'error', errorMessage: error, timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        });
        throw new Error(error);
      }
      const track = (request: () => Promise<void>) => trackChatRun((peerId, servedModel) => {
        const peerName = sellerName(peerId);
        servedPeer = { peerId, ...(peerName ? { peerName } : {}), ...(servedModel ? { servedModel } : {}) };
        answeringPeerId = peerId;
        emitRunEvent('chat:ai-reply-meta', { conversationId, meta: { service: replyModel, ...routeMeta() } });
      }, async () => {
        await request();
        // `prompt` waits for pi's own retries, `continue` does not, and neither for the last reply to be saved.
        await session['waitForRetry']();
        await session['_agentEventQueue'];
      });
      let chatRun = track(() => session.prompt(promptText || ' ', { images }));
      await chatRun.result;
      // Refused as too long, as the seller counts more tokens or the tools' answers filled the window: the turn goes on
      // after a summary. Again only once the model has answered since the last one.
      for (let first = true; !signal.aborted && !summaryFailed && justRefusedAsTooLong(session) && (first || repliesSinceSummary(session).length > 1); first = false) {
        if (typeof await summarize() !== 'number' || summaryFailed) break;
        appendSystemLog('The model refused the chat as too long. Asking again after a summary.');
        // The refusal stays in the chat's file only.
        session.agent.replaceMessages(session.messages.slice(0, -1));
        terminalStreamError = null;
        terminalStreamFailure = null;
        automaticRetryAttempted = true;
        attemptCount += 1;
        attemptHadOutput = false;
        firstTokenMs = null;
        attemptStartedAt = Date.now();
        chatRun = track(() => session.agent.continue());
        await chatRun.result;
        automaticRetrySucceeded = terminalStreamFailure === null;
      }
      // No tokens counted is the sign, but some sellers never report them, so the stream decides.
      const candidate = replyEnd.candidate;
      const unfinished = candidate === 'cut_off' && await chatRun.lastStreamEnded() ? undefined : candidate;

      if (terminalStreamFailure !== null) {
        // Mutated inside the subscribe callback, which TypeScript can't see —
        // control-flow analysis narrows it to `never` here.
        const streamFailure = terminalStreamFailure as ChatStreamStopReason;
        const errorText = streamFailure.kind === 'payment_required'
          ? streamFailure.message
          : terminalStreamError ?? streamFailure.message;
        emitChatStreamError({ conversationId, error: errorText, stopReason: streamFailure });
        appendSystemLog(`Pi chat error: ${formatChatStreamStopForLog(streamFailure)}`);
        finishTelemetry(streamFailure.kind === 'aborted' ? 'cancelled' : 'failed', streamFailure, terminalStreamError ?? streamFailure.message);
        return { ok: false, error: errorText, stopReason: streamFailure };
      }

      const completedAssistantMessage = pendingAssistantMessage as AiChatMessage | null;
      if (completedAssistantMessage) {
        if (finalAssistantCreatedAt && !completedAssistantMessage.createdAt) {
          completedAssistantMessage.createdAt = finalAssistantCreatedAt;
        }
        emitRunEvent('chat:ai-done', {
          conversationId,
          message: completedAssistantMessage,
        });
        pendingAssistantMessage = null;
      }
      if (!streamDone) {
        streamDone = true;
        // A cut-off reply, or one that reached the output limit, is kept but did not finish.
        emitRunEvent('chat:ai-stream-done', {
          conversationId,
          ...(unfinished ? { unfinished } : {}),
        } satisfies ChatAiStreamDonePayload);
      }
      // After done, which clears notes.
      if (unfinished === 'cut_off') {
        emitChatStreamError({
          conversationId,
          error: REPLY_CUT_OFF_MESSAGE,
          stopReason: { kind: 'network_error', source: 'transport', retryable: true, message: REPLY_CUT_OFF_MESSAGE },
        });
      }
      finishTelemetry('success');

      if (shouldGenerateConversationTitle) {
        try {
          const title = await generateConversationTitleWithModel({
            endpoint,
            serviceId,
            protocol,
            userMessage: firstUserMessageText,
          });
          // A newer message took over the chat: a title saved now would hide it.
          if (title && activeRunsByConversation.get(conversationId) === run) {
            session.setSessionName(title);
            emitRunEvent('chat:conversation-title-updated', { conversationId, title });
          }
        } catch (error) {
          appendSystemLog(`Conversation title generation failed: ${asErrorMessage(error)}`);
        }
      }
      return { ok: true };
    } catch (error) {
      // Always discard any buffered assistant message on error — it will not be committed.
      pendingAssistantMessage = null;
      if ((error as Error).name === 'AbortError') {
        const reason = classifyChatStreamFailure({ error, message: 'Request aborted', stopReason: 'aborted' });
        emitChatStreamError({ conversationId, error: 'Request aborted', stopReason: reason });
        finishTelemetry('cancelled', reason, 'Request aborted');
        return { ok: false, error: 'Aborted', stopReason: reason };
      }
      const message = asErrorMessage(error);
      const reason = classifyGatewayFailure(error, message, 'error');
      const errorText = reason.kind === 'payment_required' ? reason.message : message;
      emitChatStreamError({ conversationId, error: errorText, stopReason: reason });
      appendSystemLog(`Pi chat error: ${formatChatStreamStopForLog(reason)}`);
      finishTelemetry('failed', reason, message);
      return { ok: false, error: errorText, stopReason: reason };
    } finally {
      revokeShellGateway();
      clearActiveRun(run);
      store.markPersistedIfAvailable(conversationId);
    }
  };

  /** A run stopped while still in preflight: nothing was sent. */
  const stoppedBeforeSend = (conversationId: string, options: OutgoingPrivacy): StreamingRunResult => {
    const reason = classifyChatStreamFailure({ error: null, message: 'Request aborted', stopReason: 'aborted' });
    emitStreamError({ conversationId, error: 'Request aborted', stopReason: reason, ...sendTagOf(options) });
    return { ok: false, error: 'Aborted', stopReason: reason };
  };

  const runStreamingPrompt = async (...args: StreamingRunArgs): Promise<StreamingRunResult> => {
    const revokers: Array<() => void> = [];
    // Registered before the first await, so an abort during preflight finds it.
    const pending = (ctx.pendingRuns ?? new PendingRuns()).begin(args[0]);
    try {
      return await runStreamingPromptOnce(revokers, pending.signal, ...args);
    } finally {
      pending.end();
      for (const revoke of revokers) revoke();
    }
  };

  return runStreamingPrompt;
}
