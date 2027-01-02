import { useRef, useEffect, useLayoutEffect, useState, useCallback, useMemo, useId } from 'react';
import type { KeyboardEvent } from 'react';
import { Logo } from '@antseed/ui';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Add01Icon,
  ArrowUp02Icon,
  ArrowRight01Icon,
  ArrowDown02Icon,
  BrowserIcon,
  Cancel01Icon,
  Folder01Icon,
  Mic01Icon,
  Search01Icon,
  SecurityWarningIcon,
  Shield01Icon
} from '@hugeicons/core-free-icons';
import { findChatModel, fundsNoticeAction, pickerChatModels } from '../../../modules/chat/models';
import { shallowEqual, useUiSelector } from '../../hooks/useUiSelector';
import { useActions } from '../../hooks/useActions';
import type { RefusedDraft } from '../../../core/state';
import { useRetainedState } from '../../hooks/useRetainedState';
import { ChatBubble } from '../chat/ChatBubble';
import { isImageRequestPhase } from '../chat/chat-shared';
import { hasSearchPhraseMatch, isToolResultOnlyMessage } from '../chat/chat-utils.js';
import { WalkingAnt } from '../chat/WalkingAnt';
import { SLOW_MESSAGE, SLOW_SHORT_MESSAGE, formatThinkingStatus, useProviderSlow } from '../chat/thinking-status';
import { ImageGenerationPlaceholder } from '../chat/ImageGenerationPlaceholder';
import { ToolApprovalCard } from '../chat/ToolApprovalCard';
import { FundingStatusNotice } from './FundingStatusNotice';
import { useFundingStatus } from '../../hooks/useFundingStatus';
import { ChatBoxAnt } from '../chat/ChatBoxAnt';
import { ChatNote } from '../chat/ChatNote';
import { ChatModelDropdown } from '../chat/ChatModelDropdown';
import { ChatSellerPicker } from '../chat/ChatSellerPicker';
import { joinPinnedModel, modelAcceptsImages, splitPinnedModel } from '../../../../shared/pinned-model.js';
import { lastServingSeller } from '../../../../shared/serving-seller.js';
import { openChatLoaded } from '../../../modules/chat/private-history';
import { AttachmentViewer, type ViewerAttachment } from '../chat/AttachmentViewer';
import { BrowserPreview } from '../BrowserPreview';
import type { ChatMessage } from '../chat/chat-shared';
import { buildDisplayMessages } from '../chat/chat-shared';
import type { ChatPermissionMode, GatewayPrivacyMode, RawChatAttachment } from '../../../types/bridge';
import { VprHeaderActions } from '../vpr/VprHeaderActions';
import { cancelVoiceRecording, startVoiceRecording, stopVoiceRecording } from '../../lib/voice-recorder';
import { PrivacyDivider, PrivacyNote, PrivacyToggle, usePrivacyControl } from '../vpr/PrivacyToggle';
import { homeProgress, useHomeProgress } from '../../../modules/app/home-progress';
import { gatewayResource } from '../../../modules/app/vpr-resources';
import { useCachedResource } from '../../../modules/app/cached-resource';
import styles from './ChatView.module.scss';
import bubbleStyles from '../chat/ChatBubble.module.scss';
import { modelsForPrivacy, useCatalogStale, usePrivacyMode } from '../../hooks/usePrivacyMode';
import { privacyCovers, privacyOfReply } from '../../../../shared/privacy-mode.js';
import { sealedWouldAnswer, teeGapFromBlock, teeNoticeText, type TeeGap } from '../../../modules/chat/tee-guidance';
import { browseLabel, SWITCH_TO_SEALED, switchToSealed, TeeGuidance } from '../chat/TeeGuidance';

const MAX_INPUT_HEIGHT = 220;
const PREVIEW_MIN_WIDTH = 280;
const CHAT_MIN_WIDTH = 320;
const DEFAULT_PREVIEW_FRACTION = 0.5;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Source videos for video edits; the agent reads them by path, so they never enter the prompt. */
const MAX_VIDEO_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const NEAR_BOTTOM_PX = 40;
const PERMISSION_MODES: Array<{
  value: ChatPermissionMode;
  label: string;
  tone: 'safe' | 'risk';
}> = [
  {
    value: 'manual',
    label: 'Ask first',
    tone: 'safe',
  },
  {
    value: 'full',
    label: 'Full access',
    tone: 'risk',
  },
];

function isNearScrollBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
}

function getMessageContentKey(content: unknown): string {
  if (typeof content === 'string') {
    return content.slice(0, 48);
  }
  if (Array.isArray(content)) {
    return `${content.length}:${content
      .map((block) => {
        if (!block || typeof block !== 'object') return 'x';
        const typedBlock = block as { type?: unknown; text?: unknown; name?: unknown };
        return `${String(typedBlock.type || 'x')}:${String(typedBlock.name || typedBlock.text || '').slice(0, 24)}`;
      })
      .join('|')}`;
  }
  return String(content ?? '');
}

function getMessageKey(message: ChatMessage, index: number): string {
  const routeRequestId =
    typeof message.meta?.routeRequestId === 'string' ? message.meta.routeRequestId : '';
  if (routeRequestId) {
    return `${message.role}:${routeRequestId}:${index}`;
  }
  const createdAt = Number(message.createdAt) || 0;
  return `${message.role}:${createdAt}:${getMessageContentKey(message.content)}:${index}`;
}

function collectSearchableText(value: unknown, depth = 0): string {
  if (value == null || depth > 4) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => collectSearchableText(entry, depth + 1)).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return [
      record.text,
      record.thinking,
      record.content,
      record.name,
      record.fileName,
      record.error,
      record.input,
      record.details,
    ].map((entry) => collectSearchableText(entry, depth + 1)).filter(Boolean).join('\n');
  }
  return '';
}

function getSearchableMessageText(message: ChatMessage): string {
  return collectSearchableText(message.content);
}

function getNormalizedSearchQuery(query: string): string {
  return query.trim().toLowerCase();
}

function getPathEnding(value: string | null | undefined): string {
  const trimmed = String(value || '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) {
    return 'No workspace';
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 1) {
    return parts[0] || trimmed;
  }
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function formatVoiceElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** What the message is about, shown as a chip in the composer and sent ahead of the text. */
export type ChatContext = { label: string; text: string; thumbnail?: string | null };

type ChatViewProps = {
  context?: ChatContext | null;
  onClearContext?: () => void;
  onSelectView?: (view: import('../../types').ViewName) => void;
  embedded?: boolean;
  emptyHint?: string;
};

type PendingDraft = {
  id: string;
  conversationId: string | null;
  text: string;
  attachments: RawChatAttachment[];
  mode: 'text' | 'image';
  /** The privacy mode on screen when it was queued. */
  privacyAtSubmit: GatewayPrivacyMode;
};

type ChatViewCache = {
  inputValue: string;
  attachedFiles: RawChatAttachment[];
  attachmentError: string | null;
  attachmentWarning: string | null;
  voiceError: string | null;
  voiceState: 'idle' | 'recording' | 'transcribing';
  voiceElapsedMs: number;
  isDragOver: boolean;
  previewOpen: boolean;
  previewFraction: number;
  previewTargetUrl: string | null;
  messageSearchOpen: boolean;
  messageSearchQuery: string;
  selectedSearchIndex: number;
  pendingQueue: PendingDraft[];
  previewAttachment: ViewerAttachment | null;
  permissionMenuOpen: boolean;
  isNearBottom: boolean;
  hasNewActivityWhileScrolledUp: boolean;
};

// Renderer-lifetime cache: lazy navigation unmounts ChatView, but drafts and
// transient composer state should survive until the app process exits.
const chatViewCache: ChatViewCache = {
  inputValue: '',
  attachedFiles: [],
  attachmentError: null,
  attachmentWarning: null,
  voiceError: null,
  voiceState: 'idle',
  voiceElapsedMs: 0,
  isDragOver: false,
  previewOpen: false,
  previewFraction: DEFAULT_PREVIEW_FRACTION,
  previewTargetUrl: null,
  messageSearchOpen: false,
  messageSearchQuery: '',
  selectedSearchIndex: 0,
  pendingQueue: [],
  previewAttachment: null,
  permissionMenuOpen: false,
  isNearBottom: true,
  hasNewActivityWhileScrolledUp: false,
};

const QUEUED_DRAFT_BUTTON = { background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 } as const;

/** A draft waiting for the current response, or with a `refusal` for the user. */
function QueuedDraft({ item, refusal, onRetry, onRemove }: { item: Pick<PendingDraft, 'text' | 'attachments'>; refusal?: string; onRetry?: () => void; onRemove: () => void }) {
  return (
    <div
      className={`${bubbleStyles.chatBubble} ${bubbleStyles.own}`}
      style={{ opacity: refusal ? 1 : 0.7 }}
      title={refusal ? undefined : 'Will send when the current response finishes'}
    >
      <span
        className={bubbleStyles.chatBubbleStats}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
      >
        {refusal ? 'not sent' : 'pending'}
        {onRetry && <button type="button" onClick={onRetry} style={{ ...QUEUED_DRAFT_BUTTON, font: 'inherit', color: 'var(--text-primary)', textDecoration: 'underline' }}>Try again</button>}
        <button
          type="button"
          aria-label="Remove queued message"
          title="Remove queued message"
          onClick={onRemove}
          style={{ ...QUEUED_DRAFT_BUTTON, fontSize: 14, opacity: 0.6 }}
        >
          ×
        </button>
      </span>
      <div>
        {item.text || <em style={{ opacity: 0.7 }}>(attachments only)</em>}
        {item.attachments.length > 0 && (
          <span style={{ marginLeft: 6, opacity: 0.7 }}>
            · {item.attachments.length} file{item.attachments.length === 1 ? '' : 's'}
          </span>
        )}
      </div>
      {refusal && <div role="status" style={{ marginTop: 6, fontSize: 12, opacity: 0.7 }}>{refusal}</div>}
    </div>
  );
}

export function ChatView({ onSelectView, embedded = false, emptyHint, context = null, onClearContext }: ChatViewProps) {
  const privacyMode = usePrivacyMode();
  const catalogStale = useCatalogStale();
  const [teeGap, setTeeGap] = useState<TeeGap | null>(null);
  // Bumped to open the model menu from the guidance's "Browse" action.
  const [browseRequests, setBrowseRequests] = useState(0);
  const browseTeeModels = () => setBrowseRequests((count) => count + 1);
  const progress = useHomeProgress();
  // Counts the user's switches, so a dismissed privacy note can flash back.
  const [privacySwitches, setPrivacySwitches] = useState(0);
  const privacyControl = usePrivacyControl((mode, choice) => {
    actions.privacyModeChosen(mode, choice);
    setPrivacySwitches((count) => count + 1);
  });
  const gatewayMode = useCachedResource(gatewayResource).data?.status.mode;
  // Blockers only (a deposit short of the minimum, credits all held in
  // sessions); dismissing hides this one until the situation changes.
  const funding = useFundingStatus();
  const fundingKey = `${funding.kind}:${funding.title}`;
  const [dismissedFundingKey, setDismissedFundingKey] = useState<string | null>(null);
  const snap = useUiSelector((state) => ({
    browserPreviewRequestId: state.browserPreviewRequestId,
    browserPreviewUrl: state.browserPreviewUrl,
    chatAbortVisible: state.chatAbortVisible,
    chatActiveConversation: state.chatActiveConversation,
    chatConversations: state.chatConversations,
    chatConversationsLoaded: state.chatConversationsLoaded,
    chatError: state.chatError,
    chatFundsNotice: state.chatFundsNotice,
    chatTeeNotice: state.chatTeeNotice,
    chatUnsentDraft: state.chatUnsentDrafts[state.chatActiveConversation ?? ''],
    chatRefusedDrafts: state.chatRefusedDrafts,
    chatImageModelId: state.chatImageModelId,
    chatInputDisabled: state.chatInputDisabled,
    chatMessages: state.chatMessages,
    chatLoaded: openChatLoaded(state),
    chatModels: state.chatModels,
    chatModelsError: state.chatModelsError,
    chatModelsLoading: state.chatModelsLoading,
    chatOpeningConversationId: state.chatOpeningConversationId,
    chatPermissionMode: state.chatPermissionMode,
    chatSelectedModelId: state.chatSelectedModelId,
    chatSendDisabled: state.chatSendDisabled,
    chatSending: state.chatSending,
    chatSendingConversationId: state.chatSendingConversationId,
    chatSendingConversationIds: state.chatSendingConversationIds,
    chatStreamingMessage: state.chatStreamingMessage,
    chatThinkingPhase: state.chatThinkingPhase,
    chatThinkingStartedAt: state.chatThinkingStartedAt,
    chatProviderWaitStartedAt: state.chatProviderWaitStartedAt,
    chatReplyCompletionVersion: state.chatReplyCompletionVersion,
    chatToolApprovalRequests: state.chatToolApprovalRequests,
    chatWorkspaceDefaultPath: state.chatWorkspaceDefaultPath,
    chatWorkspaceLocked: state.chatWorkspaceLocked,
    chatWorkspacePath: state.chatWorkspacePath,
  }), shallowEqual);
  const actions = useActions();
  const [inputValue, setInputValue] = useRetainedState(chatViewCache, 'inputValue');
  const [attachedFiles, setAttachedFiles] = useRetainedState(chatViewCache, 'attachedFiles');
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [sellerMenuOpen, setSellerMenuOpen] = useState(false);
  const [attachmentError, setAttachmentError] = useRetainedState(chatViewCache, 'attachmentError');
  const [attachmentWarning, setAttachmentWarning] = useRetainedState(chatViewCache, 'attachmentWarning');
  const [voiceError, setVoiceError] = useRetainedState(chatViewCache, 'voiceError');
  const [voiceState, setVoiceState] = useRetainedState(chatViewCache, 'voiceState');
  const [voiceElapsedMs, setVoiceElapsedMs] = useRetainedState(chatViewCache, 'voiceElapsedMs');
  const [isDragOver, setIsDragOver] = useRetainedState(chatViewCache, 'isDragOver');
  const [previewOpen, setPreviewOpen] = useRetainedState(chatViewCache, 'previewOpen');
  const [previewFraction, setPreviewFraction] = useRetainedState(chatViewCache, 'previewFraction');
  const [previewTargetUrl, setPreviewTargetUrl] = useRetainedState(chatViewCache, 'previewTargetUrl');
  const [messageSearchOpen, setMessageSearchOpen] = useRetainedState(chatViewCache, 'messageSearchOpen');
  const [messageSearchQuery, setMessageSearchQuery] = useRetainedState(chatViewCache, 'messageSearchQuery');
  const [selectedSearchIndex, setSelectedSearchIndex] = useRetainedState(chatViewCache, 'selectedSearchIndex');
  // While the LLM is streaming we still let the user type/paste.
  // Drafts the user confirms (Enter / Send) are parked in this queue as
  // cards above the composer and ship one-per-turn as soon as the current
  // stream ends (naturally or via Stop). See issue #59.
  const [pendingQueue, setPendingQueue] = useRetainedState(chatViewCache, 'pendingQueue');
  const [previewAttachment, setPreviewAttachment] = useRetainedState(chatViewCache, 'previewAttachment');
  const [permissionMenuOpen, setPermissionMenuOpen] = useRetainedState(chatViewCache, 'permissionMenuOpen');
  const [isNearBottom, setIsNearBottom] = useRetainedState(chatViewCache, 'isNearBottom');
  const [hasNewActivityWhileScrolledUp, setHasNewActivityWhileScrolledUp] = useRetainedState(chatViewCache, 'hasNewActivityWhileScrolledUp');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messageSearchInputRef = useRef<HTMLInputElement>(null);
  const messageRefs = useRef(new Map<string, HTMLDivElement>());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputId = useId();
  const isUserScrolledUp = useRef(false);
  const isDragging = useRef(false);
  const permissionMenuRef = useRef<HTMLDivElement>(null);
  const visibleMessages = useMemo(() => {
    const msgs = Array.isArray(snap.chatMessages) ? (snap.chatMessages as ChatMessage[]) : [];
    return buildDisplayMessages(msgs).filter((msg) => !isToolResultOnlyMessage(msg));
  }, [snap.chatMessages]);
  const keyedVisibleMessages = useMemo(
    () => visibleMessages.map((message, index) => ({ message, key: getMessageKey(message, index) })),
    [visibleMessages],
  );
  // Where replies changed from one privacy mode to another: a line after the
  // last reply of the old mode. After a switch, the same line marks where the next
  // reply will change, until it does.
  const privacyLines = useMemo(() => {
    const after = new Map<string, { mode: GatewayPrivacyMode; pending: boolean }>();
    let lastKey: string | null = null;
    let lastMode: GatewayPrivacyMode | null = null;
    for (const { message, key } of keyedVisibleMessages) {
      const mode = privacyOfReply(message.meta);
      if (message.role !== 'assistant' || mode === null) continue;
      if (lastKey && lastMode && mode !== lastMode) after.set(lastKey, { mode, pending: false });
      lastKey = key;
      lastMode = mode;
    }
    if (lastKey && lastMode && lastMode !== privacyMode) after.set(lastKey, { mode: privacyMode, pending: true });
    return after;
  }, [keyedVisibleMessages, privacyMode]);
  const normalizedMessageSearchQuery = getNormalizedSearchQuery(messageSearchQuery);
  const messageSearchResults = useMemo(() => {
    if (!normalizedMessageSearchQuery) return [];
    return keyedVisibleMessages
      .filter(({ message }) => hasSearchPhraseMatch(getSearchableMessageText(message), normalizedMessageSearchQuery))
      .map(({ key }) => key);
  }, [keyedVisibleMessages, normalizedMessageSearchQuery]);
  const activeSearchResultKey = messageSearchResults[selectedSearchIndex] || null;

  const previewUrl = snap.browserPreviewUrl;
  const previewRequestId = snap.browserPreviewRequestId;
  useEffect(() => {
    if (previewUrl) {
      setPreviewTargetUrl(previewUrl);
      setPreviewOpen(true);
    }
  }, [previewUrl, previewRequestId]);

  useEffect(() => {
    setMessageSearchOpen(false);
    setMessageSearchQuery('');
    setSelectedSearchIndex(0);
  }, [snap.chatActiveConversation]);

  useEffect(() => {
    setSelectedSearchIndex(0);
  }, [normalizedMessageSearchQuery]);

  useEffect(() => {
    if (selectedSearchIndex >= messageSearchResults.length) {
      setSelectedSearchIndex(Math.max(0, messageSearchResults.length - 1));
    }
  }, [messageSearchResults.length, selectedSearchIndex]);

  useEffect(() => {
    if (!messageSearchOpen) return;
    const frame = requestAnimationFrame(() => messageSearchInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [messageSearchOpen]);

  useEffect(() => {
    if (!activeSearchResultKey) return;
    const target = messageRefs.current.get(activeSearchResultKey);
    if (!target) return;
    isUserScrolledUp.current = true;

    const frame = requestAnimationFrame(() => {
      const activeMark = target.querySelector('.chat-search-mark-active');
      const scrollTarget = activeMark instanceof HTMLElement ? activeMark : target;
      scrollTarget.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'smooth' });
    });

    return () => cancelAnimationFrame(frame);
  }, [activeSearchResultKey]);

  const openMessageSearch = useCallback(() => {
    setMessageSearchOpen(true);
  }, []);

  const closeMessageSearch = useCallback(() => {
    setMessageSearchOpen(false);
    setMessageSearchQuery('');
    setSelectedSearchIndex(0);
    inputRef.current?.focus();
  }, []);

  const selectNextSearchResult = useCallback(() => {
    setSelectedSearchIndex((current) => {
      if (messageSearchResults.length === 0) return 0;
      return (current + 1) % messageSearchResults.length;
    });
  }, [messageSearchResults.length]);

  const selectPreviousSearchResult = useCallback(() => {
    setSelectedSearchIndex((current) => {
      if (messageSearchResults.length === 0) return 0;
      return (current - 1 + messageSearchResults.length) % messageSearchResults.length;
    });
  }, [messageSearchResults.length]);

  const handleMessageSearchKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) selectPreviousSearchResult();
      else selectNextSearchResult();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMessageSearch();
    }
  }, [closeMessageSearch, selectNextSearchResult, selectPreviousSearchResult]);

  useEffect(() => {
    if (embedded) return undefined;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        openMessageSearch();
        return;
      }
      if (event.key === 'Escape' && messageSearchOpen) {
        event.preventDefault();
        closeMessageSearch();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeMessageSearch, embedded, messageSearchOpen, openMessageSearch]);

  // A new note lands below the last message: bring it into view.
  const noteKey = [snap.chatError, snap.chatFundsNotice?.message, snap.chatTeeNotice?.block.message, attachmentError, voiceError].filter(Boolean).join('|');
  useEffect(() => {
    const el = scrollRef.current;
    if (noteKey && el) el.scrollTop = el.scrollHeight;
  }, [noteKey]);

  // Track whether the user has scrolled away from the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handleScroll = () => {
      const atBottom = isNearScrollBottom(el);
      isUserScrolledUp.current = !atBottom;
      setIsNearBottom(atBottom);
      if (atBottom) {
        setHasNewActivityWhileScrolledUp(false);
      }
    };
    handleScroll();
    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => el.removeEventListener('scroll', handleScroll);
  }, []);

  const scrollChatToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    isUserScrolledUp.current = false;
    setIsNearBottom(true);
    setHasNewActivityWhileScrolledUp(false);
  }, []);

  // Opening/reopening a conversation should land on the latest message, not the
  // last scroll offset from a previous visit. Keep manual scrollback behavior
  // during the current visit by only forcing bottom on conversation/view entry.
  // Layout effect so the scroll lands before the first paint: with a plain
  // effect the view-slide transition paints its first frames at the top of
  // the conversation and then visibly snaps to the latest message.
  useLayoutEffect(() => {
    // Runs on view entry (mount) and on conversation switch — both should
    // land on the latest message rather than a stale scroll offset.
    isUserScrolledUp.current = false;
    scrollChatToBottom();
    const frame = requestAnimationFrame(() => scrollChatToBottom());
    return () => cancelAnimationFrame(frame);
  }, [snap.chatActiveConversation, scrollChatToBottom]);

  // Keep the view pinned to the bottom while the user is already at the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    if (isUserScrolledUp.current) {
      setHasNewActivityWhileScrolledUp(true);
      return;
    }

    scrollChatToBottom();

    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver(() => {
      if (!isUserScrolledUp.current) {
        scrollChatToBottom();
      }
    });

    observer.observe(el);
    Array.from(el.children).forEach((child) => observer.observe(child));

    return () => observer.disconnect();
  }, [visibleMessages, snap.chatStreamingMessage, snap.chatSending, scrollChatToBottom]);

  const selectedTextModel = findChatModel(snap.chatModels, snap.chatSelectedModelId);
  const imageModel = findChatModel(snap.chatModels, snap.chatImageModelId);
  const teeNotice = snap.chatTeeNotice;
  // Whether Auto has an answer is the seller picker's to say, while the chat is still on the pin that was refused.
  const noticePin = teeNotice?.pinned ? { othersAnswer: !teeNotice.modelChanged && teeGap?.pinned?.othersAnswer === true } : undefined;
  const sealedSwitch = switchToSealed(privacyControl);
  const fundsAction = fundsNoticeAction(snap.chatFundsNotice?.canAddFunds ?? false, gatewayMode);
  // An image model picked in the dropdown makes Send generate an image until
  // the user picks a text model again; the conversation keeps its text model.
  // One the list leaves out stays only while its refused request can be tried again.
  const imageMode = imageModel ? imageModel.type === 'image' : snap.chatImageModelId !== null && (teeNotice !== null || snap.chatFundsNotice !== null);
  // The seller picker follows the model Send uses: the image model in image mode.
  const pickerModelId = imageMode ? snap.chatImageModelId ?? '' : snap.chatSelectedModelId;
  const pickerModelLabel = findChatModel(snap.chatModels, pickerModelId)?.label ?? splitPinnedModel(pickerModelId).modelId;
  // Until the open chat is loaded, the messages are another chat's, and so is their seller.
  const lastSellerId = useMemo(
    () => (snap.chatActiveConversation && snap.chatLoaded ? lastServingSeller(snap.chatMessages as ChatMessage[]) : null),
    [snap.chatActiveConversation, snap.chatLoaded, snap.chatMessages],
  );
  // Unknown models (a plain OpenAI-compatible gateway, or the list still
  // loading) are treated as text-only.
  const supportsMultimodal = selectedTextModel ? modelAcceptsImages(selectedTextModel, snap.chatSelectedModelId) : false;
  const hasAttachedImages = useMemo(
    () => attachedFiles.some((file) => isImageAttachmentLike(file.name, file.mimeType)),
    [attachedFiles],
  );
  const noModelAvailable = !snap.chatSelectedModelId && !imageMode;

  const activePendingQueue = useMemo(
    () => pendingQueue.filter((item) => item.conversationId === snap.chatActiveConversation),
    [pendingQueue, snap.chatActiveConversation],
  );

  // Re-focus the input when the active conversation becomes writable, and if
  // that same conversation has queued drafts, ship the head of its queue as its
  // own turn. Queue entries are scoped to the conversation they were authored
  // in so switching chats while a response streams cannot send the draft in the
  // newly-opened chat. A prompt refused for its TEE level before it went out is
  // replaced by the next message, so the queue waits while it is there to send again.
  const unsentPromptShown = snap.chatTeeNotice !== null && snap.chatTeeNotice.block.promptSent !== true;
  useEffect(() => {
    if (snap.chatInputDisabled) return;
    // preventScroll: this runs on mount, while the view-slide transition still
    // has the pane translated off-screen. A plain focus() makes Chromium
    // scroll the overflow-hidden ancestors to reveal the input, visibly
    // jerking the pane mid-slide.
    if (inputRef.current) inputRef.current.focus({ preventScroll: true });
    if (activePendingQueue.length === 0 || unsentPromptShown) return;
    const head = activePendingQueue[0];
    if (!head) return;
    setPendingQueue((prev) => prev.filter((item) => item.id !== head.id));
    // One its privacy check refuses comes back as a card of `chatRefusedDrafts`, which only the user sends again.
    const options = { privacyAtSubmit: head.privacyAtSubmit, queued: true };
    if (head.mode === 'image') {
      actions.generateImage(head.text, options);
    } else if (head.conversationId) {
      actions.sendMessageToConversation(head.conversationId, head.text, head.attachments, options);
    } else {
      actions.sendMessage(head.text, head.attachments, options);
    }
  }, [snap.chatInputDisabled, activePendingQueue, unsentPromptShown, actions]);

  // A prompt taken back before it went out is the user's to send again.
  const { chatUnsentDraft: unsentDraft, chatActiveConversation: draftChat } = snap;
  useEffect(() => {
    if (unsentDraft === undefined || !draftChat) return;
    setInputValue((typed) => (typed.trim() ? `${unsentDraft}\n${typed}` : unsentDraft));
    actions.takeUnsentDraft(draftChat);
  }, [unsentDraft, draftChat, actions, setInputValue]);

  // --- Divider drag (pointer capture — no orphaned listeners) ---
  const handleDividerPointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    isDragging.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  const handleDividerPointerMove = useCallback((e: React.PointerEvent) => {
    if (!isDragging.current) return;
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const totalWidth = rect.width;
    const chatWidth = e.clientX - rect.left;
    const clamped = Math.max(CHAT_MIN_WIDTH, Math.min(totalWidth - PREVIEW_MIN_WIDTH, chatWidth));
    setPreviewFraction(1 - clamped / totalWidth);
  }, []);

  const handleDividerPointerUp = useCallback(() => {
    isDragging.current = false;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, []);

  const handleOpenPreview = useCallback((url: string) => {
    setPreviewTargetUrl(url);
    setPreviewOpen(true);
  }, []);

  useEffect(() => {
    if (!permissionMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && permissionMenuRef.current?.contains(target)) return;
      setPermissionMenuOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setPermissionMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [permissionMenuOpen]);

  // Toggle between the thin chat panel and the expanded layout. The store
  // flag drives both the conversation-list panel (VprShell) and the window
  // size preset (AppShell).
  const resetComposer = useCallback(() => {
    setInputValue('');
    setAttachedFiles([]);
    setAttachmentError(null);
    setAttachmentWarning(null);
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
      inputRef.current.style.overflowY = 'hidden';
      inputRef.current.focus();
    }
  }, []);

  const handleSend = useCallback(() => {
    const typed = inputValue.trim();
    if (!typed && attachedFiles.length === 0) return;
    // The selection travels with every message while its chip is shown.
    // Once only, even when the typed text already starts with the selection (pasted from an earlier message).
    const text = context && !imageMode && !typed.startsWith(context.text) ? `${context.text}\n${typed}` : typed;
    // A send during a privacy switch is held until the switch lands.
    if (noModelAvailable) return;
    // If the current turn is still streaming, park the draft as a pending
    // card above the composer and clear the input so the user can keep
    // typing the next one. The disabled→enabled effect flushes the queue
    // head once the stream ends.
    if (snap.chatInputDisabled) {
      const id =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `pending-${String(Date.now())}-${String(Math.random())}`;
      setPendingQueue((prev) => [
        ...prev,
        { id, conversationId: snap.chatActiveConversation, text, attachments: attachedFiles, mode: imageMode ? 'image' : 'text', privacyAtSubmit: privacyMode },
      ]);
      resetComposer();
      return;
    }

    const filesToSend = attachedFiles;
    resetComposer();
    // The mode on screen when Send was pressed, so a failed switch to Private
    // refuses the send instead of letting it go out in a looser mode.
    const options = { privacyAtSubmit: privacyMode };
    if (imageMode) {
      actions.generateImage(text, options);
    } else {
      actions.sendMessage(text, filesToSend, options);
    }
    scrollChatToBottom('smooth');
  }, [inputValue, attachedFiles, actions, snap.chatInputDisabled, snap.chatActiveConversation, resetComposer, noModelAvailable, imageMode, privacyMode, context]);

  const handleRemovePending = useCallback((id: string) => {
    setPendingQueue((prev) => prev.filter((item) => item.id !== id));
  }, []);

  /** Sends a refused draft again, ahead of the queue, in the mode on screen now. */
  const handleRetryRefused = ({ reason: _reason, ...draft }: RefusedDraft) => {
    actions.takeRefusedDraft(draft.id);
    setPendingQueue((prev) => [{ ...draft, privacyAtSubmit: privacyMode }, ...prev]);
  };

  const handleStop = useCallback(() => {
    // Deliberately leave pendingQueue intact: aborting is how the user asks
    // to move on to the queued drafts, so the disabled→enabled effect should
    // begin flushing the queue as soon as the abort lands.
    void actions.abortChat();
  }, [actions]);

  const readRawAttachment = useCallback((file: File): Promise<RawChatAttachment> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error(`Could not read ${file.name || 'attachment'}`));
      reader.onload = () => {
        resolve({
          id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
          name: file.name || 'attachment',
          mimeType: file.type || 'application/octet-stream',
          size: file.size,
          base64: String(reader.result || ''),
        });
      };
      reader.readAsDataURL(file);
    });
  }, []);

  const attachFiles = useCallback(async (files: FileList | File[]) => {
    if (imageMode) {
      setAttachmentError('Image generation currently accepts a text prompt only.');
      return;
    }
    const incoming = Array.from(files);
    if (incoming.length === 0) return;
    const accepted: File[] = [];
    let totalBytes = attachedFiles.reduce((sum, file) => sum + file.size, 0);
    let blockedImageCount = 0;
    let nextError: string | null = null;

    for (const file of incoming) {
      if (!supportsMultimodal && isImageAttachmentLike(file.name, file.type)) {
        blockedImageCount += 1;
        nextError = "Selected model doesn't accept images. Switch to a vision model to attach image files.";
        continue;
      }
      if (attachedFiles.length + accepted.length >= MAX_ATTACHMENTS) {
        nextError = `Only ${MAX_ATTACHMENTS} attachments are allowed per message.`;
        break;
      }
      const video = isVideoAttachmentLike(file.name, file.type);
      if (file.size > (video ? MAX_VIDEO_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES)) {
        nextError = `${file.name || 'Attachment'} exceeds the ${video ? 50 : 25} MiB per-file limit.`;
        continue;
      }
      if (totalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
        nextError = 'Attachments exceed the 50 MiB per-message limit.';
        continue;
      }
      accepted.push(file);
      totalBytes += file.size;
    }

    if (blockedImageCount > 0 && accepted.length > 0) {
      nextError = `${nextError ? `${nextError} ` : ''}${blockedImageCount} image attachment${blockedImageCount === 1 ? '' : 's'} ${blockedImageCount === 1 ? 'was' : 'were'} skipped.`;
    }
    if (accepted.length === 0) {
      setAttachmentError(nextError);
      return;
    }

    try {
      const raw = await Promise.all(accepted.map(readRawAttachment));
      setAttachedFiles((prev) => [...prev, ...raw].slice(0, MAX_ATTACHMENTS));
      setAttachmentError(nextError);
    } catch (error) {
      setAttachmentError(error instanceof Error ? error.message : String(error));
    }
  }, [attachedFiles, readRawAttachment, supportsMultimodal, imageMode]);

  useEffect(() => {
    if (imageMode) {
      setAttachmentWarning(attachedFiles.length > 0
        ? 'Attachments are not used for image generation. Remove them or select a text model to send them.'
        : null);
      return;
    }
    if (supportsMultimodal || !hasAttachedImages) {
      setAttachmentWarning(null);
      return;
    }
    setAttachmentWarning("Selected model doesn't accept images. Attached images will be omitted when you send this message.");
  }, [attachedFiles.length, hasAttachedImages, imageMode, supportsMultimodal]);

  useEffect(() => {
    if (supportsMultimodal && attachmentError?.includes("doesn't accept images")) {
      setAttachmentError(null);
    }
  }, [supportsMultimodal, attachmentError]);

  const handleFileAttach = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files) void attachFiles(files);
    e.target.value = '';
  }, [attachFiles]);

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachedFiles((prev) => prev.filter((file) => file.id !== id));
    setAttachmentError(null);
    if (inputRef.current) inputRef.current.focus();
  }, []);

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length === 0) return;
    e.preventDefault();
    void attachFiles(files);
  }, [attachFiles]);

  const handleFileDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    // Always cancelled: left to Chromium, a dropped file replaces the app in the window.
    e.preventDefault();
    if (imageMode) {
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    e.dataTransfer.dropEffect = 'copy';
    setIsDragOver(true);
  }, [imageMode]);

  const handleFileDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (imageMode) return;
    e.preventDefault();
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOver(false);
    }
  }, [imageMode]);

  const handleFileDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    if (imageMode) return;
    if (e.dataTransfer.files.length > 0) void attachFiles(e.dataTransfer.files);
  }, [attachFiles, imageMode]);


  const handleInput = useCallback(() => {
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
      const newHeight = Math.min(inputRef.current.scrollHeight, MAX_INPUT_HEIGHT);
      inputRef.current.style.height = `${newHeight}px`;
      inputRef.current.style.overflowY = inputRef.current.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
    }
  }, []);

  const handleVoiceRecord = useCallback(async () => {
    setVoiceError(null);
    try {
      if (voiceState === 'idle') {
        await startVoiceRecording();
        setVoiceElapsedMs(0);
        setVoiceState('recording');
        return;
      }

      if (voiceState === 'recording') {
        setVoiceState('transcribing');
        const recording = await stopVoiceRecording();
        if (!recording || recording.durationMs < 300) {
          setVoiceState('idle');
          return;
        }
        const result = await window.antseedDesktop?.voiceTranscribe?.(recording.audio);
        if (!result?.ok) throw new Error(result?.error || 'Local transcription failed.');
        const transcript = result.text?.trim();
        if (transcript) {
          setInputValue((prev) => prev.trim() ? `${prev.trimEnd()} ${transcript}` : transcript);
          requestAnimationFrame(handleInput);
          inputRef.current?.focus();
        }
        setVoiceState('idle');
      }
    } catch (error) {
      await cancelVoiceRecording().catch(() => undefined);
      setVoiceState('idle');
      setVoiceError(error instanceof Error ? error.message : String(error));
    }
  }, [handleInput, voiceState]);

  useEffect(() => {
    if (voiceState !== 'recording') return undefined;
    const startedAt = Date.now();
    const timer = window.setInterval(() => setVoiceElapsedMs(Date.now() - startedAt), 250);
    return () => window.clearInterval(timer);
  }, [voiceState]);

  useEffect(() => {
    return () => {
      chatViewCache.voiceState = 'idle';
      chatViewCache.voiceElapsedMs = 0;
      void cancelVoiceRecording();
    };
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape' && voiceState === 'recording') {
        e.preventDefault();
        void cancelVoiceRecording().finally(() => setVoiceState('idle'));
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend, voiceState],
  );

  const handleClosePreview = useCallback(() => {
    setPreviewOpen(false);
  }, []);

  const handleElementSelected = useCallback((info: { selector: string; tagName: string; text: string; attributes: Record<string, string> }) => {
    const textSnippet = info.text.length > 80 ? info.text.slice(0, 80) + '...' : info.text;
    const elementRef = `[Element: <${info.tagName}> "${textSnippet}" (${info.selector})]`;
    setInputValue((prev) => prev ? `${prev}\n${elementRef}\n` : `${elementRef}\n`);
    if (inputRef.current) inputRef.current.focus();

    // Also send via bridge for providers that handle element selection
    const bridge = (window as unknown as { antseedDesktop?: { sendBrowserPreviewElementSelected?: (data: unknown) => void } }).antseedDesktop;
    bridge?.sendBrowserPreviewElementSelected?.(info);
  }, []);

  const handleScrollToLatest = useCallback(() => {
    scrollChatToBottom('smooth');
  }, [scrollChatToBottom]);

  const activeToolApprovalRequests = useMemo(() => {
    const activeConversationId = snap.chatActiveConversation;
    if (!activeConversationId) return [];
    return snap.chatToolApprovalRequests.filter((request) => request.conversationId === activeConversationId);
  }, [snap.chatActiveConversation, snap.chatToolApprovalRequests]);
  const activeToolApprovalRequest = activeToolApprovalRequests[0] ?? null;
  const showWelcome =
    snap.chatConversationsLoaded &&
    !snap.chatActiveConversation &&
    visibleMessages.length === 0 &&
    !snap.chatStreamingMessage;
  const showScrollToLatest = !showWelcome && !isNearBottom;
  const selectedPermissionMode = PERMISSION_MODES.find((mode) => mode.value === snap.chatPermissionMode) ?? PERMISSION_MODES[1];
  const activeConversationIsSending = snap.chatActiveConversation
    ? snap.chatSendingConversationIds.includes(snap.chatActiveConversation)
    : snap.chatSending;
  const permissionModeLocked = activeConversationIsSending || activeToolApprovalRequests.length > 0;

  useEffect(() => {
    if (permissionModeLocked) setPermissionMenuOpen(false);
  }, [permissionModeLocked]);

  const showThinkingIndicator = snap.chatSending && (
    !snap.chatSendingConversationId ||
    snap.chatSendingConversationId === snap.chatActiveConversation ||
    activeConversationIsSending
  );
  const imageRequestInProgress = showThinkingIndicator && isImageRequestPhase(snap.chatThinkingPhase);
  const obscuredByComposer = Boolean(attachmentWarning) || modelMenuOpen || sellerMenuOpen;
  const boxAntHidden = Boolean(activeToolApprovalRequest) || obscuredByComposer;
  // Studio has no walking ant, so its box ant announces the request's status:
  // a real step, or the slow-provider note. A fresh step comes first, since
  // the request is still on the buyer's side (paying) and the provider not yet
  // to blame. An image request's placeholder already says what it is doing.
  const usesBoxAntStatus = embedded && !imageRequestInProgress;
  const studioPhase = usesBoxAntStatus ? snap.chatThinkingPhase : null;
  const providerSlow = useProviderSlow(usesBoxAntStatus ? snap.chatProviderWaitStartedAt : null);
  const showsSlowNote = providerSlow && studioPhase === null;
  const antStatus = formatThinkingStatus(showsSlowNote, studioPhase);
  // On screen, that status is one line just above the box, beside the ant and
  // outside the messages, so it never covers them and stays in view while the
  // user reads back. While the draft's warning or a menu covers the ant, the
  // line still says the work goes on. An approval card already says what the
  // agent waits on, so it gets no line.
  const showStatusLine = usesBoxAntStatus && showThinkingIndicator && !activeToolApprovalRequest;
  const statusLine = showStatusLine
    ? antStatus ?? (obscuredByComposer ? formatThinkingStatus(false, 'Thinking') : null)
    : null;
  const chatComposerDisabled = noModelAvailable;
  const chatSendDisabled = chatComposerDisabled
    || (imageMode ? snap.chatSendDisabled || inputValue.trim().length === 0 : snap.chatSendDisabled && attachedFiles.length === 0);

  const studioFolder = useMemo(() => {
    const open = (snap.chatConversations as Array<{ id?: string; studioProjectId?: string; workspacePath?: string }>)
      .find((conversation) => conversation.id === snap.chatActiveConversation);
    return open?.studioProjectId ? open.workspacePath ?? null : null;
  }, [snap.chatConversations, snap.chatActiveConversation]);
  const workspacePath = studioFolder ?? (snap.chatWorkspacePath || snap.chatWorkspaceDefaultPath);
  const workspaceLabel = getPathEnding(workspacePath);
  const Root = embedded ? 'div' : 'section';

  // Compute widths for split view
  const showPreview = previewOpen && !embedded;
  // The Studio project chat has no room for the browser pane, so its messages offer no Preview button for one.
  const openPreview = embedded ? undefined : handleOpenPreview;
  const chatStyle = showPreview
    ? { flex: `0 0 ${(1 - previewFraction) * 100}%`, minWidth: CHAT_MIN_WIDTH }
    : undefined;
  const previewStyle = showPreview
    ? { flex: `0 0 ${previewFraction * 100}%`, minWidth: PREVIEW_MIN_WIDTH }
    : undefined;

  return (
    <Root className={embedded ? styles.chatEmbedded : 'view view-chat'} {...(embedded ? {} : { role: 'tabpanel' })}>
      {embedded ? null : <div className={styles.pageHeader} data-glide-fade>
        <div className={styles.pageHeaderLeft}>
          {showWelcome ? null : <PrivacyToggle control={privacyControl} size="small" />}
        </div>
          <div className={`${styles.pageHeaderRight}${messageSearchOpen ? ` ${styles.pageHeaderRightSearching}` : ''}`}>
            {snap.chatActiveConversation && <>
            {messageSearchOpen ? (
              <div className={styles.messageSearchBar} role="search">
                <HugeiconsIcon icon={Search01Icon} size={14} strokeWidth={1.8} className={styles.messageSearchIcon} />
                <input
                  ref={messageSearchInputRef}
                  className={styles.messageSearchInput}
                  value={messageSearchQuery}
                  onChange={(event) => setMessageSearchQuery(event.target.value)}
                  onKeyDown={handleMessageSearchKeyDown}
                  placeholder="Search messages…"
                  aria-label="Search messages in this conversation"
                />
                <span className={styles.messageSearchCount} aria-live="polite">
                  {normalizedMessageSearchQuery
                    ? `${messageSearchResults.length > 0 ? selectedSearchIndex + 1 : 0} / ${messageSearchResults.length}`
                    : '0 / 0'}
                </span>
                <button
                  type="button"
                  className={styles.messageSearchButton}
                  onClick={selectPreviousSearchResult}
                  disabled={messageSearchResults.length === 0}
                  aria-label="Previous search result"
                  title="Previous result"
                >
                  <HugeiconsIcon icon={ArrowUp02Icon} size={14} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className={styles.messageSearchButton}
                  onClick={selectNextSearchResult}
                  disabled={messageSearchResults.length === 0}
                  aria-label="Next search result"
                  title="Next result"
                >
                  <HugeiconsIcon icon={ArrowDown02Icon} size={14} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className={styles.messageSearchButton}
                  onClick={closeMessageSearch}
                  aria-label="Close message search"
                  title="Close search"
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={14} strokeWidth={1.8} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className={styles.messageSearchTrigger}
                onClick={openMessageSearch}
                aria-label="Search messages in this conversation"
                title="Search messages (⌘/Ctrl+F)"
              >
                <HugeiconsIcon icon={Search01Icon} size={15} strokeWidth={1.8} />
              </button>
            )}
            {previewTargetUrl && (
              <button
                type="button"
                className={`${styles.previewToggle}${previewOpen ? ` ${styles.previewToggleActive}` : ''}`}
                onClick={() => setPreviewOpen((open) => !open)}
                aria-label={previewOpen ? 'Close browser preview' : 'Open browser preview'}
                title={previewOpen ? 'Close preview' : 'Open preview'}
              >
                <HugeiconsIcon icon={BrowserIcon} size={15} strokeWidth={1.8} />
              </button>
            )}
            </>}
            <VprHeaderActions onSelectView={onSelectView} />
          </div>
      </div>}

      {!embedded && progress.firstPromptAt !== null && !progress.chatNoteSeen && (
        <div className={styles.chatHandoff} role="status">
          <span>Your chats live here now. Home keeps your setup, usage and balance.</span>
          <button type="button" className={styles.chatHandoffDismiss} onClick={homeProgress.markChatNoteSeen}>Got it</button>
        </div>
      )}

      {showWelcome && !embedded && (
        <button
          className={styles.chatExternalHint}
          onClick={() => onSelectView?.('tools')}
        >
          <span>Use your gateway in your other apps too</span>
          <HugeiconsIcon icon={ArrowRight01Icon} size={12} strokeWidth={1.5} />
        </button>
      )}

      <div className={styles.chatContainer} ref={containerRef}>
        <div
          className={`${styles.chatMain}${showWelcome && !embedded ? ` ${styles.chatMainArt}` : ''}`}
          style={chatStyle}
          onDragOver={handleFileDragOver}
          onDragLeave={handleFileDragLeave}
          onDrop={handleFileDrop}
        >
          {isDragOver && (
            <div className={styles.chatDropOverlay}>
              <div className={styles.chatDropOverlayInner}>
                <span>
                  {supportsMultimodal ? 'Drop files here' : 'Drop files here (images are unavailable for this model)'}
                </span>
              </div>
            </div>
          )}
          <div className={styles.chatMessages} ref={scrollRef} data-chat-scroll data-glide-fade>
            {showWelcome && embedded ? (
              <div className={styles.chatWelcome}>
                <div className={styles.chatWelcomeSubtitle}>
                  {snap.chatModelsError && !snap.chatSelectedModelId ? snap.chatModelsError : emptyHint}
                </div>
              </div>
            ) : showWelcome ? (
              <div className={styles.chatWelcome}>
                <Logo height={32} />
                <div className={styles.chatWelcomeSubtitle}>
                  {snap.chatModelsError && !snap.chatSelectedModelId
                    ? snap.chatModelsError
                    : 'Pick a model and start typing.'}
                </div>
                <div className={styles.chatWelcomeMode}>
                  <PrivacyToggle control={privacyControl} />
                  <PrivacyNote control={privacyControl} switches={privacySwitches} className={styles.chatWelcomeNote} plain />
                </div>
              </div>
            ) : (
              keyedVisibleMessages.map(({ message: msg, key }) => {
                const isSearchMatch = messageSearchResults.includes(key);
                const isActiveSearchMatch = activeSearchResultKey === key;
                return (
                  <div
                    key={key}
                    ref={(node) => {
                      if (node) messageRefs.current.set(key, node);
                      else messageRefs.current.delete(key);
                    }}
                  >
                    <ChatBubble
                      message={msg}
                      onOpenPreview={openPreview}
                      conversationId={snap.chatActiveConversation || undefined}
                      searchQuery={isSearchMatch ? messageSearchQuery : undefined}
                      searchActive={isActiveSearchMatch}
                      quietWork={embedded}
                    />
                    {privacyLines.has(key) ? (
                      <PrivacyDivider
                        mode={privacyLines.get(key)!.mode}
                        pending={privacyLines.get(key)!.pending}
                        model={privacyLines.get(key)!.pending ? selectedTextModel?.label ?? null : null}
                      />
                    ) : null}
                  </div>
                );
              })
            )}
            {snap.chatStreamingMessage ? (
              <ChatBubble
                key={`streaming:${snap.chatActiveConversation || 'new'}`}
                message={snap.chatStreamingMessage as ChatMessage}
                streaming
                onOpenPreview={openPreview}
                conversationId={snap.chatActiveConversation || undefined}
                quietWork={embedded}
              />
            ) : null}
            {imageRequestInProgress ? (
              <ImageGenerationPlaceholder editing={snap.chatThinkingPhase === 'Editing image'} />
            ) : showThinkingIndicator && !embedded ? (
              // Studio's chat shows the work on the ant above the box instead (thinksUntilDone below).
              <WalkingAnt phaseLabel={snap.chatThinkingPhase} startedAt={snap.chatThinkingStartedAt} />
            ) : null}
            {snap.chatError && <ChatNote>{snap.chatError}</ChatNote>}
            {/* The welcome screen's privacy note shows a failed switch; an open chat shows it here. */}
            {!showWelcome && privacyControl.error && privacyControl.error !== snap.chatError && <ChatNote>{privacyControl.error}</ChatNote>}
            {snap.chatFundsNotice && (
              <ChatNote
                actions={[
                  ...(fundsAction === 'deposit'
                    ? [{ label: 'Add funds', primary: true, onClick: () => onSelectView?.('deposit') }]
                    : []),
                  ...(fundsAction === 'console'
                    ? [{ label: 'Open gateway console', primary: true, onClick: () => { void window.antseedDesktop?.gatewayOpenConsole?.('/'); } }]
                    : []),
                  { label: 'Try again', onClick: () => actions.retryAfterPayment() },
                  { label: 'Dismiss', onClick: () => actions.dismissFundsNotice() },
                ]}
              >
                {snap.chatFundsNotice.message}
              </ChatNote>
            )}
            {teeNotice && (
              <ChatNote
                actions={[
                  // Once the mode or the chat's model has changed, the same message can go out.
                  ...(privacyCovers(privacyMode, teeNotice.block.teeLevel) && !teeNotice.modelChanged
                    ? [
                        // Another seller at this level comes before a looser mode.
                        ...(noticePin?.othersAnswer
                          ? [{ label: 'Use Auto', primary: true, onClick: () => actions.selectChatModel(joinPinnedModel(pickerModelId, null)) }]
                          : sealedWouldAnswer(teeGapFromBlock(teeNotice.block)) && sealedSwitch
                            ? [{ label: SWITCH_TO_SEALED, primary: true, onClick: sealedSwitch }]
                            : []),
                        { label: browseLabel(teeNotice.block.teeLevel), onClick: browseTeeModels },
                        { label: 'Try again', onClick: () => actions.retryAfterPayment() },
                      ]
                    : [{ label: 'Try again', primary: true, onClick: () => actions.retryAfterPayment() }]),
                  { label: 'Dismiss', onClick: () => actions.dismissFundsNotice() },
                ]}
              >
                {teeNoticeText(teeNotice.block, teeNotice.model, noticePin)}
              </ChatNote>
            )}
            {/* Said before Send, too: the model picked can't answer in the mode that is on. */}
            {teeGap && (!teeNotice || teeNotice.modelChanged) && !snap.chatSending && (
              <TeeGuidance
                gap={teeGap}
                model={pickerModelLabel}
                onSwitchToSealed={sealedSwitch}
                onBrowse={browseTeeModels}
              />
            )}
            {attachmentError && <ChatNote>{attachmentError}</ChatNote>}
            {voiceError && <ChatNote>{voiceError}</ChatNote>}
            {snap.chatRefusedDrafts.filter((item) => item.conversationId === snap.chatActiveConversation).map((item) => (
              <QueuedDraft key={`refused-${item.id}`} item={item} refusal={item.reason} onRetry={() => handleRetryRefused(item)} onRemove={() => actions.takeRefusedDraft(item.id)} />
            ))}
            {activePendingQueue.map((item) => (
              <QueuedDraft key={`pending-${item.id}`} item={item} onRemove={() => handleRemovePending(item.id)} />
            ))}
          </div>

          {showScrollToLatest ? (
            <button
              type="button"
              className={`${styles.scrollToLatestButton}${hasNewActivityWhileScrolledUp ? ` ${styles.scrollToLatestButtonNew}` : ''}`}
              onClick={handleScrollToLatest}
              aria-label="Scroll to latest message"
              title="Scroll to latest message"
            >
              <HugeiconsIcon icon={ArrowUp02Icon} size={16} strokeWidth={2} className={styles.scrollToLatestIcon} />
            </button>
          ) : null}

          <div className={styles.chatInputArea}>
            {attachmentWarning && <div className={styles.chatWarning}>{attachmentWarning}</div>}
            {/* This device's wallet doesn't pay for a remote gateway. */}
            {gatewayMode !== 'remote' && dismissedFundingKey !== fundingKey ? (
              <FundingStatusNotice
                variant="strip"
                status={funding}
                includeInfo={false}
                onAddFunds={() => onSelectView?.('deposit')}
                onDismiss={() => setDismissedFundingKey(fundingKey)}
              />
            ) : null}
            <ToolApprovalCard
              request={activeToolApprovalRequest}
              pendingCount={activeToolApprovalRequests.length}
              onAllowOnce={() => activeToolApprovalRequest && actions.decideToolApproval('allow_once', activeToolApprovalRequest.id)}
              onAlwaysAllow={() => activeToolApprovalRequest && actions.decideToolApproval('always_allow', activeToolApprovalRequest.id)}
              onDeny={() => activeToolApprovalRequest && actions.decideToolApproval('deny', activeToolApprovalRequest.id)}
            />

            {attachedFiles.length > 0 && (
              <div className={styles.chatAttachmentTray}>
                {attachedFiles.map((file) => {
                  const isImage = file.mimeType.startsWith('image/');
                  const openPreview = () => {
                    setPreviewAttachment({
                      name: file.name,
                      mimeType: file.mimeType,
                      size: file.size,
                      dataUrl: file.base64,
                    });
                  };
                  return (
                    <div className={styles.chatAttachmentChip} key={file.id} title={`${file.name} (${formatAttachmentSize(file.size)})${isImage ? ' — click to preview' : ''}`}>
                      {isImage ? (
                        <img
                          src={file.base64}
                          alt=""
                          className={styles.chatAttachmentThumb}
                          onClick={openPreview}
                          style={{ cursor: 'zoom-in' }}
                        />
                      ) : (
                        <span className={styles.chatAttachmentFileIcon}>
                          {getAttachmentExtension(file.name)}
                        </span>
                      )}
                      <span
                        className={styles.chatAttachmentName}
                        onClick={isImage ? openPreview : undefined}
                        style={isImage ? { cursor: 'pointer' } : undefined}
                      >
                        {file.name}
                      </span>
                      <span className={styles.chatAttachmentSize}>{formatAttachmentSize(file.size)}</span>
                      <button
                        className={styles.chatAttachmentRemoveBtn}
                        onClick={() => handleRemoveAttachment(file.id)}
                        title="Remove attachment"
                        type="button"
                      >
                        x
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {statusLine ? (
              // The ant tells screen readers the whole status, even while covered,
              // so this line stays silent. It keeps to one line: a narrow pane
              // shows the slow-provider note's first sentence, and the line's
              // tooltip always holds the whole status.
              <p className={styles.chatStatusLine} aria-hidden="true" title={statusLine}>
                {showsSlowNote ? (
                  <>
                    <span className={styles.chatStatusFull}>{SLOW_MESSAGE}</span>
                    <span className={styles.chatStatusShort}>{SLOW_SHORT_MESSAGE}</span>
                  </>
                ) : statusLine}
              </p>
            ) : null}

            <div className={styles.chatInputRow} data-composer>
              <ChatBoxAnt
                typing={inputValue.length > 0}
                sending={snap.chatSending}
                answering={Boolean(snap.chatStreamingMessage)}
                error={snap.chatError ?? snap.chatFundsNotice?.message ?? snap.chatTeeNotice?.block.message ?? null}
                privateMode={privacyMode !== 'anonymous'}
                hidden={boxAntHidden}
                thinksUntilDone={embedded}
                thinkingStatus={antStatus}
                replyCompletionVersion={snap.chatReplyCompletionVersion}
              />
              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept="image/jpeg,image/png,image/gif,image/webp,video/mp4,video/quicktime,.mp4,.mov,.m4v,.pdf,.docx,.pptx,.xlsx,.odt,.odp,.ods,.rtf,.zip,.txt,.md,.json,.csv,.js,.ts,.tsx,.jsx,.html,.css,.py,.rs,.go,.java,.rb,.sh,.yaml,.yml,.xml,.svg"
                multiple
                style={{ display: 'none' }}
                onChange={handleFileAttach}
                disabled={chatComposerDisabled || imageMode}
              />
              {context && !imageMode ? (
                <div className={styles.chatContextChip} title={context.text}>
                  {context.thumbnail ? <img className={styles.chatContextThumb} src={context.thumbnail} alt="" /> : null}
                  <span className={styles.chatContextLabel}>{context.label}</span>
                  {onClearContext ? (
                    <button type="button" className={styles.chatContextRemove} onClick={onClearContext} aria-label={`Stop sending ${context.label} with the message`}>×</button>
                  ) : null}
                </div>
              ) : null}
              <textarea
                ref={inputRef}
                className={styles.chatTextInput}
                placeholder={
                  noModelAvailable
                    ? 'Choose a model to start chatting.'
                    : voiceState === 'recording'
                    ? 'Recording… click the mic again to transcribe, or press Esc to cancel'
                    : voiceState === 'transcribing'
                      ? 'Transcribing locally…'
                      : snap.chatInputDisabled
                        ? 'Type your next message — it will send when the current response finishes…'
                        : imageMode
                          ? 'Describe the image you want to create…'
                          : 'Type a message... (Shift+Enter for newline)'
                }
                rows={1}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                onInput={handleInput}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                disabled={chatComposerDisabled}
              />
              <div className={styles.chatInputBottom}>
                <div className={styles.chatInputActionsLeft}>
                  <button
                    className={`${styles.chatAttachBtn} ${supportsMultimodal ? '' : styles.chatAttachBtnLimited}`}
                    title={imageMode ? 'Image generation currently accepts a text prompt only' : supportsMultimodal ? 'Attach files' : "Attach files (images unavailable for selected model)"}
                    onClick={() => fileInputRef.current?.click()}
                    disabled={chatComposerDisabled || imageMode}
                    type="button"
                  >
                    <HugeiconsIcon icon={Add01Icon} size={18} strokeWidth={2} />
                  </button>
                  <button
                    className={`${styles.chatVoiceBtn} ${voiceState === 'recording' ? styles.chatVoiceBtnRecording : ''}`}
                    title={voiceState === 'recording' ? 'Stop recording and transcribe' : voiceState === 'transcribing' ? 'Transcribing locally…' : 'Record voice message'}
                    onClick={() => void handleVoiceRecord()}
                    disabled={chatComposerDisabled || voiceState === 'transcribing'}
                    type="button"
                  >
                    {voiceState === 'transcribing' ? '…' : <HugeiconsIcon icon={Mic01Icon} size={18} strokeWidth={2} />}
                  </button>
                  {voiceState === 'recording' ? (
                    <span className={styles.chatVoiceTimer}>{formatVoiceElapsed(voiceElapsedMs)}</span>
                  ) : null}
                </div>
                {snap.chatAbortVisible ? (
                  <button className={styles.chatAbortBtn} onClick={handleStop}>
                    Stop
                  </button>
                ) : (
                  <button
                    className={styles.chatSendBtn}
                    disabled={chatSendDisabled}
                    onClick={handleSend}
                    aria-label={imageMode ? 'Generate image' : 'Send message'}
                    title={imageMode ? 'Generate image' : 'Send message'}
                  >
                    {imageMode ? <span className={styles.chatGenerateLabel}>Generate</span> : <HugeiconsIcon icon={ArrowUp02Icon} size={18} strokeWidth={2.5} />}
                  </button>
                )}
              </div>
            </div>
            <div className={styles.chatInputMeta}>
              <div className={styles.chatInputMetaLeft}>
                <div className={styles.permissionModePicker} ref={permissionMenuRef}>
                  <button
                    type="button"
                    className={`${styles.permissionModeButton} ${selectedPermissionMode.tone === 'risk' ? styles.permissionModeButtonRisk : styles.permissionModeButtonSafe}`}
                    onClick={() => {
                      if (permissionModeLocked) return;
                      setPermissionMenuOpen((open) => !open);
                    }}
                    disabled={permissionModeLocked}
                    title={permissionModeLocked ? 'Agent access can be changed after the current response finishes.' : undefined}
                    aria-haspopup="menu"
                    aria-expanded={permissionMenuOpen}
                  >
                    <HugeiconsIcon
                      icon={snap.chatPermissionMode === 'full' ? SecurityWarningIcon : Shield01Icon}
                      size={14}
                      strokeWidth={1.7}
                    />
                    <span>{selectedPermissionMode.label}</span>
                    <span className={styles.permissionModeChevron} aria-hidden="true" />
                  </button>
                  {permissionMenuOpen && !permissionModeLocked ? (
                    <div className={styles.permissionModeMenu} role="menu">
                      {PERMISSION_MODES.map((mode) => {
                        const selected = mode.value === snap.chatPermissionMode;
                        return (
                          <button
                            key={mode.value}
                            type="button"
                            className={`${styles.permissionModeOption} ${selected ? styles.permissionModeOptionSelected : ''}`}
                            role="menuitemradio"
                            aria-checked={selected}
                            onClick={() => {
                              actions.setChatPermissionMode(mode.value);
                              setPermissionMenuOpen(false);
                            }}
                          >
                            <HugeiconsIcon
                              icon={mode.value === 'full' ? SecurityWarningIcon : Shield01Icon}
                              size={14}
                              strokeWidth={1.7}
                              className={mode.value === 'full' ? styles.permissionModeOptionIconRisk : styles.permissionModeOptionIconSafe}
                            />
                            <span className={styles.permissionModeOptionLabel}>{mode.label}</span>
                            {selected ? <span className={styles.permissionModeOptionCheck}>✓</span> : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
                <div className={styles.serviceSwitcherAnchor}>
                  <ChatModelDropdown
                    onOpenChange={setModelMenuOpen}
                    models={pickerChatModels(modelsForPrivacy(snap.chatModels, privacyMode), [snap.chatSelectedModelId, snap.chatImageModelId])}
                    pricesStale={catalogStale}
                    selectedModelId={imageMode ? snap.chatImageModelId ?? '' : snap.chatSelectedModelId}
                    loading={snap.chatModelsLoading}
                    error={snap.chatModelsError}
                    disabled={(snap.chatInputDisabled || snap.chatSending) && !imageRequestInProgress}
                    onSelect={(modelId) => actions.selectChatModel(modelId)}
                    onOpen={() => void actions.refreshChatModels()}
                    onRetry={() => void actions.refreshChatModels(true)}
                    menuPlacement="above"
                    privacy={privacyMode}
                    openRequest={browseRequests}
                    sealedAlternative={teeGap && sealedWouldAnswer(teeGap) ? pickerModelLabel : null}
                    onSwitchToSealed={sealedSwitch}
                    onUsePrompt={(prompt) => {
                      // The chat model runs it: leave image mode, or Send would make an image.
                      if (imageMode) actions.selectChatModel(snap.chatSelectedModelId);
                      setInputValue(prompt);
                      requestAnimationFrame(() => {
                        const input = inputRef.current;
                        input?.focus();
                        input?.setSelectionRange(prompt.length, prompt.length);
                      });
                    }}
                  />
                  {/* Image models have sellers too: pick one, or leave it to Auto. */}
                  {pickerModelId && (imageMode || !selectedTextModel?.router) ? (
                    <ChatSellerPicker
                      onOpenChange={setSellerMenuOpen}
                      modelId={pickerModelId}
                      imageModel={imageMode}
                      // Only text sends ask for the last seller again.
                      lastSellerId={imageMode ? null : lastSellerId}
                      disabled={snap.chatInputDisabled || snap.chatSending}
                      onChange={(peerId) => actions.selectChatModel(joinPinnedModel(pickerModelId, peerId))}
                      menuPlacement="above"
                      onTeeGap={setTeeGap}
                      onSwitchToSealed={sealedSwitch}
                      onBrowseTeeModels={browseTeeModels}
                    />
                  ) : null}
                </div>
              </div>
              {embedded ? null : (
                <button
                  type="button"
                  className={styles.workspaceButton}
                  onClick={() => void actions.chooseWorkspace()}
                  disabled={snap.chatWorkspaceLocked || studioFolder !== null}
                  title={studioFolder !== null
                    ? `This chat works in its Studio project folder: ${studioFolder}`
                    : snap.chatWorkspaceLocked ? 'Available once your message is on its way' : workspacePath || 'Choose workspace'}
                >
                  <HugeiconsIcon icon={Folder01Icon} size={14} strokeWidth={1.5} />
                  <span className={styles.workspaceLabel}>{workspaceLabel}</span>
                </button>
              )}
            </div>
          </div>
        </div>
        {showPreview && (
          <>
            <div
              className={styles.divider}
              onPointerDown={handleDividerPointerDown}
              onPointerMove={handleDividerPointerMove}
              onPointerUp={handleDividerPointerUp}
            />
            <div style={previewStyle}>
              <BrowserPreview
                url={previewTargetUrl}
                onClose={handleClosePreview}
                onNavigate={setPreviewTargetUrl}
                onElementSelected={handleElementSelected}
              />
            </div>
          </>
        )}
      </div>
      {previewAttachment && (
        <AttachmentViewer
          attachment={previewAttachment}
          onClose={() => setPreviewAttachment(null)}
        />
      )}
    </Root>
  );
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

function isImageAttachmentLike(name: string, mimeType: string): boolean {
  if (mimeType.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif|ico|tiff?)$/i.test(name);
}

function isVideoAttachmentLike(name: string, mimeType: string): boolean {
  return mimeType === 'video/mp4' || mimeType === 'video/quicktime' || /\.(mp4|mov|m4v)$/i.test(name);
}

function getAttachmentExtension(name: string): string {
  const ext = name.split('.').pop()?.trim();
  return ext && ext !== name ? ext.slice(0, 4).toUpperCase() : 'FILE';
}
