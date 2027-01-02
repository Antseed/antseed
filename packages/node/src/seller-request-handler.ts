import type { PeerAnnouncer } from './discovery/announcer.js';
import { WORKER_E2E_CAPABILITY } from './colony-pool/worker-crypto.js';
import { envelopePayment, sealedResponseWorker } from './colony-pool/worker-payment.js';
import type {
  Provider,
  ProviderRequestRefusal,
  ProviderStreamCallbacks,
} from './interfaces/seller-provider.js';
import { ANTSEED_ATTEST_PATH, ANTSEED_CHANNEL_BINDING_HEADER, ANTSEED_PROVIDER_CONTROL_PATH, type Prover } from './interfaces/plugin.js';
import type { SellerSessionTracker } from './metering/seller-session-tracker.js';
import type { PaymentMux } from './p2p/payment-mux.js';
import type { Identity } from './p2p/identity.js';
import type { ChannelsClient } from './payments/evm/channels-client.js';
import type { SellerPaymentManager, VideoJobHold } from './payments/seller-payment-manager.js';
import type { SellerFreeUsageManager } from './payments/seller-free-usage-manager.js';
import type { FreeTierDecision, FreeTierScreenRefusal, SellerFreeTierLimiter } from './payments/seller-free-tier-limiter.js';
import type { BuyerUsageReservation, SellerBuyerLimiter } from './payments/seller-buyer-limiter.js';
import { FREE_TIER_SERVED_COVERED, FREE_TIER_SERVED_HEADER, powerToAntsEpochs } from './payments/free-tier-program.js';
import { FREE_TIER_DELEGATIONS_HEADER } from './payments/free-tier-delegation.js';

/** A free request screening refused, or one the free tier counted. */
type FreeTierOutcome =
  | { kind: 'refused'; refusal: FreeTierScreenRefusal }
  | { kind: 'counted'; decision: FreeTierDecision };

function describeFreeTierScreenRefusal(refusal: FreeTierScreenRefusal): string {
  return refusal.reason === 'new_buyer_context'
    ? `new buyer context inputTokens~${refusal.inputTokens} > ${refusal.maxInputTokens}`
    : `moved conversation from ${refusal.owner} (${refusal.messages} messages, ~${refusal.tokens} tokens)`;
}

const FREE_TIER_EXHAUSTED_MESSAGES = {
  address: 'This seller free tier has been exhausted for your buyer address.',
  ip: 'This seller free tier has been exhausted for your IP address.',
  stake: 'This seller staked free tier has been exhausted for your stake.',
  stake_required: 'This model is free only for buyers staked on this seller.',
} as const;
import { ByteBudget, DEFAULT_MAX_UPLOAD_BODY_BYTES, ProxyMux } from './proxy/proxy-mux.js';
import type { PeerConnection } from './p2p/connection-manager.js';
import { ConnectionState } from './types/connection.js';
import type {
  SerializedHttpRequest,
  SerializedHttpResponse,
} from './types/http.js';
import {
  computeCostUsdc,
  computeUsageCostUsdc,
  estimateTokensFromBytesSampled,
} from './payments/pricing.js';
import { debugLog, debugWarn, isContentFreeLogging } from './utils/debug.js';
import { formatRpcErrorForLog } from './payments/rpc-error-log.js';
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  DEFAULT_FIRST_SIGN_CAP,
  CHANNEL_RESERVE_IN_FLIGHT_CODE,
  DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS,
  computeOneOffChannelPlan,
  PAYMENT_CODE_CHANNEL_EXHAUSTED,
  PAYMENT_CODE_ONE_OFF_CHANNEL_REQUIRED,
  VIDEO_JOB_HOLD_CODES,
  type OneOffChannelPlan,
  type PaymentRequiredPayload,
} from './types/protocol.js';
import { VerificationMux } from './verification/verification-mux.js';
import { createResponseAuthPayload, createStreamingResponseHash, hashRequest } from './verification/response-auth.js';
import {
  ANTSEED_STREAMING_RESPONSE_HEADER,
  VIDEO_DOWNLOAD_HARD_MAX_BYTES,
  VIDEO_DOWNLOAD_STREAM_HEADER,
  VIDEO_DOWNLOAD_STREAM_VERSION,
  isPermanentVideoTooLargeResponse,
} from '@antseed/protocol/http';
import { isServiceHealthFailing, preferHealthyUpstream, serviceHealthOf } from '@antseed/protocol/peer-metadata';
import { hasJsonContentType, tryParseJsonObject } from './utils/json-codec.js';
import type { UnitBillingContext, UnitBillingModelV1, UnitBillingUsage, UnitBillingUsageReportV1 } from './types/billing.js';
import { captureUnitBillingContext, computeFinalUnitBilling, estimateUnitRequestCost, isFreeUnitBillingModel, type BillingRequestFacts } from './billing/unit.js';
import { nativeVideoAcceptance, nativeVideoDelivered, nativeVideoRoute, requestService, type NativeVideoRoute } from '@antseed/api-adapter';
import type { PendingResourceCharge, ResourceOwnershipStore } from './resources/resource-ownership-store.js';
import { VideoJobProviders } from './resources/video-job-providers.js';
import type { ServiceApiProtocol } from './types/service-api.js';
import type { ServiceCapabilities } from './discovery/peer-metadata.js';
import { announcedProviderId, serviceProtocolsOf } from './discovery/provider-id.js';
import { announcedProvider, billableServices, describeProvider, listingVersions } from './discovery/provider-announcement.js';
import { isNativeVideoProtocol, serviceApiProtocolsOf, WELL_KNOWN_SERVICE_API_PROTOCOLS } from '@antseed/protocol/service-api';
import { speechVoiceProblem } from '@antseed/protocol/peer-metadata';
import {
  detectRequestServiceApiProtocol,
  isResponsesCompactPath,
  selectTargetProtocolForRequest,
  serviceApiEndpointProtocol,
} from '@antseed/api-adapter';
import { parseResponseUsage, type ResponseUsage } from './utils/response-usage.js';
import { exposedResponseHeaders } from './utils/response-headers.js';
import { ExposedSseStream, exposedJsonBody, type SellerCost } from './utils/response-body.js';
import { usageForBilling } from '@antseed/buyer-core';
import { OUTPUT_IMAGE_TOKEN_EQUIVALENT } from '@antseed/protocol/signatures';
import { isCanonicalRequestPath } from './proxy/request-path.js';
import { announcedNameProblem, providerNameProblems } from './discovery/metadata-validator.js';
import { SERVICE_REQUIRED, billedRequestBody, requestedMaxOutputTokens, type BilledRequestBody } from './requested-service.js';
import { FreeRouteLimiter } from './free-route-limiter.js';
import { buildSelfHealthErrorResponse, buildUpstreamRateLimitedResponse, buildUpstreamUnavailableResponse, describeUpstreamError, isUpstreamAccountError, isUpstreamFailureStatus, isVideoDownloadBusy, upstreamBotBlock } from './health/self-health-error.js';
import type { ServicePerformanceTracker } from './health/service-performance.js';
import { StreamOutcome } from './health/stream-outcome.js';
import { routingOffers, routingProtocolForPath, routingRequestOf, routingWireProtocol, ROUTING_PROTOCOLS, type RoutingProtocol } from '@antseed/protocol/routing';

type ProviderTokenPricing = import('./interfaces/seller-provider.js').ProviderTokenPricingUsdPerMillion;

/** The routing services of a seller's own providers, by the rules its buyers read its listing by. */
function sellerRoutingOffers(providers: readonly Provider[]) {
  // Two configured names may differ in letter case when buyers see provider IDs.
  return routingOffers(providers.map((source) => ({ source, provider: source.name.toLowerCase(), services: source.services, serviceApiProtocols: source.serviceApiProtocols })))
    .map(({ protocol, provider: { source }, serviceId, addressable }) => ({ protocol, provider: source, service: serviceId, addressable }));
}

type SellerRoutingOffers = ReturnType<typeof sellerRoutingOffers>;

/**
 * Routing protocols whose requests do not name a service (`oneServicePerSeller`) let a seller
 * offer at most one service of that protocol; the request path then addresses it.
 */
export function assertSingleRoutingService(providers: readonly Provider[]): void {
  const offers = sellerRoutingOffers(providers);
  for (const protocol of ROUTING_PROTOCOLS) {
    const found = offers.filter((offer) => offer.protocol === protocol);
    if (routingWireProtocol(protocol).oneServicePerSeller && found.length > 1) {
      throw new Error(`A seller can offer at most one ${protocol} routing service; found ${found.map(entry => `${entry.provider.name}/${entry.service}`).join(', ')}`);
    }
  }
}

/**
 * What a seller's providers offer now, for its listing and its requests alike. A buyer prices a request
 * by a listing it may have read earlier, so a provider the listing leaves out gets no requests either.
 */
export class SellerOffers {
  /** The services offered under each provider name (lowercase) at the start, listed since or served: what a buyer can hold a price for. */
  readonly offered = new Map<string, Set<string>>();
  private readonly _started: Map<RoutingProtocol, ReturnType<SellerOffers['_read']>>;

  constructor(private readonly _providers: readonly Provider[], private readonly _useIds = false) {
    this._started = new Map(ROUTING_PROTOCOLS.map((protocol) => [protocol, this._read(protocol)]));
    // Buyers may still hold the listing of the previous run, and the first of this one can take a while.
    const listing = this.providers()
      .map((provider) => announcedProvider(provider, _useIds ? provider.name.toLowerCase() : provider.name, _useIds))
      .filter((provider) => provider.isAvailable())
      .map((provider) => describeProvider(provider));
    for (const [name, services] of billableServices(listingVersions(listing))) this.recordOffered(name, services);
  }

  /** Why each provider may not be announced now, in their order (see `providerProblems`). */
  problems(): string[][] {
    return providerProblems(this._providers, this._useIds);
  }

  /** Remember services that buyers got a listing of, or that their requests were sent upstream for, under this provider name. */
  recordOffered(name: string, services: Iterable<string>): void {
    const offered = this.offered.get(name.toLowerCase()) ?? new Set();
    for (const service of services) offered.add(service);
    this.offered.set(name.toLowerCase(), offered);
  }

  /** The providers that may be announced now. */
  providers(): Provider[] {
    const problems = this.problems();
    return this._providers.filter((_, i) => problems[i]!.length === 0);
  }

  /** The services in a provider's list that may be announced now: the announcer leaves out the same ones. */
  services(provider: Provider): string[] {
    const offers = sellerRoutingOffers(this._providers);
    const refused = offers
      .filter((offer) => offer.provider === provider && !(offer.addressable && this.offersRouting(provider, offer.service, offer.protocol, offers)))
      .map(({ service }) => service);
    return provider.services.filter((service) => !announcedNameProblem('Service', service) && !refused.includes(service));
  }

  /**
   * The service requests of this protocol get now, where they name none; undefined while they are
   * refused. It is fixed when the seller starts, since nothing in such a request says which service or
   * price its buyer read. While it is replaced, repriced, joined by a second one or its provider cannot
   * be announced, it is neither announced nor served.
   */
  current(protocol: RoutingProtocol, offers?: SellerRoutingOffers): { provider: Provider; service: string } | undefined {
    const started = this._started.get(protocol);
    const now = this._read(protocol, offers);
    return started && now && now.provider === started.provider && now.service === started.service && now.price === started.price ? now : undefined;
  }

  /** Whether requests for this service of a provider are answered now. */
  offersRouting(provider: Provider, service: string, protocol: RoutingProtocol, offers?: SellerRoutingOffers): boolean {
    if (!routingWireProtocol(protocol).oneServicePerSeller) return true;
    const current = this.current(protocol, offers);
    return current?.provider === provider && current.service === service;
  }

  private _read(protocol: RoutingProtocol, offers = sellerRoutingOffers(this._providers)): { provider: Provider; service: string; price: string } | undefined {
    const offer = offers.find((candidate) => candidate.protocol === protocol && candidate.addressable);
    if (!offer || !this.providers().includes(offer.provider)) return undefined;
    const { provider, service } = offer;
    const price = canonicalJson([provider.pricing.services?.[service] ?? provider.pricing.defaults, provider.serviceUnitBillingModels?.[service] ?? null]);
    return { provider, service, price };
  }
}

/** The key under which the same-name check groups one provider's service: the name, case-insensitive, and the service. */
export function sameNameServiceKey(providerName: string, service: string): string {
  return `${providerName.toLowerCase()}\u0000${service}`;
}

/**
 * Upstreams sharing a provider name must announce a service they both list
 * with the same terms: price, API protocols, unit billing models and
 * capabilities. Buyers see one entry per provider name and bill by it, while
 * the seller serves through whichever of those upstreams is healthy. A native
 * video service has one upstream per name: a job stays in the account that
 * accepted it, so its creates and retrieves must reach the same upstream.
 */
export function assertSameNameUpstreamsAgree(providers: readonly Provider[]): void {
  const [conflict] = sameNameConflicts(providers).values();
  if (conflict) throw new Error(conflict);
}

/** The providers that offer a service on other terms than another of their name, each with why. */
function sameNameConflicts(providers: readonly Provider[]): Map<Provider, string> {
  const offers = new Map<string, Array<{ provider: Provider; service: string }>>();
  for (const provider of providers) {
    for (const service of provider.services) {
      const key = sameNameServiceKey(provider.name, service);
      offers.set(key, [...(offers.get(key) ?? []), { provider, service }]);
    }
  }
  const isVideo = ({ provider, service }: { provider: Provider; service: string }): boolean =>
    provider.serviceApiProtocols?.[service]?.some(isNativeVideoProtocol) ?? false;
  const termsOf = ({ provider, service }: { provider: Provider; service: string }): string => canonicalJson({
    pricing: provider.pricing.services?.[service] ?? provider.pricing.defaults,
    protocols: [...(provider.serviceApiProtocols?.[service] ?? [])].sort(),
    unitBilling: provider.serviceUnitBillingModels?.[service] ?? null,
    capabilities: comparableCapabilities(provider.serviceCapabilities?.[service]),
  });
  const conflicts = new Map<Provider, string>();
  for (const [first, ...others] of offers.values()) {
    // Read for every request, so terms are compared only where a service is shared.
    if (others.length === 0) continue;
    const terms = termsOf(first!);
    const other = others.find((offer) => isVideo(offer) || termsOf(offer) !== terms);
    if (!other) continue;
    const { provider: { name }, service } = other;
    const video = isVideo(other);
    const conflict = video
      ? `Providers sharing the name "${name}" both offer the video service "${service}". `
        + 'A video job stays with the upstream that accepted it, so offer it from one of them only.'
      : `Providers sharing the name "${name}" offer "${service}" with different pricing, API protocols, billing or capabilities. `
        + 'Buyers see one entry per provider name, so offer it from one of them only, or on the same terms.';
    for (const { provider } of [first!, ...others]) conflicts.set(provider, conflict);
  }
  return conflicts;
}

/**
 * Why each provider may not be announced now, in their order: the name and same-name rules a seller
 * starts by, which a provider can break while it runs. The listing leaves such a provider out, and
 * it gets no requests. `useIds`: buyers see provider IDs (`announceProviderIds`), one
 * for every spelling of a name.
 */
function providerProblems(providers: readonly Provider[], useIds: boolean): string[][] {
  const conflicts = sameNameConflicts(providers);
  const names = providers.map(({ name }) => name);
  const nameProblems = useIds ? names.map((name) => providerNameProblems([name])[0]!) : providerNameProblems(names);
  return providers.map((provider, i) => [...nameProblems[i]!, ...(conflicts.has(provider) ? [conflicts.get(provider)!] : [])]);
}

/**
 * How the same-name check compares one service's capabilities: JSON with object
 * keys sorted, and `reasoningEfforts` as a set (signed metadata sorts it too).
 * Absent and empty lists stay different, and every other array keeps its order.
 */
export function sameNameCapabilitiesKey(capabilities: ServiceCapabilities | undefined): string {
  return canonicalJson(comparableCapabilities(capabilities));
}

function comparableCapabilities(capabilities: ServiceCapabilities | undefined): ServiceCapabilities | null {
  const efforts = capabilities?.reasoningEfforts;
  return efforts ? { ...capabilities, reasoningEfforts: [...efforts].sort() } : capabilities ?? null;
}

/** JSON with object keys sorted, so equal values compare equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const FREE_TOKEN_PRICING: ProviderTokenPricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

function isZeroTokenPricing(pricing: ProviderTokenPricing): boolean {
  return pricing.inputUsdPerMillion === 0
    && pricing.outputUsdPerMillion === 0
    && (pricing.cachedInputUsdPerMillion == null || pricing.cachedInputUsdPerMillion === 0);
}

/**
 * Set a header the seller controls. Header names are case-insensitive, so any
 * buyer-sent copy (in any letter case) is removed first and only ours remains.
 */
/** A held answer goes out in chunks of this size once it is larger than one. */
const HELD_ANSWER_CHUNK_BYTES = 64 * 1024;

/** The refusals `_executeRequest` returns in place of a held answer that grew past its bound. */
const HELD_ANSWER_TOO_LARGE = new WeakSet<SerializedHttpResponse>();

/**
 * Sends a whole answer as a stream: a start with no body, its body in chunks the connection takes
 * as it drains, and an end. False when the connection had closed.
 */
async function sendInChunks(mux: ProxyMux, response: SerializedHttpResponse): Promise<boolean> {
  const { requestId, body } = response;
  if (!mux.sendProxyResponse({ ...response, headers: { ...response.headers, [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' }, body: new Uint8Array(0) })) return false;
  for (let offset = 0; offset < body.length; offset += HELD_ANSWER_CHUNK_BYTES) {
    if (!mux.sendProxyChunk({ requestId, data: body.subarray(offset, offset + HELD_ANSWER_CHUNK_BYTES), done: false })) return false;
    await mux.whenWritable();
  }
  return mux.sendProxyChunk({ requestId, data: new Uint8Array(0), done: true });
}

/** The operator notices about an upstream that sends no usage figure (see `_reportUsageWarning`). */
type UsageWarningEvent = 'provider:usage-missing' | 'provider:compaction-withheld';

/** What a buyer is told when the provider throws; the exception itself stays in the seller's log. */
const PROVIDER_FAILURE_MESSAGE = 'The seller could not complete the request upstream';

function jsonErrorResponse(
  requestId: string,
  statusCode: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): SerializedHttpResponse {
  return {
    requestId,
    statusCode,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: new TextEncoder().encode(JSON.stringify({ error: { code, message } })),
  };
}

/**
 * The service a request is priced and billed as, or why it names none: as read from the body, with
 * the body the seller wrote for its provider, or named by the path, with the buyer's body passed on.
 */
type RequestedService = BilledRequestBody | { service: string; contentType?: undefined; body?: undefined };


function setTrustedHeader(headers: Record<string, string>, name: string, value: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key];
  }
  headers[name] = value;
}

/**
 * Only this seller decides whether a free allowance covered a request: drop
 * any copy of the marker the provider sent, then set it when it applies.
 */
function markFreeAllowance(headers: Record<string, string>, covered: boolean): void {
  takeHeader(headers, FREE_TIER_SERVED_HEADER);
  if (covered) setTrustedHeader(headers, FREE_TIER_SERVED_HEADER, FREE_TIER_SERVED_COVERED);
}

/** Remove a header in any letter case and return its value. */
function takeHeader(headers: Record<string, string>, name: string): string | undefined {
  let value: string | undefined;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      value = headers[key];
      delete headers[key];
    }
  }
  return value;
}

export interface SellerRequestHandlerDeps {
  identity: Identity;
  providers: Provider[];
  /** What `providers` offer now, shared with the listing. Default: read from `providers`, starting when the handler is created. */
  offers?: SellerOffers;
  provers?: Prover[];
  sellerPaymentManager: SellerPaymentManager | null;
  sellerFreeUsageManager?: SellerFreeUsageManager | null;
  sellerFreeTierLimiter?: SellerFreeTierLimiter | null;
  /** Per-buyer token limits; requests over them are answered 429 before any payment step. */
  sellerBuyerLimiter?: SellerBuyerLimiter | null;
  sessionTracker: SellerSessionTracker | null;
  channelsClient: ChannelsClient | null;
  announcer: PeerAnnouncer | null;
  /** Providers are announced by ID, not plugin name (NodeConfig.announceProviderIds). */
  announceProviderIds?: boolean;
  maxUploadBodyBytes?: number;
  /** Most request body bytes held at once across all buyers. Default: 256 MiB; never below one largest request. */
  maxInFlightRequestBytes?: number;
  reserveEstimateOverdraftUsdc?: bigint;
  /** Persistent buyer ownership and pending charges for stateful video jobs. Video follow-ups fail closed without it. */
  resourceOwnershipStore?: ResourceOwnershipStore | null;
  /** Buyers the seller refuses to serve (403 `buyer_blocked`); the free `/v1/models` listing stays open. */
  isBuyerBlocked?: (buyerPeerId: string) => boolean;
  /** Records how each service served buyers, for the seller to announce. */
  servicePerformance?: ServicePerformanceTracker | null;
  emit: (event: string, ...args: unknown[]) => boolean;
}

/**
 * The token counts a buyer signs for an answer, which the payment manager
 * checks its SpendingAuths against; undefined when they cannot be known. As the buyer counts them, each output
 * image adds OUTPUT_IMAGE_TOKEN_EQUIVALENT output tokens, and an image answer
 * with no input count counts its prompt's estimated tokens.
 */
function signableUsage(
  usage: { inputTokens: number; outputTokens: number },
  report: UnitBillingUsageReportV1 | null,
  facts: BillingRequestFacts | undefined,
): { inputTokens: number; outputTokens: number } | undefined {
  const images = Math.max(0, Math.floor(Number(report?.units.output_images ?? 0)));
  // A unit-billed answer with no tokens of its own (speech, a completed
  // request): a buyer without its billing context counts it by byte estimate,
  // so it leaves the channel's counts unmetered rather than metered at zero.
  if (report && images === 0 && usage.inputTokens === 0 && usage.outputTokens === 0) return undefined;
  if (images === 0) return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
  const promptTokens = facts?.kind === 'image' ? facts.image.promptTokens ?? 0 : 0;
  return {
    inputTokens: usage.inputTokens > 0 ? usage.inputTokens : promptTokens,
    outputTokens: usage.outputTokens + images * Number(OUTPUT_IMAGE_TOKEN_EQUIVALENT),
  };
}

interface SellerBillingContext {
  context: UnitBillingContext;
  requestUsage: UnitBillingUsage;
  requestFacts: BillingRequestFacts;
}

/**
 * Most request body bytes a seller holds at once, uploads still arriving included.
 * A request is held in memory until its response is sent, so this bounds what a
 * burst of large requests can make the seller allocate.
 */
export const DEFAULT_MAX_IN_FLIGHT_REQUEST_BYTES = 256 * 1024 * 1024;
/** Debounce interval for metadata refresh after load changes. */
const METADATA_REFRESH_DEBOUNCE_MS = 200;
/** Time to wait for a catch-up SpendingAuth before returning 402. */
const DEFAULT_CATCH_UP_WAIT_MS = 5_000;
/** How long a request waits for a closing channel's close() to land before it is answered. */
const CLOSING_CHANNEL_WAIT_MS = 15_000;
/** How long a request at the reserve ceiling waits for a running top-up before a retryable answer. */
const TOP_UP_WAIT_MS = 15_000;
/** After a top-up lands, how long a request waits for the auths parked behind it to apply. */
const PARKED_AUTH_GRACE_MS = 1_000;
/** A request's buyer-limit reservation, its estimated size, and the tokens it is finished with. */
interface BuyerUsageHold {
  reservation: BuyerUsageReservation | null;
  estimate: number;
  tokens: number;
  /** Releases the request's estimated cost held against its channel's reserve; safe to call more than once. */
  releaseChannelEstimate: (() => void) | null;
}

/** Output reserved against buyer limits for a running request that sets no output maximum. */
const DEFAULT_OUTPUT_RESERVATION_TOKENS = 8_192;
/** Per-buyer limit a minute for the free attestation route (its remote address gets ten buyers' worth). */
const ATTEST_RATE_MAX_PER_WINDOW = 10;
/**
 * Per-buyer limit a minute for free provider control routes (its remote address gets ten buyers' worth).
 * One use of a route can take several calls: a colony pool assignment is one call and then one challenge
 * for each worker assigned (up to three), so this is thirty of those.
 */
const CONTROL_RATE_MAX_PER_WINDOW = 120;
/**
 * Handles all seller-side request processing: provider matching, execution,
 * cost tracking, payment auth checks, and load management.
 *
 * Extracted from AntseedNode to isolate seller request handling from core
 * node orchestration.
 */
export class SellerRequestHandler {
  private readonly _deps: SellerRequestHandlerDeps;
  private readonly _providerLoadCounts = new Map<string, number>();
  /** Provider name → its ID (see announcedProviderId). */
  private readonly _providerIds = new Map<string, string>();
  /** The service each request in flight is priced and billed as: read once, since a body can be large. */
  private readonly _requestedServices = new WeakMap<SerializedHttpRequest, RequestedService>();
  /** Per channel: the highest spend a catch-up NeedAuth was already sent for, so parked requests ask once. */
  private readonly _catchUpPrompted = new Map<string, bigint>();
  /**
   * Per channel: the estimated cost of the paid requests admitted on it, before the buyer's first
   * SpendingAuth, whose spend is not recorded yet. Admission checks it with the recorded spend against
   * the reserve, so a buyer that signs nothing cannot start far more work at once than the reserve covers.
   */
  private readonly _inFlightEstimates = new Map<string, bigint>();
  /** Per channel: requests waiting for one of its in-flight estimates to be released. */
  private readonly _inFlightReleaseWaiters = new Map<string, Set<() => void>>();
  private readonly _attestLimiter = new FreeRouteLimiter({ maxPerPeer: ATTEST_RATE_MAX_PER_WINDOW });
  private readonly _controlLimiter = new FreeRouteLimiter({ maxPerPeer: CONTROL_RATE_MAX_PER_WINDOW });
  /** The provider and service pairs already reported as sending no usage figure; each is reported once. */
  private readonly _reportedUsageWarnings: Record<UsageWarningEvent, Set<string>> = {
    'provider:usage-missing': new Set(),
    'provider:compaction-withheld': new Set(),
  };
  private _metadataRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly _videoJobProviders = new VideoJobProviders();
  /** Request bodies in memory on every connection: uploads still arriving and requests being served. */
  private readonly _inFlightRequestBytes: ByteBudget;

  private readonly _offers: SellerOffers;

  constructor(deps: SellerRequestHandlerDeps) {
    this._deps = deps;
    this._offers = deps.offers ?? new SellerOffers(deps.providers, deps.announceProviderIds === true);
    this._inFlightRequestBytes = new ByteBudget(Math.max(
      deps.maxInFlightRequestBytes ?? DEFAULT_MAX_IN_FLIGHT_REQUEST_BYTES,
      deps.maxUploadBodyBytes ?? DEFAULT_MAX_UPLOAD_BODY_BYTES,
    ));
  }

  /** Free provider control routes: no payment or metering, rate limited per buyer and remote address. */
  private async _handleProviderControl(request: SerializedHttpRequest, buyerPeerId: string, remoteAddress: string | null, signal?: AbortSignal): Promise<SerializedHttpResponse> {
    const problem = (statusCode: number, message: string, code: string): SerializedHttpResponse => ({
      requestId: request.requestId,
      statusCode,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ error: { message, type: 'invalid_request_error', code } })),
    });
    const service = this._extractRequestedService(request);
    // The provider the buyer routes the service to, when it names one (as for any request).
    const requestedProvider = this._extractRequestedProvider(request);
    const provider = service
      ? this._offers.providers().find((p) => p.handleControlRequest && this._offers.services(p).includes(service)
        && (!requestedProvider || this._matchesRequestedProvider(p, requestedProvider)))
      : undefined;
    if (!provider?.handleControlRequest) return problem(404, `No provider offers control routes for ${service ?? 'this request'}.`, 'control_route_not_found');
    if (!this._controlLimiter.allow(buyerPeerId, remoteAddress)) {
      return problem(429, 'Control route rate limit exceeded.', 'rate_limited');
    }
    try {
      return { ...(await provider.handleControlRequest(request, signal)), requestId: request.requestId };
    } catch (err) {
      debugWarn(`[SellerHandler] ${provider.name} control route failed: ${err instanceof Error ? err.message : err}`);
      return problem(500, 'Control route failed.', 'control_route_failed');
    }
  }

  /**
   * Wire up the ProxyMux and PaymentMux for a new incoming connection.
   * Registers the onProxyRequest handler that routes requests to providers.
   */
  handleConnection(
    conn: PeerConnection,
    buyerPeerId: string,
    paymentMux: PaymentMux,
    verificationMux: VerificationMux,
  ): { mux: ProxyMux } {
    const mux = new ProxyMux(conn, {
      maxUploadBodyBytes: this._deps.maxUploadBodyBytes,
      sharedUploadBudget: this._inFlightRequestBytes,
    });
    // Aborts when the buyer cancels the request or its connection ends: a colony pool then drops it, waiting or running.
    let watchingConnection = false;
    const isEnded = (state: ConnectionState): boolean => state === ConnectionState.Closed || state === ConnectionState.Failed;
    const requestSignal = (requestId: string): AbortSignal | undefined => {
      if (!watchingConnection) {
        watchingConnection = true;
        conn.on('stateChange', (state: ConnectionState) => { if (isEnded(state)) mux.abortRequests(); });
      }
      if (isEnded(conn.state)) mux.abortRequests();
      return mux.requestSignal(requestId);
    };

    /** A request's buyer-limit reservation, finished with the tokens it used however the request ends. */
    const handleProxyRequest = async (request: SerializedHttpRequest, usageHold: BuyerUsageHold): Promise<void> => {
      debugLog(`[SellerHandler] Received request: ${request.method} ${request.path} (reqId=${request.requestId.slice(0, 8)})`);
      // Response auth signs the request as the buyer sent it, so keep its headers before removing seller-only ones.
      const wireHeaders = { ...request.headers };
      let wireBody = request.body;
      // Delegations are for this seller only: no route may pass them on to a provider or prover.
      const delegationsHeader = takeHeader(request.headers, FREE_TIER_DELEGATIONS_HEADER);

      // Handle /v1/models locally — free metadata endpoint, no payment required.
      // Compare against the path without its query string so callers like
      // Codex CLI (which appends `?client_version=…`) hit the local fast path.
      const pathOnly = request.path.split('?')[0] ?? request.path;
      if (request.method === 'GET' && (pathOnly === '/v1/models' || pathOnly.startsWith('/v1/models/'))) {
        const modelsResponse = this._handleModelsRequest(request);
        mux.sendProxyResponse(modelsResponse);
        return;
      }

      if (this._deps.isBuyerBlocked?.(buyerPeerId)) {
        debugLog(`[SellerHandler] Refusing blocked buyer ${buyerPeerId.slice(0, 12)}... (reqId=${request.requestId.slice(0, 8)})`);
        this._deps.emit('request:blocked', { buyerPeerId, requestId: request.requestId, path: pathOnly });
        this._sendJsonError(mux, request.requestId, 403, 'buyer_blocked', 'This seller does not serve your requests.');
        return;
      }

      const routingRequest = routingRequestOf(request.method, request.path);
      if (routingRequest?.action === 'catalog') {
        mux.sendProxyResponse(await this._handleRoutingCatalog(request, buyerPeerId, routingRequest.protocol));
        return;
      }

      if (pathOnly.startsWith(ANTSEED_PROVIDER_CONTROL_PATH + '/')) {
        mux.sendProxyResponse(await this._handleProviderControl(request, buyerPeerId, conn.remoteAddress, requestSignal(request.requestId)));
        return;
      }

      if (pathOnly.startsWith(ANTSEED_ATTEST_PATH + '/')) {
        let verifierId: string;
        try {
          verifierId = decodeURIComponent(pathOnly.slice((ANTSEED_ATTEST_PATH + '/').length));
        } catch {
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 400,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: { message: 'Malformed attestation path.', type: 'invalid_request_error' },
            })),
          });
          return;
        }
        const prover = (this._deps.provers ?? []).find((p) => p.name === verifierId);
        if (!prover) {
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 404,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: { message: `No prover for verifier "${verifierId}".`, type: 'verifier_error', code: 'prover_not_found' },
            })),
          });
          return;
        }
        // Rate-limit only the expensive path (quote generation); cheap 400/404
        // rejections above don't consume a buyer's attestation quota.
        if (!this._attestLimiter.allow(buyerPeerId, conn.remoteAddress)) {
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 429,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: { message: 'Attestation rate limit exceeded.', type: 'rate_limit_error' },
            })),
          });
          return;
        }
        try {
          // The binding names the connection this request arrived on; a buyer cannot supply it.
          const headers = { ...request.headers };
          takeHeader(headers, ANTSEED_CHANNEL_BINDING_HEADER);
          if (conn.channelBinding) headers[ANTSEED_CHANNEL_BINDING_HEADER] = conn.channelBinding;
          const resp = await prover.prove({
            method: request.method,
            path: request.path,
            headers,
            body: request.body,
          });
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: resp.statusCode,
            headers: resp.headers,
            body: resp.body,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: { message: `Prover failed: ${message}`, type: 'verifier_error' },
            })),
          });
        }
        return;
      }

      // Everything below bills and routes by this path as written.
      if (!isCanonicalRequestPath(request.path)) {
        this._sendJsonError(mux, request.requestId, 400, 'invalid_request_path', 'The request path must be in normal form: no dot segments, empty segments or percent escapes.');
        return;
      }

      // Match the requested model to one of our published services BEFORE any
      // payment handshake or upstream forwarding. Rejecting unknown/missing
      // models locally avoids reserving payment for something we won't serve
      // and surfaces a clear error instead of an opaque upstream 4xx.
      const provider = this.matchProvider(request);
      if (!provider) {
        const requested = this._requestedService(request);
        const allServices = this._deps.providers.flatMap((p) => p.services);
        // A request that names no one service is told why, so a buyer can see what this seller does not accept.
        const refusal: { code: string; message: string } = requested.service === null
          ? requested.refusal
          : { code: 'model_not_found', message: `Service "${requested.service}" is not served by this peer.` };
        debugWarn(`[SellerHandler] Rejecting: ${refusal.message} available=[${allServices.join(', ')}]`);
        mux.sendProxyResponse({
          requestId: request.requestId,
          statusCode: 400,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            error: {
              message: refusal.message,
              type: 'invalid_request_error',
              code: refusal.code,
            },
          })),
        });
        return;
      }

      // The service this request is priced and billed as, which the provider serves. The provider is
      // handed the body the seller wrote from what it read, so no reader after it finds other fields.
      // A matched provider means a service was named, so this always applies.
      const billed = this._requestedService(request);
      if (billed.service !== null) {
        setTrustedHeader(request.headers, 'x-antseed-service', billed.service);
        if (billed.body) {
          request.body = billed.body;
          setTrustedHeader(request.headers, 'content-type', billed.contentType);
        }
      }

      // A request the provider refuses anyway is answered before any payment step.
      let refusal: ProviderRequestRefusal | null;
      try {
        refusal = provider.checkRequest?.(request) ?? null;
      } catch (err) {
        debugWarn(`[SellerHandler] Provider request check failed: ${err instanceof Error ? err.message : err}`);
        this._sendJsonError(mux, request.requestId, 500, 'request_check_failed', 'Seller could not check the request');
        return;
      }
      if (refusal) {
        this._sendJsonError(mux, request.requestId, refusal.statusCode, refusal.code, refusal.message);
        return;
      }


      const requestPricing = this.resolveProviderPricing(provider, request);
      let requestBilling: SellerBillingContext | null;
      let unitBillingModel: UnitBillingModelV1 | undefined;
      try {
        requestBilling = this._captureSellerBillingContext(provider, request);
        unitBillingModel = requestBilling ? this.resolveProviderUnitBillingModel(provider, requestBilling.context) : undefined;
        const facts = requestBilling?.requestFacts;
        // Refused before payment when the request names options the model can't price (a video's
        // duration, an edit's number of input images).
        const priceUpFront = facts?.kind === 'video' ? facts.video.action === 'create' : facts?.kind === 'image' && facts.image.inputImages !== undefined;
        if (requestBilling && priceUpFront && unitBillingModel) this._estimateUnitRequestCostUsdc(requestBilling, unitBillingModel);
      } catch (error) {
        this._sendJsonError(mux, request.requestId, 400, 'invalid_billing_request', error instanceof Error ? error.message : String(error));
        return;
      }
      // The provider forwards to its upstream with the seller's credentials: only the endpoints of
      // the protocols the service is billed as reach it, never the rest of the upstream account's API.
      // A video retrieve reaches it only for a job the seller accepted for this buyer (_handleVideoPrecheck), also
      // when the service was withdrawn since.
      const videoRoute = nativeVideoRoute(request);
      if (requestBilling && videoRoute?.action !== 'retrieve' && !this._isServiceEndpoint(provider, requestBilling.context.service, request)) {
        debugWarn(`[SellerHandler] Rejecting ${request.method} on a path that is not an endpoint of "${requestBilling.context.service}"`);
        this._sendJsonError(mux, request.requestId, 404, 'endpoint_not_served', `Service "${requestBilling.context.service}" is not served on this endpoint.`);
        return;
      }
      const speechFacts = requestBilling?.requestFacts.kind === 'speech' ? requestBilling.requestFacts.speech : null;
      if (requestBilling && speechFacts) {
        // A buyer that asked for a voice gets that voice or an error, never another voice.
        const refused = speechVoiceProblem(provider.serviceCapabilities?.[requestBilling.context.service]?.speech, speechFacts.voice);
        if (refused) {
          this._sendJsonError(mux, request.requestId, 400, 'unsupported_voice', refused);
          return;
        }
      }
      if (videoRoute && this._handleVideoPrecheck(mux, request, videoRoute, buyerPeerId, unitBillingModel)) return;
      const isVideoRetrieve = videoRoute?.action === 'retrieve';
      const isFreeService = isVideoRetrieve || isZeroTokenPricing(requestPricing)
        && (!unitBillingModel || isFreeUnitBillingModel(unitBillingModel));
      // A video retrieve is paid by its job's create, never by the free tier:
      // status polls and downloads must not use up or report free usage.
      const isFreeTierRequest = isFreeService && !isVideoRetrieve;
      let requestCostEstimate: ReturnType<SellerRequestHandler['_estimateRequestCostUsdc']> = null;
      try {
        requestCostEstimate = requestBilling && !isVideoRetrieve
          ? this._estimateRequestCostUsdc(request, requestBilling, requestPricing, unitBillingModel)
          : null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        debugWarn(`[SellerHandler] Rejecting unbillable request: ${message}`);
        this._sendJsonError(mux, request.requestId, 503, 'billing_tier_unmatched', `Seller billing configuration cannot price this request: ${message}`);
        return;
      }
      const estimatedRequestCost = requestCostEstimate?.cost ?? 0n;
      // The prompt size counted from the body, estimated at most once for the buyer limits and the channel hold.
      let promptTokens: number | undefined;
      const estimatedPromptTokens = (): number => (promptTokens ??= this._estimatedPromptTokens(request));
      // Held against an unpaid channel's reserve while the request runs, computed only when a
      // channel admission check needs it. One that names no output limit, or whose body names
      // none the seller can read (a multipart form), is held at the default output reservation,
      // as the buyer limits hold it, with its input counted by size.
      let inFlightHoldCost: bigint | undefined;
      const getInFlightHoldCost = (): bigint => {
        if (inFlightHoldCost !== undefined) return inFlightHoldCost;
        // The estimate already counts the output it names.
        if (isZeroTokenPricing(requestPricing) || requestCostEstimate?.maxOutputTokens) {
          inFlightHoldCost = estimatedRequestCost;
          return inFlightHoldCost;
        }
        const unpricedInputTokens = requestCostEstimate?.inputTokens ? 0 : estimatedPromptTokens();
        inFlightHoldCost = estimatedRequestCost + computeCostUsdc(unpricedInputTokens, DEFAULT_OUTPUT_RESERVATION_TOKENS, requestPricing);
        return inFlightHoldCost;
      };
      const requestedService = this._extractRequestedService(request);
      // Buyer limits: a request is admitted, with its estimated size held against them until it ends, before any payment step.
      // They count tokens, so requests billed by other units (video, speech, images) are outside them.
      if (this._deps.sellerBuyerLimiter && !videoRoute && !unitBillingModel) {
        const estimatedUsage = this._estimateUsageTokens(request, requestCostEstimate, estimatedPromptTokens);
        const admission = this._deps.sellerBuyerLimiter.admit(buyerPeerId, provider.name, estimatedUsage, requestedService ?? undefined);
        if (!admission.admitted) {
          this._sendBuyerUsageLimited(mux, request.requestId, buyerPeerId, provider.name, admission.retryAfterSeconds);
          return;
        }
        usageHold.reservation = admission.reservation;
        usageHold.estimate = estimatedUsage;
      }

      const freeTierService = requestedService ?? 'unknown';
      const freeTierLimiter = this._deps.sellerFreeTierLimiter;
      // A priced service with its own program serves the requests that program
      // covers for free; the rest are paid as usual, never refused. Videos are
      // paid through one-off channels and are not covered.
      let coveredByAllowance = false;
      // A colony pool's workers are paid only by the buyer's signed payments,
      // which never pay for an answer an allowance covered: their answers are
      // never covered, so each is paid as usual.
      const colonyPoolRoute = provider.peerCapabilities?.includes(WORKER_E2E_CAPABILITY) === true;
      if (!isFreeService && !videoRoute && !colonyPoolRoute && freeTierLimiter?.appliesTo(freeTierService, { paid: true })) {
        try {
          const outcome = await this._screenAndConsumeFreeTier(freeTierLimiter, {
            buyerPeerId, service: freeTierService, delegationsHeader, body: request.body, remoteAddress: conn.remoteAddress, paid: true,
          });
          if (outcome.kind === 'refused') {
            // A request screening refuses is paid as usual and leaves the allowance untouched.
            debugLog(`[SellerHandler] Free allowance does not cover ${freeTierService} for ${buyerPeerId.slice(0, 12)}...: screened out`);
          } else {
            const { decision } = outcome;
            coveredByAllowance = decision.allowed;
            debugLog(
              `[SellerHandler] Free allowance ${coveredByAllowance ? 'covers' : `does not cover (limitedBy=${decision.limitedBy})`} ` +
              `${freeTierService} for ${decision.buyerAddress}`,
            );
          }
        } catch (err) {
          // Failing to account leaves the request paid: it can only cost the buyer the listed price.
          debugWarn(`[SellerHandler] Free-allowance accounting failed for ${buyerPeerId.slice(0, 12)}..., charging as usual: ${err instanceof Error ? err.message : err}`);
        }
      }
      const isServedFree = isFreeService || coveredByAllowance;
      if (isFreeTierRequest && freeTierLimiter?.appliesTo(freeTierService)) {
        let outcome: FreeTierOutcome;
        try {
          outcome = await this._screenAndConsumeFreeTier(freeTierLimiter, {
            buyerPeerId, service: freeTierService, delegationsHeader, body: request.body, remoteAddress: conn.remoteAddress, paid: false,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          debugWarn(`[SellerHandler] Free-tier accounting failed for ${buyerPeerId.slice(0, 12)}...: ${message}`);
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 503,
            headers: { 'content-type': 'application/json', 'retry-after': '5' },
            body: new TextEncoder().encode(JSON.stringify({
              error: {
                message: 'Seller free-tier accounting is temporarily unavailable.',
                type: 'service_unavailable_error',
                code: 'free_tier_unavailable',
              },
            })),
          });
          return;
        }
        if (outcome.kind === 'refused') {
          const { refusal } = outcome;
          const message = refusal.reason === 'new_buyer_context'
            ? `This seller serves a new buyer's first ${refusal.requests} free requests up to ${refusal.maxInputTokens} input tokens; `
              + `this one has about ${refusal.inputTokens}. Start with a shorter conversation, or use a paid model.`
            : 'This conversation was started from another buyer identity, so this seller does not serve it free here. '
              + 'Continue it from that identity, or use a paid model.';
          this._sendJsonError(
            mux,
            request.requestId,
            403,
            refusal.reason === 'new_buyer_context' ? 'free_tier_new_buyer_context' : 'free_tier_moved_conversation',
            message,
          );
          return;
        }
        const { decision } = outcome;
        if (!decision.allowed) {
          const limitedBy = decision.limitedBy ?? 'address';
          const program = decision.program;
          const { windowMs } = program.base;
          // Waiting never lifts a stakers-only refusal; only staking does.
          const retryAfterSeconds = limitedBy === 'stake_required'
            ? Math.ceil(windowMs / 1000)
            : Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
          const limit = decision.limit;
          debugLog(
            `[SellerHandler] Free tier refused ${freeTierService} for ${decision.buyerAddress} ip=${decision.remoteIp ?? 'unknown'} ` +
            `stakers=${decision.standing?.stakers.join('+') ?? 'none'} (limitedBy=${limitedBy}, limit=${limit}, windowMs=${windowMs})`,
          );
          const stakeHint = limitedBy !== 'stake_required' && program.stakeTiers.length > 0
            ? ' Stake ANTS on this seller to raise the limit.'
            : '';
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': String(retryAfterSeconds),
            },
            body: new TextEncoder().encode(JSON.stringify({
              error: {
                message: FREE_TIER_EXHAUSTED_MESSAGES[limitedBy] + stakeHint,
                type: 'rate_limit_error',
                code: 'free_tier_exhausted',
              },
              limitedBy,
              limit,
              windowMs,
              retryAfterSeconds,
              // The allowance tier multipliers apply to, so a buyer can name a tier in requests.
              baseLimit: program.base.maxRequestsPerAddress ?? program.base.maxRequestsPerIp,
              ...(program.base.stakersOnly ? { stakersOnly: true } : {}),
              ...(program.stakeTiers.length > 0
                ? {
                  stakeTiers: program.stakeTiers,
                  stakePower: decision.standing ? powerToAntsEpochs(decision.standing.power) : 0,
                }
                : {}),
            })),
          });
          return;
        }
      }

      const spm = this._deps.sellerPaymentManager;
      // A paid video create is paid from its own one-off channel, bound to this
      // requestId, never from the buyer's session channel. Without one, offer
      // the channel terms in a 402; the buyer opens it and resends the request.
      let oneOffChannelId: string | null = null;
      if (videoRoute?.action === 'create' && !isFreeService && spm && this._deps.channelsClient) {
        const oneOff = spm.getOneOffChannelForRequest(buyerPeerId, request.requestId);
        if (!oneOff) {
          // Before the chain reads, and again with the plan: parallel creates can all pass the first check.
          if (this._sendVideoJobHold(mux, request.requestId, buyerPeerId, spm.videoJobHold(buyerPeerId, request.requestId))) return;
          if (this._sendOneOffBackoff(mux, request.requestId, buyerPeerId, spm.oneOffRetryAfterSeconds(buyerPeerId, request.requestId))) return;
          const plan = await this._buildOneOffPlan(estimatedRequestCost);
          if (this._sendVideoJobHold(mux, request.requestId, buyerPeerId, spm.videoJobHold(buyerPeerId, request.requestId))) return;
          if (this._sendOneOffBackoff(mux, request.requestId, buyerPeerId, spm.registerOneOffPlan(buyerPeerId, request.requestId, plan))) return;
          debugLog(`[SellerHandler] Video create ${request.requestId} needs a one-off channel (price=${estimatedRequestCost})`);
          const requirements = spm.getPaymentRequirements(request.requestId, buyerPeerId, requestPricing);
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 402,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: 'payment_required',
              code: PAYMENT_CODE_ONE_OFF_CHANNEL_REQUIRED,
              minBudgetPerRequest: requirements.minBudgetPerRequest,
              suggestedAmount: requirements.suggestedAmount,
              oneOffPlan: plan,
            })),
          });
          return;
        }
        // The opening reserve plus the top-up held for this channel, which is sent once the create is accepted.
        if (!spm.oneOffChannelCovers(oneOff.sessionId, estimatedRequestCost)) {
          this._sendJsonError(mux, request.requestId, 409, 'one_off_channel_mismatch', 'The payment channel opened for this video does not cover its price');
          return;
        }
        if (!spm.claimOneOffChannel(oneOff.sessionId)) {
          this._sendJsonError(mux, request.requestId, 409, 'one_off_channel_used', 'The payment channel opened for this video was already used');
          return;
        }
        // The rest of the price is locked only once the create is accepted: the buyer's deposits must still cover it.
        if (!(await spm.fundOneOffCreate(oneOff.sessionId))) {
          this._closeOneOffBestEffort(oneOff.sessionId, 'deposits do not cover the price');
          this._sendJsonError(mux, request.requestId, 409, 'one_off_channel_unfunded', 'Your deposits no longer cover the price of this video');
          return;
        }
        oneOffChannelId = oneOff.sessionId;
      }

      // Reject with 402 if no active payment session and channels client is configured.
      const spmAuthorized = spm?.hasSession(buyerPeerId) ?? false;
      if (this._deps.channelsClient && !spmAuthorized && !oneOffChannelId) {
        // Free services skip the payment channel handshake entirely — no 402,
        // no ReserveAuth, no on-chain reserve.
        if (isServedFree) {
          debugLog(`[SellerHandler] Free service for ${buyerPeerId.slice(0, 12)}... — skipping 402 / payment channel`);
        } else {
          const baseRequirements = spm?.getPaymentRequirements(
            request.requestId, buyerPeerId, requestPricing,
          );
          if (baseRequirements) {
            const requirements: PaymentRequiredPayload = baseRequirements;
            debugLog(`[SellerHandler] No payment session for ${buyerPeerId.slice(0, 12)}... — sending 402 + PaymentRequired`);
            const paymentBody = JSON.stringify({
              error: 'payment_required',
              minBudgetPerRequest: requirements.minBudgetPerRequest,
              suggestedAmount: requirements.suggestedAmount,
              ...(requirements.inputUsdPerMillion != null ? { inputUsdPerMillion: requirements.inputUsdPerMillion } : {}),
              ...(requirements.outputUsdPerMillion != null ? { outputUsdPerMillion: requirements.outputUsdPerMillion } : {}),
              ...(requirements.cachedInputUsdPerMillion != null ? { cachedInputUsdPerMillion: requirements.cachedInputUsdPerMillion } : {}),
            });
            mux.sendProxyResponse({
              requestId: request.requestId,
              statusCode: 402,
              headers: { "content-type": "application/json" },
              body: new TextEncoder().encode(paymentBody),
            });
            this._sendPaymentRequiredBestEffort(paymentMux, requirements, buyerPeerId, 'missing-session');
          } else {
            debugWarn(`[SellerHandler] No payment session — returning 402`);
            mux.sendProxyResponse({
              requestId: request.requestId,
              statusCode: 402,
              headers: { "content-type": "application/json" },
              body: new TextEncoder().encode(JSON.stringify({
                error: 'payment_required',
                message: 'Seller not ready, try again later',
              })),
            });
          }
          return;
        }
      }

      // Check budget before routing — reject if buyer hasn't authorized enough.
      // Free requests must not be blocked by an existing exhausted/blocked paid
      // payment channel for the same buyer.
      if (spm && !isServedFree && !oneOffChannelId) {
        const initialSession = spm.getChannelByPeer(buyerPeerId);
        if (initialSession) {
          // Drain any in-flight SpendingAuth processing (e.g. an on-chain top-up
          // that has queued later auths behind its per-buyer mutex) so we don't
          // 402 against a stale accepted cumulative.
          await spm.waitForPendingAuths(buyerPeerId);
          // A request the buyer cancelled during an admission wait gets no
          // answer and closes nothing: this is checked after each wait, before
          // any payment answer or close. The room wait and the catch-up wait
          // also end early on the cancel; the pending-auth, top-up and
          // reserve-refresh waits run to their end first.
          const cancelSignal = mux.requestSignal(request.requestId);
          const cancelledDuring = (during: string): boolean => {
            if (!cancelSignal?.aborted) return false;
            debugLog(`[SellerHandler] Request ${request.requestId.slice(0, 8)} cancelled during ${during} — not served`);
            return true;
          };
          if (cancelledDuring('waitForPendingAuths')) return;
          // Re-read after the await — the session may have been evicted (timeout
          // checker, disconnect) while the on-chain top-up was confirming.
          const sendSessionExpired = (during: string): void => {
            debugWarn(`[SellerHandler] Session evicted during ${during} for ${buyerPeerId.slice(0, 12)}... — returning 402`);
            mux.sendProxyResponse({
              requestId: request.requestId,
              statusCode: 402,
              headers: { "content-type": "application/json" },
              body: new TextEncoder().encode(JSON.stringify({
                error: 'payment_required',
                message: 'Session expired, please renegotiate',
              })),
            });
          };
          const session = spm.getChannelByPeer(buyerPeerId);
          if (!session) {
            sendSessionExpired('waitForPendingAuths');
            return;
          }
          let accepted = spm.getAcceptedCumulative(session.sessionId);
          let spent = spm.getCumulativeSpend(session.sessionId);
          // Serving headroom only includes funds locked on-chain. Pending
          // top-ups are not counted until topUp() succeeds, otherwise a large
          // request could push spend above the current reserve before the extra
          // funds are actually locked.
          let reserveMax = spm.getEffectiveReserveMax(session.sessionId);
          let isBlocked = spm.isChannelBlocked(session.sessionId);
          const reserveEstimateOverdraft = this._deps.reserveEstimateOverdraftUsdc;
          // A request is paid for only after it is served, and until the buyer's
          // first SpendingAuth on a channel nothing on it is paid. While it has
          // signed nothing (and no spend is recorded), requests still running
          // count against the reserve with their estimates, so a buyer that never
          // signs cannot start far more work at once than the reserve covers.
          // Estimates bound that burst; the costs recorded later can differ from
          // them. With nothing in flight a request is admitted as before. A
          // request takes its hold in the same synchronous step as the check that
          // it fits, so two requests never both pass on the same total, and keeps
          // it through the payment checks below (released when it ends, however
          // it ends).
          const holdIfFits = (reserveNow: bigint): boolean => {
            const inFlightEstimate = this._inFlightEstimates.get(session.sessionId) ?? 0n;
            const fits = reserveNow <= 0n || inFlightEstimate === 0n
              || inFlightEstimate + getInFlightHoldCost() <= reserveNow + (reserveEstimateOverdraft ?? 0n);
            if (fits) this._holdChannelEstimate(usageHold, session.sessionId, getInFlightHoldCost());
            return fits;
          };
          if (accepted === 0n && spent === 0n && reserveMax > 0n && !holdIfFits(reserveMax)) {
            // A request that does not fit waits only the short catch-up wait, for
            // a first payment already on its way or a share an earlier request
            // frees (taken by the first waiting request that fits it, in one
            // step). Otherwise it gets a short retry at once, never a closing
            // answer: the buyer retries it on this seller after `retry-after`,
            // with a fresh deadline each time, so a slow first answer never eats
            // a later request's own deadline. When an earlier request ends with
            // spend or the payment lands, the checks below run on fresh counters,
            // from the catch-up wait on, so that payment never admits work past
            // newer unpaid spend or past the reserve.
            const outcome = await this._awaitChannelRoom(spm, session.sessionId, requestSignal(request.requestId), {
              stillWaiting: () => spm.getChannelByPeer(buyerPeerId)?.sessionId === session.sessionId
                && spm.getAcceptedCumulative(session.sessionId) === 0n
                && spm.getCumulativeSpend(session.sessionId) === 0n,
              holdIfFits: () => holdIfFits(spm.getEffectiveReserveMax(session.sessionId)),
            });
            // The buyer cancelled the request or its connection ended: nothing
            // can reach it, so stop here, before any payment step or provider call.
            if (outcome === 'cancelled') {
              debugLog(`[SellerHandler] Request ${request.requestId.slice(0, 8)} cancelled while waiting for room on ${session.sessionId.slice(0, 18)}...`);
              return;
            }
            if (spm.getChannelByPeer(buyerPeerId)?.sessionId !== session.sessionId) {
              sendSessionExpired('the wait for room on the reserve');
              return;
            }
            if (outcome === 'timed-out') {
              debugLog(`[SellerHandler] Unpaid requests in flight hold the reserve for ${buyerPeerId.slice(0, 12)}... (inFlight=${this._inFlightEstimates.get(session.sessionId)} estimate=${getInFlightHoldCost()} reserveMax=${reserveMax}) — returning 429`);
              this._sendJsonError(
                mux, request.requestId, 429, CHANNEL_RESERVE_IN_FLIGHT_CODE,
                'Unpaid requests in flight already use this payment channel\'s reserve; retry shortly', { 'retry-after': '1' },
              );
              return;
            }
            accepted = spm.getAcceptedCumulative(session.sessionId);
            spent = spm.getCumulativeSpend(session.sessionId);
            reserveMax = spm.getEffectiveReserveMax(session.sessionId);
            isBlocked = spm.isChannelBlocked(session.sessionId);
          }
          if (spent > 0n && spent > accepted) {
            // Race cover: the buyer's SpendingAuth for the *previous* response's
            // NeedAuth may still be on the wire when this request arrives. The
            // per-buyer mutex in waitForPendingAuths only serializes *in-flight*
            // handleSpendingAuth calls — it can't wait for a frame that hasn't
            // been received yet. Park for up to 5s for the signed catch-up to
            // land before giving up and emitting a 402. In pure steady-state
            // operation this wait is a no-op; under pipelined requests (a new
            // request dispatched before the prior NeedAuth → SpendingAuth has
            // completed) it hides the round-trip latency from the buyer.
            // Ask for the catch-up now instead of only after the wait: after a
            // restart (or a lost NeedAuth) nothing else would prompt the buyer,
            // and every parked request would end in a 402. Once per spend level,
            // and only for spend the reserve can cover (beyond it the channel is closed below).
            const signable = reserveMax <= 0n || spent <= reserveMax;
            if (signable && spent > (this._catchUpPrompted.get(session.sessionId) ?? 0n)) {
              this._catchUpPrompted.delete(session.sessionId);
              this._catchUpPrompted.set(session.sessionId, spent);
              if (this._catchUpPrompted.size > 1_024) this._catchUpPrompted.delete(this._catchUpPrompted.keys().next().value!);
              // A channel-level prompt: no requestId, since it is not about the
              // request that is waiting (its cost is not known yet).
              this._sendNeedAuthBestEffort(paymentMux, {
                channelId: session.sessionId,
                requiredCumulativeAmount: spent.toString(),
                currentAcceptedCumulative: accepted.toString(),
                deposit: spm.getReserveMax(session.sessionId).toString(),
              }, buyerPeerId, 'catch-up-before-wait');
            }
            // Other requests can finish while this one is parked: re-read the
            // spend after each catch-up and keep waiting, within one budget,
            // so an auth for the earlier spend never releases newer unpaid work.
            let deadline = Date.now() + DEFAULT_CATCH_UP_WAIT_MS;
            const topUpDeadline = Date.now() + TOP_UP_WAIT_MS;
            let ceiling = reserveMax;
            let caughtUp = true;
            while (caughtUp && spent > accepted) {
              caughtUp = await spm.awaitAcceptedAtLeast(session.sessionId, spent, Math.max(0, deadline - Date.now()), cancelSignal);
              if (cancelledDuring('the catch-up wait')) return;
              accepted = spm.getAcceptedCumulative(session.sessionId);
              spent = spm.getCumulativeSpend(session.sessionId);
              // Auths above the ceiling are parked until a top-up lands, and on
              // a slow chain that can take the whole wait. Wait for a running
              // one (bounded); once the ceiling has risen, give the parked auths
              // a moment to apply instead of a 402 for spend the buyer signed.
              if (!caughtUp && spent > accepted && spent > ceiling && Date.now() < topUpDeadline) {
                if (spm.isTopUpRunning(session.sessionId)) {
                  await spm.waitForTopUp(session.sessionId, Math.max(0, topUpDeadline - Date.now()));
                  if (cancelledDuring('the catch-up wait')) return;
                }
                const raised = spm.getEffectiveReserveMax(session.sessionId);
                if (raised > ceiling) {
                  ceiling = raised;
                  deadline = Date.now() + PARKED_AUTH_GRACE_MS;
                  caughtUp = true;
                }
              }
            }
            // A channel closed or evicted while parked has its counters reset
            // to zero, which would read as caught up: renegotiate instead.
            if (spm.getChannelByPeer(buyerPeerId)?.sessionId !== session.sessionId) {
              sendSessionExpired('the catch-up wait');
              return;
            }
            // A top-up can land while parked: judge exhaustion on the current
            // ceiling, or a channel that just grew is closed as exhausted.
            reserveMax = spm.getEffectiveReserveMax(session.sessionId);
            isBlocked = spm.isChannelBlocked(session.sessionId);
            if (spent <= accepted) {
              debugLog(`[SellerHandler] Caught up before 402 for ${buyerPeerId.slice(0, 12)}... (spent=${spent} accepted=${accepted})`);
            }
          }
          // A stored ceiling can lag the chain (a top-up that confirmed while
          // the seller was down): check it before treating the channel as full.
          const estimateExceedsReserve = (): boolean => reserveEstimateOverdraft != null
            && reserveMax > 0n
            && estimatedRequestCost > 0n
            && estimatedRequestCost > (reserveMax > spent ? reserveMax - spent : 0n) + reserveEstimateOverdraft;
          const atCeiling = (): boolean => reserveMax > 0n && (accepted >= reserveMax || spent > reserveMax || estimateExceedsReserve());
          if (atCeiling()) {
            // A top-up mining in the background may lift the ceiling: wait for
            // it (bounded) rather than close a channel that is being extended.
            // Requests that finish during the wait and the chain read can push
            // the spend past the ceiling that just landed while the next top-up
            // is already mining: judge again after each one, within one budget.
            const topUpDeadline = Date.now() + TOP_UP_WAIT_MS;
            let topUpLanded = true;
            while (true) {
              const ceilingBefore = reserveMax;
              if (spm.isTopUpRunning(session.sessionId) || spm.isTopUpPendingFor(session.sessionId, spent)) {
                topUpLanded = await spm.waitForTopUp(session.sessionId, Math.max(0, topUpDeadline - Date.now()), spent);
              }
              reserveMax = await spm.refreshReserveMaxFromChain(session.sessionId);
              if (cancelledDuring('the reserve ceiling check')) return;
              // The channel may have closed during the read: never admit work
              // on a channel that is gone, and judge the others on fresh counters.
              if (spm.getChannelByPeer(buyerPeerId)?.sessionId !== session.sessionId) {
                sendSessionExpired('the reserve ceiling check');
                return;
              }
              accepted = spm.getAcceptedCumulative(session.sessionId);
              spent = spm.getCumulativeSpend(session.sessionId);
              isBlocked = spm.isChannelBlocked(session.sessionId);
              if (!topUpLanded || !atCeiling()) break;
              // Wait again only for a top-up mining now, or for one queued for
              // the fresh spend right after the ceiling moved; a queued top-up
              // that did not start is not waited for twice.
              const nextRunning = spm.isTopUpRunning(session.sessionId);
              const nextQueued = reserveMax > ceilingBefore && spm.isTopUpPendingFor(session.sessionId, spent);
              if (!nextRunning && !nextQueued) break;
              if (Date.now() >= topUpDeadline) {
                topUpLanded = !nextRunning;
                break;
              }
              debugLog(`[SellerHandler] Still at the ceiling after a top-up for ${buyerPeerId.slice(0, 12)}... (spent=${spent} accepted=${accepted} reserveMax=${reserveMax} ceilingBefore=${ceilingBefore} nextRunning=${nextRunning} nextQueued=${nextQueued}) — waiting for the next top-up`);
            }
            if (!topUpLanded && atCeiling()) {
              // Still mining: a short retry, never an exhausted (closing) answer.
              debugLog(`[SellerHandler] Top-up still mining at the wait budget for ${buyerPeerId.slice(0, 12)}... (spent=${spent} accepted=${accepted} reserveMax=${reserveMax}) — returning 503 top_up_pending`);
              mux.sendProxyResponse({
                requestId: request.requestId,
                statusCode: 503,
                headers: { 'content-type': 'application/json', 'retry-after': '2' },
                body: new TextEncoder().encode(JSON.stringify({
                  error: 'top_up_pending',
                  message: 'The payment channel is being extended on-chain; retry shortly',
                })),
              });
              return;
            }
          }
          // If spend has caught up and there is no headroom left in the reserve,
          // stop serving before accepting any additional request cost.
          const isAtExactSpendLimit = spent > 0n && spent === accepted && reserveMax > 0n && accepted >= reserveMax;
          const remainingLockedReserve = reserveMax > spent ? reserveMax - spent : 0n;
          const effectiveEstimateLimit = reserveEstimateOverdraft != null
            ? remainingLockedReserve + reserveEstimateOverdraft
            : null;
          const estimatedCostExceedsLockedReserve = estimateExceedsReserve();

          if (isBlocked || (spent > 0n && (spent > accepted || isAtExactSpendLimit)) || estimatedCostExceedsLockedReserve) {
            const baseRequirements = spm.getPaymentRequirements(
              request.requestId, buyerPeerId, requestPricing,
            );
            // Tell the buyer exactly how much delivered spend remains unsigned.
            // Do not add forward headroom here: SpendingAuth is claimable
            // on-chain, so requiring more than `spent` would authorize payment
            // for work the seller has not delivered. The preflight reserve
            // check also returns target=spent: it is a hard stop before routing
            // work that cannot fit inside the currently locked reserve.
            // A restarted seller asks before it closes (askAfterRestart). The target is capped at the
            // deposit: the buyer treats a higher one as exhausted even without the code.
            const askAgain = !isBlocked && spm.askAfterRestart(session.sessionId);
            const target = askAgain ? reserveMax : spent;
            const isAlreadyExhausted = reserveMax > 0n && (accepted >= reserveMax || spent > reserveMax);
            const isFullyExhausted = !askAgain && (isBlocked || estimatedCostExceedsLockedReserve || isAlreadyExhausted);
            const requirements = {
              ...baseRequirements,
              requiredCumulativeAmount: target.toString(),
              currentSpent: spent.toString(),
              currentAcceptedCumulative: accepted.toString(),
              channelId: session.sessionId,
              ...(reserveMax > 0n ? { reserveMaxAmount: reserveMax.toString() } : {}),
              ...(isFullyExhausted ? { code: PAYMENT_CODE_CHANNEL_EXHAUSTED } : {}),
            };
            if (isFullyExhausted) {
              let reason = 'fully exhausted';
              if (isBlocked) {
                reason = 'blocked';
              } else if (estimatedCostExceedsLockedReserve) {
                reason = 'insufficient locked reserve for estimated request';
              }
              debugLog(`[SellerHandler] Session ${reason} for ${buyerPeerId.slice(0, 12)}... (spent=${spent} accepted=${accepted} target=${target} reserveMax=${reserveMax} remainingLockedReserve=${remainingLockedReserve} reserveEstimateOverdraft=${reserveEstimateOverdraft ?? 'disabled'} effectiveEstimateLimit=${effectiveEstimateLimit ?? 'disabled'} estimatedRequestCost=${estimatedRequestCost} estimatedInputTokens=${requestCostEstimate?.inputTokens ?? 0} estimatedMaxOutputTokens=${requestCostEstimate?.maxOutputTokens ?? 0}) — returning 402`);
              // Default settleSession() performs final close(); do not use
              // settleOnly here because exhausted channels must release the
              // buyer's unused reserve before the buyer opens a replacement.
              void spm.closeSessionWhenIdle(buyerPeerId).catch((err) => {
                debugWarn(`[SellerHandler] Failed to close exhausted session: ${err instanceof Error ? err.message : err}`);
              });
            } else {
              const comparator = spent > accepted ? '>' : '==';
              debugLog(`[SellerHandler] Budget exhausted for ${buyerPeerId.slice(0, 12)}... (spent=${spent} ${comparator} accepted=${accepted}) — returning 402 with requiredCumulativeAmount=${target}, awaiting higher SpendingAuth`);
            }
            mux.sendProxyResponse({
              requestId: request.requestId,
              statusCode: 402,
              headers: { "content-type": "application/json" },
              body: new TextEncoder().encode(JSON.stringify({
                error: 'payment_required',
                minBudgetPerRequest: requirements.minBudgetPerRequest,
                suggestedAmount: requirements.suggestedAmount,
                requiredCumulativeAmount: requirements.requiredCumulativeAmount,
                currentSpent: requirements.currentSpent,
                currentAcceptedCumulative: requirements.currentAcceptedCumulative,
                channelId: requirements.channelId,
                ...(requirements.reserveMaxAmount != null ? { reserveMaxAmount: requirements.reserveMaxAmount } : {}),
                ...(requirements.code != null ? { code: requirements.code } : {}),
                ...(estimatedCostExceedsLockedReserve ? {
                  estimatedRequestCost: estimatedRequestCost.toString(),
                  remainingLockedReserve: remainingLockedReserve.toString(),
                  estimatedInputTokens: String(requestCostEstimate?.inputTokens ?? 0),
                  estimatedMaxOutputTokens: String(requestCostEstimate?.maxOutputTokens ?? 0),
                } : {}),
                ...(requirements.inputUsdPerMillion != null ? { inputUsdPerMillion: requirements.inputUsdPerMillion } : {}),
                ...(requirements.outputUsdPerMillion != null ? { outputUsdPerMillion: requirements.outputUsdPerMillion } : {}),
                ...(requirements.cachedInputUsdPerMillion != null ? { cachedInputUsdPerMillion: requirements.cachedInputUsdPerMillion } : {}),
              })),
            });
            this._sendPaymentRequiredBestEffort(paymentMux, requirements, buyerPeerId, 'budget-exhausted');
            // Auto-sign catch-up via NeedAuth so a transient underfund recovers
            // without the 402 round-tripping to the user.
            if (!isFullyExhausted) {
              this._sendNeedAuthBestEffort(paymentMux, {
                channelId: session.sessionId,
                requiredCumulativeAmount: target.toString(),
                currentAcceptedCumulative: accepted.toString(),
                deposit: spm.getReserveMax(session.sessionId).toString(),
                requestId: request.requestId,
              }, buyerPeerId, 'budget-catch-up');
            }
            return;
          }

          // Once the buyer has paid on the channel nothing is held: a hold taken
          // before a payment that landed during the checks above gives way.
          if (accepted > 0n) usageHold.releaseChannelEstimate?.();

          // The connection ended or the session was dropped while this request
          // waited: don't start work that cannot reach the buyer or be billed.
          const connectionEnded = conn.state === ConnectionState.Closed || conn.state === ConnectionState.Failed;
          if (spmAuthorized && (connectionEnded || !spm.hasSession(buyerPeerId))) {
            sendSessionExpired('the admission checks');
            return;
          }
          // The buyer cancelled it during the waits above: it never starts. Once
          // the provider call runs, a cancel changes nothing for an ordinary one.
          // (A connection that ended is handled just above.)
          if (mux.requestSignal(request.requestId)?.aborted) {
            debugLog(`[SellerHandler] Request ${request.requestId.slice(0, 8)} cancelled before it started — not served`);
            return;
          }
        }
      }

      const buyerSupportsResponseAuth = conn.hasRemoteCapability(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1);
      // When the provider is handed a body the seller wrote, the buyer's is only needed for the hash
      // response auth signs: it is hashed here, so both bodies are not held while the request is served.
      let wireRequestHash: string | undefined;
      if (wireBody !== request.body) {
        if (buyerSupportsResponseAuth) wireRequestHash = hashRequest({ ...request, headers: wireHeaders, body: wireBody });
        wireBody = new Uint8Array(0);
      }
      const responseAuthRequest: SerializedHttpRequest = {
        ...request,
        headers: wireHeaders,
        body: wireBody,
      };

      // Track active seller session at request start
      this._deps.sessionTracker?.getOrCreateSession(buyerPeerId, provider.name);

      // Tell the provider who the buyer really is (from the authenticated connection).
      // Needed now that video jobs belong to one buyer: a provider that checks job
      // ownership by this header must not see a buyer-sent copy with different casing.
      setTrustedHeader(request.headers, 'x-antseed-buyer-peer-id', buyerPeerId);

      const requestedModel = this._extractRequestedService(request) ?? 'unknown';
      debugLog(`[SellerHandler] Routing to provider "${provider.name}" model="${requestedModel}"`);
      const startTime = Date.now();
      let statusCode = 500;
      let responseBody: Uint8Array = new Uint8Array(0);
      let streamedResponseStarted = false;
      // Kept in the seller's request log when the provider call throws (the status alone says little).
      let failureMessage: string | null = null;
      const isDownload = videoRoute?.action === 'retrieve' && request.headers[VIDEO_DOWNLOAD_STREAM_HEADER] === VIDEO_DOWNLOAD_STREAM_VERSION;
      let downloadHash: ReturnType<typeof createStreamingResponseHash> | undefined;
      let heldDoneChunkData: Uint8Array | null = null;
      /** The last two bytes streamed to the buyer (LF is 10): whether a cut stream left a line or an event open. */
      let streamTail: number[] = [10, 10];
      let responseStartedAt = startTime;
      // First generated token and in-stream failures of a streamed answer, for the performance this seller announces.
      const chat = detectRequestServiceApiProtocol(request) === 'openai-chat-completions';
      const streamOutcome = new StreamOutcome(chat ? 'all' : undefined);
      let chatFailed = false;
      let bufferedOutput = false;
      let responseForAuth: SerializedHttpResponse | null = null;
      let streamAuthStatusCode = 0;
      let streamAuthHeaders: Record<string, string> | null = null;
      let responseUsage: import('./utils/response-usage.js').ResponseUsage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };
      let billingUsageReport: UnitBillingUsageReportV1 | null = null;
      let unitCostUsdc = 0n;
      // The provider returned an answer: it is told once whether the answer's end reached the buyer's connection.
      let providerAnswered = false;
      let deliveryReported = false;
      const reportDelivery = (endSent: boolean): void => {
        if (!providerAnswered || deliveryReported) return;
        deliveryReported = true;
        this._reportDelivery(provider, request, mux, endSent);
      };
      // Hold the channel open for the whole billable span — provider call,
      // spend recording, and NeedAuth — so a buyer-requested close can't land
      // between serving the request and claiming its cost. The channel is fixed
      // here: a buyer that disconnects before the answer ends still owes for it.
      const billedChannelId = !isServedFree && !oneOffChannelId && spm?.hasSession(buyerPeerId)
        ? spm.getChannelByPeer(buyerPeerId)?.sessionId ?? null
        : null;
      const isBillable = billedChannelId !== null;
      if (isBillable && spm!.hasClosingChannel(buyerPeerId)) {
        // A close takes seconds on-chain (a disconnect, an exhausted channel).
        // Let it finish, then ask for a new channel: the buyer opens one and
        // retries this request, instead of the client getting an error.
        if (await spm!.waitForClosingChannel(buyerPeerId, CLOSING_CHANNEL_WAIT_MS) && !spm!.hasSession(buyerPeerId)) {
          mux.sendProxyResponse({
            requestId: request.requestId,
            statusCode: 402,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: 'payment_required',
              message: 'Session expired, please renegotiate',
            })),
          });
          return;
        }
        mux.sendProxyResponse({
          requestId: request.requestId,
          statusCode: 503,
          headers: { 'content-type': 'application/json', 'retry-after': '2' },
          body: new TextEncoder().encode(JSON.stringify({
            error: 'channel_closing',
            message: 'Payment channel is closing; retry shortly or open a new channel',
          })),
        });
        return;
      }
      if (isBillable) spm!.beginBillableRequest(buyerPeerId);
      this.adjustProviderLoad(provider.name, 1);
      try {
        // A colony pool's worker serves on the payment the request carries: the
        // auth this seller settles must pay that worker at least as much.
        if (colonyPoolRoute && billedChannelId) {
          const refused = await this._admitWorkerPayment(request, billedChannelId, buyerPeerId, paymentMux);
          if (refused) {
            this._sendJsonError(mux, request.requestId, 409, 'worker_payment_refused', refused);
            return;
          }
        }
        try {
          // Token-priced services show the buyer the seller's own price in the body; a per-unit
          // charge (images, video) is settled on delivery, so no estimate is shown for those. A request
          // served free (a free service or the free allowance) costs the buyer nothing, and says so.
          const sellerCost: SellerCost | undefined = unitBillingModel ? undefined
            : isServedFree ? () => 0 : (usage) => tokenCostUsd(usage, requestPricing);
          // A compaction is held whole, never streamed, so one without a usage figure can be refused below.
          const isCompaction = isResponsesCompactPath(request.path);
          // A worker's slot is held only while its buyer can still take the answer.
          const signal = isDownload ? mux.downloadSignal(request.requestId) : colonyPoolRoute ? requestSignal(request.requestId) : undefined;
          // A compaction's answer is held up to the largest request this seller takes: one past that is refused, never buffered on.
          const maxHeldBytes = this._deps.maxUploadBodyBytes ?? DEFAULT_MAX_UPLOAD_BODY_BYTES;
          // From here on the buyer has been served by this provider, listed or not. A retrieve is no offer.
          if (!isVideoRetrieve) this._offers.recordOffered(provider.name, [requestedModel]);
          let response = await this._executeRequest(provider, request, sellerCost, isCompaction ? { signal, holdWhole: true, maxBytes: maxHeldBytes } : {
            signal,
            onResponseStart: (streamResponseStart) => {
              markFreeAllowance(streamResponseStart.headers, coveredByAllowance);
              if (isDownload) downloadHash = createStreamingResponseHash(streamResponseStart, VIDEO_DOWNLOAD_HARD_MAX_BYTES);
              if (chat && streamResponseStart.body?.length) streamOutcome.observe(streamResponseStart.body);
              streamedResponseStarted = true;
              responseStartedAt = Date.now();
              statusCode = streamResponseStart.statusCode;
              streamAuthStatusCode = streamResponseStart.statusCode;
              streamAuthHeaders = { ...streamResponseStart.headers };
              mux.sendProxyResponse(streamResponseStart);
            },
            onResponseChunk: (chunk) => {
              if (!streamedResponseStarted) return;
              if (!downloadHash) streamOutcome.observe(chunk.data);
              if (downloadHash) {
                downloadHash.update(chunk.data);
                if (!chunk.done) return mux.sendDownloadChunk(chunk);
              }
              // Hold the done chunk — send it after usage is parsed so we can append cost trailer
              if (chunk.done) {
                heldDoneChunkData = chunk.data;
                // A download's end waits until the buyer acknowledged every chunk it was sent.
                return isDownload ? mux.drainDownload(request.requestId) : undefined;
              }
              if (chunk.data.byteLength > 0) streamTail = [...streamTail, ...chunk.data.subarray(-2)].slice(-2);
              mux.sendProxyChunk(chunk);
              // A provider that awaits this stops reading its upstream while the buyer is behind.
              return mux.whenWritable();
            },
          }, isDownload);
          providerAnswered = true;
          if (isCompaction && HELD_ANSWER_TOO_LARGE.has(response)) {
            // Its answer was dropped unread, so it never reaches the buyer and nothing is charged for it.
            debugWarn(`[SellerHandler] Compaction answer from provider="${provider.name}" model="${requestedModel}" is over ${maxHeldBytes} bytes: refusing it`);
            reportDelivery(false);
          }
          // Before the answer's end reaches the buyer, which may then credit its worker.
          if (colonyPoolRoute && billedChannelId && response.statusCode < 400) {
            const worker = sealedResponseWorker(response.body);
            if (worker) spm!.recordWorkerAnswer(billedChannelId, worker);
          }
          if (!streamedResponseStarted) {
            response = { ...response, headers: { ...response.headers } };
            markFreeAllowance(response.headers, coveredByAllowance);
          }
          // A video is charged when the buyer downloads it, not on acceptance.
          if (videoRoute?.action === 'create') {
            response = this._acceptVideoCreate(videoRoute, provider, request, response, buyerPeerId, requestedModel, requestBilling, unitBillingModel, oneOffChannelId);
          }
          statusCode = response.statusCode;
          // The upstream's answer for its account and model health (an out-of-credit error is seen here first).
          // Polling or downloading a video already paid for says nothing about the account's credit.
          const upstreamBody = response.body ?? new Uint8Array(0);
          const upstreamError = statusCode >= 400 ? new TextDecoder().decode(upstreamBody.slice(0, 2_000)) : '';
          const billable = videoRoute?.action !== 'retrieve';
          if (streamedResponseStarted) streamOutcome.finish();
          // A failed chat reply must not cancel a concurrent probe. Send no error text.
          const isSuccessfulChat = chat && statusCode >= 200 && statusCode < 300;
          if (isSuccessfulChat && !streamedResponseStarted) {
            const outcome = StreamOutcome.bufferedChatOutcome(upstreamBody, 'all');
            chatFailed = outcome.failure !== null;
            bufferedOutput = outcome.hasOutput;
          } else {
            chatFailed = isSuccessfulChat && streamOutcome.failed;
          }
          if (chatFailed) {
            this._deps.emit('provider:failure', { provider, service: requestedModel, billable });
          } else {
            this._deps.emit('provider:response', { provider, service: requestedModel, statusCode, body: upstreamError, billable });
          }
          const upstreamStatusCode = statusCode;
          let maskedAs: 'account' | 'blocked' | 'self-health' | null = null;
          if (!streamedResponseStarted && isUpstreamAccountError(statusCode, upstreamError)) {
            // A Cloudflare block is masked too: it refused the seller's request, and its page names the upstream.
            maskedAs = upstreamBotBlock(statusCode, upstreamError) ? 'blocked' : 'account';
            response = buildUpstreamUnavailableResponse(request.requestId, requestedModel);
            statusCode = response.statusCode;
          } else if (!streamedResponseStarted && statusCode === 429 && !isVideoDownloadBusy(statusCode, upstreamError)) {
            response = buildUpstreamRateLimitedResponse(request.requestId, requestedModel, takeHeader({ ...response.headers }, 'retry-after'));
          }
          const health = serviceHealthOf(provider.serviceHealth, requestedModel);
          if (!streamedResponseStarted && isServiceHealthFailing(health) && isUpstreamFailureStatus(statusCode)) {
            response = buildSelfHealthErrorResponse(request.requestId, requestedModel, health, response);
            statusCode = response.statusCode;
            maskedAs ??= 'self-health';
          }
          if (maskedAs) {
            // The buyer gets a generic 503; the seller's log keeps what the upstream said.
            this._deps.emit('provider:error-masked', {
              provider: provider.name, service: requestedModel, reason: maskedAs, statusCode,
              upstreamStatusCode, detail: describeUpstreamError(upstreamStatusCode, upstreamError),
            });
          }
          responseBody = response.body ?? new Uint8Array(0);
          responseForAuth = response;
          if (downloadHash) responseForAuth = { ...response, streamedBody: downloadHash.finish() };
          if (statusCode >= 400) {
            const errBody = new TextDecoder().decode(responseBody).slice(0, 200);
            debugWarn(`[SellerHandler] Provider error response: status=${statusCode} provider="${provider.name}" model="${requestedModel}" buyer=${buyerPeerId.slice(0, 12)}... (${Date.now() - startTime}ms) body=${errBody}`);
          } else {
            debugLog(`[SellerHandler] Provider responded: status=${statusCode} (${Date.now() - startTime}ms, ${responseBody.length}b)`);
          }
          if (videoRoute?.action === 'create') {
            // Nothing is charged for the create itself; see _chargeDeliveredVideo.
            billingUsageReport = null;
            unitCostUsdc = 0n;
          } else if (requestBilling && unitBillingModel) {
            const unitBilling = computeFinalUnitBilling(unitBillingModel, requestBilling.context, response, requestBilling.requestFacts);
            responseUsage = unitBilling.tokenUsage;
            billingUsageReport = unitBilling.billingUsage;
            unitCostUsdc = unitBilling.costUsdc;
          } else {
            // An eligible answer delivered without a usage figure is still paid for: it is billed by
            // estimate, the same one the buyer makes from the same bytes. A paid compaction has no
            // estimate, so one without a usage figure is withheld.
            const billed = isServedFree ? { usage: parseResponseUsage(response.body), estimated: false } : usageForBilling(request.body, response);
            responseUsage = billed.usage;
            if (billed.estimated) {
              debugWarn(`[SellerHandler] No usage figure from provider="${provider.name}" model="${requestedModel}": billing an estimate (in=${responseUsage.inputTokens} out=${responseUsage.outputTokens})`);
              this._reportUsageWarning('provider:usage-missing', provider.name, requestedModel);
            } else if (!isServedFree && statusCode < 400 && isCompaction && responseUsage.inputTokens + responseUsage.outputTokens === 0) {
              // No estimate reads a compaction's encrypted output: without a usage figure it is withheld, never served free.
              debugWarn(`[SellerHandler] No usage figure from provider="${provider.name}" model="${requestedModel}" for a compaction: refusing it`);
              this._reportUsageWarning('provider:compaction-withheld', provider.name, requestedModel);
              // The provider's answer never reaches the buyer: the seller's 502 goes out in its place.
              reportDelivery(false);
              response = jsonErrorResponse(request.requestId, 502, 'usage_missing', 'The upstream reported no usage for this compaction, so it cannot be billed.');
              statusCode = response.statusCode;
              responseBody = response.body;
              responseForAuth = response;
            }
          }
          debugLog(`[SellerHandler] Raw provider usage: in=${responseUsage.inputTokens} fresh=${responseUsage.freshInputTokens} cached=${responseUsage.cachedInputTokens} out=${responseUsage.outputTokens}`);
          if (!streamedResponseStarted) {
            // A held compaction can be larger than one frame: it goes out in chunks, as a stream does.
            reportDelivery(isCompaction && response.body.length > HELD_ANSWER_CHUNK_BYTES
              ? await sendInChunks(mux, response)
              : mux.sendProxyResponse(response));
          } else if (heldDoneChunkData !== null) {
            // A download's end never overtakes chunks the buyer has not acknowledged yet.
            if (isDownload) await mux.drainDownload(request.requestId);
            // Streaming: send the held done chunk as-is (no trailer).
            // Cost data is sent via NeedAuth on the PaymentMux.
            reportDelivery(mux.sendProxyChunk({
              requestId: request.requestId,
              data: heldDoneChunkData,
              done: true,
            }));
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : "Internal error";
          // An exception can quote the upstream's answer; content-free mode keeps only that it failed.
          failureMessage = isContentFreeLogging() ? 'provider call failed' : message;
          this._deps.emit('provider:failure', { provider, service: requestedModel, billable: videoRoute?.action !== 'retrieve' });
          debugWarn(`[SellerHandler] Provider exception: provider="${provider.name}" model="${requestedModel}" buyer=${buyerPeerId.slice(0, 12)}... (${Date.now() - startTime}ms) ${message}`);
          if (videoRoute?.action === 'create') this._closeOneOffBestEffort(oneOffChannelId, 'video create failed');
          // The exception can quote the upstream (its account, its answer): the buyer only learns the request failed.
          responseBody = new TextEncoder().encode(PROVIDER_FAILURE_MESSAGE);
          if (streamedResponseStarted && isDownload) {
            statusCode = 502;
            responseForAuth = null;
            // Like the end, the error waits for the chunks already sent while the download is healthy, so the
            // buyer consumes them first. A cancelled, failed or timed-out download does not wait (it rejects at once),
            // and a buyer that stops acknowledging fails it within the acknowledgement timeout.
            await mux.drainDownload(request.requestId).catch(() => {});
            mux.sendProxyError(request.requestId);
          } else if (streamedResponseStarted) {
            // A stream cut mid-line or mid-event is closed first, so the error frame reads as an event of its own.
            const closing = streamTail[1] !== 10 ? '\n\n' : streamTail[0] !== 10 ? '\n' : '';
            const errorFrame = new TextEncoder().encode(`${closing}event: error\ndata: ${PROVIDER_FAILURE_MESSAGE}\n\n`);
            responseBody = errorFrame;
            mux.sendProxyChunk({
              requestId: request.requestId,
              data: errorFrame,
              done: false,
            });
            mux.sendProxyChunk({
              requestId: request.requestId,
              data: new Uint8Array(0),
              done: true,
            });
            if (streamAuthHeaders !== null) {
              responseForAuth = {
                requestId: request.requestId,
                statusCode: streamAuthStatusCode,
                headers: streamAuthHeaders,
                body: errorFrame,
              };
            }
          } else {
            const health = serviceHealthOf(provider.serviceHealth, requestedModel);
            responseForAuth = isServiceHealthFailing(health)
              ? buildSelfHealthErrorResponse(request.requestId, requestedModel, health, { statusCode: 500, headers: {}, body: responseBody })
              : {
                requestId: request.requestId,
                statusCode: 500,
                headers: { "content-type": "text/plain" },
                body: responseBody,
              };
            statusCode = responseForAuth.statusCode;
            responseBody = responseForAuth.body;
            mux.sendProxyResponse(responseForAuth);
          }
        }

          if (requestBilling && unitBillingModel && responseForAuth && billingUsageReport === null && videoRoute?.action !== 'create') {
            const finalBilling = computeFinalUnitBilling(
              unitBillingModel,
              requestBilling.context,
              responseForAuth,
              requestBilling.requestFacts,
            );
            responseUsage = finalBilling.tokenUsage;
            billingUsageReport = finalBilling.billingUsage;
            unitCostUsdc = finalBilling.costUsdc;
          }

        // A failed request is never charged: the buyer got an error, not an answer,
        // even when the error body carries a usage figure or a unit adapter prices it.
        if (statusCode >= 400) {
          responseUsage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };
          unitCostUsdc = 0n;
        }

        // Record metering
        const finishedAt = Date.now();
        const latencyMs = finishedAt - startTime;
        // Video jobs are polled and downloaded on their own schedule: their timing says nothing about the model.
        const trackPerformance = !videoRoute && requestedModel !== 'unknown';
        if (trackPerformance && !providerAnswered) streamOutcome.finish(finishedAt);
        const responseFailed = failureMessage !== null || chatFailed || streamOutcome.failed;
        if (trackPerformance) {
          const { firstTokenAt } = streamOutcome;
          this._deps.servicePerformance?.record(provider.name, requestedModel, {
            ok: !responseFailed && !isUpstreamFailureStatus(statusCode),
            ...(firstTokenAt !== null ? { firstTokenMs: firstTokenAt - startTime, streamMs: finishedAt - firstTokenAt } : {}),
            outputTokens: responseUsage.outputTokens,
          }, finishedAt);
        }
        if (this._deps.sessionTracker) {
          await this._deps.sessionTracker.recordMetering({
            buyerPeerId,
            providerName: provider.name,
            // A request the free allowance covered earned nothing.
            pricing: coveredByAllowance ? FREE_TOKEN_PRICING : requestPricing,
            request,
            statusCode,
            latencyMs,
            inputBytes: request.body.length,
            outputBytes: responseForAuth?.streamedBody?.byteLength ?? responseBody.length,
            responseBody,
            billedUsage: responseUsage,
            ...(requestedModel !== 'unknown' ? { service: requestedModel } : {}),
            ...(failureMessage ? { error: failureMessage } : {}),
          });
        }

        // Record spend and send NeedAuth with cost data after every request.
        // The buyer validates the cost independently and responds with SpendingAuth.
        if (spm && isBillable) {
          const usage = responseUsage;
          // The same rule a buyer and a colony worker price an answer by.
          const tokenCostUsdc = computeUsageCostUsdc(usage, requestPricing);
          const costUsdc = tokenCostUsdc + unitCostUsdc;
          // Only the channel that admitted this request, never one that replaced it.
          const current = spm.getChannelByPeer(buyerPeerId);
          const session = current?.sessionId === billedChannelId ? current : null;
          if (session && spm.connectionsClosed) {
            // The node is stopping and its connections are closed: this
            // response never reached the buyer, so it is not billed.
            debugLog(`[SellerHandler] Not billed (connections closed during stop): buyer=${buyerPeerId.slice(0, 12)}... cost=${costUsdc}`);
          } else if (session) {
            // The estimate held at admission gives way to the recorded spend.
            usageHold.releaseChannelEstimate?.();
            spm.recordSpend(session.sessionId, costUsdc, signableUsage(usage, billingUsageReport, requestBilling?.requestFacts));
            try {
              provider.onRequestCharged?.({
                requestId: request.requestId,
                request,
                ...(requestedModel !== 'unknown' ? { service: requestedModel } : {}),
                costUsdc,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                freshInputTokens: usage.freshInputTokens,
                cachedInputTokens: usage.cachedInputTokens,
              });
            } catch (err) {
              debugWarn(`[SellerHandler] ${provider.name} onRequestCharged failed: ${err instanceof Error ? err.message : err}`);
            }
            const cumulativeSpend = spm.getCumulativeSpend(session.sessionId);
            debugLog(`[SellerHandler] Cost recorded: buyer=${buyerPeerId.slice(0, 12)}... cost=${costUsdc} cumulative=${cumulativeSpend} (in=${usage.inputTokens} cached=${usage.cachedInputTokens} out=${usage.outputTokens})`);

            const accepted = spm.getAcceptedCumulative(session.sessionId);
            const requiredAmount = cumulativeSpend;
            debugLog(`[SellerHandler] Sending NeedAuth: cost=${costUsdc} cumulative=${cumulativeSpend} required=${requiredAmount}`);
            this._sendNeedAuthBestEffort(paymentMux, {
              channelId: session.sessionId,
              requiredCumulativeAmount: requiredAmount.toString(),
              currentAcceptedCumulative: accepted.toString(),
              deposit: spm.getReserveMax(session.sessionId).toString(),
              requestId: request.requestId,
              lastRequestCost: costUsdc.toString(),
              inputTokens: String(usage.inputTokens),
              outputTokens: String(usage.outputTokens),
              cachedInputTokens: String(usage.cachedInputTokens),
              freshInputTokens: String(usage.freshInputTokens),
              service: this._extractRequestedService(request) ?? undefined,
              billingUsage: billingUsageReport ?? undefined,
            }, buyerPeerId, 'post-response');
          }
        } else if (isFreeTierRequest) {
          this._deps.sellerFreeUsageManager?.reportUsageRequest(buyerPeerId, paymentMux, {
            requestId: request.requestId,
            inputTokens: responseUsage.inputTokens,
            outputTokens: responseUsage.outputTokens,
            service: this._extractRequestedService(request) ?? undefined,
            // A buffered reply or stream can report an error under HTTP 200.
            // Keep counting partial output or reported token usage as served.
            failed: statusCode >= 400 || (
              responseFailed && !bufferedOutput && streamOutcome.firstTokenAt === null
              && responseUsage.inputTokens === 0 && responseUsage.outputTokens === 0
            ),
          });
        }

        if (isVideoRetrieve && responseForAuth) {
          this._chargeDeliveredVideo(videoRoute, responseForAuth, buyerPeerId, paymentMux, request.requestId);
          this._closeFailedVideoJob(videoRoute, responseForAuth, buyerPeerId);
        }

        if (responseForAuth && buyerSupportsResponseAuth) {
          const channelId = oneOffChannelId ?? spm?.getChannelByPeer(buyerPeerId)?.sessionId ?? null;
          this._sendResponseAuthBestEffort(
            verificationMux,
            responseAuthRequest,
            responseForAuth,
            {
              buyerPeerId,
              providerName: this.announcedProviderName(provider.name),
              advertisedService: requestedModel,
              responseStartedAt,
              responseCompletedAt: Date.now(),
              channelId,
              requestHash: wireRequestHash,
            },
          );
        }
      } finally {
        // An answer whose end was never sent (the request failed after the provider returned) did not reach the buyer.
        reportDelivery(false);
        this.adjustProviderLoad(provider.name, -1);
        if (isBillable) spm!.endBillableRequest(buyerPeerId);
        const reportedUsage = responseUsage.freshInputTokens + responseUsage.outputTokens;
        // A served answer with no usage figure, reported or estimated, counts as what was reserved for it.
        usageHold.tokens = statusCode < 400 && reportedUsage + responseUsage.cachedInputTokens === 0 ? usageHold.estimate : reportedUsage;
      }
    };
    mux.onProxyRequest(async (request: SerializedHttpRequest) => {
      // The body stays in memory until the response is sent, so it counts until then.
      const bodyBytes = request.body.length;
      if (!this._inFlightRequestBytes.tryReserve(bodyBytes)) {
        this._sendJsonError(
          mux, request.requestId, 503, 'seller_busy',
          'Seller is at its limit for request bytes in flight; retry shortly', { 'retry-after': '1' },
        );
        return;
      }
      const usageHold: BuyerUsageHold = { reservation: null, estimate: 0, tokens: 0, releaseChannelEstimate: null };
      try {
        await handleProxyRequest(request, usageHold);
      } finally {
        usageHold.releaseChannelEstimate?.();
        usageHold.reservation?.finish(usageHold.tokens);
        this._inFlightRequestBytes.release(bodyBytes);
      }
    });

    return { mux };
  }

  /** Returns true when it already sent a response. */
  private _handleVideoPrecheck(
    mux: ProxyMux,
    request: SerializedHttpRequest,
    route: NativeVideoRoute,
    buyerPeerId: string,
    unitBillingModel: UnitBillingModelV1 | undefined,
  ): boolean {
    // A retrieve is charged the price of its create, whatever the service costs now.
    if (route.action === 'create' && !unitBillingModel) {
      this._sendJsonError(mux, request.requestId, 503, 'billing_configuration_error', 'Video service requires explicit unit pricing');
      return true;
    }
    const store = this._deps.resourceOwnershipStore;
    if (!store) {
      this._sendJsonError(mux, request.requestId, 503, 'resource_ownership_unavailable', 'Seller cannot verify video job ownership');
      return true;
    }
    if (route.action !== 'retrieve') return false;
    try {
      if (route.resourceId && store.getOwner(route.protocol, route.resourceId) === buyerPeerId.toLowerCase()) return false;
      this._sendJsonError(mux, request.requestId, 404, 'resource_not_found', 'Video job not found');
      return true;
    } catch (err) {
      debugWarn(`[SellerHandler] Video ownership lookup failed: ${err instanceof Error ? err.message : err}`);
      this._sendJsonError(mux, request.requestId, 503, 'resource_ownership_unavailable', 'Seller cannot verify video job ownership');
      return true;
    }
  }

  /**
   * Charge a video once, when the buyer first receives the finished file. The
   * price is charged to the job's one-off channel; the buyer's SpendingAuth
   * for it lets the seller close that channel and release the rest.
   */
  private _chargeDeliveredVideo(
    route: NativeVideoRoute,
    response: SerializedHttpResponse,
    buyerPeerId: string,
    paymentMux: PaymentMux,
    requestId: string,
  ): void {
    const store = this._deps.resourceOwnershipStore;
    const spm = this._deps.sellerPaymentManager;
    if (!store || !spm || !route.resourceId) return;
    const buyer = buyerPeerId.toLowerCase();
    try {
      const charge = store.getPendingCharge(route.protocol, route.resourceId, buyer);
      if (!charge || !nativeVideoDelivered(response, charge.durationSeconds)) return;
      const channel = spm.getChannel(charge.channelId);
      if (!channel || channel.status !== 'active' || !spm.isOneOffChannel(channel.sessionId)) return;
      if (!store.markCharged(route.protocol, route.resourceId)) return;
      // The channel pays for this video alone: its total spend is the price.
      const alreadySpent = spm.getCumulativeSpend(channel.sessionId);
      try {
        if (charge.amount > alreadySpent) spm.recordSpend(channel.sessionId, charge.amount - alreadySpent);
      } catch (err) {
        store.unmarkCharged(route.protocol, route.resourceId);
        throw err;
      }
      const cumulativeSpend = spm.getCumulativeSpend(channel.sessionId);
      debugLog(`[SellerHandler] Video delivered: buyer=${buyerPeerId.slice(0, 12)}... job=${route.resourceId} cost=${charge.amount} channel=${channel.sessionId.slice(0, 18)}...`);
      this._sendNeedAuthBestEffort(paymentMux, {
        channelId: channel.sessionId,
        requiredCumulativeAmount: cumulativeSpend.toString(),
        currentAcceptedCumulative: spm.getAcceptedCumulative(channel.sessionId).toString(),
        deposit: spm.getReserveMax(channel.sessionId).toString(),
        requestId,
        lastRequestCost: charge.amount.toString(),
        inputTokens: '0',
        outputTokens: '0',
        cachedInputTokens: '0',
        freshInputTokens: '0',
        service: charge.service,
        billingUsage: charge.billingUsage,
      }, buyerPeerId, 'video-delivered');
    } catch (err) {
      debugWarn(`[SellerHandler] Failed to charge delivered video ${route.resourceId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * After a video create, save the job's owner and its price (charged later,
   * when the buyer downloads the video) against the job's one-off channel.
   * Returns the reply to send: the provider's reply, or a 503 if the job could
   * not be saved or its ID is an earlier job's, so no job is handed out that
   * could never be charged or collected. Only
   * an accepted, recorded job tops up its one-off channel (settling the
   * serious fee); when no job was accepted, the channel is closed at once at
   * 0, so the buyer gets back the whole reserve.
   */
  private _acceptVideoCreate(
    route: NativeVideoRoute,
    provider: Provider,
    request: SerializedHttpRequest,
    response: SerializedHttpResponse,
    buyerPeerId: string,
    service: string,
    requestBilling: SellerBillingContext | null,
    model: UnitBillingModelV1 | undefined,
    channelId: string | null,
  ): SerializedHttpResponse {
    const resourceId = nativeVideoAcceptance(route.protocol, response);
    if (!resourceId) {
      this._closeOneOffBestEffort(channelId, 'video not accepted');
      return response;
    }
    const refusal = (code: string, message: string): SerializedHttpResponse => ({
      requestId: request.requestId,
      statusCode: 503,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ error: { code, message } })),
    });
    const billing = requestBilling && model && channelId
      ? computeFinalUnitBilling(model, requestBilling.context, response, requestBilling.requestFacts)
      : null;
    const facts = requestBilling?.requestFacts;
    const durationSeconds = facts?.kind === 'video' ? facts.video.duration : undefined;
    const charge: PendingResourceCharge | undefined = billing && channelId && billing.costUsdc > 0n
      ? { channelId, service, amount: billing.costUsdc, billingUsage: billing.billingUsage, ...(durationSeconds ? { durationSeconds } : {}) }
      : undefined;
    // A channel closed under the running create (a restart, a close elsewhere) could never charge this job.
    if (charge && this._deps.sellerPaymentManager && !this._deps.sellerPaymentManager.oneOffCreateAcceptable(charge.channelId)) {
      debugWarn(`[SellerHandler] Video job ${resourceId} accepted on a one-off channel that is no longer open; not handing it out`);
      return refusal('one_off_channel_closed', 'The payment channel for this video closed before the job started');
    }
    try {
      const isNew = this._deps.resourceOwnershipStore?.recordAcceptedCreate(route.protocol, resourceId, buyerPeerId.toLowerCase(), charge);
      // An ID the store already has stays with its first owner: this buyer could never collect a video under it.
      if (isNew === false) {
        debugWarn(`[SellerHandler] Provider "${provider.name}" returned the ID of an earlier video job; not handing it out`);
        this._closeOneOffBestEffort(channelId, 'duplicate video job');
        return refusal('duplicate_video_job', 'The upstream returned the ID of an earlier video job; nothing was charged');
      }
      this._videoJobProviders.record(route.protocol, resourceId, provider);
      if (charge) this._deps.sellerPaymentManager?.markOneOffCreateAccepted(charge.channelId);
      else this._closeOneOffBestEffort(channelId, 'free video');
      return response;
    } catch (err) {
      debugWarn(`[SellerHandler] Failed to record video job ownership: ${err instanceof Error ? err.message : err}`);
      this._closeOneOffBestEffort(channelId, 'video job not recorded');
      return refusal('resource_ownership_unavailable', 'Seller cannot record video job ownership');
    }
  }

  /**
   * Close the one-off channel of a video job that failed upstream or exceeded
   * the seller's own download size limit, so the buyer's reserve is released
   * without waiting for the channel TTL.
   */
  private _closeFailedVideoJob(route: NativeVideoRoute, response: SerializedHttpResponse, buyerPeerId: string): void {
    if (!route.resourceId || response.streamedBody) return;
    let reason: string | null = null;
    if (isPermanentVideoTooLargeResponse(response)) {
      reason = 'video too large';
    } else {
      const body = tryParseJsonObject(response.body);
      const status = typeof body?.status === 'string' ? body.status.toUpperCase() : '';
      if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELLED') {
        reason = `video job ${status.toLowerCase()}`;
      }
    }
    if (!reason) return;
    try {
      const charge = this._deps.resourceOwnershipStore?.getPendingCharge(route.protocol, route.resourceId, buyerPeerId.toLowerCase());
      if (charge) this._closeOneOffBestEffort(charge.channelId, reason);
    } catch (err) {
      debugWarn(`[SellerHandler] Failed to look up failed video job ${route.resourceId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  private _closeOneOffBestEffort(channelId: string | null, reason: string): void {
    const spm = this._deps.sellerPaymentManager;
    if (!channelId || !spm?.isOneOffChannel(channelId)) return;
    void spm.closeOneOffChannel(channelId, reason).catch((err) => {
      debugWarn(`[SellerHandler] Failed to close one-off channel ${channelId.slice(0, 18)}...: ${err instanceof Error ? err.message : err}`);
    });
  }

  /** Answers a video create whose buyer must wait for another one-off channel. Returns whether it did. */
  private _sendOneOffBackoff(mux: ProxyMux, requestId: string, buyerPeerId: string, retryAfterSeconds: number | null): boolean {
    if (retryAfterSeconds === null) return false;
    debugWarn(`[SellerHandler] Buyer ${buyerPeerId.slice(0, 12)}... held back from another video channel, retry in ${retryAfterSeconds}s`);
    this._sendJsonError(mux, requestId, 429, 'one_off_channel_backoff', `This seller is not opening another video payment channel for this buyer yet; retry in ${retryAfterSeconds} seconds`, { 'retry-after': String(retryAfterSeconds) });
    return true;
  }

  /**
   * Answers a video create the buyer's own earlier jobs here hold back, with
   * what the buyer can do about it and which jobs they are (`error.jobs`, the
   * IDs the buyer got when it started them). Only this buyer's jobs are
   * listed. Returns whether it answered.
   */
  private _sendVideoJobHold(mux: ProxyMux, requestId: string, buyerPeerId: string, hold: VideoJobHold | null): boolean {
    if (!hold) return false;
    debugWarn(`[SellerHandler] Buyer ${buyerPeerId.slice(0, 12)}... held back from another video: ${hold.code}`);
    const message = hold.code === VIDEO_JOB_HOLD_CODES.openLimit
      ? `You have ${hold.limit} videos on this seller that are not downloaded yet. Download one before starting another here. Their job IDs are in error.jobs.`
      : 'A video you downloaded from this seller is not paid for yet. New videos start here once it is paid. Its job ID is in error.jobs.';
    let jobs: Array<{ id: string; protocol: string }> = [];
    try {
      jobs = (this._deps.resourceOwnershipStore?.jobsForChannels(buyerPeerId.toLowerCase(), hold.channelIds) ?? [])
        .map((job) => ({ id: job.resourceId, protocol: job.protocol }));
    } catch (err) {
      debugWarn(`[SellerHandler] Could not list held video jobs: ${err instanceof Error ? err.message : err}`);
    }
    mux.sendProxyResponse({
      requestId,
      statusCode: 409,
      headers: { 'content-type': 'application/json', 'retry-after': String(hold.retryAfterSeconds) },
      body: new TextEncoder().encode(JSON.stringify({ error: { code: hold.code, message, jobs } })),
    });
    return true;
  }

  private _sendBuyerUsageLimited(mux: ProxyMux, requestId: string, buyerPeerId: string, provider: string, retryAfterSeconds: number): void {
    debugWarn(`[SellerHandler] Buyer ${buyerPeerId.slice(0, 12)}... over its usage limit on provider "${provider}", retry in ${retryAfterSeconds}s`);
    this._sendJsonError(mux, requestId, 429, 'buyer_usage_limited', 'This buyer has reached its usage limit with this seller; retry later', { 'retry-after': String(retryAfterSeconds) });
  }

  /**
   * Tell the operator, once per provider and service, about an upstream that sends no usage figure:
   * `provider:usage-missing` when its answers are billed by estimate from then on,
   * `provider:compaction-withheld` when a compaction without one is withheld and not charged.
   */
  private _reportUsageWarning(event: UsageWarningEvent, provider: string, service: string): void {
    const reported = this._reportedUsageWarnings[event];
    const key = `${provider}\u0000${service}`;
    if (reported.has(key)) return;
    reported.add(key);
    this._deps.emit(event, { provider, service });
  }

  /**
   * Resolve the buyer's staked standing, screen a free request, and count it
   * unless screening refused it. An admitted request is recorded for
   * conversation matching.
   */
  private async _screenAndConsumeFreeTier(
    limiter: SellerFreeTierLimiter,
    input: {
      buyerPeerId: string;
      service: string;
      delegationsHeader: string | undefined;
      body: Uint8Array;
      remoteAddress: string | null | undefined;
      paid: boolean;
    },
  ): Promise<FreeTierOutcome> {
    const { buyerPeerId, service } = input;
    // No header means the buyer has no codes any more: '' forgets the remembered ones.
    const standing = await limiter.resolveStanding(buyerPeerId, input.delegationsHeader ?? '');
    // Token estimation and parsing happen only when a check needs them.
    const screen = limiter.screen({
      buyerPeerId,
      service,
      standing,
      paid: input.paid,
      inputTokens: () => estimateTokensFromBytesSampled(input.body),
      body: () => tryParseJsonObject(input.body),
    });
    const ip = input.remoteAddress ?? 'unknown';
    if (screen.refusal) {
      debugLog(`[SellerHandler] Free tier refused ${service} for ${buyerPeerId.slice(0, 12)}... ip=${ip}: ${describeFreeTierScreenRefusal(screen.refusal)}`);
    } else if (screen.wouldRefuse) {
      debugLog(`[SellerHandler] Free tier would refuse ${service} for ${buyerPeerId.slice(0, 12)}... ip=${ip} (log only): ${describeFreeTierScreenRefusal(screen.wouldRefuse)}`);
    }
    if (screen.refusal) return { kind: 'refused', refusal: screen.refusal };
    const decision = limiter.consume({
      buyerPeerId,
      service,
      remoteIp: input.remoteAddress ?? null,
      standing,
      ...(input.paid ? { paid: true } : {}),
    });
    if (decision.allowed) screen.served();
    return { kind: 'counted', decision };
  }

  private _sendJsonError(
    mux: ProxyMux,
    requestId: string,
    statusCode: number,
    code: string,
    message: string,
    extraHeaders: Record<string, string> = {},
  ): void {
    mux.sendProxyResponse(jsonErrorResponse(requestId, statusCode, code, message, extraHeaders));
  }

  // -- Local /v1/models handler --

  /**
   * Free router catalog (for `irp-suggest`, `GET /v1/routing/models`): forward to this seller's
   * service of that routing protocol. Not rate-limited here; the router limits its own catalog,
   * keyed on the authenticated buyer id this seller stamps on the request, as on paid requests.
   * Local failures use the routing protocol's own error format.
   */
  private async _handleRoutingCatalog(request: SerializedHttpRequest, buyerPeerId: string, protocol: RoutingProtocol): Promise<SerializedHttpResponse> {
    const wire = routingWireProtocol(protocol);
    const failure = (statusCode: number, reason: 'no-router' | 'unavailable', detail: string): SerializedHttpResponse => {
      const { contentType, body } = wire.errorResponse(statusCode, reason, detail);
      return { requestId: request.requestId, statusCode, headers: { 'content-type': contentType }, body };
    };
    const provider = this._offers.current(protocol)?.provider;
    if (!provider) return failure(404, 'no-router', `This seller offers no ${protocol} routing service.`);
    setTrustedHeader(request.headers, 'x-antseed-buyer-peer-id', buyerPeerId);
    try {
      const response = await provider.handleRequest(request);
      return { ...response, requestId: request.requestId, headers: exposedResponseHeaders(response.headers) };
    } catch (error) {
      return failure(503, 'unavailable', `Routing catalog failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private _handleModelsRequest(request: SerializedHttpRequest): SerializedHttpResponse {
    const allServices = this._offers.providers().flatMap((p) => this._offers.services(p));
    const now = Math.floor(Date.now() / 1000);

    // GET /v1/models/:id — single model lookup
    // Strip query string so `/v1/models/gpt-5.5?client_version=…` resolves to "gpt-5.5".
    const pathOnly = request.path.split('?')[0] ?? request.path;
    const singleModelMatch = pathOnly.match(/^\/v1\/models\/(.+)$/);
    if (singleModelMatch) {
      const modelId = decodeURIComponent(singleModelMatch[1]!);
      if (allServices.includes(modelId)) {
        return {
          requestId: request.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            id: modelId, object: 'model', created: now, owned_by: 'antseed',
          })),
        };
      }
      return {
        requestId: request.requestId,
        statusCode: 404,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          error: { message: `Model '${modelId}' not found`, type: 'invalid_request_error', code: 'model_not_found' },
        })),
      };
    }

    // GET /v1/models — list all
    const models = allServices.map((id) => ({
      id, object: 'model' as const, created: now, owned_by: 'antseed',
    }));
    return {
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ object: 'list', data: models })),
    };
  }

  // -- Provider matching (public for announcer pricing in _startSeller) --

  matchProvider(request: SerializedHttpRequest): Provider | undefined {
    const requestedService = this._extractRequestedService(request);
    if (requestedService === null) {
      return undefined;
    }
    const routingProtocol = routingProtocolForPath(request.path);
    if (routingProtocol && routingWireProtocol(routingProtocol).oneServicePerSeller) {
      return this._offers.current(routingProtocol)?.provider;
    }
    const requestedProvider = this._extractRequestedProvider(request);
    const videoRoute = nativeVideoRoute(request);
    if (announcedNameProblem('Service', requestedService)) return undefined;
    // A retrieve collects a job that is already paid for, so it reaches its upstream whatever the listing holds
    // now. Only a job accepted before a restart is looked up by the provider's name.
    const retrieve = videoRoute?.action === 'retrieve' ? videoRoute : null;
    const accepted = retrieve?.resourceId ? this._videoJobProviders.get(retrieve.protocol, retrieve.resourceId) : undefined;
    if (accepted) return accepted;
    const providers = retrieve ? this._deps.providers : this._offers.providers();
    const matchesService = (provider: Provider): boolean =>
      provider.services.includes(requestedService) && (!videoRoute || Boolean(provider.serviceApiProtocols?.[requestedService]?.includes(videoRoute.protocol)));

    // Several upstreams can share a provider name (with the same terms, see
    // assertSameNameUpstreamsAgree); buyers merge their announcements with the
    // same preference (mergeProviderAnnouncements). A native video job lives
    // in the account of the upstream that accepted it, so video requests keep
    // to the first matching upstream: a retrieve reaches the job's upstream
    // even after it starts failing.
    const pick = (candidates: Provider[]): Provider | undefined =>
      (videoRoute ? candidates[0] : preferHealthyUpstream(candidates, requestedService));
    const serving = providers.filter(matchesService);
    let provider: Provider | undefined;
    if (requestedProvider) {
      provider = pick(serving.filter((candidate) => this._matchesRequestedProvider(candidate, requestedProvider)));
    }
    if (!provider && !(requestedProvider && (videoRoute || this._isWithdrawn(providers, requestedProvider, requestedService)))) {
      provider = pick(serving);
    }
    return provider;
  }

  /**
   * Whether an earlier listing can hold a provider of this name that offers no more: none of `providers`
   * has the name now, or the name offered this service, be it only by describing it. The buyer
   * priced the request by that listing, so another provider, with a price of its own, may not take it.
   */
  private _isWithdrawn(providers: readonly Provider[], requestedProvider: string, service: string): boolean {
    const earlier = [...this._offers.offered].filter(([name]) => this._matchesRequestedProvider({ name }, requestedProvider));
    return earlier.some(([, services]) => services.has(service))
      || (earlier.length > 0 && !providers.some((provider) => this._matchesRequestedProvider(provider, requestedProvider)));
  }

  resolveProviderPricing(
    provider: Provider,
    request: SerializedHttpRequest,
  ): ProviderTokenPricing {
    const requestedService = this._extractRequestedService(request);
    if (requestedService) {
      const servicePricing = provider.pricing.services?.[requestedService];
      if (servicePricing) {
        return servicePricing;
      }
    }
    return provider.pricing.defaults;
  }

  resolveProviderUnitBillingModel(
    provider: Provider,
    context: UnitBillingContext,
  ): UnitBillingModelV1 | undefined {
    return provider.serviceUnitBillingModels?.[context.service]?.[context.serviceApiProtocol];
  }

  /** The name buyers see for a provider: its ID with `announceProviderIds`, else the provider's own name. */
  announcedProviderName(providerName: string): string {
    return this._deps.announceProviderIds === true ? this.announcedProviderId(providerName) : providerName;
  }

  /** Buyers name a provider by its announced ID (with announceProviderIds) or its own name; both are accepted. */
  private _matchesRequestedProvider(provider: Pick<Provider, 'name'>, requestedProvider: string): boolean {
    return provider.name.toLowerCase() === requestedProvider || this.announcedProviderId(provider.name) === requestedProvider;
  }

  /** The ID this seller announces for a provider with `announceProviderIds`. */
  announcedProviderId(providerName: string): string {
    let id = this._providerIds.get(providerName);
    if (!id) {
      id = announcedProviderId(this._deps.identity.privateKey, providerName);
      this._providerIds.set(providerName, id);
    }
    return id;
  }

  // -- Load tracking --

  adjustProviderLoad(providerName: string, delta: number): void {
    const nextLoad = Math.max(0, (this._providerLoadCounts.get(providerName) ?? 0) + delta);
    this._providerLoadCounts.set(providerName, nextLoad);

    const announcer = this._deps.announcer;
    if (!announcer) return;
    announcer.updateLoad(this.announcedProviderName(providerName), nextLoad);
    this._scheduleMetadataRefresh();
  }

  // -- Cleanup --

  clearMetadataRefreshTimer(): void {
    if (this._metadataRefreshTimer) {
      clearTimeout(this._metadataRefreshTimer);
      this._metadataRefreshTimer = null;
    }
    this._providerLoadCounts.clear();
  }

  // -- Private helpers --

  private _isJsonRequest(request: SerializedHttpRequest): boolean {
    return hasJsonContentType(request.headers);
  }

  private _extractRequestedService(request: SerializedHttpRequest): string | null {
    return this._requestedService(request).service;
  }

  private _requestedService(request: SerializedHttpRequest): RequestedService {
    let requested = this._requestedServices.get(request);
    if (!requested) {
      requested = this._readRequestedService(request);
      this._requestedServices.set(request, requested);
    }
    return requested;
  }

  private _readRequestedService(request: SerializedHttpRequest): RequestedService {
    const named = (service: string | undefined): RequestedService => (service ? { service } : { service: null, refusal: SERVICE_REQUIRED });
    // Routing protocols whose paths name no service address this seller's single service of that protocol.
    const routingProtocol = routingProtocolForPath(request.path);
    if (routingProtocol && routingWireProtocol(routingProtocol).oneServicePerSeller) {
      return named(this._offers.current(routingProtocol)?.service);
    }
    const videoRoute = nativeVideoRoute(request);
    if (videoRoute?.action === 'retrieve') return named(requestService(request));
    const requested = billedRequestBody(request);
    // A video create is billed by its `model` alone, so a `service` beside it has to say the same.
    return videoRoute && requested.service !== null && requested.service !== requestService(request)
      ? { service: null, refusal: { code: 'model_required', message: 'A video request must name its service in a "model" field.' } }
      : requested;
  }

  private _extractRequestedProvider(request: SerializedHttpRequest): string | null {
    const providers = Object.entries(request.headers)
      .filter(([header]) => header.toLowerCase() === "x-antseed-provider")
      .map(([, value]) => value.trim().toLowerCase())
      .filter((value) => value.length > 0);

    return providers[0] ?? null;
  }

  /**
   * Whether the request's method and path are an endpoint of a protocol the service is offered
   * through. The seller never translates: the buyer rewrites a request to the seller's protocol
   * before sending it, so a request on another protocol's endpoint would reach the upstream as
   * sent. The service's protocols are the ones the seller announces (`serviceProtocolsOf`); one
   * it can say nothing about takes any protocol Antseed carries, so still only their endpoints.
   */
  private _isServiceEndpoint(provider: Provider, service: string, request: SerializedHttpRequest): boolean {
    const endpointProtocol = serviceApiEndpointProtocol(request.method, request.path);
    if (!endpointProtocol) return false;
    const protocols = serviceProtocolsOf(provider, service);
    return (protocols.length > 0 ? protocols : WELL_KNOWN_SERVICE_API_PROTOCOLS).includes(endpointProtocol);
  }

  private _captureSellerBillingContext(provider: Provider, request: SerializedHttpRequest): SellerBillingContext | null {
    const service = this._extractRequestedService(request);
    if (!service) return null;
    return captureUnitBillingContext({
      sellerPeerId: this._deps.identity.peerId,
      provider: provider.name,
      service,
      serviceApiProtocol: this._selectSellerProtocolForService(provider, service, request),
      request,
      ...(provider.serviceCapabilities?.[service]?.video ? { videoOptions: provider.serviceCapabilities[service]!.video } : {}),
    });
  }

  private _selectSellerProtocolForService(
    provider: Provider,
    service: string,
    request: SerializedHttpRequest,
  ): ServiceApiProtocol {
    const videoRoute = nativeVideoRoute(request);
    if (videoRoute?.action === 'retrieve') return videoRoute.protocol;
    const protocols = serviceApiProtocolsOf(provider.serviceApiProtocols, service) as ServiceApiProtocol[] | undefined;
    const billingProtocols = Object.keys(provider.serviceUnitBillingModels?.[service] ?? {}) as ServiceApiProtocol[];
    const candidates = protocols ?? billingProtocols;
    const requestProtocol = detectRequestServiceApiProtocol(request);
    const selected = selectTargetProtocolForRequest(requestProtocol, candidates);
    if (selected) return selected.targetProtocol;
    // Not a protocol this service speaks or could be translated to: billing it as one of those would measure nothing it delivered.
    if (requestProtocol && candidates.length > 0) throw new Error(`Service "${service}" does not offer ${requestProtocol}`);
    if (protocols?.[0]) return protocols[0];
    return billingProtocols[0] ?? "openai-chat-completions";
  }

  private _estimateUnitRequestCostUsdc(
    requestBilling: SellerBillingContext,
    model: UnitBillingModelV1,
  ): { cost: bigint; inputTokens: number; maxOutputTokens: number } {
    return {
      cost: estimateUnitRequestCost(model, requestBilling.context, requestBilling.requestUsage),
      inputTokens: 0,
      maxOutputTokens: 0,
    };
  }

  /**
   * Terms of a one-off channel for one video. The contract caps a fresh
   * reserve at FIRST_SIGN_CAP, so a dearer video opens at that cap and tops up
   * to its price; topUp() first needs TOP_UP_SETTLED_THRESHOLD_BPS of the
   * opening reserve settled (the serious fee, credited toward the price).
   */
  private async _buildOneOffPlan(requestCost: bigint): Promise<OneOffChannelPlan> {
    let firstSignCap = DEFAULT_FIRST_SIGN_CAP;
    let thresholdBps = DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS;
    const channelsClient = this._deps.channelsClient;
    try {
      const cap = await channelsClient?.getFirstSignCap();
      if (cap != null && cap > 0n) firstSignCap = cap;
    } catch (err) {
      debugWarn(`[SellerHandler] Failed to read first-sign cap; using ${firstSignCap}: ${formatRpcErrorForLog(err)}`);
    }
    try {
      const configured = await channelsClient?.getTopUpSettledThresholdBps();
      if (configured != null && configured > 0n && configured <= 10_000n) thresholdBps = configured;
    } catch (err) {
      debugWarn(`[SellerHandler] Failed to read top-up threshold; using ${thresholdBps}: ${formatRpcErrorForLog(err)}`);
    }
    return computeOneOffChannelPlan(requestCost, firstSignCap, thresholdBps);
  }

  /** Holds a request's estimated cost against its channel until `usageHold.releaseChannelEstimate()`, which is safe to call again. */
  private _holdChannelEstimate(usageHold: BuyerUsageHold, channelId: string, cost: bigint): void {
    if (cost <= 0n) return;
    this._inFlightEstimates.set(channelId, (this._inFlightEstimates.get(channelId) ?? 0n) + cost);
    usageHold.releaseChannelEstimate = () => {
      usageHold.releaseChannelEstimate = null;
      const left = (this._inFlightEstimates.get(channelId) ?? 0n) - cost;
      if (left > 0n) this._inFlightEstimates.set(channelId, left);
      else this._inFlightEstimates.delete(channelId);
      const waiters = this._inFlightReleaseWaiters.get(channelId);
      this._inFlightReleaseWaiters.delete(channelId);
      for (const wake of waiters ?? []) wake();
    };
  }

  /**
   * Waits, at most the catch-up wait, for room on a channel the buyer has not paid on.
   * It is judged again each time an estimate held on the channel is released. It ends with
   * `'continue'` once `stillWaiting()` no longer holds (the buyer paid, spend was recorded or
   * the channel changed) or `holdIfFits()` took the request's hold: that check and the hold are
   * one synchronous step, so of several requests woken by one release only those that still
   * fit take a share, and the others keep waiting. It ends with `'cancelled'` as soon as
   * `signal` aborts (the buyer cancelled or its connection ended), and with `'timed-out'` at the
   * deadline. It removes every registration it made.
   */
  private async _awaitChannelRoom(
    spm: SellerPaymentManager,
    channelId: string,
    signal: AbortSignal | undefined,
    checks: { stillWaiting: () => boolean; holdIfFits: () => boolean },
  ): Promise<'continue' | 'cancelled' | 'timed-out'> {
    let paymentWaitEnded = false;
    const stopPaymentWait = new AbortController();
    // One wait for the first payment, for the whole of this wait.
    const payment = spm.awaitAcceptedAtLeast(channelId, 1n, DEFAULT_CATCH_UP_WAIT_MS, stopPaymentWait.signal)
      .finally(() => { paymentWaitEnded = true; });
    // Wakes the current wait; replaced with the resolver of each new one.
    let wake: () => void = () => {};
    const wakeOnAbort = (): void => wake();
    signal?.addEventListener('abort', wakeOnAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) return 'cancelled';
        // In this order: a channel that moved on takes no hold.
        if (!checks.stillWaiting() || checks.holdIfFits()) return 'continue';
        if (paymentWaitEnded) return 'timed-out';
        const released = new Promise<void>((resolve) => { wake = resolve; });
        const onRelease = (): void => wake();
        const waiters = this._inFlightReleaseWaiters.get(channelId) ?? new Set<() => void>();
        waiters.add(onRelease);
        this._inFlightReleaseWaiters.set(channelId, waiters);
        try {
          await Promise.race([payment, released]);
        } finally {
          waiters.delete(onRelease);
          if (waiters.size === 0 && this._inFlightReleaseWaiters.get(channelId) === waiters) {
            this._inFlightReleaseWaiters.delete(channelId);
          }
        }
      }
    } finally {
      signal?.removeEventListener('abort', wakeOnAbort);
      stopPaymentWait.abort();
    }
  }

  private _estimateRequestCostUsdc(
    request: SerializedHttpRequest,
    requestBilling: SellerBillingContext,
    pricing: ProviderTokenPricing,
    unitModel: UnitBillingModelV1 | undefined,
  ): { cost: bigint; inputTokens: number; maxOutputTokens: number } | null {
    const tokenEstimate = this._estimateMaxTokenRequestCostUsdc(request, pricing);
    const unitEstimate = unitModel
      ? this._estimateUnitRequestCostUsdc(requestBilling, unitModel)
      : null;

    if (!tokenEstimate && !unitEstimate) return null;
    return {
      cost: (tokenEstimate?.cost ?? 0n) + (unitEstimate?.cost ?? 0n),
      inputTokens: tokenEstimate?.inputTokens ?? unitEstimate?.inputTokens ?? 0,
      maxOutputTokens: tokenEstimate?.maxOutputTokens ?? unitEstimate?.maxOutputTokens ?? 0,
    };
  }

  private _estimateMaxTokenRequestCostUsdc(
    request: SerializedHttpRequest,
    pricing: ProviderTokenPricing,
  ): { cost: bigint; inputTokens: number; maxOutputTokens: number } | null {
    // A free model costs nothing whatever the size: skip parsing and token
    // estimation, which on multi-MB bodies were a large share of the seller's CPU.
    if (isZeroTokenPricing(pricing)) {
      return { cost: 0n, inputTokens: 0, maxOutputTokens: 0 };
    }
    const maxOutputTokens = this._requestedMaxOutputTokens(request);
    if (maxOutputTokens === null) {
      return null;
    }

    const inputTokens = this._estimatedPromptTokens(request);
    return {
      cost: computeCostUsdc(inputTokens, maxOutputTokens, pricing),
      inputTokens,
      maxOutputTokens,
    };
  }

  /**
   * Tokens a request may use, reserved against buyer limits while it runs: its
   * input plus the output it asks for at most, or DEFAULT_OUTPUT_RESERVATION_TOKENS
   * when it sets no maximum. Estimated whatever the price, so a burst on a free
   * model is held to the limits too.
   */
  private _estimateUsageTokens(
    request: SerializedHttpRequest,
    costEstimate: { inputTokens: number; maxOutputTokens: number } | null,
    promptTokens: () => number,
  ): number {
    if (costEstimate && costEstimate.inputTokens > 0) {
      return costEstimate.inputTokens + (costEstimate.maxOutputTokens || DEFAULT_OUTPUT_RESERVATION_TOKENS);
    }
    return promptTokens() + (this._requestedMaxOutputTokens(request) || DEFAULT_OUTPUT_RESERVATION_TOKENS);
  }

  /**
   * The prompt tokens of a request, for checks before it goes upstream. A JSON body the seller wrote
   * was estimated as it was read, with each inline image counted as a flat allowance: its base64 is
   * megabytes of body but not of tokens. Any other body counts its bytes.
   */
  private _estimatedPromptTokens(request: SerializedHttpRequest): number {
    const billed = this._requestedServices.get(request);
    if (billed && billed.service !== null && billed.body === request.body && billed.promptTokens !== undefined) return billed.promptTokens;
    return estimateTokensFromBytesSampled(request.body);
  }

  /**
   * The most output tokens a JSON request asks for (0 when it names no limit), or null when its body
   * is not a JSON object. A body the seller wrote was read for this as it was written; any other is
   * parsed here.
   */
  private _requestedMaxOutputTokens(request: SerializedHttpRequest): number | null {
    if (!this._isJsonRequest(request)) return null;
    const billed = this._requestedServices.get(request);
    if (billed && billed.service !== null && billed.body === request.body && billed.maxOutputTokens !== undefined) return billed.maxOutputTokens;
    const body = tryParseJsonObject(request.body);
    return body ? requestedMaxOutputTokens(body) : null;
  }

  /**
   * Runs `request` on `provider` and returns its answer as the buyer may see it. With stream
   * callbacks, a streaming provider's answer is forwarded as it comes. With `holdWhole`, nothing is
   * forwarded: the provider still streams and hears the buyer's `signal` (a colony pool drops a
   * cancelled request), but its answer is returned whole for the seller to check before sending.
   */
  private async _executeRequest(
    provider: Provider,
    request: SerializedHttpRequest,
    sellerCost?: SellerCost,
    streamCallbacks?: ProviderStreamCallbacks | { signal: AbortSignal | undefined; holdWhole: true; maxBytes: number },
    isDownload = false,
  ): Promise<SerializedHttpResponse> {
    // Every provider's response goes through here, so no plugin can expose its
    // upstream's own headers or costs: the body's cost is the seller's price.
    const withHeaders = (response: SerializedHttpResponse): SerializedHttpResponse =>
      ({ ...response, headers: exposedResponseHeaders(response.headers) });
    if (streamCallbacks && 'holdWhole' in streamCallbacks) {
      const { maxBytes } = streamCallbacks;
      // Past `maxBytes` the provider is told to stop (it hears this as the buyer leaving) and its answer is dropped.
      const tooLarge = new AbortController();
      let heldBytes = 0;
      const count = (bytes: number): void => {
        heldBytes += bytes;
        if (heldBytes > maxBytes) tooLarge.abort();
      };
      const signal = streamCallbacks.signal ? AbortSignal.any([streamCallbacks.signal, tooLarge.signal]) : tooLarge.signal;
      const held = provider.handleRequestStream
        ? await provider.handleRequestStream(request, {
          signal,
          onResponseStart: (start) => count(start.body?.length ?? 0),
          onResponseChunk: (chunk) => count(chunk.data.length),
        })
        : await provider.handleRequest(request);
      if (tooLarge.signal.aborted || held.body.length > maxBytes) {
        const refused = jsonErrorResponse(request.requestId, 502, 'answer_too_large', `The upstream's answer is over ${maxBytes} bytes, more than this seller holds.`);
        HELD_ANSWER_TOO_LARGE.add(refused);
        return refused;
      }
      return withExposedBody(request, withHeaders(withoutStreamingMarker(held)), sellerCost);
    }
    // A video download (a retrieval the router recognized, not just the buyer's header)
    // is the provider's own bytes, hashed as they pass; it carries no usage.
    if (streamCallbacks && provider.handleRequestStream) {
      // An event stream is rewritten as it passes. A JSON body can only be rewritten
      // whole, so it is held back and sent as the returned response instead.
      let mode = 'passthrough' as 'events' | 'held' | 'passthrough';
      let events = null as ExposedSseStream | null;
      // A streamed 429 is held back so its upstream body can be replaced before the buyer sees it.
      let heldRateLimit = false;
      const sent: Uint8Array[] = [];
      // A provider that fails mid-stream leaves its last line or event held here: it is sent
      // (rewritten) before the failure, so the buyer has every byte and the error frame follows them.
      const sendHeld = (): void => {
        const rest = events?.flush();
        if (!rest?.length) return;
        sent.push(rest);
        streamCallbacks.onResponseChunk({ requestId: request.requestId, data: rest, done: false });
      };
      const response = await provider.handleRequestStream(request, {
        ...streamCallbacks,
        onResponseStart: (start) => {
          if (start.statusCode === 429) {
            heldRateLimit = true;
            return;
          }
          if (isDownload) return streamCallbacks.onResponseStart(withHeaders(start));
          if (contentTypeOf(start.headers).includes('json')) {
            mode = 'held';
            return;
          }
          if (!isEventStream(request, start)) return streamCallbacks.onResponseStart(withHeaders(start));
          mode = 'events';
          events = new ExposedSseStream(sellerCost);
          const body = start.body?.length ? events.push(start.body) : start.body;
          if (body?.length) sent.push(body);
          streamCallbacks.onResponseStart({ ...withHeaders(start), body });
        },
        onResponseChunk: (chunk) => {
          if (heldRateLimit || mode === 'held') return;
          if (!events) return streamCallbacks.onResponseChunk(chunk);
          const data = chunk.done ? concatBytes([events.push(chunk.data), events.flush()]) : events.push(chunk.data);
          sent.push(data);
          if (!chunk.done && data.length === 0) return;
          return streamCallbacks.onResponseChunk({ ...chunk, data });
        },
      }).catch((err: unknown) => {
        sendHeld();
        throw err;
      });
      // The returned body is what the buyer was sent, so usage and payment read the same bytes.
      if (events) return { ...withHeaders(response), body: concatBytes(sent) };
      if (isDownload) return withHeaders(response);
      // Held JSON goes out as one complete response, which a streaming marker would leave the buyer waiting on.
      const whole = mode === 'held' || heldRateLimit ? withoutStreamingMarker(response) : response;
      return withExposedBody(request, withHeaders(whole), sellerCost);
    }
    const response = withHeaders(await provider.handleRequest(request));
    return isDownload ? response : withExposedBody(request, response, sellerCost);
  }

  /**
   * Tell `provider` whether its answer to `request` reached the buyer's
   * connection (Provider.onResponseDelivered): only an end the connection took,
   * and then sent on with everything before it, did.
   */
  private _reportDelivery(provider: Provider, request: SerializedHttpRequest, mux: ProxyMux, endSent: boolean): void {
    if (!provider.onResponseDelivered) return;
    const report = (delivered: boolean): void => {
      try {
        provider.onResponseDelivered!(request, delivered);
      } catch (err) {
        debugWarn(`[SellerHandler] ${provider.name} onResponseDelivered failed: ${err instanceof Error ? err.message : err}`);
      }
    };
    if (!endSent) {
      report(false);
      return;
    }
    void mux.whenFlushed().then(report, () => report(false));
  }

  /**
   * Why a colony-pool request must not reach its worker, or null: the payment
   * its envelope carries names a channel other than the one it is billed on,
   * or credits a worker more than the auth this seller settles would
   * (SellerPaymentManager.admitWorkerPayment).
   */
  private async _admitWorkerPayment(
    request: SerializedHttpRequest,
    channelId: string,
    buyerPeerId: string,
    paymentMux: PaymentMux,
  ): Promise<string | null> {
    // Not an envelope, or one without a payment: the pool refuses it.
    const carried = envelopePayment(tryParseJsonObject(Buffer.from(request.body).toString('utf-8')));
    if (!carried) return null;
    if (carried.channel.toLowerCase() !== channelId.toLowerCase()) {
      return 'The request carries a payment for another channel than the one it is billed on';
    }
    return this._deps.sellerPaymentManager!.admitWorkerPayment(buyerPeerId, channelId, carried.pay, paymentMux);
  }

  private _sendNeedAuthBestEffort(
    paymentMux: PaymentMux,
    payload: Parameters<PaymentMux['sendNeedAuth']>[0],
    buyerPeerId: string,
    phase: 'budget-catch-up' | 'catch-up-before-wait' | 'post-response' | 'video-delivered',
  ): void {
    try {
      paymentMux.sendNeedAuth(payload);
    } catch (err) {
      debugWarn(
        `[SellerHandler] NeedAuth send skipped (${phase}) for ${buyerPeerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private _sendPaymentRequiredBestEffort(
    paymentMux: PaymentMux,
    payload: Parameters<PaymentMux['sendPaymentRequired']>[0],
    buyerPeerId: string,
    phase: 'missing-session' | 'budget-exhausted',
  ): void {
    try {
      paymentMux.sendPaymentRequired(payload);
    } catch (err) {
      debugWarn(
        `[SellerHandler] PaymentRequired send skipped (${phase}) for ${buyerPeerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private _scheduleMetadataRefresh(): void {
    if (!this._deps.announcer || this._metadataRefreshTimer) {
      return;
    }

    const timer = setTimeout(() => {
      this._metadataRefreshTimer = null;
      const announcer = this._deps.announcer;
      if (!announcer) return;
      void announcer.refreshMetadata().catch((err) => {
        debugWarn(`[SellerHandler] Failed to refresh metadata snapshot: ${err instanceof Error ? err.message : err}`);
      });
    }, METADATA_REFRESH_DEBOUNCE_MS);
    this._metadataRefreshTimer = timer;
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  }

  private _sendResponseAuthBestEffort(
    verificationMux: VerificationMux,
    request: SerializedHttpRequest,
    response: SerializedHttpResponse,
    context: {
      buyerPeerId: string;
      providerName: string;
      advertisedService: string;
      responseStartedAt: number;
      responseCompletedAt: number;
      channelId: string | null;
      /** The request's hash, when its body was hashed already and is no longer held. */
      requestHash?: string;
    },
  ): void {
    try {
      const payload = createResponseAuthPayload({
        request,
        ...(context.requestHash ? { requestHash: context.requestHash } : {}),
        response,
        buyerPeerId: context.buyerPeerId,
        sellerPeerId: this._deps.identity.peerId,
        advertisedService: context.advertisedService,
        provider: context.providerName,
        responseStartedAt: context.responseStartedAt,
        responseCompletedAt: context.responseCompletedAt,
        channelId: context.channelId,
      }, this._deps.identity.wallet);
      verificationMux.sendResponseAuth(payload);
    } catch (err) {
      debugWarn(`[SellerHandler] Failed to send ResponseAuth for ${request.requestId.slice(0, 8)}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

function contentTypeOf(headers: Record<string, string>): string {
  return headerOf(headers, 'content-type').toLowerCase();
}

/**
 * Whether a response is a server-sent event stream: its content type says so,
 * or it is a successful response without one that its provider marked as
 * streaming (HttpRelay streams a typeless response to a request it sent
 * accepting events) or whose request accepts events.
 */
function isEventStream(request: SerializedHttpRequest, response: Pick<SerializedHttpResponse, 'statusCode' | 'headers'>): boolean {
  const contentType = contentTypeOf(response.headers);
  if (contentType) return contentType.includes('text/event-stream');
  if (response.statusCode < 200 || response.statusCode >= 300) return false;
  return headerOf(response.headers, ANTSEED_STREAMING_RESPONSE_HEADER) === '1'
    || headerOf(request.headers, 'accept').toLowerCase().includes('text/event-stream');
}

function withoutStreamingMarker(response: SerializedHttpResponse): SerializedHttpResponse {
  const headers = Object.fromEntries(Object.entries(response.headers).filter(([name]) => name.toLowerCase() !== ANTSEED_STREAMING_RESPONSE_HEADER));
  return { ...response, headers };
}

function headerOf(headers: Record<string, string>, name: string): string {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1] ?? '';
}

/** A whole JSON or event-stream response priced at the seller's own cost, without the upstream's. */
function withExposedBody(request: SerializedHttpRequest, response: SerializedHttpResponse, sellerCost?: SellerCost): SerializedHttpResponse {
  if (!response.body?.length) return response;
  if (isEventStream(request, response)) {
    const events = new ExposedSseStream(sellerCost);
    return { ...response, body: concatBytes([events.push(response.body), events.flush()]) };
  }
  if (!contentTypeOf(response.headers).includes('json')) return response;
  const body = exposedJsonBody(response.body, sellerCost);
  return body === response.body ? response : { ...response, body };
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** What the seller charges for these tokens, in USD: `computeCostUsdc` before rounding to USDC units. */
function tokenCostUsd(usage: ResponseUsage, pricing: ProviderTokenPricing): number {
  const cachedPrice = pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion;
  return (usage.freshInputTokens * pricing.inputUsdPerMillion
    + usage.cachedInputTokens * cachedPrice
    + usage.outputTokens * pricing.outputUsdPerMillion) / 1_000_000;
}
