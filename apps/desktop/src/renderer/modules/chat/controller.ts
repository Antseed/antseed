import { asErrorMessage } from '../../../shared/error-message.js';
import { TEE_POLICY_BLOCKED_CODE } from '@antseed/node/tee-status';
import { getPrivacySwitchState, privacyResource, whenPrivacySwitchSettled } from '../app/vpr-resources';
import { describeChatError } from './chat-errors';
import { chatHistoryPrivacy, loadChatPrivacy, saveChatPrivacy, openChatLoaded } from './private-history';
import { sealedOnly } from './tee-guidance';
import { historyNeeds, PRIVACY_NAMES, privacyCovers, refusedUnsent, mergeReplyMeta, replyIdsOf, strictestPrivacy } from '../../../shared/privacy-mode.js';
import type { HistoryConsent } from '../../../shared/chat-gateway-types.js';
import { imageModelCanEdit, modelAcceptsImages, splitPinnedModel } from '../../../shared/pinned-model.js';
import { listedModels } from '../../../shared/chat-model-ranking.js';
import { selectHasFunds } from '../../core/balance';
import type { RefusedDraft, RendererUiState } from '../../core/state';
import { notifyUiStateChanged, notifyUiStateChangedSync } from '../../core/store';
import type {
  ChatModel,
  ChatPermissionMode,
  ConversationFlags,
  DesktopBridge,
  GatewayPrivacyMode,
  PreparedChatAttachment,
  RawChatAttachment,
  TeePolicyBlock,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from '../../types/bridge';
import type { ChatMessage, ContentBlock } from '../../ui/components/chat/chat-shared';
import { extractInlineThinkBlocks, findOpenInlineThink, normalizeInlineThinkInMessages, syncInlineThink } from './inline-thinking';
import {
  cloneChatMessage,
  hasAnswerContent,
  isImageRequestPhase,
  normalizeAssistantMeta,
  paymentLogToThinkingPhase,
} from '../../ui/components/chat/chat-shared';
import { recordFirstModelShown } from '../telemetry/actions';
import {
  buildCumulativeImagePrompt,
  catalogIsStale,
  chooseDefaultChatModel,
  chooseModelForTeeMode,
  findChatModel,
  fundsNoticeFromStopReason,
  listedSelection,
  payableSelection,
  loadLastChatModel,
  sameSelection,
  saveLastChatModel,
  shouldWaitForFreeModel,
} from './models';
import { staleReplyEvent, staleStreamEvent } from './send-events';

type ChatConversationSummary = {
  id: string;
  title?: string;
  /** Gateway model id the conversation last used. */
  service?: string;
  workspacePath?: string;
  studioProjectId?: string;
  pinnedAt?: number;
  archivedAt?: number;
  gitBranch?: string;
  createdAt?: number;
  updatedAt?: number;
  messageCount?: number;
  usage?: { inputTokens?: number; outputTokens?: number };
  totalTokens?: number;
  totalEstimatedCostUsd?: number;
  [key: string]: unknown;
};

type ChatConversation = ChatConversationSummary & {
  messages?: ChatMessage[];
};

type ChatModuleOptions = {
  bridge?: DesktopBridge;
  uiState: RendererUiState;
  appendSystemLog: (message: string) => void;
  onResponseCompleted?: (conversationId: string, usage: {
    inputTokens: number;
    outputTokens: number;
    service: string | null;
  }) => void;
};

/** What the user chose when switching the privacy mode with a chat open. */
export type PrivacySwitchChoice = {
  /** Start a new chat instead of carrying on in the open one. */
  newChat?: boolean;
  /** Carry the open chat's history into the chosen mode anyway, though it is less private. */
  keepPrivateHistory?: boolean;
  /** The chat the user was warned about; consent is recorded for it only, and only while it is still open. */
  conversationId?: string | null;
};

/**
 * `privacyAtSubmit`: the mode on screen when Send was pressed (read now when not given). `queued`: the composer no longer
 * holds this draft, so one that a privacy check refuses is kept in `chatRefusedDrafts` instead of only being reported.
 */
export type DraftSendOptions = { privacyAtSubmit?: GatewayPrivacyMode; queued?: boolean };

export type ChatModuleApi = {
  /** Reload the gateway's model list (`force` skips main's one-minute cache). */
  refreshChatModels: (options?: { force?: boolean }) => Promise<void>;
  privacyModeChosen: (mode: GatewayPrivacyMode, choice?: PrivacySwitchChoice) => void;
  privacySwitchLanded: (mode: GatewayPrivacyMode) => Promise<void>;
  refreshChatConversations: () => Promise<void>;
  chooseWorkspace: () => Promise<void>;
  startNewChat: () => void;
  startNewChatOnModel: (modelId: string) => void;
  openStudioProject: (projectId: string) => Promise<void>;
  leaveStudioProject: () => void;
  /** Null once the chat is gone; otherwise why it couldn't be deleted (the list is restored). */
  deleteConversation: (convId?: string) => Promise<string | null>;
  renameConversation: (convId: string, newTitle: string) => void;
  /** Pin, unpin, archive or unarchive a chat in the sidebar. Null when saved; otherwise why not (the change is undone). */
  setConversationFlags: (convId: string, flags: ConversationFlags) => Promise<string | null>;
  openConversation: (convId: string) => Promise<void>;
  sendMessage: (text: string, attachments?: RawChatAttachment[], options?: DraftSendOptions) => void;
  sendMessageToConversation: (convId: string, text: string, attachments?: RawChatAttachment[], options?: DraftSendOptions) => void;
  generateImage: (prompt: string, options?: DraftSendOptions) => void;
  /** The composer has the chat's `chatUnsentDrafts` entry now. */
  takeUnsentDraft: (conversationId: string) => void;
  /** The user tries this `chatRefusedDrafts` entry again, or removes it. */
  takeRefusedDraft: (id: string) => void;
  /** Pick a model in the composer dropdown: a text model rebinds the chat, an image model switches Send to image generation. */
  selectChatModel: (modelId: string) => void;
  /** Resend the last user message if it stopped for lack of funds (e.g. after a deposit), or because no seller met its TEE level. */
  retryAfterPayment: () => void;
  dismissFundsNotice: () => void;
  abortChat: () => Promise<void>;
  setChatPermissionMode: (mode: ChatPermissionMode) => void;
  decideToolApproval: (decision: ToolApprovalDecision, requestId?: string) => void;
  handleLogLineForThinkingPhase: (line: string) => void;
};

const MODEL_LIST_RETRY_MS = 15_000;
/** Automatic retries after a failed model list; the dropdown's Retry and gateway changes reset them. */
const MODEL_LIST_MAX_AUTO_RETRIES = 4;
/** How long a first message waits for a free seller to be found, and how often it looks. */
const FREE_MODEL_WAIT_MS = 45_000;
const FREE_MODEL_POLL_MS = 2_000;
const FINDING_FREE_MODEL = 'Finding a free model';
/** The new chat's key among chats a TEE mode moved. */
const DRAFT = '';
const privacyNotConfirmed = (asked: GatewayPrivacyMode, mode: GatewayPrivacyMode | undefined): string =>
  `${PRIVACY_NAMES[asked]} couldn't be turned on, so this message wasn't sent. Switch to ${PRIVACY_NAMES[asked]} again, or send it in ${PRIVACY_NAMES[mode ?? 'anonymous']}.`;
const historyRefusal = (history: GatewayPrivacyMode, mode: GatewayPrivacyMode): string => {
  const reaches = mode === 'sealed'
    ? 'to a model provider that isn\'t attested, in plain text'
    : 'to providers that don\'t run in a TEE';
  return `This chat was sent in ${PRIVACY_NAMES[history]}. Carrying on here in ${PRIVACY_NAMES[mode]} would send its history ${reaches}. Start a new chat, or switch back to ${PRIVACY_NAMES[history]}.`;
};

/** Why a chat's last request stopped, when the user can do something about it and send it again. */
type StopNotice =
  | { funds: { message: string; canAddFunds: boolean }; refusedId: string }
  /** `refusedId`: the selection it was refused on, its pin included. `prompt`: the text prompt that never went out, kept here since the chat's history doesn't have it. `imageSendId`: the mark of an image's prompt on screen. */
  | { tee: NonNullable<RendererUiState['chatTeeNotice']>; refusedId: string; prompt?: OutgoingPrompt; imageSendId?: number };

type SentPrompt = { content: string; attachments: PreparedChatAttachment[] };

type RequestStop = { kind: string; message: string; errorCode?: string; teeBlock?: TeePolicyBlock };

/**
 * A text prompt handed to the main process: the send it is, which its message on screen is marked
 * with, and the selection it went out on, its pin included. `unmarkRefused`: see `clearForPrivacy`.
 */
type OutgoingPrompt = SentPrompt & { sendId: number; modelId: string; unmarkRefused: (stopReason: RequestStop | undefined) => void };

/** `due`: to be undone as soon as it can be. Sealed's list left the chat's own selection out or had it only for funds the user lacks, or the chat had a request out. */
type ModeMove = { from: string; to: string; due?: true };

/** `sendId`: the send its prompt on screen is marked with, the first one it went out on. */
type ImageRequest = { prompt: string; model: string; sourceImageAttachmentId?: string; sendId: number };

/**
 * An image request on its way. `retry`: what Try again puts back, until the request leaves. `picked`: the
 * model the user has chosen for the chat since, null for one that makes no images.
 */
type ImageRun = { token: number; retry?: { request: ImageRequest; notice: StopNotice }; picked?: string | null };

export function initChatModule({
  bridge,
  uiState,
  appendSystemLog,
  onResponseCompleted,
}: ChatModuleOptions): ChatModuleApi {
  // ---------------------------------------------------------------------------
  // Module-local state
  // ---------------------------------------------------------------------------

  let activeConversation: ChatConversation | null = null;
  let workspaceSwitchToken = 0;
  let conversationOpenToken = 0;
  let permissionRefreshToken = 0;
  // The model whose mode `uiState.chatPermissionMode` holds: null while it shows
  // Ask first only because the saved mode is still being read.
  let permissionModeModelId: string | null = null;
  let desiredWorkspacePath: string | null = uiState.chatWorkspacePath || null;
  // First messages still creating their chat, and the workspace of a chat
  // opened meanwhile, switched to once they're done.
  let draftsCreating = 0;
  let heldWorkspacePath: string | null = null;
  let newChatDraftVersion = 0;
  /**
   * First messages of new chats, before their chats exist. Each submission has
   * its own token: `shownDraft` is the one on screen (it owns the composer's
   * sending state, and Stop cancels only it); starting another chat detaches it
   * without cancelling, so it still sends in the background.
   */
  let shownDraft = 0;
  let draftSeq = 0;
  const stoppedDrafts = new Set<number>();
  let firstModelShownRecorded = false;
  /**
   * Each sending chat and its current turn, from the send and then from each
   * agent turn's start: when it started, since when it has waited on its
   * provider for output (null when it isn't waiting: from the turn's start,
   * which comes after the send's own steps like a privacy switch, or from the
   * latest payment step (`restartProviderWaits`), until its first non-blank
   * text or reasoning delta, or the start of a tool call), and how many text
   * blocks earlier turns wrote (their words narrate the work, not the answer).
   */
  type ConversationTurn = { startedAt: number; waitingForProviderSince: number | null; earlierTextBlocks: number };
  const turnsByConversation = new Map<string, ConversationTurn>();
  const streamCompletedAtByConversation = new Map<string, number>();
  /** The send whose failure each conversation has taken in: its answer and its error event both report it, in either order. */
  const failedSends = new Map<string, number>();
  /** Each conversation's latest text prompt out, until its send is over. */
  const outgoingPrompts = new Map<string, OutgoingPrompt>();
  const localConversationMessages = new Map<string, ChatMessage[]>();
  const streamingMessagesByConversation = new Map<string, ChatMessage>();
  const pendingStreamingUiFlushes = new Set<string>();
  /** In-flight model rebinds, awaited before the conversation's next send. */
  /** A chat's model change still being saved: what was picked, and when it is stored. */
  const pendingModelUpdates = new Map<string, { modelId: string; done: Promise<void> }>();
  /** Each chat's latest model choice and how many it has had, so a read that began before one can't undo it. */
  const modelChoices = new Map<string, { revision: number; modelId: string }>();
  /** Conversations whose last send stopped for lack of funds or of a TEE seller, with the notice to show when reopened. */
  const stopNoticeByConversation = new Map<string, StopNotice>();
  /** An image request that stopped with a notice; Try again replays it, not the text model. */
  const imageRetryByConversation = new Map<string, ImageRequest>();
  const imageRuns = new Map<string, ImageRun>();

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function showChatError(message: unknown): void {
    uiState.chatError = describeChatError(
      asErrorMessage(message, 'Unexpected chat error'),
      (id) => findChatModel(uiState.chatModels, id)?.label,
    );
    notifyUiStateChanged();
  }

  function clearChatNotices(): void {
    uiState.chatError = null;
    displayStopNotice(undefined);
  }

  function displayStopNotice(notice: StopNotice | undefined): void {
    uiState.chatFundsNotice = notice && 'funds' in notice ? notice.funds : null;
    uiState.chatTeeNotice = notice && 'tee' in notice ? notice.tee : null;
  }

  function reportChatError(err: unknown, fallback: string): string {
    const message = asErrorMessage(err, fallback);
    showChatError(message);
    appendSystemLog(`Chat error: ${message}`);
    return message;
  }

  function showStopNotice(convId: string, notice: StopNotice): void {
    stopNoticeByConversation.set(convId, notice);
    if (convId === uiState.chatActiveConversation) {
      uiState.chatError = null;
      showImageTarget(convId);
      displayStopNotice(notice);
      notifyUiStateChanged();
    }
  }

  /** The open chat shows the image model its Try again would use. */
  function showImageTarget(convId: string): void {
    const request = imageRetryByConversation.get(convId);
    if (request && convId === uiState.chatActiveConversation) uiState.chatImageModelId = request.model;
  }

  /**
   * A prompt refused for its TEE level before it left is no part of the chat's history: it is shown
   * to be tried again, and goes once the user dismisses it or sends something else.
   */
  function dropUnsentPrompt(convId: string, notice = stopNoticeByConversation.get(convId)): void {
    if (!notice || !('tee' in notice) || notice.tee.block.promptSent) return;
    // A run the chat did not start (Telegram) showed no prompt of its own here: the last one is another's.
    const sendId = notice.prompt?.sendId ?? notice.imageSendId;
    if (sendId === undefined) return;
    const messages = messagesForConversation(convId);
    const kept = messages.filter((message) => message.sendId !== sendId);
    if (kept.length < messages.length) projectConversationMessages(convId, kept, Date.now());
  }

  function forgetStopNotice(convId: string): void {
    stopNoticeByConversation.delete(convId);
    imageRetryByConversation.delete(convId);
    clearUnlistedImageModel();
  }

  /**
   * An image model the list leaves out stays the chat's only while Try again would use it: one refused for
   * its TEE level often isn't listed in that mode. Otherwise the next prompt would go to it.
   */
  function clearUnlistedImageModel(): void {
    const id = uiState.chatImageModelId;
    if (!id || findChatModel(uiState.chatModels, id)) return;
    if (imageRetryByConversation.get(uiState.chatActiveConversation ?? '')?.model !== id) uiState.chatImageModelId = null;
  }

  /** `notice` as it reads with the chat on model `id`. */
  function stopNoticeOn(notice: StopNotice, id: string): StopNotice {
    if (!('tee' in notice)) return notice;
    const { modelChanged: _changed, ...tee } = notice.tee;
    return { ...notice, tee: sameSelection(id, notice.refusedId) ? tee : { ...tee, modelChanged: true } };
  }

  /** An image request to try again, on `model`, under its notice. */
  function keepImageRetry(convId: string, request: ImageRequest, notice: StopNotice, model = request.model): void {
    imageRetryByConversation.set(convId, { ...request, model });
    showStopNotice(convId, stopNoticeOn(notice, model));
  }

  /** A Try again that hasn't left (refused, stopped, or replaced by a new choice) is one to try again as before. */
  function putBackImageRetry(convId: string, token = imageRuns.get(convId)?.token): void {
    const run = imageRuns.get(convId);
    if (!run?.retry || run.token !== token) return;
    imageRuns.delete(convId);
    imageRetryByConversation.set(convId, run.retry.request);
    // Why it didn't go out stays next to it.
    const error = uiState.chatError;
    showStopNotice(convId, run.retry.notice);
    uiState.chatError = error;
    notifyUiStateChanged();
  }

  /**
   * The user chose the chat's model: `picked`, or null for one that makes no images. An image refused for
   * its TEE level moves to another image model, as text goes to the chat's model; any other image request
   * to try again is over. One that is out hears of it when it comes back.
   */
  function imageModelPicked(convId: string, picked: string | null): void {
    const run = imageRuns.get(convId);
    if (run?.retry) {
      endSend(convId, run.token);
      putBackImageRetry(convId);
    } else if (run) run.picked = picked;
    const request = imageRetryByConversation.get(convId);
    if (!request) return;
    const notice = stopNoticeByConversation.get(convId);
    if (picked && notice && 'tee' in notice) {
      keepImageRetry(convId, request, notice, picked);
      return;
    }
    dropUnsentPrompt(convId);
    forgetStopNotice(convId);
    clearChatNotices();
  }

  /**
   * The chat moves to model `id`. A text prompt refused for its TEE level stays
   * one to try again, on that model; any other stop is over. Back on the
   * selection it was refused on, it reads as it did then.
   */
  function carryStopNotice(convId: string, id: string): void {
    const notice = stopNoticeByConversation.get(convId);
    if (!notice || !('tee' in notice) || imageRetryByConversation.has(convId)) {
      if (imageRetryByConversation.has(convId)) dropUnsentPrompt(convId);
      forgetStopNotice(convId);
    } else stopNoticeByConversation.set(convId, stopNoticeOn(notice, id));
    if (convId === uiState.chatActiveConversation) displayStopNotice(stopNoticeByConversation.get(convId));
  }

  function getConversationSummaries(): ChatConversationSummary[] {
    return Array.isArray(uiState.chatConversations)
      ? (uiState.chatConversations as ChatConversationSummary[])
      : [];
  }

  function findConversationSummary(convId: string): ChatConversationSummary | null {
    if (activeConversation?.id === convId) return activeConversation;
    return getConversationSummaries().find((c) => c.id === convId) ?? null;
  }

  function getConversationId(payload: unknown): string | null {
    if (!payload || typeof payload !== 'object') return null;
    const id = (payload as { id?: unknown }).id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  // ---------------------------------------------------------------------------
  // Models
  // ---------------------------------------------------------------------------

  let modelRefreshInFlight: Promise<void> | null = null;
  let modelRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let modelRetryCount = 0;

  /** The new-chat default: the last model used (if the gateway still lists it), else the first text model. */
  /**
   * Models a TEE mode (Sealed or Private) put chats on, by chat (DRAFT for the
   * new chat), with the model each had before: once the mode allows that one
   * again, each chat still on the model the mode chose goes back, open or not.
   * `privateChoice` is the latest, which new chats start on meanwhile.
   */
  const privateMoves = new Map<string, ModeMove>();
  let privateChoice: ModeMove | null = null;
  /** The mode the user chose to carry each chat's more private history into, and the replies they were shown then. */
  const historyAllowedIn = new Map<string, HistoryConsent>();
  /** Replies to this window's own prompts that ended before a word: saved with the chat, but all there is on screen is the prompt. */
  const emptyReplies = new Map<string, string[]>();
  /** A model the user chose that only Sealed sellers serve: under Private it stays, with a note why, rather than being swapped. */
  let keptSealedOnly: string | null = null;
  /** Models last listed as sealed-only. Private's own list drops them, and can be read before the switch lands. */
  const sealedOnlySeen = new Set<string>();
  /** Picks the default once a mode switch settles, when a list read meanwhile couldn't be used for it. */
  let defaultAfterSwitch: Promise<void> | null = null;
  /**
   * What still goes back for the chats a mode moved: under `anonymous`, those that had a request
   * out. Under Sealed the `first` list, when the switch itself couldn't read it, puts them all
   * back; `later` ones only the moves that are `due`.
   */
  let restorePhase: 'off' | 'anonymous' | 'first' | 'later' = 'off';
  /** Requests handed to the main process whose run isn't over, by chat, also once stopped: a model saved meanwhile can be lost. */
  const requestsOut = new Map<string, number>();
  const chatBusy = (convId: string): boolean => isConversationSending(convId) || requestsOut.has(convId);
  async function whileOut<T>(convId: string, request: () => Promise<T>): Promise<T> {
    requestsOut.set(convId, (requestsOut.get(convId) ?? 0) + 1);
    try {
      return await request();
    } finally {
      const left = requestsOut.get(convId)! - 1;
      if (left > 0) requestsOut.set(convId, left);
      else requestsOut.delete(convId);
    }
  }
  /** Stop presses per conversation: a request checks its count is unchanged after every wait. */
  /**
   * Which request owns each conversation's "sending" state. Only the owner may
   * clear it, so an earlier request finishing late can't end a follow-up's;
   * Stop takes ownership away, which also cancels a request still waiting.
   */
  const sendOwners = new Map<string, number>();
  /** The last send each conversation started, kept once it is over. */
  const latestSends = new Map<string, number>();
  let sendSeq = 0;
  function beginSend(convId: string): number {
    const token = ++sendSeq;
    sendOwners.set(convId, token);
    latestSends.set(convId, token);
    setConversationSending(convId, true);
    return token;
  }
  const ownsSend = (convId: string, token: number): boolean => sendOwners.get(convId) === token;
  /** A done or error event from a send that a newer one has replaced, even one that is over: it must not touch the chat. */
  const isStaleStreamEvent = (data: { conversationId: string; sendId?: number }): boolean =>
    staleStreamEvent(latestSends.get(data.conversationId), data.sendId);
  /** Output of a send that no longer holds the chat (stopped, or replaced): it must not reach the chat's reply. */
  const isStaleReplyEvent = (data: { conversationId: string; sendId?: number }): boolean =>
    staleReplyEvent(sendOwners.get(data.conversationId), data.sendId);
  function endSend(convId: string, token: number): void {
    if (!ownsSend(convId, token)) return;
    sendOwners.delete(convId);
    setConversationSending(convId, false);
  }
  /** A model the new chat was started on by hand (Home's), which the default must not replace. */
  let draftModel: string | null = null;
  let draftStudioProject: string | null = null;
  let studioOpenToken = 0;
  /**
   * Bumped whenever the new-chat screen's model is chosen or the draft is
   * replaced: a Private list read that resolves after it must not move the
   * draft off what the user just picked.
   */
  let draftSelectionRevision = 0;
  uiState.chatPrivacyByConversation = loadChatPrivacy();

  /** Remembers the strictest TEE mode a prompt in this chat went out under, whatever came back (see `unmarkRefused` for one that never left). */
  function markTeeChat(convId: string, mode: 'sealed' | 'private'): void {
    const record = uiState.chatPrivacyByConversation;
    if (privacyCovers(record[convId] ?? 'anonymous', mode)) return;
    uiState.chatPrivacyByConversation = { ...record, [convId]: mode };
    saveChatPrivacy(uiState.chatPrivacyByConversation);
    notifyUiStateChanged();
  }

  /** The list was read under another mode than the one on screen: nothing may be chosen by its prices. */
  function catalogStale(): boolean {
    return catalogIsStale(uiState.chatModelsPrivacyMode, privacyResource.getSnapshot().data?.mode);
  }

  /** `mode` is the one on screen, and the last read of the list worked and was under it. */
  function listReadFor(mode: GatewayPrivacyMode): boolean {
    return uiState.chatModelsError === null && privacyResource.getSnapshot().data?.mode === mode && !catalogStale();
  }

  function applyDefaultModel(): void {
    if (activeConversation) return;
    if (catalogStale()) {
      // The list for the new mode comes once the switch lands; one that fails goes back to this list's mode.
      if (getPrivacySwitchState().switching && !defaultAfterSwitch) {
        defaultAfterSwitch = whenPrivacySwitchSettled().then(() => {
          defaultAfterSwitch = null;
          if (catalogStale()) return;
          applyDefaultModel();
          notifyUiStateChanged();
        });
      }
      return;
    }
    const current = uiState.chatSelectedModelId;
    const listed = current ? findChatModel(uiState.chatModels, current) : null;
    const lastModel = loadLastChatModel();
    if (!listed && current && uiState.chatModels.length === 0) return;
    // Sellers appear over the first seconds, so a default picked early may be
    // paid only because no free seller had been found yet. Nobody chose it, so
    // it moves to a free one as soon as there is one.
    if (current && current === keptSealedOnly) return;
    // A list that dropped the chosen model (a TEE mode lists fewer) moved us off it;
    // once it is listed again, go back to what the user chose.
    // The mode moved it for a reason; going back waits until the mode ends.
    if (privateMoves.get(DRAFT)?.to === current && listed) return;
    if (draftModel && current === draftModel && listed?.type === 'text') return;
    if (lastModel && current !== lastModel && findChatModel(uiState.chatModels, lastModel)?.type === 'text') {
      uiState.chatSelectedModelId = lastModel;
      void refreshPermissionModeForModel(lastModel);
      return;
    }
    // The saved choice counts only while it is the model selected: a fallback
    // picked because it went unlisted is still provisional.
    // A free one nobody chose moves too once the apps leave it out (a trusted
    // seller now serves another model free).
    const keep = listed?.type === 'text'
      && (current === lastModel || (listed.free && listedModels(uiState.chatModels).includes(listed)) || splitPinnedModel(current).peerId);
    if (keep) return;
    const next = chooseDefaultChatModel(uiState.chatModels, lastModel);
    if (next && next !== current) {
      // A TEE mode's shorter list left the model out: like a move the mode
      // makes itself, it is undone when the mode ends.
      if (current && (privacyResource.getSnapshot().data?.mode ?? 'anonymous') !== 'anonymous') {
        privateChoice = { from: privateMoves.get(DRAFT)?.from ?? current, to: next };
        privateMoves.set(DRAFT, privateChoice);
      }
      uiState.chatSelectedModelId = next;
      void refreshPermissionModeForModel(next);
    }
  }

  async function refreshChatModels(options: { force?: boolean } = {}): Promise<void> {
    if (!bridge?.chatListModels) return;
    if (modelRefreshInFlight) {
      // A forced read wants the list as it is now, not one that began earlier.
      if (!options.force) return modelRefreshInFlight;
      await modelRefreshInFlight;
    }
    if (modelRetryTimer) {
      clearTimeout(modelRetryTimer);
      modelRetryTimer = null;
    }
    uiState.chatModelsLoading = true;
    notifyUiStateChanged();
    const shownAtStart = getPrivacySwitchState().switching ? null : privacyResource.getSnapshot().data?.mode ?? null;
    modelRefreshInFlight = (async () => {
      try {
        const result = await bridge.chatListModels!(options.force ? { force: true } : undefined);
        if (result.ok) {
          uiState.chatModels = Array.isArray(result.data) ? result.data : [];
          uiState.chatModelsPrivacyMode = result.privacy ?? shownAtStart;
          for (const model of uiState.chatModels) {
            if (sealedOnly(model)) sealedOnlySeen.add(model.id);
            else sealedOnlySeen.delete(model.id);
          }
          // The list comes from the peers found so far, so it can be empty just after
          // launch, with a short-lived cache in front of it.
          if (uiState.chatModels.some((model) => model.type === 'text')) modelRetryCount = 0;
          else scheduleModelRetry({ force: true });
          uiState.chatModelsError = null;
          applyDefaultModel();
          if (restorePhase === 'first' && listReadFor('sealed')) {
            if (restoreForSealed()) judgeForTeeMode(uiState.chatSelectedModelId);
            markDueMoves();
          } else restoreDueMoves();
          clearUnlistedImageModel();
          if (!firstModelShownRecorded && uiState.chatSelectedModelId) {
            firstModelShownRecorded = true;
            recordFirstModelShown({ service: uiState.chatSelectedModelId });
          }
        } else {
          uiState.chatModelsError = result.error || 'The gateway did not return a model list.';
          scheduleModelRetry();
        }
      } catch (error) {
        uiState.chatModelsError = asErrorMessage(error, 'The gateway did not return a model list.');
        scheduleModelRetry();
      } finally {
        uiState.chatModelsLoading = false;
        modelRefreshInFlight = null;
        notifyUiStateChanged();
      }
    })();
    return modelRefreshInFlight;
  }

  /** Not saved as the last model: nobody chose it, and it shouldn't outlive the mode. */
  function moveModelForMode(next: string): void {
    const convId = uiState.chatActiveConversation;
    const key = convId ?? DRAFT;
    const current = uiState.chatSelectedModelId;
    privateChoice = { from: privateMoves.get(key)?.from ?? current, to: next };
    privateMoves.set(key, privateChoice);
    uiState.chatImageModelId = null;
    uiState.chatSelectedModelId = next;
    clearChatNotices();
    // The open chat carries on with the model the mode can use. An image to try again has its own.
    if (convId) {
      const imageRetry = imageRetryByConversation.has(convId);
      saveChatModel(convId, next, { keepStopNotice: imageRetry });
      if (imageRetry) {
        showImageTarget(convId);
        displayStopNotice(stopNoticeByConversation.get(convId));
      }
    }
    void refreshPermissionModeForModel(next);
    notifyUiStateChanged();
  }

  /**
   * The mode that moved chats has ended: each one still on the model it chose
   * goes back to its own, whether it is open or not. One the user moved since
   * keeps the user's choice. `backTo` says what the new mode lists for a chat's
   * own model: null leaves the chat where it is, and one that differs (its pin
   * left out) counts as a move too, undone when that mode ends or lists it.
   * A chat with a request out goes back once that is over: its run ends in the
   * history it started with, which would drop the model saved meanwhile.
   */
  function restorePrivateMoves(backTo: (modelId: string, move: ModeMove) => string | null = (modelId) => modelId): void {
    const moves = [...privateMoves].flatMap(([key, move]) => {
      const own = backTo(move.from, move);
      if (own === null || (own === move.to && own !== move.from)) return [];
      if (key !== DRAFT && chatBusy(key)) {
        move.due = true;
        return [];
      }
      return [{ key, move, own }];
    });
    for (const { key } of moves) privateMoves.delete(key);
    const choice = privateChoice && backTo(privateChoice.from, privateChoice);
    if (privateChoice && choice) privateChoice = choice === privateChoice.from ? null : { from: privateChoice.from, to: choice };
    const active = uiState.chatActiveConversation;
    for (const { key, move, own } of moves) {
      if (key === DRAFT) {
        if (active || uiState.chatSelectedModelId !== move.to) continue;
        if (own !== move.from) privateMoves.set(key, { from: move.from, to: own });
        uiState.chatSelectedModelId = own;
        void refreshPermissionModeForModel(own);
        continue;
      }
      const saved = pendingModelUpdates.get(key)?.modelId ?? modelChoices.get(key)?.modelId ?? findConversationSummary(key)?.service;
      if (saved !== move.to) continue;
      if (own !== move.from) privateMoves.set(key, { from: move.from, to: own });
      if (key === active) {
        uiState.chatSelectedModelId = own;
        void refreshPermissionModeForModel(own);
      }
      saveChatModel(key, own, { keepStopNotice: true });
    }
    notifyUiStateChanged();
  }

  /**
   * From Private to Sealed: a chat Private moved goes back if Sealed lists its
   * own model, on its pinned seller only if Sealed lists that one. Without
   * funds it stays on a free model rather than go back to a paid one. Returns
   * whether the chat on screen (or the draft) was one of them.
   */
  function restoreForSealed(): boolean {
    const key = uiState.chatActiveConversation ?? DRAFT;
    const moved = privateMoves.get(key);
    const someFree = uiState.chatModels.some((model) => model.type === 'text' && model.free);
    restorePrivateMoves((id, move) => {
      const own = payableSelection(uiState.chatModels, id, selectHasFunds(uiState));
      if (own || !someFree) return own ?? listedSelection(uiState.chatModels, id);
      move.due = true;
      return null;
    });
    restorePhase = 'later';
    return moved !== undefined && privateMoves.get(key) !== moved;
  }

  /** After the last word on which model each chat is on: a later list may bring back what this one leaves out. */
  function markDueMoves(): void {
    for (const move of [...privateMoves.values(), ...(privateChoice ? [privateChoice] : [])]) {
      if (listedSelection(uiState.chatModels, move.from) !== move.from) move.due = true;
    }
  }

  /** Undoes the moves that are due and can be undone now: on a later list, and once a request that held one up is over. */
  function restoreDueMoves(): void {
    if (restorePhase === 'anonymous' && privacyResource.getSnapshot().data?.mode === 'anonymous') restorePrivateMoves();
    if (restorePhase !== 'later' || !listReadFor('sealed')) return;
    restorePrivateMoves((id, move) => (move.due ? payableSelection(uiState.chatModels, id, selectHasFunds(uiState)) : null));
    markDueMoves();
  }

  /** Moves the chat on screen off `own` when the mode's list says it wouldn't answer there. */
  function judgeForTeeMode(own: string): void {
    const next = chooseModelForTeeMode(uiState.chatModels, own, selectHasFunds(uiState));
    if (!next || next === uiState.chatSelectedModelId) return;
    uiState.chatSelectedModelId = own;
    moveModelForMode(next);
  }

  /**
   * Applies the user's new-chat or private-history choice when the toggle is
   * chosen. Model changes wait for privacySwitchLanded, after the gateway
   * successfully switches. The open chat stays open unless `newChat`; carrying
   * a chat into a less private mode than its history needs `keepPrivateHistory`.
   */
  function privacyModeChosen(mode: GatewayPrivacyMode, choice: PrivacySwitchChoice = {}): void {
    if (choice.newChat && activeConversation) startNewChat();
    else if (choice.keepPrivateHistory) {
      const convId = choice.conversationId ?? uiState.chatActiveConversation;
      // The warning named the chat on screen; another chat opened since then
      // (or one whose own history isn't loaded yet) gets no consent.
      if (convId && convId === uiState.chatActiveConversation && openChatLoaded(uiState)) {
        const shown = (uiState.chatMessages as ChatMessage[]).flatMap((message) => replyIdsOf(message.meta));
        historyAllowedIn.set(convId, { mode, replies: [...shown, ...(emptyReplies.get(convId) ?? [])] });
      }
    }
    // Models move only once the gateway has switched (privacySwitchLanded): a
    // switch that fails changes nothing about the chat.
  }


  /** Once the gateway has switched: its list now says what each model costs under this mode. */
  async function privacySwitchLanded(mode: GatewayPrivacyMode): Promise<void> {
    keptSealedOnly = null;
    restorePhase = 'off';
    if (mode === 'anonymous') {
      restorePhase = 'anonymous';
      restorePrivateMoves();
      await refreshChatModels({ force: true });
      return;
    }
    // The chat and its model as the switch landed: a list read that comes back
    // after the user moved on must not change another chat's model.
    const chatAtStart = uiState.chatActiveConversation;
    const before = uiState.chatSelectedModelId;
    const revisionAtStart = chatAtStart ? modelChoices.get(chatAtStart)?.revision : draftSelectionRevision;
    const ownModel = (id: string): boolean => privateMoves.get(chatAtStart ?? DRAFT)?.to !== id
      && (chatAtStart !== null || modelChosen(id));
    const listedBefore = findChatModel(uiState.chatModels, before);
    if (mode === 'private' && ownModel(before) && (listedBefore ? sealedOnly(listedBefore) : sealedOnlySeen.has(splitPinnedModel(before).modelId))) keptSealedOnly = before;
    await refreshChatModels({ force: true });
    const movedOn = uiState.chatActiveConversation !== chatAtStart
      || (chatAtStart ? modelChoices.get(chatAtStart)?.revision : draftSelectionRevision) !== revisionAtStart;
    // A read that failed leaves an older list, and a newer switch may have brought its own:
    // neither's sellers and prices say anything about this mode now.
    if (!listReadFor(mode)) {
      if (mode === 'sealed') restorePhase = 'first';
      return;
    }
    const restored = mode === 'sealed' && restoreForSealed();
    // Judged from the model it had, not the refresh's own default for one no longer listed, which prefers free.
    if (!movedOn && !keptSealedOnly) judgeForTeeMode(restored ? uiState.chatSelectedModelId : before);
    if (mode === 'sealed') markDueMoves();
  }


  function scheduleModelRetry(options: { force?: boolean } = {}): void {
    if (modelRetryTimer || modelRetryCount >= MODEL_LIST_MAX_AUTO_RETRIES) return;
    modelRetryCount += 1;
    modelRetryTimer = setTimeout(() => {
      modelRetryTimer = null;
      void refreshChatModels(options);
    }, MODEL_LIST_RETRY_MS);
  }

  function selectChatModel(modelId: string): void {
    const id = modelId.trim();
    if (!id) return;
    const model = findChatModel(uiState.chatModels, id);
    const image = uiState.chatImageModelId;
    if (!model && image && splitPinnedModel(id).modelId === splitPinnedModel(image).modelId) {
      // Another seller, or Auto, for the image model on screen, which the list leaves out: it is no text model.
      if (uiState.chatActiveConversation) imageModelPicked(uiState.chatActiveConversation, id);
      uiState.chatImageModelId = id;
      clearUnlistedImageModel();
      notifyUiStateChanged();
      return;
    }
    if (model && model.type !== 'text') {
      // Image models drive the image tool; the conversation keeps its text model.
      const picked = model.type === 'image' ? id : null;
      // The chat on screen, which may still be loading.
      if (uiState.chatActiveConversation) imageModelPicked(uiState.chatActiveConversation, picked);
      uiState.chatImageModelId = picked;
      if (model.type !== 'image') showChatError(`${model.label} cannot be used in the chat.`);
      notifyUiStateChanged();
      return;
    }
    if (uiState.chatActiveConversation) imageModelPicked(uiState.chatActiveConversation, null);
    uiState.chatImageModelId = null;
    uiState.chatSelectedModelId = id;
    // The user's own pick replaces whatever the mode chose, for this chat and new ones.
    keptSealedOnly = null;
    privateMoves.delete(uiState.chatActiveConversation ?? DRAFT);
    privateChoice = null;
    draftModel = null;
    if (!uiState.chatActiveConversation) draftSelectionRevision += 1;
    clearChatNotices();
    saveLastChatModel(id);
    saveOpenChatModel(id);
    void refreshPermissionModeForModel(id);
    notifyUiStateChanged();
  }

  /** The open chat continues on `id` (the model it is saved with, for its next send). */
  function saveOpenChatModel(id: string): void {
    // The chat on screen, which may still be loading: not the last one loaded.
    saveChatModel(uiState.chatActiveConversation, id);
  }

  /**
   * Saves `id` as the chat's model (a draft has no chat yet: nothing to save but the selection).
   * `keepStopNotice`: the user didn't pick it, so a request to try again (an image, or one that
   * lacked funds) stays one.
   */
  function saveChatModel(convId: string | null, id: string, options: { keepStopNotice?: boolean } = {}): void {
    const kept = convId && options.keepStopNotice
      && (imageRetryByConversation.has(convId) || 'funds' in (stopNoticeByConversation.get(convId) ?? {}));
    if (convId && !kept) carryStopNotice(convId, id);
    if (convId) modelChoices.set(convId, { revision: (modelChoices.get(convId)?.revision ?? 0) + 1, modelId: id });
    if (convId) {
      if (activeConversation?.id === convId) activeConversation.service = id;
      const summary = getConversationSummaries().find((c) => c.id === convId);
      if (summary) summary.service = id;
    }
    if (bridge?.chatAiSetModel) {
      const update = bridge.chatAiSetModel(convId, id)
        .catch((error: unknown) => ({ ok: false, error: asErrorMessage(error) }));
      if (convId) {
        const entry = {
          modelId: id,
          done: update.then((result) => {
            if (pendingModelUpdates.get(convId) === entry) pendingModelUpdates.delete(convId);
            if (!result.ok) appendSystemLog(`Could not save the chat's model: ${result.error ?? 'unknown error'}`);
          }),
        };
        pendingModelUpdates.set(convId, entry);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Agent access / tool approval (remembered per model)
  // ---------------------------------------------------------------------------

  const normalizePermissionMode = (value: unknown): ChatPermissionMode => (value === 'full' ? 'full' : 'manual');

  async function refreshPermissionModeForModel(modelId = uiState.chatSelectedModelId): Promise<void> {
    const token = ++permissionRefreshToken;
    const id = modelId.trim();
    uiState.chatPermissionMode = 'manual';
    permissionModeModelId = null;
    notifyUiStateChanged();
    if (!id || !bridge?.chatPermissionModeGet) return;
    try {
      const result = await bridge.chatPermissionModeGet(id);
      if (token !== permissionRefreshToken || id !== uiState.chatSelectedModelId) return;
      if (result?.ok && result.mode) {
        uiState.chatPermissionMode = normalizePermissionMode(result.mode);
        permissionModeModelId = id;
        notifyUiStateChanged();
      }
    } catch {
      // Keep the current in-memory value.
    }
  }

  function setChatPermissionMode(mode: ChatPermissionMode): void {
    const nextMode = normalizePermissionMode(mode);
    uiState.chatPermissionMode = nextMode;
    const modelId = uiState.chatSelectedModelId;
    permissionModeModelId = modelId.trim() || null;
    if (modelId) void bridge?.chatPermissionModeSet?.(modelId, nextMode)?.catch(() => undefined);
    notifyUiStateChanged();
  }

  function setToolApprovalRequests(requests: ToolApprovalRequest[]): void {
    uiState.chatToolApprovalRequests = requests;
    uiState.chatToolApprovalRequest = requests[0] ?? null;
  }

  function decideToolApproval(decision: ToolApprovalDecision, requestId?: string): void {
    const request = requestId
      ? uiState.chatToolApprovalRequests.find((entry) => entry.id === requestId) ?? null
      : uiState.chatToolApprovalRequest;
    if (!request) return;
    setToolApprovalRequests(uiState.chatToolApprovalRequests.filter((entry) => entry.id !== request.id));
    notifyUiStateChanged();
    void bridge?.chatToolApprovalDecision?.(request.id, decision);
  }

  // ---------------------------------------------------------------------------
  // Sending state + streaming indicator
  // ---------------------------------------------------------------------------

  function isConversationSending(convId: string | null | undefined): boolean {
    return Boolean(convId && turnsByConversation.has(convId));
  }

  function syncActiveConversationSendingState(): void {
    const activeConvId = uiState.chatActiveConversation;
    const turn = activeConvId ? turnsByConversation.get(activeConvId) : undefined;
    const conversationSending = turn !== undefined;
    // A first message on the new-chat screen, still waiting for a model or
    // its chat, keeps its Sending and Stop while other chats finish.
    const draftSending = !activeConvId && shownDraft !== 0 && !stoppedDrafts.has(shownDraft);
    const sending = conversationSending || draftSending;
    uiState.chatSendingConversationIds = turnsByConversation.size === 0 ? [] : Array.from(turnsByConversation.keys());
    uiState.chatSending = sending;
    uiState.chatSendingConversationId = conversationSending ? activeConvId : null;
    projectActiveTurnTiming(turn);
    uiState.chatInputDisabled = sending;
    uiState.chatSendDisabled = sending;
    uiState.chatAbortVisible = sending;
    uiState.chatWaitingForStream = sending;
    if (!draftSending) {
      uiState.chatThinkingPhase = null;
      clearThinkingPhaseExpiry();
    }
    notifyUiStateChanged();
  }

  /** Shows the open chat's turn timing: when its turn started and, while it waits on its provider, since when. */
  function projectActiveTurnTiming(turn: ConversationTurn | undefined): void {
    uiState.chatThinkingStartedAt = turn?.startedAt ?? null;
    uiState.chatProviderWaitStartedAt = turn?.waitingForProviderSince ?? null;
  }

  function setConversationSending(convId: string, sending: boolean): void {
    if (sending) {
      // Nothing has reached the provider yet: its wait starts with the first turn.
      if (!turnsByConversation.has(convId)) turnsByConversation.set(convId, { startedAt: Date.now(), waitingForProviderSince: null, earlierTextBlocks: 0 });
    } else {
      turnsByConversation.delete(convId);
      // Once whatever ended the send has said why, which names the model it went out on.
      queueMicrotask(restoreDueMoves);
    }
    syncActiveConversationSendingState();
    notifyUiStateChangedSync();
  }

  /**
   * Ends a turn's wait on its provider at the turn's first output: a tool call
   * (no `deltaText`), or a text or reasoning delta whose text is not blank.
   * Clears the open chat's copy too, and says whether a wait ended so the
   * caller can notify.
   */
  function endProviderWait(convId: string, deltaText?: string): boolean {
    const turn = turnsByConversation.get(convId);
    if (turn?.waitingForProviderSince == null) return false;
    if (deltaText !== undefined && !String(deltaText).trim()) return false;
    turn.waitingForProviderSince = null;
    if (convId === uiState.chatActiveConversation) projectActiveTurnTiming(turn);
    return true;
  }

  /** Sending flag for the new-chat screen, before a conversation exists. */
  function setDraftSending(sending: boolean): void {
    uiState.chatSending = sending;
    uiState.chatSendingConversationId = null;
    uiState.chatInputDisabled = sending;
    uiState.chatSendDisabled = sending;
    uiState.chatAbortVisible = sending;
    uiState.chatWaitingForStream = sending;
    if (!sending) {
      uiState.chatThinkingPhase = null;
      clearThinkingPhaseExpiry();
    }
    notifyUiStateChanged();
  }

  // ---------------------------------------------------------------------------
  // Streaming message bookkeeping
  // ---------------------------------------------------------------------------

  function queueScrollChatToBottom(): void {
    requestAnimationFrame(() => {
      const container = document.querySelector<HTMLElement>('[data-chat-scroll]');
      if (!container) return;
      if (container.scrollHeight - container.scrollTop - container.clientHeight < 40) {
        container.scrollTop = container.scrollHeight;
      }
    });
  }

  function queueAnimationFrame(callback: () => void): void {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(callback);
      return;
    }
    setTimeout(callback, 16);
  }

  function setLocalConversationMessages(convId: string, messages: ChatMessage[]): void {
    localConversationMessages.set(convId, messages.map(cloneChatMessage));
  }

  /** Shows `messages` as the chat's: its cache, the open chat's list and the active conversation. */
  function projectConversationMessages(convId: string, messages: ChatMessage[], updatedAt: number): void {
    setLocalConversationMessages(convId, messages);
    if (convId === uiState.chatActiveConversation) uiState.chatMessages = messages;
    if (activeConversation?.id === convId) {
      activeConversation.messages = messages;
      activeConversation.updatedAt = updatedAt;
    }
  }

  function getLocalConversationMessages(convId: string): ChatMessage[] | null {
    const cached = localConversationMessages.get(convId);
    return cached ? cached.map(cloneChatMessage) : null;
  }

  /**
   * The chat's messages as far as this window knows them. While the chat is
   * still opening, or when it couldn't be read, the screen shows the previous
   * chat's messages, so they never stand in for its own.
   */
  function messagesForConversation(convId: string): ChatMessage[] {
    return getLocalConversationMessages(convId)
      ?? (convId === uiState.chatActiveConversation && openChatLoaded(uiState)
        ? (uiState.chatMessages as ChatMessage[]) : []);
  }

  function setStreamingMessage(message: ChatMessage | null): void {
    uiState.chatStreamingMessage = message ? cloneChatMessage(message) : null;
    notifyUiStateChangedSync();
    if (message) queueScrollChatToBottom();
  }

  function flushStreamingMessage(): void {
    const activeConvId = uiState.chatActiveConversation;
    const message = activeConvId ? streamingMessagesByConversation.get(activeConvId) ?? null : null;
    uiState.chatStreamingMessage = message ? cloneChatMessage(message) : null;
    notifyUiStateChanged();
    if (uiState.chatStreamingMessage) queueScrollChatToBottom();
  }

  function scheduleStreamingMessageFlush(convId: string): void {
    if (uiState.chatActiveConversation !== convId) return;
    if (pendingStreamingUiFlushes.has(convId)) return;
    pendingStreamingUiFlushes.add(convId);
    queueAnimationFrame(() => {
      pendingStreamingUiFlushes.delete(convId);
      if (uiState.chatActiveConversation === convId) flushStreamingMessage();
    });
  }

  function getConversationStreamingMessage(convId: string): ChatMessage | null {
    const message = streamingMessagesByConversation.get(convId);
    return message ? cloneChatMessage(message) : null;
  }

  function hasConversationStreamingMessage(convId: string): boolean {
    return streamingMessagesByConversation.has(convId);
  }

  function setConversationStreamingMessage(convId: string, message: ChatMessage | null): void {
    if (message) streamingMessagesByConversation.set(convId, cloneChatMessage(message));
    else streamingMessagesByConversation.delete(convId);
    pendingStreamingUiFlushes.delete(convId);
    if (uiState.chatActiveConversation === convId) setStreamingMessage(message);
  }

  function updateStreamingMessage(convId: string, mutator: (message: ChatMessage) => void): void {
    const current = streamingMessagesByConversation.get(convId);
    if (!current) return;
    mutator(current);
    scheduleStreamingMessageFlush(convId);
  }

  function materializeStreamingMessage(message: ChatMessage | null): ChatMessage | null {
    if (!message) return null;
    const cloned = cloneChatMessage(message);
    // Strip synthetic renderKeys/IDs so merged turns fall back to positional
    // keys, and drop streaming-only inline-think bookkeeping.
    if (Array.isArray(cloned.content)) {
      for (const block of cloned.content as ContentBlock[]) {
        delete block.renderKey;
        // A stopped or cut-off reply never got its block-stop; it's over either way.
        delete block.streaming;
        if (typeof block.id === 'string' && /^(text|thinking)-[\d-]+$/.test(block.id)) delete block.id;
        if (block.details && typeof block.details === 'object') {
          const details = block.details as Record<string, unknown>;
          delete details.inlineThinkFor;
          delete details.inlineThink;
          if (Object.keys(details).length === 0) delete block.details;
        }
      }
    }
    return cloned;
  }

  /**
   * Ends the chat's streaming reply where it stands: what already streamed
   * becomes a reply of its own, and the buffer is emptied for the next run.
   * `own`: it answers a prompt sent from this window.
   */
  function keepStreamedPart(convId: string, own: boolean): void {
    const finalized = materializeStreamingMessage(getConversationStreamingMessage(convId));
    const outputAlreadyStarted = Boolean(
      finalized && (Array.isArray(finalized.content) ? finalized.content.length > 0 : Boolean(finalized.content)),
    );
    if (finalized && outputAlreadyStarted) {
      if (convId === uiState.chatActiveConversation) commitAssistantMessage(finalized);
      else appendAssistantMessageToConversation(convId, finalized);
    } else if (own) {
      emptyReplies.set(convId, [...(emptyReplies.get(convId) ?? []), ...replyIdsOf(finalized?.meta)]);
    }
    setConversationStreamingMessage(convId, null);
  }

  /** A finished reply as a chat keeps it: inline reasoning moved out of its words, and a creation time. */
  function prepareAssistantMessage(message: ChatMessage): ChatMessage {
    if (Array.isArray(message?.content)) extractInlineThinkBlocks(message.content as ContentBlock[]);
    return { ...message, createdAt: message?.createdAt || Date.now() };
  }

  /** Adds a finished reply to the open chat and returns it as added. */
  function commitAssistantMessage(message: ChatMessage): ChatMessage {
    const assistantMessage = prepareAssistantMessage(message);
    uiState.chatMessages = [...uiState.chatMessages, assistantMessage];
    if (uiState.chatActiveConversation) {
      setLocalConversationMessages(uiState.chatActiveConversation, uiState.chatMessages as ChatMessage[]);
    }
    if (activeConversation) {
      activeConversation.messages = uiState.chatMessages as ChatMessage[];
      activeConversation.updatedAt = Number(assistantMessage.createdAt) || Date.now();
    }
    return assistantMessage;
  }

  function appendAssistantMessageToConversation(convId: string, message: ChatMessage): void {
    setLocalConversationMessages(convId, [...(getLocalConversationMessages(convId) ?? []), prepareAssistantMessage(message)]);
  }

  // ---------------------------------------------------------------------------
  // Conversations
  // ---------------------------------------------------------------------------

  async function refreshChatConversations(): Promise<void> {
    if (!bridge?.chatAiListConversations) return;
    const revisionsAtRead = new Map([...modelChoices].map(([id, choice]) => [id, choice.revision]));
    // A save still out when the read starts may land before the read answers.
    const savingAtRead = new Map([...pendingModelUpdates].map(([id, update]) => [id, update.modelId]));
    try {
      const result = await bridge.chatAiListConversations();
      if (result.ok) {
        // A list read before a model change was saved, or before it was even
        // made, still names the old model.
        const conversations = (Array.isArray(result.data) ? (result.data as ChatConversationSummary[]) : [])
          .map((summary) => {
            const pending = pendingModelUpdates.get(summary.id);
            if (pending) return { ...summary, service: pending.modelId };
            const choice = modelChoices.get(summary.id);
            if (choice && choice.revision !== revisionsAtRead.get(summary.id)) return { ...summary, service: choice.modelId };
            const saving = savingAtRead.get(summary.id);
            return saving ? { ...summary, service: saving } : summary;
          });
        uiState.chatConversations = conversations;
        const activeId = uiState.chatActiveConversation;
        const activeSummary = activeId ? conversations.find((c) => c.id === activeId) : undefined;
        if (activeSummary) {
          activeConversation = { ...(activeConversation || {}), ...activeSummary, messages: activeConversation?.messages || [] };
        }
        notifyUiStateChanged();
      }
    } catch {
      // Chat unavailable
    } finally {
      uiState.chatConversationsLoaded = true;
      notifyUiStateChanged();
    }
  }

  let chatConversationsRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  /** Coalesce bursts of stream events into one conversation-list refresh. */
  function scheduleChatConversationsRefresh(): void {
    if (chatConversationsRefreshTimer !== null) return;
    chatConversationsRefreshTimer = setTimeout(() => {
      chatConversationsRefreshTimer = null;
      void refreshChatConversations();
    }, 500);
  }

  async function refreshWorkspace(): Promise<void> {
    if (!bridge?.chatAiGetWorkspace) return;
    try {
      const result = await bridge.chatAiGetWorkspace();
      if (result.ok && result.data) {
        uiState.chatWorkspacePath = result.data.current;
        uiState.chatWorkspaceDefaultPath = result.data.default;
        desiredWorkspacePath = result.data.current;
        notifyUiStateChanged();
      }
    } catch {
      // Workspace selection unavailable
    }
  }

  async function restoreWorkspace(workspacePath: string): Promise<void> {
    if (!bridge?.chatAiSetWorkspace) return;
    const token = ++workspaceSwitchToken;
    desiredWorkspacePath = workspacePath;
    try {
      const result = await bridge.chatAiSetWorkspace(workspacePath);
      if (token !== workspaceSwitchToken) {
        // A newer selection won the race; re-apply it so main and the UI agree.
        const latestWorkspacePath = desiredWorkspacePath;
        if (latestWorkspacePath && latestWorkspacePath !== workspacePath) void restoreWorkspace(latestWorkspacePath);
        return;
      }
      if (result.ok && result.data) {
        uiState.chatWorkspacePath = result.data.current;
        uiState.chatWorkspaceDefaultPath = result.data.default;
        desiredWorkspacePath = result.data.current;
        notifyUiStateChanged();
      } else {
        desiredWorkspacePath = uiState.chatWorkspacePath || null;
      }
    } catch {
      if (token === workspaceSwitchToken) desiredWorkspacePath = uiState.chatWorkspacePath || null;
    }
  }

  /**
   * A new chat is made in the current workspace, so it holds still from Send
   * until the first message's chat exists: the workspace button is disabled,
   * and a chat opened from another project switches to it afterwards.
   */
  function holdWorkspace(): () => void {
    draftsCreating += 1;
    uiState.chatWorkspaceLocked = true;
    notifyUiStateChanged();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      draftsCreating -= 1;
      if (draftsCreating > 0) return;
      uiState.chatWorkspaceLocked = false;
      const held = heldWorkspacePath;
      heldWorkspacePath = null;
      notifyUiStateChanged();
      if (held) void restoreWorkspace(held);
    };
  }

  async function chooseWorkspace(): Promise<void> {
    if (!bridge?.pickDirectory || !bridge.chatAiSetWorkspace || uiState.chatWorkspaceLocked) return;
    try {
      const picked = await bridge.pickDirectory();
      if (!picked.ok || !picked.path) return;
      const token = ++workspaceSwitchToken;
      desiredWorkspacePath = picked.path;
      const result = await bridge.chatAiSetWorkspace(picked.path);
      if (!result.ok || !result.data) {
        if (token === workspaceSwitchToken) desiredWorkspacePath = uiState.chatWorkspacePath || null;
        showChatError(result.error || 'Failed to set workspace');
        return;
      }
      if (token !== workspaceSwitchToken) return;
      uiState.chatWorkspacePath = result.data.current;
      uiState.chatWorkspaceDefaultPath = result.data.default;
      desiredWorkspacePath = result.data.current;
      uiState.chatError = null;
      startNewChat();
      await refreshChatConversations();
      notifyUiStateChanged();
    } catch (err) {
      reportChatError(err, 'Failed to set workspace');
    }
  }

  async function openConversation(convId: string, options: { keepImageModel?: boolean } = {}): Promise<void> {
    if (!bridge?.chatAiGetConversation) return;
    // Leaving the new-chat screen, like starting another chat: a first message
    // still being prepared goes on in the background and doesn't pull the user back.
    newChatDraftVersion += 1;
    shownDraft = 0;
    draftStudioProject = null;
    const workspacePathAtOpen = uiState.chatWorkspacePath;
    const openToken = ++conversationOpenToken;
    // A slower answer for a chat the user has since left must not replace the current one.
    const isCurrentOpen = () => openToken === conversationOpenToken && uiState.chatActiveConversation === convId;
    uiState.chatActiveConversation = convId;
    uiState.chatOpeningConversationId = convId;
    clearChatNotices();
    showImageTarget(convId);
    clearUnlistedImageModel();
    displayStopNotice(stopNoticeByConversation.get(convId));
    // Its sending state shows while it loads: a prompt already on its way to
    // it (a new chat's first) keeps the composer busy.
    syncActiveConversationSendingState();
    notifyUiStateChanged();

    // A model choice still being saved, or made while this read was out, is
    // newer than what the read may return.
    const modelSaving = pendingModelUpdates.get(convId);
    const revisionAtRead = modelChoices.get(convId)?.revision;
    try {
      const result = await bridge.chatAiGetConversation(convId);
      if (!isCurrentOpen()) return;
      if (!result.ok || !result.data) {
        uiState.chatOpeningConversationId = null;
        reportChatError(result.error, 'Failed to open conversation');
        return;
      }
      const choice = modelChoices.get(convId);
      // Newest first, as the list refresh does: a save still out, then a choice
      // made since the read started, then the save that was out when it started.
      const chosen = pendingModelUpdates.get(convId)
        ?? (choice && choice.revision !== revisionAtRead ? choice : undefined)
        ?? modelSaving;
      const conv = { ...(result.data as ChatConversation), ...(chosen ? { service: chosen.modelId } : {}) };
      const serverMessages = normalizeInlineThinkInMessages(Array.isArray(conv.messages) ? conv.messages : []);
      // A prompt waiting on funds may not be in the session yet; Try again needs it on screen.
      const preferLocal = hasConversationStreamingMessage(convId) || isConversationSending(convId) || stopNoticeByConversation.has(convId);
      const nextMessages = preferLocal ? (getLocalConversationMessages(convId) ?? serverMessages) : serverMessages;
      activeConversation = { ...conv, messages: nextMessages };
      uiState.chatMessages = nextMessages;
      uiState.chatMessagesConversationId = convId;
      uiState.chatStreamingMessage = getConversationStreamingMessage(convId);
      syncActiveConversationSendingState();

      const modelId = typeof conv.service === 'string' ? conv.service.trim() : '';
      if (modelId) uiState.chatSelectedModelId = modelId;
      if (!options.keepImageModel) uiState.chatImageModelId = null;
      showImageTarget(convId);
      setLocalConversationMessages(convId, nextMessages);
      uiState.chatOpeningConversationId = null;
      void refreshPermissionModeForModel(uiState.chatSelectedModelId);
      notifyUiStateChanged();

      const convWorkspacePath = conv.workspacePath;
      if (typeof convWorkspacePath === 'string' && convWorkspacePath.length > 0 && !conv.studioProjectId) {
        // Held: the chat opened last decides, even one in the workspace already current.
        if (draftsCreating > 0) heldWorkspacePath = convWorkspacePath;
        else if (convWorkspacePath !== workspacePathAtOpen) void restoreWorkspace(convWorkspacePath);
      }
    } catch (err) {
      if (!isCurrentOpen()) return;
      uiState.chatOpeningConversationId = null;
      reportChatError(err, 'Failed to open conversation');
    }
  }

  /** Home shows one model while a chat is open; the new chat must use what's on screen. */
  function startNewChatOnModel(modelId: string): void {
    startNewChat();
    if (!modelId) return;
    // The user goes with the model on screen: it isn't one a TEE mode moved this chat to, which would go back later.
    privateMoves.delete(DRAFT);
    draftModel = modelId;
    draftSelectionRevision += 1;
    if (uiState.chatSelectedModelId === modelId) return;
    uiState.chatSelectedModelId = modelId;
    void refreshPermissionModeForModel(modelId);
    notifyUiStateChanged();
  }

  function startNewChat(): void {
    newChatDraftVersion += 1;
    draftSelectionRevision += 1;
    // A first message still being prepared goes on in the background.
    shownDraft = 0;
    draftModel = null;
    draftStudioProject = null;
    uiState.chatActiveConversation = null;
    uiState.chatOpeningConversationId = null;
    uiState.chatMessages = [];
    uiState.chatMessagesConversationId = null;
    setStreamingMessage(null);
    activeConversation = null;
    clearChatNotices();
    clearUnlistedImageModel();
    // Re-derive sending flags from the (now null) active conversation so the
    // thinking indicator doesn't leak in from a chat still streaming elsewhere.
    syncActiveConversationSendingState();
    const lastModel = loadLastChatModel();
    if (lastModel && (uiState.chatModels.length === 0 || findChatModel(uiState.chatModels, lastModel)?.type === 'text')) {
      uiState.chatSelectedModelId = lastModel;
    }
    // A model a TEE mode chose stays for new chats while the mode is on.
    privateMoves.delete(DRAFT);
    if (privateChoice && findChatModel(uiState.chatModels, privateChoice.to)) {
      uiState.chatSelectedModelId = privateChoice.to;
      privateMoves.set(DRAFT, privateChoice);
    }
    applyDefaultModel();
    void refreshPermissionModeForModel(uiState.chatSelectedModelId);
    notifyUiStateChanged();
  }

  async function openStudioProject(projectId: string): Promise<void> {
    if (!bridge?.studioProjectChat) return;
    const token = ++studioOpenToken;
    let conversationId: string | null = null;
    try {
      const result = await bridge.studioProjectChat(projectId);
      conversationId = result.ok ? result.conversationId ?? null : null;
    } catch {
    }
    if (token !== studioOpenToken) return;
    // The main process checked that this conversation exists; the cached list can be stale or failed to load.
    if (conversationId) {
      if (uiState.chatActiveConversation !== conversationId) await openConversation(conversationId);
      return;
    }
    if (draftStudioProject === projectId && uiState.chatActiveConversation === null) return;
    startNewChat();
    draftStudioProject = projectId;
  }

  function leaveStudioProject(): void {
    studioOpenToken += 1;
    draftStudioProject = null;
  }

  async function createStudioConversation(projectId: string, modelId: string): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    const result = await bridge?.studioProjectChat?.(projectId, modelId);
    if (!result?.ok || !result.conversationId) return { ok: false, error: result?.error ?? 'Could not start the project chat' };
    return { ok: true, data: { id: result.conversationId } };
  }

  async function createConversationForModel(
    modelId: string,
    options: { activate: boolean; keepImageModel?: boolean; studioProjectId?: string | null } = { activate: true },
  ): Promise<string | null> {
    if (!bridge?.chatAiCreateConversation) return null;
    if (!modelId) {
      showChatError(uiState.chatModelsError
        ? `No model is available: ${uiState.chatModelsError}`
        : 'Choose a model before starting a chat.');
      return null;
    }
    try {
      const result = options.studioProjectId
        ? await createStudioConversation(options.studioProjectId, modelId)
        : await bridge.chatAiCreateConversation(modelId);
      if (result.ok && result.data) {
        const conversationId = getConversationId(result.data);
        if (!conversationId) throw new Error('Conversation created but ID is missing');
        const draftMove = privateMoves.get(DRAFT);
        if (draftMove && modelId === draftMove.to) privateMoves.set(conversationId, draftMove);
        await refreshChatConversations();
        if (options.activate) await openConversation(conversationId, { keepImageModel: options.keepImageModel ?? false });
        uiState.chatError = null;
        notifyUiStateChanged();
        return conversationId;
      }
      reportChatError(result.error, 'Failed to create conversation');
    } catch (err) {
      reportChatError(err, 'Failed to create conversation');
    }
    return null;
  }

  /** True once the chat is gone; false when it couldn't be deleted (the error is shown in the chat). */
  async function deleteConversation(targetId?: string): Promise<string | null> {
    const convId = targetId || uiState.chatActiveConversation;
    if (!convId || !bridge?.chatAiDeleteConversation) return 'Could not delete the chat';
    const previousConversations = [...getConversationSummaries()];
    uiState.chatConversations = previousConversations.filter((conv) => conv.id !== convId);
    streamingMessagesByConversation.delete(convId);
    turnsByConversation.delete(convId);
    syncActiveConversationSendingState();
    if (convId === uiState.chatActiveConversation) startNewChat();
    else notifyUiStateChanged();

    try {
      const result = await bridge.chatAiDeleteConversation(convId) as { ok?: boolean; error?: string } | undefined;
      if (result && result.ok === false) throw new Error(result.error ?? 'Could not delete the chat');
      // Only now: a chat whose delete fails comes back with its unsaved
      // messages, its funds notice and the request Try again would resend.
      localConversationMessages.delete(convId);
      stopNoticeByConversation.delete(convId);
      outgoingPrompts.delete(convId);
      imageRetryByConversation.delete(convId);
      uiState.chatRefusedDrafts = uiState.chatRefusedDrafts.filter((draft) => draft.conversationId !== convId);
      if (Object.hasOwn(uiState.chatPrivacyByConversation, convId)) {
        const { [convId]: _deleted, ...kept } = uiState.chatPrivacyByConversation;
        uiState.chatPrivacyByConversation = kept;
        saveChatPrivacy(kept);
      }
      await refreshChatConversations();
      return null;
    } catch (err) {
      uiState.chatConversations = previousConversations;
      notifyUiStateChanged();
      void refreshChatConversations();
      return reportChatError(err, 'Failed to delete conversation');
    }
  }

  function renameConversation(convId: string, newTitle: string): void {
    const conversations = getConversationSummaries();
    const conv = conversations.find((c) => c.id === convId);
    if (conv) {
      conv.title = newTitle;
      uiState.chatConversations = [...conversations];
    }
    notifyUiStateChanged();
    void bridge?.chatAiRenameConversation?.(convId, newTitle)?.catch((err: unknown) => {
      appendSystemLog(`Failed to persist conversation rename: ${String(err)}`);
    });
  }

  async function setConversationFlags(
    convId: string,
    flags: ConversationFlags,
  ): Promise<string | null> {
    const previous = getConversationSummaries();
    const now = Date.now();
    // Shown at once; the list read after the write is the source of truth.
    uiState.chatConversations = previous.map((conv) => {
      if (conv.id !== convId) return conv;
      const next: ChatConversationSummary = { ...conv };
      if (flags.pinned === true) { next.pinnedAt = conv.pinnedAt ?? now; delete next.archivedAt; }
      if (flags.pinned === false) delete next.pinnedAt;
      if (flags.archived === true) { next.archivedAt = conv.archivedAt ?? now; delete next.pinnedAt; }
      if (flags.archived === false) delete next.archivedAt;
      return next;
    });
    notifyUiStateChanged();
    try {
      const result = await bridge?.chatAiSetConversationFlags?.(convId, flags);
      if (result && !result.ok) throw new Error(result.error ?? 'Could not update the chat');
      await refreshChatConversations();
      return null;
    } catch (err) {
      uiState.chatConversations = previous;
      notifyUiStateChanged();
      return reportChatError(err, 'Failed to update the chat');
    }
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  function buildUserMessageContent(text: string, attachments: PreparedChatAttachment[]): unknown {
    const blocks: ContentBlock[] = [];
    if (text.length > 0) blocks.push({ type: 'text', text });
    for (const attachment of attachments) {
      blocks.push({
        type: 'file',
        fileName: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        status: attachment.status,
        error: attachment.error,
        truncated: attachment.truncated,
        ...(attachment.attachmentId ? { attachmentId: attachment.attachmentId } : {}),
        attachment,
      });
      if (attachment.kind === 'image' && attachment.image?.data && attachment.image.mimeType) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: attachment.image.mimeType, data: attachment.image.data } });
      }
    }
    return blocks.length > 0 ? blocks : text;
  }

  async function prepareAttachmentsForSend(conversationId: string, rawAttachments: RawChatAttachment[] | undefined): Promise<PreparedChatAttachment[]> {
    if (!rawAttachments?.length) return [];
    if (!bridge?.chatPrepareAttachments) throw new Error('Attachment preparation is not available in this desktop build.');
    const result = await bridge.chatPrepareAttachments(conversationId, rawAttachments);
    if (!result.ok) throw new Error(result.error || 'Attachment preparation failed');
    return result.data ?? [];
  }

  function sendMessage(text: string, rawAttachments?: RawChatAttachment[], options: DraftSendOptions = {}): void {
    if (!bridge) return;
    if (text.trim().length === 0 && !rawAttachments?.length) return;

    // What the screen showed when Send was pressed: a message sent in Private
    // never goes out in a looser mode because the switch to Private failed.
    const privacyAtSubmit = options.privacyAtSubmit ?? privacyResource.getSnapshot().data?.mode;
    if (!uiState.chatActiveConversation) {
      const draftVersion = newChatDraftVersion;
      const draftToken = ++draftSeq;
      shownDraft = draftToken;
      const stillDraft = () => !stoppedDrafts.has(draftToken);
      // A default nobody chose can predate the free sellers or the list's final
      // ids, and a sent chat keeps its model: settle it against the list now.
      applyDefaultModel();
      let writtenWith = uiState.chatSelectedModelId;
      const studioProjectId = draftStudioProject;
      // What this submission was written with, kept for when the user moves on
      // to another chat: a model chosen there is that chat's, not this one's.
      let submitted = { modelId: writtenWith, chosen: modelChosen(writtenWith) };
      const needsFree = () => (draftVersion === newChatDraftVersion ? needsFreeModel() : needsFreeModel(submitted));
      setDraftSending(true);
      const releaseWorkspace = holdWorkspace();
      void (async () => {
        try {
          // A new chat keeps its model, and the mode being switched to can move it.
          if (await holdForPrivacySwitch()) {
            if (!stillDraft()) { stoppedDrafts.delete(draftToken); return; }
            const mode = privacyResource.getSnapshot().data?.mode;
            if (mode) await privacySwitchLanded(mode);
            if (draftVersion === newChatDraftVersion) {
              applyDefaultModel();
              writtenWith = uiState.chatSelectedModelId;
              submitted = { modelId: writtenWith, chosen: modelChosen(writtenWith) };
            }
          }
          const waited = await waitForFreeModel(stillDraft, needsFree);
          if (!stillDraft()) { stoppedDrafts.delete(draftToken); return; }
          // The draft's model is captured here: the user may switch before the
          // conversation finishes creating. A wait that found a free model moves to it.
          let modelId = writtenWith;
          if (waited) {
            if (draftVersion === newChatDraftVersion) {
              applyDefaultModel();
              modelId = uiState.chatSelectedModelId;
            } else if (!submitted.chosen && !needsFreeModel(submitted)) {
              // Left behind: the free model the wait found, never the last model
              // saved, which another chat may have chosen meanwhile.
              modelId = chooseDefaultChatModel(uiState.chatModels, null) ?? writtenWith;
            }
          }
          const convId = await createConversationForModel(modelId, { activate: false, studioProjectId });
          releaseWorkspace();
          // Stopped while the chat was being made: it stays, empty, and nothing is sent.
          if (!stillDraft()) { stoppedDrafts.delete(draftToken); return; }
          // The new chat's send is this prompt's from here on, before it opens:
          // a second submit while it loads finds it busy, and Stop there cancels this.
          const reserved = convId ? beginSend(convId) : null;
          // Only the draft on screen owns the composer's sending state.
          if (shownDraft === draftToken) {
            shownDraft = 0;
            if (uiState.chatActiveConversation === null) setDraftSending(false);
          }
          if (!convId || reserved === null) return;
          if (draftVersion === newChatDraftVersion) await openConversation(convId);
          if (!ownsSend(convId, reserved)) return;
          sendMessageToConversation(convId, text, rawAttachments, { ...options, ...(privacyAtSubmit ? { privacyAtSubmit } : {}), reservedToken: reserved });
        } finally {
          releaseWorkspace();
        }
      })();
      return;
    }
    sendMessageToConversation(uiState.chatActiveConversation, text, rawAttachments, { ...options, ...(privacyAtSubmit ? { privacyAtSubmit } : {}) });
  }

  /** Whether the user picked this model, rather than it being a default nobody chose. */
  function modelChosen(modelId: string | null): boolean {
    return (modelId !== null && modelId === loadLastChatModel()) || draftModel !== null || Boolean(modelId && splitPinnedModel(modelId).peerId);
  }

  /**
   * Whether a first message should hold until a free model is listed (see
   * `shouldWaitForFreeModel`): for the composer's selection, or for a
   * submission's own model once it is no longer on screen.
   */
  function needsFreeModel(selection?: { modelId: string | null; chosen: boolean }): boolean {
    const current = selection ? selection.modelId : uiState.chatSelectedModelId;
    return shouldWaitForFreeModel(uiState.chatModels, current, {
      chosen: selection ? selection.chosen : modelChosen(current),
      // A remote gateway that doesn't report its balance counts as funded.
      funded: (uiState.gatewayStatus?.mode === 'remote' && !uiState.creditsBalanceKnown)
        || (uiState.creditsBalanceKnown && Number(uiState.creditsTotalOwnedUsdc) > 0),
    });
  }

  /**
   * Re-reads the list until a free model shows up, the wait runs out, or the
   * send is stopped. True when it waited at all.
   */
  async function waitForFreeModel(stillSending: () => boolean, needs: () => boolean = needsFreeModel): Promise<boolean> {
    if (!needs()) return false;
    uiState.chatThinkingPhase = FINDING_FREE_MODEL;
    notifyUiStateChanged();
    const deadline = Date.now() + FREE_MODEL_WAIT_MS;
    for (;;) {
      await refreshChatModels({ force: true });
      if (!stillSending() || !needs() || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, FREE_MODEL_POLL_MS));
    }
    if (uiState.chatThinkingPhase === FINDING_FREE_MODEL) uiState.chatThinkingPhase = null;
    return true;
  }

  /**
   * `reservedToken`: the send a new chat's first prompt took before the chat
   * opened (see `sendMessage`); it goes out under that ownership, and not at
   * all if Stop took it meanwhile.
   */
  function sendMessageToConversation(convId: string, text: string, rawAttachments?: RawChatAttachment[], options: DraftSendOptions & { reservedToken?: number } = {}): void {
    const privacyAtSubmit = options.privacyAtSubmit ?? privacyResource.getSnapshot().data?.mode;
    const reserved = options.reservedToken;
    if (reserved !== undefined) {
      if (!ownsSend(convId, reserved)) return;
    } else if (isConversationSending(convId)) {
      showChatError('This conversation already has a request in progress.');
      return;
    }
    // Refused at once when it plainly can't go; the send itself checks again.
    const refuse = options.queued ? keepRefusedDraft(convId, { text, attachments: rawAttachments ?? [], mode: 'text' }) : showChatError;
    const refusal = historyRefusalNow(convId);
    if (refusal) {
      refuse(refusal);
      if (reserved !== undefined) endSend(convId, reserved);
      return;
    }
    const content = text.trim();
    clearChatNotices();
    dropUnsentPrompt(convId);
    // A newer text message supersedes an image request to try again, too.
    forgetStopNotice(convId);
    const token = reserved ?? beginSend(convId);
    void (async () => {
      let preparedAttachments: PreparedChatAttachment[];
      try {
        preparedAttachments = await prepareAttachmentsForSend(convId, rawAttachments);
      } catch (err) {
        reportChatError(err, 'Attachment preparation failed');
        endSend(convId, token);
        return;
      }
      if (!ownsSend(convId, token)) return;

      const readyAttachmentCount = preparedAttachments.filter((attachment) => attachment.status === 'ready').length;
      if (content.length === 0 && readyAttachmentCount === 0) {
        const firstError = preparedAttachments.find((attachment) => attachment.status === 'error')?.error;
        showChatError(firstError || 'No supported attachment content to send.');
        endSend(convId, token);
        return;
      }

      const textOnly = modelWithoutImages(convId, preparedAttachments);
      if (textOnly) showChatError(sendingWithoutImages(textOnly));

      const localMessages = await conversationHistory(convId);
      // Stopped while the history loaded: nothing is sent.
      if (!ownsSend(convId, token)) return;
      showUserPrompt(convId, localMessages, { content, attachments: preparedAttachments }, token);
      void dispatchChatRequest(convId, token, content, preparedAttachments, privacyAtSubmit, undefined, (reason) => refuse(reason, token));
    })();
  }

  let refusedDraftSeq = 0;

  /** Keeps a queued draft that a privacy check refuses, with the reason, and takes its prompt (`sendId`) off the screen if it was shown. */
  function keepRefusedDraft(convId: string, draft: Pick<RefusedDraft, 'text' | 'attachments' | 'mode'>): (reason: string, sendId?: number) => void {
    return (reason, sendId) => {
      if (sendId !== undefined) projectConversationMessages(convId, messagesForConversation(convId).filter((message) => message.sendId !== sendId), Date.now());
      uiState.chatRefusedDrafts = [...uiState.chatRefusedDrafts, { ...draft, id: `refused-${(refusedDraftSeq += 1)}`, conversationId: convId, reason }];
      notifyUiStateChanged();
    };
  }

  function takeRefusedDraft(id: string): void {
    uiState.chatRefusedDrafts = uiState.chatRefusedDrafts.filter((draft) => draft.id !== id);
    notifyUiStateChanged();
  }

  /** Shows a prompt on its way out after the chat's `history`, marked with its send. */
  function showUserPrompt(convId: string, history: ChatMessage[], { content, attachments }: SentPrompt, sendId: number): void {
    const now = Date.now();
    projectConversationMessages(convId, [...history, { role: 'user', content: buildUserMessageContent(content, attachments), createdAt: now, sendId }], now);
    notifyUiStateChanged();
  }

  /**
   * A prompt tried again belongs to send `sendId` from here. One that never went out is on screen
   * alone, marked with the send `refusedAs`, and is taken over. Any other stays in the chat's saved
   * history, so the prompt sent again is a new turn there, and is shown as one.
   */
  function showPromptAgain(convId: string, prompt: SentPrompt, sendId: number, refusedAs: number | undefined): void {
    const messages = messagesForConversation(convId);
    const shown = refusedAs === undefined ? -1 : messages.findIndex((message) => message.sendId === refusedAs);
    if (shown < 0) showUserPrompt(convId, messages, prompt, sendId);
    else projectConversationMessages(convId, messages.map((message, index) => (index === shown ? { ...message, sendId } : message)), Date.now());
  }

  const hasReadyImage = (attachments: PreparedChatAttachment[]): boolean => attachments.some((attachment) => attachment.kind === 'image' && attachment.status === 'ready');

  /** The model the chat's next message goes out on when it would lose an image among `attachments`; null when it loses none. */
  function modelWithoutImages(convId: string, attachments: PreparedChatAttachment[]): ChatModel | null {
    if (!hasReadyImage(attachments)) return null;
    const modelId = chatModelId(convId);
    const model = findChatModel(uiState.chatModels, modelId);
    return model && !modelAcceptsImages(model, modelId) ? model : null;
  }
  const sendingWithoutImages = (model: ChatModel): string => `${model.label} doesn't accept images. Sending without image input for this turn.`;

  /** A stop the user can fix and send again: neither kind is retried on its own. */
  function stopNoticeFor(stopReason: RequestStop | undefined, modelId: string): StopNotice | null {
    if (stopReason?.teeBlock) {
      const pinned = Boolean(splitPinnedModel(modelId).peerId);
      return { tee: { model: modelLabel(modelId), block: stopReason.teeBlock, ...(pinned ? { pinned } : {}) }, refusedId: modelId };
    }
    const funds = fundsNoticeFromStopReason(stopReason);
    return funds ? { funds, refusedId: modelId } : null;
  }

  const cannotTellEdits = (modelId: string): string => `Can't tell right now whether ${modelLabel(modelId)} can edit images, so this request wasn't sent. Try again in a moment, or pick another image model.`;
  const modelLabel = (modelId: string): string => findChatModel(uiState.chatModels, modelId)?.label ?? splitPinnedModel(modelId).modelId;
  const chatModelId = (convId: string): string => findConversationSummary(convId)?.service || uiState.chatSelectedModelId;

  /**
   * Takes in the failure of send `sendId`, once: its answer and its error event both report it, in
   * either order. A run the chat did not start itself (Telegram) has no `sendId` and is always taken
   * in. The notice names the model it went out on, whatever the chat is on by now.
   */
  function finishFailedSend(convId: string, sendId: number | undefined, result: { error?: string; stopReason?: RequestStop }): void {
    if (sendId !== undefined) {
      if (failedSends.get(convId) === sendId) return;
      failedSends.set(convId, sendId);
    }
    const latest = outgoingPrompts.get(convId);
    const sent = latest?.sendId === sendId ? latest : undefined;
    if (sent) outgoingPrompts.delete(convId);
    sent?.unmarkRefused(result.stopReason);
    const notice = stopNoticeFor(result.stopReason, sent?.modelId ?? chatModelId(convId));
    if (notice) {
      const kept = sent && 'tee' in notice && refusedUnsent(result.stopReason) ? { ...notice, prompt: sent } : notice;
      showStopNotice(convId, stopNoticeOn(kept, chatModelId(convId)));
      return;
    }
    if (result.error === 'Request aborted' || result.error === 'Aborted' || result.stopReason?.kind === 'aborted') return;
    if (convId === uiState.chatActiveConversation) {
      reportChatError(result.stopReason?.message || result.error, 'Request failed');
    } else {
      appendSystemLog(`Chat error: ${result.stopReason?.message || result.error || 'Request failed'}`);
    }
  }

  /** Whether a failed send was refused for good: its message may say anything, sending it again changes nothing. */
  function refusedForGood(stopReason: { errorCode?: string; retryable?: boolean; teeBlock?: TeePolicyBlock } | undefined): boolean {
    return stopReason?.teeBlock !== undefined || stopReason?.errorCode === TEE_POLICY_BLOCKED_CODE || stopReason?.retryable === false;
  }

  /** After a switch, the list on screen may still be the old mode's: waits for the switch, then reads the new one. */
  async function awaitCurrentCatalog(convId: string, token: number): Promise<void> {
    await holdForPrivacySwitch();
    if (ownsSend(convId, token) && catalogStale()) await refreshChatModels({ force: true });
  }

  /** Try again on a text prompt: `imageRefusal` says why it can't go out on a model, `keep` leaves it one to try again, `leaving` runs as it goes out. */
  type TextRetry = { hasImages: boolean; imageRefusal: (modelId: string) => string | null; keep: () => void; leaving: () => void };

  /** `token`: the request's ownership of the conversation (see `beginSend`); losing it cancels the request. `refuse`: see `clearForPrivacy`. */
  async function dispatchChatRequest(convId: string, token: number, content: string, attachments?: PreparedChatAttachment[], privacyAtSubmit?: GatewayPrivacyMode, retry?: TextRetry, refuse?: (reason: string) => void): Promise<void> {
    if (!bridge?.chatAiSendStream) {
      endSend(convId, token);
      return;
    }
    // The model picked before Send, not whatever the summary says once its save lands.
    const modelUpdate = pendingModelUpdates.get(convId);
    if (modelUpdate) await modelUpdate.done;
    if (!ownsSend(convId, token)) return;
    const modelNow = (): string => modelUpdate?.modelId || chatModelId(convId);
    if (retry?.hasImages) await awaitCurrentCatalog(convId, token);
    const privacy = await clearForPrivacy(convId, token, privacyAtSubmit, retry && (() => retry.imageRefusal(modelNow())), refuse);
    if (!privacy) {
      endSend(convId, token);
      retry?.keep();
      return;
    }
    const modelId = modelNow();
    if (!modelId) {
      reportChatError('Choose a model for this chat.', 'Request failed');
      endSend(convId, token);
      return;
    }

    // A new chat's first message is sent before its model's saved mode is read
    // back. Sending no mode then lets the run use the saved one; the main process
    // never runs with more access than is saved.
    const permissionMode = permissionModeModelId === modelId.trim() ? uiState.chatPermissionMode : undefined;

    retry?.leaving();
    const requestStartedAt = Date.now();
    streamCompletedAtByConversation.delete(convId);
    const send = () => {
      failedSends.delete(convId);
      outgoingPrompts.set(convId, { content, attachments: attachments ?? [], sendId: token, modelId, unmarkRefused: privacy.unmarkRefused });
      // `sendId` comes back on the run's done and error events (see `isStaleStreamEvent`).
      return whileOut(convId, () => bridge.chatAiSendStream!(convId, content || ' ', modelId, attachments, permissionMode, { ...privacy.outgoing, sendId: token }));
    };
    try {
      let result = await send();
      // Stopped or replaced meanwhile: its answer is no send's on screen, and
      // a stopped message is never sent again.
      if (!ownsSend(convId, token)) return;
      if (!result.ok && !refusedForGood(result.stopReason) && String(result.error ?? '').toLowerCase().includes('already in progress') && bridge.chatAiAbort) {
        appendSystemLog('Detected stuck in-flight chat request. Aborting and retrying once...');
        await bridge.chatAiAbort(convId).catch(() => undefined);
        if (!ownsSend(convId, token)) return;
        result = await send();
        if (!ownsSend(convId, token)) return;
      }
      if (result.ok) outgoingPrompts.delete(convId);
      else if ((streamCompletedAtByConversation.get(convId) ?? 0) < requestStartedAt) finishFailedSend(convId, token, result);
    } catch (err) {
      if (ownsSend(convId, token)) reportChatError(err, 'Request failed');
    } finally {
      // A request still streaming ends with its done event; a follow-up that
      // started meanwhile owns the flag now.
      if (!hasConversationStreamingMessage(convId)) endSend(convId, token);
      // The send may have ended before its run was over: by a done event, or Stop.
      restoreDueMoves();
    }
  }

  /** The least private mode this chat's history may go out in, as far as the user has agreed. */
  function historyMode(convId: string): GatewayPrivacyMode {
    return historyNeeds(messagesForConversation(convId), historyAllowedIn.get(convId), chatHistoryPrivacy(convId, uiState.chatPrivacyByConversation, []));
  }

  /** Why the chat's history keeps it from going out in the mode on now, or null when it may. */
  function historyRefusalNow(convId: string, needed = historyMode(convId)): string | null {
    const mode = privacyResource.getSnapshot().data?.mode;
    return !mode || privacyCovers(mode, needed) ? null : historyRefusal(needed, mode);
  }

  /**
   * The last word before a request leaves: waits out a mode change still
   * reaching the gateway (the send is held, not dropped), then refuses a chat
   * whose history went out in a stricter mode than the one on now. Null when it
   * must not go out (refused, or stopped while held); otherwise the least
   * private mode the gateway may be in when it sends, which the main process
   * checks after its own wait. The chat is marked before the request leaves, so
   * a crash can't lose the mark; `unmarkRefused` takes it back once the answer
   * says the prompt was refused under its TEE level and never went out.
   * `otherRefusal`: one more reason not to send, asked for after the wait.
   * `refuse` is told why it must not go out; by default the chat shows it.
   */
  async function clearForPrivacy(convId: string, token: number, privacyAtSubmit: GatewayPrivacyMode = 'anonymous', otherRefusal?: () => string | null, refuse: (reason: string) => void = showChatError): Promise<{ outgoing: { requirePrivacy: GatewayPrivacyMode; historyAllowedIn?: HistoryConsent }; unmarkRefused: (stopReason: RequestStop | undefined) => void } | null> {
    await holdForPrivacySwitch();
    if (!ownsSend(convId, token)) return null;
    const mode = privacyResource.getSnapshot().data?.mode;
    // Sent while the screen showed a stricter mode, but the switch didn't take: it waits for the user.
    if (!privacyCovers(mode ?? 'anonymous', privacyAtSubmit)) {
      refuse(privacyNotConfirmed(privacyAtSubmit, mode));
      return null;
    }
    const historyNeeded = historyMode(convId);
    const refusal = historyRefusalNow(convId, historyNeeded) ?? otherRefusal?.();
    if (refusal) {
      refuse(refusal);
      return null;
    }
    const requirePrivacy = strictestPrivacy(mode ?? 'anonymous', historyNeeded);
    const markedBefore = uiState.chatPrivacyByConversation[convId];
    if (mode === 'sealed' || mode === 'private') markTeeChat(convId, mode);
    const marked = uiState.chatPrivacyByConversation[convId];
    // Consent covered the history the user was shown; a new turn in a stricter
    // mode needs it asked again before it can leave in a looser one.
    const allowed = historyAllowedIn.get(convId);
    if (mode && allowed && privacyCovers(mode, allowed.mode)) historyAllowedIn.set(convId, { ...allowed, mode });
    const carried = historyAllowedIn.get(convId);
    const unmarkRefused = (stopReason: RequestStop | undefined): void => {
      if (!refusedUnsent(stopReason)) return;
      // Consent given since then is the user's latest word, and stays.
      if (allowed && historyAllowedIn.get(convId) === carried) historyAllowedIn.set(convId, allowed);
      const { [convId]: current, ...others } = uiState.chatPrivacyByConversation;
      if (marked === markedBefore || current !== marked) return;
      uiState.chatPrivacyByConversation = markedBefore ? { ...others, [convId]: markedBefore } : others;
      saveChatPrivacy(uiState.chatPrivacyByConversation);
      notifyUiStateChanged();
    };
    return { outgoing: { requirePrivacy, ...(carried ? { historyAllowedIn: carried } : {}) }, unmarkRefused };
  }

  /** Waits, showing why, while a mode change is reaching the gateway. True when it waited. */
  async function holdForPrivacySwitch(): Promise<boolean> {
    if (!getPrivacySwitchState().switching) return false;
    const phase = `Switching to ${PRIVACY_NAMES[privacyResource.getSnapshot().data?.mode ?? 'anonymous']}`;
    uiState.chatThinkingPhase = phase;
    notifyUiStateChanged();
    await whenPrivacySwitchSettled();
    if (uiState.chatThinkingPhase === phase) uiState.chatThinkingPhase = null;
    notifyUiStateChanged();
    return true;
  }

  function lastUserMessage(convId: string): SentPrompt | null {
    const messages = messagesForConversation(convId);
    const last = [...messages].reverse().find((message) => message.role === 'user');
    if (!last) return null;
    const content = typeof last.content === 'string'
      ? last.content
      : Array.isArray(last.content)
        ? (last.content as ContentBlock[]).filter((block) => block.type === 'text').map((block) => String(block.text ?? '')).filter(Boolean).join('\n\n')
        : '';
    const attachments: PreparedChatAttachment[] = [];
    if (Array.isArray(last.content)) {
      for (const block of last.content as ContentBlock[]) {
        if (block.type === 'file' && block.attachment && typeof block.attachment === 'object') {
          attachments.push(block.attachment as PreparedChatAttachment);
        }
      }
    }
    return { content, attachments };
  }

  function retryAfterPayment(): void {
    const convId = uiState.chatActiveConversation;
    const notice = convId ? stopNoticeByConversation.get(convId) : undefined;
    if (!convId || !notice || isConversationSending(convId)) return;
    // As for Send: what the screen showed at the click, so a switch that then fails can't loosen it.
    const privacyAtSubmit = privacyResource.getSnapshot().data?.mode;
    const imageRequest = imageRetryByConversation.get(convId);
    // Refused before it left (or stopped before that), the request stays one to
    // try again: its notice comes back, next to the refusal. Not once the chat
    // has a newer message, which Try again would send a second time.
    const keepRetry = (token: number) => {
      if (stopNoticeByConversation.has(convId) || latestSends.get(convId) !== token) return;
      const kept = stopNoticeOn(notice, chatModelId(convId));
      stopNoticeByConversation.set(convId, kept);
      if (convId === uiState.chatActiveConversation) {
        displayStopNotice(kept);
        notifyUiStateChanged();
      }
    };
    if (imageRequest) {
      // A model that can't edit would fail or make another image. The one it was refused on may go
      // unlisted for that very reason, and was checked when it was asked.
      const editRefusal = (): string | null => {
        const model = catalogStale() ? null : findChatModel(uiState.chatModels, imageRequest.model);
        if (!imageRequest.sourceImageAttachmentId || (model?.type === 'image' && imageModelCanEdit(model, imageRequest.model))) return null;
        if (!model && sameSelection(imageRequest.model, 'refusedId' in notice ? notice.refusedId : imageRequest.model)) return null;
        return model
          ? `${model.label} can't edit images, so this request wasn't sent. Pick an image model that can, then try again.`
          : cannotTellEdits(imageRequest.model);
      };
      const refusal = catalogStale() ? null : editRefusal();
      if (refusal) {
        showChatError(refusal);
        return;
      }
      imageRetryByConversation.delete(convId);
      stopNoticeByConversation.delete(convId);
      clearChatNotices();
      const token = beginSend(convId);
      void runImageRequest(convId, imageRequest, privacyAtSubmit, token, { notice, refusal: editRefusal });
      return;
    }
    const unsent = 'tee' in notice ? notice.prompt : undefined;
    // One that never went out is not in the chat's history: the last prompt there may be an older one.
    const last = unsent ?? ('tee' in notice && !notice.tee.block.promptSent ? null : lastUserMessage(convId));
    if (!last) return;
    const hasImages = hasReadyImage(last.attachments);
    const writtenFor = 'refusedId' in notice ? notice.refusedId : chatModelId(convId);
    const textOnly = sameSelection(chatModelId(convId), writtenFor) ? modelWithoutImages(convId, last.attachments) : null;
    // A model picked since, or one that stopped taking images, would answer without them: the user picks another,
    // or writes anew. The model it was written for goes ahead as Send does: with the warning when it takes none,
    // and also when it isn't listed, as one refused for its TEE level often isn't.
    const imageRefusal = (modelId: string): string | null => {
      const model = catalogStale() ? null : findChatModel(uiState.chatModels, modelId);
      if (!hasImages || (model && modelAcceptsImages(model, modelId))) return null;
      if (sameSelection(modelId, writtenFor) && (!model || textOnly)) return null;
      return model
        ? `${model.label} doesn't accept images, so this message wasn't sent. Pick a model that does, then try again.`
        : `Can't tell right now whether ${modelLabel(modelId)} accepts images, so this message wasn't sent. Try again in a moment, or pick another model.`;
    };
    // While a switch is on its way the list isn't the new mode's yet: the check before it leaves decides.
    const refusal = catalogStale() ? null : imageRefusal(chatModelId(convId));
    if (refusal) {
      showChatError(refusal);
      return;
    }
    stopNoticeByConversation.delete(convId);
    clearChatNotices();
    if (textOnly) showChatError(sendingWithoutImages(textOnly));
    const token = beginSend(convId);
    void dispatchChatRequest(convId, token, last.content, last.attachments.length > 0 ? last.attachments : undefined, privacyAtSubmit, {
      hasImages,
      imageRefusal,
      keep: () => keepRetry(token),
      leaving: () => showPromptAgain(convId, last, token, unsent?.sendId),
    });
  }

  function dismissFundsNotice(): void {
    const convId = uiState.chatActiveConversation;
    if (convId) {
      dropUnsentPrompt(convId);
      forgetStopNotice(convId);
    }
    // Why Try again didn't send it goes with it.
    clearChatNotices();
    notifyUiStateChanged();
  }

  async function abortChat(): Promise<void> {
    const convId = uiState.chatActiveConversation;
    if (convId) {
      // What already streamed is kept as its own reply, and the buffer is
      // emptied, before the chat is free: a follow-up sent before this run's
      // abort arrives starts a reply of its own instead of continuing this one.
      keepStreamedPart(convId, sendOwners.has(convId));
      sendOwners.delete(convId);
      // A held Try again shows its model again as it comes back.
      clearUnlistedImageModel();
      setConversationSending(convId, false);
      putBackImageRetry(convId);
    }
    else {
      // A draft has no run in the main process yet: stopping it must not abort
      // every chat's run, which is what an abort without a chat id does. Only
      // the draft on screen stops; one detached by a new chat keeps going.
      if (shownDraft) stoppedDrafts.add(shownDraft);
      shownDraft = 0;
      setDraftSending(false);
      return;
    }
    if (bridge?.chatAiAbort) await bridge.chatAiAbort(convId);
  }

  // ---------------------------------------------------------------------------
  // Image generation (gateway /v1/images, the selected image model)
  // ---------------------------------------------------------------------------

  /**
   * The prompt is already in the conversation, from the first attempt. `retry`, for Try again:
   * `refusal` says why it can't go out on its model; until it leaves, `notice` can come back.
   */
  async function runImageRequest(convId: string, request: ImageRequest, privacyAtSubmit?: GatewayPrivacyMode, reservedToken?: number, retry?: { notice: StopNotice; refusal: () => string | null }, refuse?: (reason: string) => void): Promise<void> {
    if (!bridge?.chatGenerateImage) return;
    if (reservedToken !== undefined && !ownsSend(convId, reservedToken)) return;
    const token = reservedToken ?? beginSend(convId);
    const waiting = imageRuns.get(convId);
    const run: ImageRun = waiting?.token === token ? waiting : { token, ...(retry ? { retry: { request, notice: retry.notice } } : {}) };
    imageRuns.set(convId, run);
    queueScrollChatToBottom();
    try {
      if (retry && request.sourceImageAttachmentId) await awaitCurrentCatalog(convId, token);
      const privacy = await clearForPrivacy(convId, token, privacyAtSubmit, retry?.refusal, refuse);
      if (!privacy) {
        putBackImageRetry(convId, token);
        return;
      }
      // From here it can't be taken back, and it goes to the model on screen, also after a list or a mode moved that.
      delete run.retry;
      if (retry && convId === uiState.chatActiveConversation) uiState.chatImageModelId = request.model;
      uiState.chatThinkingPhase = request.sourceImageAttachmentId ? 'Editing image' : 'Generating image';
      notifyUiStateChanged();
      const { sendId, ...asked } = request;
      const result = await whileOut(convId, () => bridge.chatGenerateImage!({ conversationId: convId, ...asked, ...privacy.outgoing }));
      // Stopped or replaced while the image was made: its result (a reply or
      // a retry) belongs to no send on screen now.
      if (!ownsSend(convId, token)) return;
      privacy.unmarkRefused(result.stopReason);
      const stopped = stopNoticeFor(result.stopReason, request.model);
      if (stopped) {
        const notice = 'tee' in stopped ? { ...stopped, imageSendId: sendId } : stopped;
        const { picked } = run;
        const same = picked === undefined || (picked !== null && sameSelection(picked, request.model));
        if (same || (picked && 'tee' in notice)) {
          keepImageRetry(convId, request, notice, picked ?? request.model);
          return;
        }
        // The user went on to another model meanwhile: it is over, and the answer still says why.
        dropUnsentPrompt(convId, notice);
        if (convId === uiState.chatActiveConversation) reportChatError(result.error, 'Image generation failed');
        return;
      }
      if (!result.ok || !result.user || !result.assistant) {
        throw new Error(result.error || 'Image generation failed.');
      }
      // The prompt was projected optimistically; append only the reply.
      const current = messagesForConversation(convId);
      const messages = [...current, result.assistant as ChatMessage];
      projectConversationMessages(convId, messages, Date.now());
      if (convId === uiState.chatActiveConversation) uiState.chatReplyCompletionVersion += 1;
      scheduleChatConversationsRefresh();
      notifyUiStateChanged();
      queueScrollChatToBottom();
    } catch (error) {
      if (!ownsSend(convId, token)) return;
      const message = asErrorMessage(error, 'Image generation failed');
      if (message !== 'Request aborted') {
        reportChatError(message, 'Image generation failed');
      }
    } finally {
      // Stopped: the flag now belongs to whatever was sent after it.
      if (imageRuns.get(convId) === run) imageRuns.delete(convId);
      if (ownsSend(convId, token) && convId === uiState.chatActiveConversation) clearUnlistedImageModel();
      endSend(convId, token);
      restoreDueMoves();
    }
  }

  /**
   * The chat's own history for a send. While the chat is still opening, the
   * screen shows the previous chat's messages, so they're never used for it:
   * the history is read from the chat itself instead.
   */
  async function conversationHistory(convId: string): Promise<ChatMessage[]> {
    const local = getLocalConversationMessages(convId);
    if (local) return local;
    if (convId === uiState.chatActiveConversation && openChatLoaded(uiState)) {
      return uiState.chatMessages as ChatMessage[];
    }
    try {
      const result = await bridge?.chatAiGetConversation?.(convId);
      const messages = result?.ok ? (result.data as ChatConversation | undefined)?.messages : undefined;
      return Array.isArray(messages) ? normalizeInlineThinkInMessages(messages) : [];
    } catch {
      return [];
    }
  }

  /** An image prompt that can't go out: off the screen, and back in the composer once its chat is open there. */
  function takeBackImagePrompt(convId: string, token: number, prompt: string): void {
    projectConversationMessages(convId, messagesForConversation(convId).filter((message) => message.sendId !== token), Date.now());
    uiState.chatUnsentDrafts = { ...uiState.chatUnsentDrafts, [convId]: prompt };
    imageRuns.delete(convId);
    endSend(convId, token);
    restoreDueMoves();
  }

  function takeUnsentDraft(convId: string): void {
    const { [convId]: _taken, ...others } = uiState.chatUnsentDrafts;
    uiState.chatUnsentDrafts = others;
    notifyUiStateChanged();
  }

  function generateImage(prompt: string, options: DraftSendOptions = {}): void {
    const privacyAtSubmit = options.privacyAtSubmit ?? privacyResource.getSnapshot().data?.mode;
    const content = prompt.trim();
    if (!content || !bridge?.chatGenerateImage) return;
    const imageModelId = uiState.chatImageModelId;
    if (!imageModelId) {
      const { chatActiveConversation: queuedIn } = uiState;
      const refuse = options.queued && queuedIn ? keepRefusedDraft(queuedIn, { text: prompt, attachments: [], mode: 'image' }) : showChatError;
      refuse('Choose an image model first.');
      return;
    }

    // A first prompt on the new-chat screen already being prepared owns the
    // composer: a second submit would make a second chat and a second paid image.
    if (!uiState.chatActiveConversation && shownDraft) return;
    void (async () => {
      let convId = uiState.chatActiveConversation;
      // A new chat's send, taken before it opens (as for a first text message).
      let reserved: number | undefined;
      if (!convId) {
        const textModelId = uiState.chatSelectedModelId;
        if (!textModelId) {
          showChatError('Choose a text model before starting an image conversation.');
          return;
        }
        // The same draft ownership as a first text message: Stop cancels it,
        // and a user who moved on isn't pulled back to this chat.
        const draftVersion = newChatDraftVersion;
        const draftToken = ++draftSeq;
        shownDraft = draftToken;
        const stillDraft = () => !stoppedDrafts.has(draftToken);
        setDraftSending(true);
        const releaseWorkspace = holdWorkspace();
        try {
          convId = await createConversationForModel(textModelId, { activate: false, studioProjectId: draftStudioProject });
        } finally {
          releaseWorkspace();
        }
        if (!stillDraft()) { stoppedDrafts.delete(draftToken); return; }
        if (convId) reserved = beginSend(convId);
        if (shownDraft === draftToken) {
          shownDraft = 0;
          if (uiState.chatActiveConversation === null) setDraftSending(false);
        }
        if (!convId) return;
        // Follow-ups in this chat are image requests too.
        if (draftVersion === newChatDraftVersion) await openConversation(convId, { keepImageModel: true });
        // Stopped while the chat opened: nothing is sent.
        if (reserved !== undefined && !ownsSend(convId, reserved)) return;
      }
      if (!convId) return;
      if (reserved === undefined) {
        if (isConversationSending(convId)) {
          showChatError('This conversation already has a request in progress.');
          return;
        }
        // Owned from here, before any wait: a second submit while the
        // history below loads is refused instead of replacing this one.
        reserved = beginSend(convId);
      }
      // A model chosen from here on counts, also while the history loads.
      imageRuns.set(convId, { token: reserved });
      // An earlier image of a chat sent in a stricter mode would go out as the one to edit.
      const refuse = options.queued ? keepRefusedDraft(convId, { text: prompt, attachments: [], mode: 'image' }) : showChatError;
      const refusal = historyRefusalNow(convId);
      if (refusal) {
        refuse(refusal);
        if (reserved !== undefined) endSend(convId, reserved);
        return;
      }

      clearChatNotices();
      // This prompt supersedes one waiting on funds or on the TEE level.
      dropUnsentPrompt(convId);
      stopNoticeByConversation.delete(convId);
      imageRetryByConversation.delete(convId);
      const existingBeforeRequest = await conversationHistory(convId);
      // Stopped while the history loaded: nothing is sent.
      if (!ownsSend(convId, reserved)) return;
      // The last generated image is the one a follow-up edits.
      let sourceImageAttachmentId = '';
      for (let messageIndex = existingBeforeRequest.length - 1; messageIndex >= 0 && !sourceImageAttachmentId; messageIndex -= 1) {
        const message = existingBeforeRequest[messageIndex];
        if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
        for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex -= 1) {
          const block = message.content[blockIndex];
          if (block?.type === 'file' && block.generated === true && typeof block.attachmentId === 'string') {
            sourceImageAttachmentId = block.attachmentId.trim();
            break;
          }
        }
      }
      const priorImagePrompts = existingBeforeRequest.flatMap((message, messageIndex) => {
        const nextMessage = existingBeforeRequest[messageIndex + 1];
        const generatedImageFollows = nextMessage?.role === 'assistant'
          && Array.isArray(nextMessage.content)
          && nextMessage.content.some((block) => block?.type === 'file' && block.generated === true);
        return message.role === 'user' && generatedImageFollows && typeof message.content === 'string' && message.content.trim()
          ? [message.content.trim()]
          : [];
      });
      const sentAt = Date.now();
      projectConversationMessages(convId, [...existingBeforeRequest, { role: 'user', content, createdAt: sentAt, sendId: reserved }], sentAt);
      let requestPrompt = content;
      let editing = false;
      if (sourceImageAttachmentId) {
        // What the model can do depends on the mode: the sellers left after a switch may only make new images.
        await awaitCurrentCatalog(convId, reserved);
        if (!ownsSend(convId, reserved)) return;
        const imageModel = catalogStale() ? null : findChatModel(uiState.chatModels, imageModelId);
        // Nor does the same id listed only as a text model say what the image model can do.
        if (imageModel?.type !== 'image') {
          takeBackImagePrompt(convId, reserved, content);
          if (convId === uiState.chatActiveConversation) showChatError(cannotTellEdits(imageModelId));
          return;
        }
        // Edit that image when the model takes image input; otherwise regenerate from the accumulated prompts.
        editing = imageModelCanEdit(imageModel, imageModelId);
        if (!editing && priorImagePrompts.length > 0) {
          requestPrompt = buildCumulativeImagePrompt(priorImagePrompts, content);
          projectConversationMessages(convId, messagesForConversation(convId).map((message) => (message.sendId === reserved ? { ...message, content: requestPrompt } : message)), Date.now());
        }
      }

      await runImageRequest(convId, {
        prompt: requestPrompt,
        model: imageModelId,
        sendId: reserved,
        ...(editing ? { sourceImageAttachmentId } : {}),
      }, privacyAtSubmit, reserved, undefined, (reason) => refuse(reason, reserved));
    })();
  }

  // ---------------------------------------------------------------------------
  // Bridge callbacks
  // ---------------------------------------------------------------------------

  if (bridge) {
    void refreshWorkspace();

    bridge.onGatewayChanged?.(() => {
      modelRetryCount = 0;
      void refreshChatModels({ force: true });
    });

    bridge.onChatAiDone?.((data) => {
      // A stopped send's reply was already kept as it stood, and a newer send
      // owns the chat's Sending state: its final message must touch neither.
      if (isStaleReplyEvent(data)) {
        scheduleChatConversationsRefresh();
        return;
      }
      const incomingMessage = data.message as ChatMessage;
      if (hasConversationStreamingMessage(data.conversationId)) {
        updateStreamingMessage(data.conversationId, (message) => {
          message.meta = mergeReplyMeta(message.meta, incomingMessage.meta);
          if (!message.createdAt && incomingMessage.createdAt) message.createdAt = incomingMessage.createdAt;
        });
      } else if (data.conversationId === uiState.chatActiveConversation) {
        commitAssistantMessage(incomingMessage);
        uiState.chatError = null;
        setConversationSending(data.conversationId, false);
        notifyUiStateChanged();
      }
      scheduleChatConversationsRefresh();
    });

    bridge.onChatAiUserPersisted?.((data) => {
      // Its prompt's timestamp must not land on a newer send's prompt.
      if (isStaleStreamEvent(data)) return;
      if (data.conversationId !== uiState.chatActiveConversation) return;
      const last = (uiState.chatMessages[uiState.chatMessages.length - 1] || null) as ChatMessage | null;
      if (last && last.role === 'user' && !last.createdAt) {
        last.createdAt = data.message?.createdAt || Date.now();
        setLocalConversationMessages(data.conversationId, uiState.chatMessages as ChatMessage[]);
        notifyUiStateChanged();
      }
    });

    bridge.onChatConversationTitleUpdated?.((data) => {
      // Tagged like every run event, but always taken: the title names the
      // conversation, not the reply, and stays right after Stop or a follow-up.
      const title = String(data.title || '').trim();
      if (!title) return;
      const conversations = getConversationSummaries();
      const conv = conversations.find((c) => c.id === data.conversationId);
      if (conv) {
        conv.title = title;
        uiState.chatConversations = [...conversations];
      }
      notifyUiStateChanged();
      scheduleChatConversationsRefresh();
    });

    const getStreamingBlocks = (message: ChatMessage): ContentBlock[] => (
      Array.isArray(message.content) ? (message.content as ContentBlock[]) : []
    );
    const getStreamingBlockId = (blockType: string, index: number | string): string => `${blockType}-${String(index)}`;
    const createStreamingRenderKey = (blockType: string, index: number | string): string => `stream-${blockType}-${String(index)}`;

    function findLastStreamingThinkingBlock(blocks: ContentBlock[], index: number | string): ContentBlock | undefined {
      const contentIndex = String(index);
      for (let i = blocks.length - 1; i >= 0; i -= 1) {
        const block = blocks[i];
        if (block?.type === 'thinking' && String(block.details?.streamContentIndex ?? '') === contentIndex && block.streaming) return block;
      }
      for (let i = blocks.length - 1; i >= 0; i -= 1) {
        const block = blocks[i];
        if (block?.type === 'thinking' && String(block.details?.streamContentIndex ?? '') === contentIndex) return block;
      }
      return undefined;
    }

    function findLastStreamingBlockByType(blocks: ContentBlock[], type: string): ContentBlock | undefined {
      for (let i = blocks.length - 1; i >= 0; i -= 1) {
        if (blocks[i]?.type === type) return blocks[i];
      }
      return undefined;
    }

    /** The tool block for an id, adopting a placeholder block ("tool-0") created before the real id was known. */
    function findToolBlock(blocks: ContentBlock[], toolUseId: string, name?: string, index?: number): ContentBlock | undefined {
      let toolBlock = blocks.find((block) => block.type === 'tool_use' && block.id === toolUseId);
      if (!toolBlock && toolUseId) {
        const fallbackId = index !== undefined ? getStreamingBlockId('tool', index) : null;
        toolBlock = blocks.find((block) => (
          block.type === 'tool_use'
          && typeof block.id === 'string'
          && (fallbackId ? block.id === fallbackId : /^tool-\d+$/.test(block.id) && (!name || block.name === name || block.name === 'tool'))
        ));
        if (toolBlock) {
          toolBlock.id = toolUseId;
          toolBlock.renderKey = createStreamingRenderKey('tool', toolUseId);
        }
      }
      return toolBlock;
    }

    // What a reply came from, known before it finishes, so one that gets stopped or cut off still says.
    bridge.onChatAiReplyMeta?.((data) => {
      if (isStaleReplyEvent(data)) return;
      const streaming = getConversationStreamingMessage(data.conversationId);
      if (!streaming) return;
      setConversationStreamingMessage(data.conversationId, { ...streaming, meta: mergeReplyMeta(streaming.meta, data.meta) });
    });

    bridge.onChatAiStreamStart?.((data) => {
      if (isStaleReplyEvent(data)) return;
      if (data.conversationId === uiState.chatActiveConversation) {
        clearChatNotices();
        notifyUiStateChanged();
      }
      if (isConversationSending(data.conversationId)) {
        const startedAt = Date.now();
        // Each agent turn waits on the provider again until its first non-blank
        // text or reasoning delta, or the start of a tool call, and the words
        // the reply already has came from earlier turns.
        const earlier = streamingMessagesByConversation.get(data.conversationId);
        const earlierTextBlocks = earlier ? getStreamingBlocks(earlier).filter((block) => block.type === 'text').length : 0;
        const turn: ConversationTurn = { startedAt, waitingForProviderSince: startedAt, earlierTextBlocks };
        turnsByConversation.set(data.conversationId, turn);
        if (data.conversationId === uiState.chatActiveConversation) projectActiveTurnTiming(turn);
        notifyUiStateChanged();
      }
      if (!hasConversationStreamingMessage(data.conversationId)) {
        setConversationStreamingMessage(data.conversationId, { role: 'assistant', content: [], createdAt: Date.now(), meta: {} });
      }
    });

    bridge.onChatAiStreamBlockStart?.((data) => {
      if (isStaleReplyEvent(data)) return;
      if (!hasConversationStreamingMessage(data.conversationId)) return;
      // A text or reasoning block opens empty, so its wait ends at its first words (see the delta).
      const endedProviderWait = data.blockType === 'tool_use' && endProviderWait(data.conversationId);
      if (data.conversationId === uiState.chatActiveConversation) {
        const wasWaitingForStream = uiState.chatWaitingForStream;
        if (wasWaitingForStream) {
          uiState.chatWaitingForStream = false;
          uiState.chatThinkingPhase = null;
          clearThinkingPhaseExpiry();
        }
        if (endedProviderWait || wasWaitingForStream) notifyUiStateChanged();
      }
      if (data.blockType === 'text') {
        updateStreamingMessage(data.conversationId, (message) => {
          const blocks = getStreamingBlocks(message);
          blocks.push({ type: 'text', renderKey: createStreamingRenderKey('text', blocks.length), text: '', streaming: true });
          message.content = blocks;
        });
      } else if (data.blockType === 'thinking') {
        updateStreamingMessage(data.conversationId, (message) => {
          const blocks = getStreamingBlocks(message);
          const thinkingInstance = blocks.filter((block) => block?.type === 'thinking').length;
          blocks.push({
            type: 'thinking',
            renderKey: createStreamingRenderKey('thinking', `${data.index}-${thinkingInstance}`),
            id: getStreamingBlockId('thinking', `${data.index}-${thinkingInstance}`),
            thinking: '',
            details: { streamContentIndex: String(data.index) },
            streaming: true,
          });
          message.content = blocks;
        });
      } else if (data.blockType === 'tool_use') {
        updateStreamingMessage(data.conversationId, (message) => {
          const blocks = getStreamingBlocks(message);
          blocks.push({
            type: 'tool_use',
            renderKey: createStreamingRenderKey('tool', data.toolId || blocks.length),
            id: String(data.toolId || getStreamingBlockId('tool', data.index)),
            name: String(data.toolName || 'tool'),
            status: 'running',
          });
          message.content = blocks;
        });
      }
    });

    bridge.onChatAiStreamDelta?.((data) => {
      if (isStaleReplyEvent(data)) return;
      if (!hasConversationStreamingMessage(data.conversationId)) return;
      if (endProviderWait(data.conversationId, data.text ?? '') && data.conversationId === uiState.chatActiveConversation) {
        notifyUiStateChanged();
      }
      if (data.blockType === 'text') {
        updateStreamingMessage(data.conversationId, (message) => {
          const blocks = message.content as ContentBlock[];
          const textBlock = findLastStreamingBlockByType(blocks, 'text');
          if (!textBlock) return;
          textBlock.text = `${String(textBlock.text || '')}${String(data.text ?? '')}`;
          textBlock.streaming = true;
          syncInlineThink(blocks, textBlock);
        });
      } else if (data.blockType === 'thinking') {
        updateStreamingMessage(data.conversationId, (message) => {
          const thinkingBlock = findLastStreamingThinkingBlock(message.content as ContentBlock[], data.index);
          if (thinkingBlock) {
            thinkingBlock.thinking = `${String(thinkingBlock.thinking || '')}${data.text}`;
            thinkingBlock.streaming = true;
          }
        });
      }
    });

    bridge.onChatAiStreamBlockStop?.((data) => {
      if (isStaleReplyEvent(data)) return;
      if (!hasConversationStreamingMessage(data.conversationId)) return;
      if (data.blockType === 'text') {
        updateStreamingMessage(data.conversationId, (message) => {
          const blocks = message.content as ContentBlock[];
          const textBlock = findLastStreamingBlockByType(blocks, 'text');
          if (!textBlock) return;
          textBlock.streaming = false;
          // '<think>' opened but never closed: finalize the inline thinking block.
          const openThink = findOpenInlineThink(blocks, textBlock);
          if (openThink) {
            openThink.thinking = String(openThink.thinking || '').trim();
            openThink.streaming = false;
          }
        });
      } else if (data.blockType === 'thinking') {
        updateStreamingMessage(data.conversationId, (message) => {
          const thinkingBlock = findLastStreamingThinkingBlock(message.content as ContentBlock[], data.index);
          if (thinkingBlock) thinkingBlock.streaming = false;
        });
      } else if (data.blockType === 'tool_use' && data.input) {
        updateStreamingMessage(data.conversationId, (message) => {
          const toolBlock = findToolBlock(message.content as ContentBlock[], String(data.toolId ?? ''), undefined, data.index);
          if (toolBlock) {
            toolBlock.input = data.input;
            if (data.toolName) toolBlock.name = String(data.toolName);
          }
        });
      }
    });

    bridge.onChatAiToolExecuting?.((data) => {
      if (isStaleReplyEvent(data)) return;
      if (!hasConversationStreamingMessage(data.conversationId)) return;
      updateStreamingMessage(data.conversationId, (message) => {
        const toolBlock = findToolBlock(message.content as ContentBlock[], data.toolUseId, data.name);
        if (toolBlock) {
          toolBlock.name = String(data.name || toolBlock.name || 'tool');
          toolBlock.input = data.input;
          toolBlock.status = 'running';
        }
      });
    });

    bridge.onChatAiToolUpdate?.((data) => {
      if (isStaleReplyEvent(data)) return;
      if (!hasConversationStreamingMessage(data.conversationId)) return;
      updateStreamingMessage(data.conversationId, (message) => {
        const toolBlock = findToolBlock(message.content as ContentBlock[], data.toolUseId, data.name);
        if (!toolBlock) {
          appendSystemLog(`[chat] tool-update: block not found for toolUseId=${data.toolUseId}`);
          return;
        }
        toolBlock.name = String(data.name || toolBlock.name || 'tool');
        toolBlock.input = data.input;
        toolBlock.content = data.output;
        if (data.details) toolBlock.details = data.details;
        toolBlock.status = 'running';
      });
    });

    bridge.onChatAiToolResult?.((data) => {
      if (isStaleReplyEvent(data)) return;
      if (!hasConversationStreamingMessage(data.conversationId)) return;
      updateStreamingMessage(data.conversationId, (message) => {
        const toolBlock = findToolBlock(message.content as ContentBlock[], data.toolUseId);
        if (toolBlock) {
          toolBlock.status = data.isError ? 'error' : 'success';
          toolBlock.content = data.output;
          toolBlock.is_error = data.isError;
          if (data.details) toolBlock.details = data.details;
        }
      });
    });

    bridge.onChatToolApprovalRequested?.((request) => {
      const existingIndex = uiState.chatToolApprovalRequests.findIndex((entry) => entry.id === request.id);
      const next = existingIndex >= 0
        ? uiState.chatToolApprovalRequests.map((entry) => (entry.id === request.id ? request : entry))
        : [...uiState.chatToolApprovalRequests, request];
      setToolApprovalRequests(next);
      notifyUiStateChanged();
    });

    bridge.onChatToolApprovalCleared?.((data) => {
      const next = uiState.chatToolApprovalRequests.filter((entry) => entry.id !== data.id);
      if (next.length !== uiState.chatToolApprovalRequests.length) {
        setToolApprovalRequests(next);
        notifyUiStateChanged();
      }
    });

    bridge.onBrowserPreviewOpen?.((data) => {
      uiState.browserPreviewUrl = data.url;
      uiState.browserPreviewRequestId += 1;
      notifyUiStateChanged();
    });

    // Expose API for triggering browser preview programmatically (dev/testing only)
    if (import.meta.env?.DEV) {
      (window as unknown as Record<string, unknown>).__antseedOpenPreview = (url: string) => {
        uiState.browserPreviewUrl = url;
        uiState.browserPreviewRequestId += 1;
        notifyUiStateChanged();
      };
    }

    bridge.onChatAiStreamDone?.((data) => {
      if (isStaleStreamEvent(data)) return;
      const turn = turnsByConversation.get(data.conversationId);
      const shouldClearSending = turn !== undefined;
      const startedAt = turn?.startedAt ?? 0;
      const elapsedMs = startedAt > 0 && shouldClearSending ? Date.now() - startedAt : 0;
      const finalized = materializeStreamingMessage(getConversationStreamingMessage(data.conversationId));
      const completionMeta = finalized ? normalizeAssistantMeta(finalized) : null;
      streamCompletedAtByConversation.set(data.conversationId, Date.now());

      if (data.conversationId === uiState.chatActiveConversation) {
        if (finalized) {
          const committed = commitAssistantMessage(finalized);
          // An unfinished reply, or one with no answer, is kept but does not count.
          if (!data.unfinished && hasAnswerContent(committed, turn?.earlierTextBlocks)) uiState.chatReplyCompletionVersion += 1;
        }
        setConversationStreamingMessage(data.conversationId, null);
        if (shouldClearSending) setConversationSending(data.conversationId, false);
        clearChatNotices();
        notifyUiStateChanged();
      } else {
        if (finalized) appendAssistantMessageToConversation(data.conversationId, finalized);
        setConversationStreamingMessage(data.conversationId, null);
        if (shouldClearSending) {
          setConversationSending(data.conversationId, false);
          notifyUiStateChanged();
        }
      }
      if (elapsedMs > 0) appendSystemLog(`AI stream completed in ${(elapsedMs / 1000).toFixed(1)}s.`);
      scheduleChatConversationsRefresh();
      // Only count completions that finalized an assistant message.
      if (completionMeta) {
        onResponseCompleted?.(data.conversationId, {
          inputTokens: completionMeta.inputTokens ?? 0,
          outputTokens: completionMeta.outputTokens ?? 0,
          service: completionMeta.service ?? null,
        });
      }
    });

    bridge.onChatAiStreamError?.((data) => {
      // Stop frees the chat at once, so a stopped send's abort can arrive
      // after a follow-up started: it is that send's, not the follow-up's.
      if (isStaleStreamEvent(data)) return;
      const shouldClearSending = isConversationSending(data.conversationId);
      const stopReason = data.stopReason;
      const isAbort = data.error === 'Request aborted' || stopReason?.kind === 'aborted';
      // Keep whatever already streamed in — users never lose visible content
      // because the stream didn't finish; the error shows below it.
      keepStreamedPart(data.conversationId, data.sendId !== undefined);

      if (data.conversationId === uiState.chatActiveConversation) {
        // Clear the waiting flag even if the error beat chat:ai-stream-start.
        uiState.chatWaitingForStream = false;
        notifyUiStateChanged();
      }
      if (shouldClearSending) {
        setConversationSending(data.conversationId, false);
        if (data.conversationId !== uiState.chatActiveConversation) notifyUiStateChanged();
      }
      finishFailedSend(data.conversationId, data.sendId, { error: data.error, ...(stopReason ? { stopReason } : {}) });
      if (isAbort) return;
      appendSystemLog(`AI Chat error (${stopReason?.kind ?? 'unknown'}): ${data.error}`);
    });
  }

  // ---------------------------------------------------------------------------
  // Thinking phase from runtime logs
  // ---------------------------------------------------------------------------

  let thinkingPhaseExpiryTimer: ReturnType<typeof setTimeout> | null = null;

  function clearThinkingPhaseExpiry(): void {
    if (thinkingPhaseExpiryTimer !== null) {
      clearTimeout(thinkingPhaseExpiryTimer);
      thinkingPhaseExpiryTimer = null;
    }
  }

  /**
   * A payment step means a request is still on the buyer's side, short of its
   * provider, so each turn waiting on its provider starts that wait over. The
   * gateway's log lines don't say which request they belong to. Says whether
   * the open chat's wait moved, so the caller can notify.
   */
  function restartProviderWaits(): boolean {
    const now = Date.now();
    for (const turn of turnsByConversation.values()) {
      if (turn.waitingForProviderSince !== null) turn.waitingForProviderSince = now;
    }
    const activeTurn = uiState.chatActiveConversation ? turnsByConversation.get(uiState.chatActiveConversation) : undefined;
    if (activeTurn?.waitingForProviderSince == null) return false;
    projectActiveTurnTiming(activeTurn);
    return true;
  }

  function handleLogLineForThinkingPhase(line: string): void {
    if (!uiState.chatSending && turnsByConversation.size === 0) return;
    const phase = paymentLogToThinkingPhase(line);
    if (!phase) return;
    if (restartProviderWaits()) notifyUiStateChanged();
    if (!uiState.chatSending) return;
    if (isImageRequestPhase(uiState.chatThinkingPhase)) return;
    clearThinkingPhaseExpiry();
    thinkingPhaseExpiryTimer = setTimeout(() => {
      thinkingPhaseExpiryTimer = null;
      if (uiState.chatThinkingPhase !== null) {
        uiState.chatThinkingPhase = null;
        notifyUiStateChanged();
      }
    }, 3500);
    if (uiState.chatThinkingPhase === phase) return;
    uiState.chatThinkingPhase = phase;
    notifyUiStateChanged();
  }

  // ---------------------------------------------------------------------------
  // Initial state
  // ---------------------------------------------------------------------------

  uiState.chatSelectedModelId = uiState.chatSelectedModelId || loadLastChatModel() || '';
  notifyUiStateChanged();
  void refreshChatModels();
  void refreshPermissionModeForModel();

  return {
    refreshChatModels,
    privacyModeChosen,
    privacySwitchLanded,
    refreshChatConversations,
    chooseWorkspace,
    startNewChat,
    startNewChatOnModel,
    openStudioProject,
    leaveStudioProject,
    deleteConversation,
    renameConversation,
    setConversationFlags,
    openConversation,
    sendMessage,
    sendMessageToConversation,
    generateImage,
    takeUnsentDraft,
    takeRefusedDraft,
    selectChatModel,
    retryAfterPayment,
    dismissFundsNotice,
    abortChat,
    setChatPermissionMode,
    decideToolApproval,
    handleLogLineForThinkingPhase,
  };
}

export type { ChatModel };
