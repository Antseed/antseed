/** Plain data the chat IPC carries between the main process, preload and renderer. Types only. */
import type { FreeTierLimit } from '@antseed/node';
import type { TeeTier } from '@antseed/node/tee-status';
import type { GatewayPrivacyMode } from './gateway-types.js';

export type ChatServiceProtocol = 'anthropic-messages' | 'openai-responses' | 'openai-chat-completions';

export type ChatModel = {
  id: string;
  label: string;
  /** `text`, `image`, `video`, `speech`, … as the gateway reports it; `text` for untyped entries. */
  type: string;
  /** Chat protocol for text models; null for models the chat cannot talk to (image, video, …). */
  protocol: ChatServiceProtocol | null;
  /** Accepts image input: vision for text models, image edits for image models. */
  supportsImages: boolean;
  /** Sellers that take image input, for a chat pinned to one when not all of them do. */
  imageInputSellerIds?: string[];
  /** The lowest context window the model's sellers announce; absent when none announces one. */
  contextWindow?: number;
  /** Each seller's announced context window, by seller (lowercase, no 0x): what a chat pinned to one has. */
  contextWindowBySeller?: Record<string, number>;
  /** The lowest output limit (tokens in one reply) the model's sellers announce; absent when none announces one. */
  maxOutputTokens?: number;
  /** Each seller's announced output limit, by seller (lowercase, no 0x): what a chat pinned to one may ask for. */
  maxOutputTokensBySeller?: Record<string, number>;
  /** Some seller of it announces no output limit. */
  outputLimitUnannounced?: boolean;
  /** Sellers offering it, as the gateway lists them (before routing policy). */
  sellers: number;
  /** Those sellers (lowercase, no 0x): whether one a chat is pinned to still counts under the TEE level in effect. Absent when there are none. */
  sellerIds?: string[];
  /** Some seller serves it for $0 to everyone (not only to stakers). */
  free: boolean;
  /** Cheapest price per image for an image model; null otherwise. */
  minImageUsd: number | null;
  /** An image model's price per image, by seller (lowercase, no 0x): what the seller picker shows. */
  imageUsdBySeller?: Record<string, number>;
  /**
   * A video model's cheapest price across its sellers: per second of video at
   * the cheapest resolution, plus any fixed charge per video. Absent when none lists one.
   */
  videoPrice?: { perSecondUsd: number; perVideoUsd: number };
  /** A seller serving it for $0 to everyone, for a user who can't pay any other. */
  freeSellerId: string | null;
  /** Every such seller (lowercase, no 0x), so a pin to any of them reads as free. Absent when there are none. */
  freeSellerIds?: string[];
  /**
   * An image model's sellers (lowercase, no 0x) with $0 token prices and no known price per image: not shown
   * as free, though the buyer counts them so and may use one without funds. Absent when there are none.
   */
  unpricedSellerIds?: string[];
  /** Some seller's free tier is for its stakers only. */
  freeForStakers: boolean;
  /** Sellers (lowercase, no 0x) whose $0 offer is for their stakers only: not free to anyone else. */
  stakersOnlyFreeSellerIds?: string[];
  /** Some seller's attestation earns a TEE tier for it, Sealed or Private. */
  tee: boolean;
  /** The best tier any seller earns for it; `none` when the attested ones earn neither. Absent when none is attested. */
  teeTier?: TeeTier;
  /** Hosts the sellers of that best tier send its prompts to, from their attested configs. */
  teeUpstreams?: string[];
  teeHasSealed?: boolean;
  teeHasPrivate?: boolean;
  toolUse: boolean;
  /** Some seller declares reasoning. */
  reasoning: boolean;
  /** Every seller the gateway may pick declares reasoning (the buyer's guaranteed capability), so the chat may ask it to think. */
  reasoningEverySeller?: boolean;
  /** Sellers (lowercase, no 0x) that declare reasoning, for a chat pinned to one when not all of them do. */
  reasoningSellerIds?: string[];
  /**
   * Cheapest advertised prices across sellers, USD per million tokens; null when none advertised.
   * A stakers-only $0 offer counts only when no other seller has one.
   */
  inputUsdPerMillion: number | null;
  outputUsdPerMillion: number | null;
  /**
   * What a text model costs at retail, USD per million tokens, as the gateway
   * lists it (`reference_price`). Absent when it lists none: an older gateway,
   * one without a retail price list, or a model the list doesn't name.
   */
  referencePrice?: { inputUsdPerMillion: number | null; outputUsdPerMillion: number | null };
  /**
   * No trusted seller serves it, as the connected apps judge it, while other
   * models have one. Pickers list it only while it is the model in use, and
   * defaults pick it last.
   */
  lowTrust?: boolean;
  /**
   * A routing service, not a model: it picks the model for each request. Its
   * id is the `<peerId>@<serviceId>` to send to.
   */
  router?: {
    sellerName: string | null;
    /** What one pick costs, USD; null when not advertised. */
    priceUsdPerRequest: number | null;
    /** How many models it picks from; null when it doesn't say. */
    models: number | null;
  };
};

/** A seller for one model under the key's routing policy, as the gateway's route preview reports it. */
export type ChatRouteCandidate = {
  peerId: string;
  name: string | null;
  /** Auto-routing order among eligible sellers (1 = first choice); null when ineligible. */
  rank: number | null;
  /** Allowed by the routing policy; an ineligible seller cannot be pinned either. */
  eligible: boolean;
  /** Why it was excluded, or how it scored ("free", "success ~98%", …). */
  reasons: string[];
  inputUsdPerMillion: number | null;
  outputUsdPerMillion: number | null;
  /** Cache reads; a seller charging only for these is not free. Null when not priced (or an older gateway). */
  cachedInputUsdPerMillion: number | null;
  trustScore: number | null;
  successRate: number | null;
  firstTokenMs: number | null;
  tokensPerSecond: number | null;
  failing: boolean;
  /** The tier its attestation earns for this model; absent until it is attested (or on an older gateway). */
  teeTier?: TeeTier;
  /** Hosts its attested config sends this model's prompts to. */
  teeUpstreams?: string[];
  /** Codes for what a buyer should know (`TeeDisclosure` in `@antseed/node/tee-status`). */
  teeDisclosures?: string[];
  teePlatform?: 'dstack' | 'confidential-space';
  /** The TEE mode that is on is the only thing that rules it out (never set by an older gateway). */
  teeOnly?: true;
  /** Tried last for now, after recent failures. */
  coolingDown?: true;
  /** Placed by the policy's own route for this model, which goes before the seller a chat prefers. */
  routeChain?: true;
};

export type ChatRoutePreview = {
  model: string;
  /** The key's policy allows this model at all. */
  modelAllowed: boolean;
  /** How Auto orders eligible sellers (balanced, price, …). */
  sort: string | null;
  /** The policy has its own route for this model, by any of its ids, even if no seller on it can serve now: Auto then prefers no seller. */
  modelRoute?: true;
  candidates: ChatRouteCandidate[];
};

/** A pin/archive change for a chat; a field left out stays as it is. */
export type ConversationFlags = {
  pinned?: boolean;
  archived?: boolean;
};

/**
 * What a chat request needs from the privacy mode. `requirePrivacy`: the least
 * private mode it may go out in (the renderer's own judgment).
 * `historyAllowedIn`: the mode the user chose to carry this chat's more private
 * history into ("Keep this chat").
 */
export type OutgoingPrivacy = {
  requirePrivacy?: GatewayPrivacyMode;
  historyAllowedIn?: GatewayPrivacyMode;
  /**
   * The renderer's id for this send. The run's terminal stream events (done,
   * error) carry it back, so a late event from a stopped send can't end a
   * newer one in the same chat.
   */
  sendId?: number;
};

/** A request the buyer refused before sending anything: no seller meets the TEE level it asked for. */
export type TeePolicyBlock = {
  teeLevel: 'sealed' | 'private';
  /** The buyer's reason code (`TeeBlockedReason` in `apps/cli/src/proxy/route-policy.ts`). */
  blockedReason: string;
  /** The best tier the model's sellers do offer. */
  availableTier: TeeTier;
  /** Hosts those sellers send prompts to. */
  upstreams: string[];
  /** The buyer's own words, safe to show. */
  message: string;
  /** Set when the prompt may have gone out before the refusal: to a routing service, or in an earlier request of the same run. */
  promptSent?: boolean;
};

export type ChatStreamStopKind =
  /** Never from `classifyChatStreamFailure`: `toGatewayStopReason` maps the gateway's 402s (and insufficient-funds bodies) onto it. */
  | 'payment_required'
  | 'aborted'
  | 'timeout'
  | 'http_error'
  | 'network_error'
  | 'stream_error'
  | 'unknown';

export type ChatStreamStopSource =
  | 'billing'
  | 'user'
  | 'transport'
  | 'upstream'
  | 'unknown';

/** Why a chat request stopped, as its result and the `chat:ai-stream-error` event carry it. */
export type ChatStreamStopReason = {
  kind: ChatStreamStopKind;
  source: ChatStreamStopSource;
  retryable: boolean;
  message: string;
  statusCode?: number;
  errorCode?: string;
  /** Set when a seller's free tier ran out: its limit and staked tiers (only stake in that seller's pool counts). */
  freeTier?: FreeTierLimit;
  /** Set when no seller met the TEE level the request asked for: nothing was sent, and a retry changes nothing. */
  teeBlock?: TeePolicyBlock;
};

/**
 * Why a reply that is kept did not finish: `cut_off`, the connection dropped
 * (a network error follows); `length`, the model reached its output limit.
 */
export type UnfinishedReplyReason = 'cut_off' | 'length';

/** The `chat:ai-stream-done` event: a reply's stream has ended. */
export type ChatAiStreamDonePayload = {
  conversationId: string;
  /** The send it ends (see `OutgoingPrivacy.sendId`). */
  sendId?: number;
  /** Set when the reply is kept but did not finish. */
  unfinished?: UnfinishedReplyReason;
};
