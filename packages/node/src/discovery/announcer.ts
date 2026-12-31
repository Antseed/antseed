import type { Identity } from "../p2p/identity.js";
import { signData } from "../p2p/identity.js";
import type { DHTNode } from "./dht-node.js";
import { capabilityTopic, sellerTopics, topicToInfoHash } from "./dht-node.js";
import type { PeerOffering } from "../types/capability.js";
import type { DomainVerificationClaim, DomainVerificationMethod, GithubVerificationClaim, PeerMetadata, PeerVerifications, ProviderAnnouncement, ServiceCapabilities, ServiceHealth, ServicePerformance } from "./peer-metadata.js";
import type { ProviderPricingMatrixEntry } from "@antseed/protocol/peer-pricing";
import { routingOffers, type RoutingProtocol } from "@antseed/protocol/routing";
import { mergeProviderAnnouncements, METADATA_VERSION } from "./peer-metadata.js";
import { announcedNameErrors, announcedNameProblem, providerNameProblems, MAX_PEER_CAPABILITIES } from "./metadata-validator.js";
import { keepServices } from "@antseed/protocol/listing";
import { billableServices, describeProvider } from "./provider-announcement.js";
import {
  MAX_DOMAIN_LENGTH,
  MAX_DOMAIN_VERIFICATION_CLAIMS,
  MAX_GITHUB_REPOSITORY_LENGTH,
  MAX_GITHUB_USERNAME_LENGTH,
  MAX_GITHUB_VERIFICATION_CLAIMS,
  validateMetadata,
} from "./metadata-validator.js";

import type { ServiceApiProtocol } from "../types/service-api.js";
import type { ServiceUnitBillingModelsV1 } from "../types/billing.js";
import { encodeMetadataForSigning, getMetadataCodec, negotiateMetadataVersion, SERVED_METADATA_VERSIONS } from "./metadata-codec.js";
import { getAddress } from "ethers";
import { debugWarn } from "../utils/debug.js";
import { bytesToHex } from "../utils/hex.js";
import type { StakingClient } from "../payments/evm/staking-client.js";
import type { ChannelsClient } from "../payments/evm/channels-client.js";
import type { DHTHealthMonitor } from "./dht-health.js";
import {
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
  CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1,
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  CONNECTION_CAPABILITY_TCP_ENC_V1,
} from "../types/protocol.js";

export interface SellerContractConfig {
  /**
   * On-chain seller contract that fronts this peer (e.g. DiemStakingProxy).
   * Buyers verify the peer→contract binding by calling
   * `sellerContract.isOperator(peerAddress)`. The peer's identity wallet must
   * be an authorized operator on the contract.
   */
  sellerContract: string;
}

export interface AnnouncerConfig {
  identity: Identity;
  dht: DHTNode;
  providers: Array<{
    provider: string;
    services: string[];
    serviceCategories?: Record<string, string[]>;
    serviceApiProtocols?: Record<string, ServiceApiProtocol[]>;
    serviceUnitBillingModels?: ServiceUnitBillingModelsV1;
    serviceCapabilities?: Record<string, ServiceCapabilities>;
    /** Current self health check results per service, read on every refresh. */
    serviceHealth?: () => Record<string, ServiceHealth> | undefined;
    /** Read on every refresh: how each service served buyers lately. */
    servicePerformance?: () => Record<string, ServicePerformance> | undefined;
    maxConcurrency: number;
    /** Runtime availability predicate. Unavailable providers are omitted. */
    isAvailable?: () => boolean;
    /** Why the seller may not announce this provider now: it is left out, and `onNamesDropped` is told. */
    problems?: readonly string[];
    /** Whether the seller answers requests for this routing service now. Absent: as its listing says. */
    offersRouting?: (service: string, protocol: RoutingProtocol) => boolean;
    /** Told the services buyers bill at this provider by name, each time a listing that holds it is served. */
    onListed?: (services: string[]) => void;
    /** Per-instance pricing. Takes precedence over the shared pricing Map. */
    pricing?: ProviderPricingMatrixEntry;
  }>;
  displayName?: string;
  publicAddress?: string;
  /** External ownership claims to include in signed metadata for client verification. */
  verifications?: PeerVerifications;
  region: string;
  pricing: Map<string, ProviderPricingMatrixEntry>;
  offerings?: PeerOffering[];
  stakeAmountUSDC?: number;
  paymentsEnabled?: boolean;
  channelsClient?: ChannelsClient;
  stakingClient?: StakingClient;
  reannounceIntervalMs: number;
  signalingPort: number;
  /** Additional public TCP port to announce alongside the listening port. */
  publicSignalingPort?: number;
  /** Extra peer capability strings to advertise (merged with the built-in set). */
  capabilities?: string[];
  /** Told why providers or services were left out of the listing, when that changes. */
  onNamesDropped?: (message: string) => void;
  /** Optional health monitor — if supplied, announce outcomes are recorded. */
  healthMonitor?: DHTHealthMonitor;
  /**
   * Optional on-chain seller contract (e.g. DiemStakingProxy). When set, the
   * announcer publishes it in metadata; buyers verify the binding via
   * `sellerContract.isOperator(peerAddress)`.
   */
  sellerContract?: SellerContractConfig;
  /** Whether this seller currently supports buyer deposit sweep relaying. */
  relaysSweeps?: boolean;
}

/**
 * Retry schedule when one or more topic announces fail. Short backoffs let
 * a seller recover from transient DHT hiccups before buyers decide the peer
 * has disappeared (buyer staleness cutoff is 30 min).
 */
const ANNOUNCE_RETRY_BACKOFFS_MS = [60_000, 120_000, 300_000, 600_000];

/** Capabilities every announcement carries before the configured extras. */
export function builtinPeerCapabilities(relaysSweeps: boolean): string[] {
  return [
    CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
    CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
    CONNECTION_CAPABILITY_SIGNED_SDP_V1,
    CONNECTION_CAPABILITY_TCP_ENC_V1,
    ...(relaysSweeps ? [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1] : []),
  ];
}

/**
 * Built-in capabilities announced only when the list has room for them, after every other one, so
 * adding one never pushes a seller's metadata past {@link MAX_PEER_CAPABILITIES}: relayed transfers
 * (x402 top-ups), for a seller that relays sweeps.
 */
export function withOptionalPeerCapabilities(capabilities: string[], relaysSweeps: boolean): string[] {
  if (!relaysSweeps || capabilities.length >= MAX_PEER_CAPABILITIES) return capabilities;
  // Compared as the metadata validator compares them, so a configured spelling of the same one is no duplicate.
  const present = capabilities.some((capability) => capability.trim().toLowerCase() === CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1);
  if (!present) capabilities.push(CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1);
  return capabilities;
}

/** One snapshot of the listing: its order, a signed document per metadata version, and what it holds of each provider. */
interface SignedSnapshot {
  seq: number;
  signed: Map<number, PeerMetadata>;
  listed: Array<{ source: AnnouncerConfig["providers"][number]; announcement: ProviderAnnouncement }>;
}

export class PeerAnnouncer {
  private readonly config: AnnouncerConfig;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private retryHandle: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private stopped = false;
  private readonly loadMap: Map<string, number> = new Map();
  private _latestMetadata: PeerMetadata | null = null;
  /** One signed document per served metadata version. */
  private _signedByVersion = new Map<number, PeerMetadata>();
  /** Order in which snapshots were taken, and the one served. */
  private _snapshotSeq = 0;
  private _storedSeq = 0;
  private _droppedNames = "";

  constructor(config: AnnouncerConfig) {
    this.config = config;
  }

  async announce(): Promise<void> {
    this._storeSigned(await this._buildSignedMetadata(true));

    const failures = await this._announceTopics();
    if (failures > 0) {
      this._scheduleRetryAfterFailure(failures);
    } else {
      // Recovered — cancel any pending retry and reset backoff.
      this._cancelRetry();
    }
  }

  /**
   * Refresh signed metadata snapshot without announcing to DHT.
   * Useful for high-frequency fields like current provider load.
   */
  async refreshMetadata(): Promise<void> {
    this._storeSigned(await this._buildSignedMetadata(false));
  }

  /** Serve `signed` unless a newer snapshot is already served: an older build never replaces it. */
  private _storeSigned({ seq, signed, listed }: SignedSnapshot): void {
    if (seq < this._storedSeq) return;
    this._storedSeq = seq;
    this._signedByVersion = signed;
    this._latestMetadata = signed.get(Math.max(...signed.keys())) ?? null;
    const matrices = mergeProviderAnnouncements(listed.map(({ announcement }) => announcement));
    for (const { source, announcement } of listed) source.onListed?.(billableServices(matrices, announcement.provider));
  }

  startPeriodicAnnounce(): void {
    if (this.intervalHandle) {
      return;
    }
    this.stopped = false;
    // Announce immediately, then on interval
    void this.announce().catch((err) => {
      debugWarn(`[Announcer] Initial announce failed: ${err instanceof Error ? err.message : err}`);
    });
    this.intervalHandle = setInterval(() => {
      void this.announce().catch((err) => {
        debugWarn(`[Announcer] Periodic announce failed: ${err instanceof Error ? err.message : err}`);
      });
    }, this.config.reannounceIntervalMs);
  }

  stopPeriodicAnnounce(): void {
    this.stopped = true;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    this._cancelRetry();
  }

  private _cancelRetry(): void {
    if (this.retryHandle) {
      clearTimeout(this.retryHandle);
      this.retryHandle = null;
    }
    this.retryAttempt = 0;
  }

  private _scheduleRetryAfterFailure(failures: number): void {
    if (this.stopped || this.retryHandle) {
      // Already stopped, or a retry is already scheduled — don't arm a new timer.
      return;
    }
    const idx = Math.min(this.retryAttempt, ANNOUNCE_RETRY_BACKOFFS_MS.length - 1);
    const delayMs = Math.min(
      ANNOUNCE_RETRY_BACKOFFS_MS[idx] ?? ANNOUNCE_RETRY_BACKOFFS_MS[ANNOUNCE_RETRY_BACKOFFS_MS.length - 1]!,
      // Never wait longer than the next periodic cycle — the interval will retry anyway.
      this.config.reannounceIntervalMs,
    );
    this.retryAttempt += 1;
    debugWarn(
      `[Announcer] ${failures} topic announce(s) failed; retry #${this.retryAttempt} in ${Math.round(delayMs / 1000)}s`,
    );
    this.retryHandle = setTimeout(() => {
      this.retryHandle = null;
      void this.announce().catch((err) => {
        debugWarn(`[Announcer] Retry announce failed: ${err instanceof Error ? err.message : err}`);
      });
    }, delayMs);
  }

  updateLoad(providerName: string, currentLoad: number): void {
    this.loadMap.set(providerName, currentLoad);
  }

  /** The newest signed metadata document. */
  getLatestMetadata(): PeerMetadata | null {
    return this._latestMetadata;
  }

  /**
   * The signed document to serve a buyer that understands metadata up to
   * `requestedVersion` (undefined when it did not say).
   */
  getMetadataForVersion(requestedVersion: number | undefined): PeerMetadata | null {
    const version = negotiateMetadataVersion(requestedVersion);
    const exact = this._signedByVersion.get(version);
    if (exact) return exact;
    // That version failed to sign: serve the newest older one the buyer still reads.
    const older = [...this._signedByVersion.keys()].filter((signed) => signed < version);
    return older.length > 0 ? this._signedByVersion.get(Math.max(...older)) ?? null : null;
  }

  /** Return the configured seller contract as lowercase 40-hex (no 0x). */
  private _normalizedSellerContract(): string | undefined {
    const cfg = this.config.sellerContract;
    if (!cfg) return undefined;
    return cfg.sellerContract.toLowerCase().replace(/^0x/, "");
  }

  private _normalizedVerifications(): PeerVerifications | undefined {
    const claims = this.config.verifications?.domains ?? [];
    const domains: DomainVerificationClaim[] = [];
    const seen = new Set<string>();
    const methodOrder: DomainVerificationMethod[] = ["dns-txt", "https-well-known"];
    for (const claim of claims) {
      const normalizedDomain = claim.domain.trim().toLowerCase();
      if (!normalizedDomain || normalizedDomain.length > MAX_DOMAIN_LENGTH || seen.has(normalizedDomain)) continue;
      seen.add(normalizedDomain);
      const methods = claim.methods
        ? methodOrder.filter((method) => claim.methods!.includes(method))
        : undefined;
      domains.push({
        domain: normalizedDomain,
        ...(methods && methods.length > 0 ? { methods } : {}),
      });
    }
    // Code-unit sorts (matching the codec) so signed claim order is locale-independent.
    domains.sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));

    const githubClaims = this.config.verifications?.github ?? [];
    const github: GithubVerificationClaim[] = [];
    const seenGithub = new Set<string>();
    for (const claim of githubClaims) {
      const username = claim.username.trim().toLowerCase();
      const repository = claim.repository ? claim.repository.trim().toLowerCase() : "";
      const key = `${username}/${repository}`;
      if (!username || username.length > MAX_GITHUB_USERNAME_LENGTH) continue;
      if (repository.length > MAX_GITHUB_REPOSITORY_LENGTH || seenGithub.has(key)) continue;
      seenGithub.add(key);
      github.push({
        username,
        ...(repository ? { repository } : {}),
      });
    }
    github.sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1
      : (a.repository ?? "") < (b.repository ?? "") ? -1 : (a.repository ?? "") > (b.repository ?? "") ? 1 : 0));

    if (domains.length === 0 && github.length === 0) return undefined;
    return {
      ...(domains.length > 0 ? { domains: domains.slice(0, MAX_DOMAIN_VERIFICATION_CLAIMS) } : {}),
      ...(github.length > 0 ? { github: github.slice(0, MAX_GITHUB_VERIFICATION_CLAIMS) } : {}),
    };
  }

  /**
   * The seller's on-chain channel stats, or null when they are not read this
   * cycle (a refresh reuses the last ones). Empty when the lookup fails.
   */
  private async _onChainReputation(): Promise<{ channelCount?: number; ghostCount?: number } | null> {
    if (!this.config.paymentsEnabled || !this.config.channelsClient || !this.config.stakingClient) return null;
    try {
      // When the peer is fronted by a seller contract (e.g. DiemStakingProxy),
      // the on-chain seller is the proxy — stake and channel stats live under
      // that address, not the peer's wallet.
      const rawSellerAddress = this.config.sellerContract?.sellerContract
        ?? this.config.identity.wallet.address;
      const sellerAddress = getAddress(
        rawSellerAddress.startsWith("0x") ? rawSellerAddress : "0x" + rawSellerAddress,
      );
      const agentId = await this.config.stakingClient.getAgentId(sellerAddress);
      const stats = await this.config.channelsClient.getAgentStats(agentId);
      return { channelCount: stats.channelCount, ghostCount: stats.ghostCount };
    } catch {
      // Channels/staking contract lookup failed — skip on-chain stats for this cycle
      return {};
    }
  }

  /**
   * Sign a snapshot of the current metadata. The on-chain reads come first and
   * the snapshot after them, with nothing awaited in between: providers that
   * change while the reads are pending (a pool's first worker joins) are in it.
   */
  private async _buildSignedMetadata(includeOnChainReputation = true): Promise<SignedSnapshot> {
    const reputation = includeOnChainReputation ? await this._onChainReputation() : null;
    const seq = ++this._snapshotSeq;
    // What a provider offers can change while it runs: a bad name costs that service its place, not every provider the refresh.
    const dropped = new Set<string>();
    const described = this.config.providers
      .filter((source) => source.isAvailable?.() !== false)
      .map((source) => ({
        source,
        announcement: describeProvider(source, source.pricing ?? this.config.pricing.get(source.provider), this.loadMap.get(source.provider) ?? 0),
      }));
    const refused = routingOffers(described.map(({ source, announcement }) => ({ ...announcement, source, announcement })))
      .filter(({ provider: { source }, serviceId, protocol, addressable }) => !addressable || source.offersRouting?.(serviceId, protocol) === false);
    for (const { protocol } of refused) {
      dropped.add(`${protocol} requests are refused: a seller can offer one such service, the one it started with at the same price; they resume once that is so again, or after a restart`);
    }
    const nameProblems = providerNameProblems(described.map(({ source }) => source.provider));
    const named = described.filter(({ source }, i) => {
      const problems = [...(source.problems ?? []), ...nameProblems[i]!];
      for (const problem of problems) dropped.add(problem);
      return problems.length === 0;
    });
    const listed: SignedSnapshot["listed"] = named.flatMap(({ source, announcement }) => {
      const kept = keepServices(announcement, (service) => {
        const problem = announcedNameProblem("Service", service);
        if (problem) dropped.add(`${announcement.provider}: ${problem}`);
        return !problem && !refused.some((offer) => offer.provider.announcement === announcement && offer.serviceId === service);
      });
      return kept ? [{ source, announcement: kept }] : [];
    });
    const providers = listed.map(({ announcement }) => announcement);

    const droppedNames = [...dropped].join("; ");
    const changed = droppedNames !== this._droppedNames;
    this._droppedNames = droppedNames;
    if (droppedNames && changed) {
      try {
        this.config.onNamesDropped?.(droppedNames);
      } catch (err) {
        // A listener's own error must not keep the listing from being refreshed.
        debugWarn(`[Announcer] The listener for dropped names threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const capabilities = builtinPeerCapabilities(this.config.relaysSweeps === true);
    if (this.config.capabilities && this.config.capabilities.length > 0) {
      // Duplicates fail metadata validation.
      for (const capability of this.config.capabilities) {
        if (!capabilities.includes(capability)) capabilities.push(capability);
      }
    }
    withOptionalPeerCapabilities(capabilities, this.config.relaysSweeps === true);

    const timestamp = Date.now();
    const verifications = this._normalizedVerifications();
    let { channelCount: onChainChannelCount, ghostCount: onChainGhostCount } = reputation ?? {};
    if (this.config.paymentsEnabled && !reputation) {
      onChainChannelCount = this._latestMetadata?.onChainChannelCount;
      onChainGhostCount = this._latestMetadata?.onChainGhostCount;
    }

    const sellerContract = this._normalizedSellerContract();

    const latest: PeerMetadata = {
      peerId: this.config.identity.peerId,
      version: METADATA_VERSION,
      ...(this.config.displayName ? { displayName: this.config.displayName } : {}),
      ...(this.config.publicAddress ? { publicAddress: this.config.publicAddress } : {}),
      providers,
      capabilities,
      region: this.config.region,
      timestamp,
      ...(this.config.offerings && this.config.offerings.length > 0 ? { offerings: this.config.offerings } : {}),
      ...(this.config.stakeAmountUSDC != null ? { stakeAmountUSDC: this.config.stakeAmountUSDC } : {}),
      ...(verifications ? { verifications } : {}),
      ...(onChainChannelCount !== undefined ? { onChainChannelCount } : {}),
      ...(onChainGhostCount !== undefined ? { onChainGhostCount } : {}),
      ...(sellerContract ? { sellerContract } : {}),
      signature: "",
    };
    // Each version is signed on its own, so a document that fails (say the
    // newest one grows past the size limit) leaves the others served.
    const signed = new Map<number, PeerMetadata>();
    const failures: string[] = [];
    for (const version of SERVED_METADATA_VERSIONS) {
      try {
        signed.set(version, this._signAndValidateMetadata(getMetadataCodec(version).fromLatest(latest)));
      } catch (err) {
        failures.push(`v${version}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (signed.size === 0) throw new Error(`Invalid metadata snapshot: ${failures.join("; ")}`);
    if (failures.length > 0) debugWarn(`[Announcer] Metadata version not served: ${failures.join("; ")}`);
    return { seq, signed, listed };
  }

  private _signAndValidateMetadata(metadata: PeerMetadata): PeerMetadata {
    const dataToSign = encodeMetadataForSigning(metadata);
    const signature = signData(this.config.identity.wallet, dataToSign);
    const signedMetadata: PeerMetadata = {
      ...metadata,
      signature: bytesToHex(signature),
    };
    const errors = [...validateMetadata(signedMetadata), ...announcedNameErrors(signedMetadata.providers)];
    if (errors.length > 0) {
      throw new Error(`Invalid metadata snapshot: ${errors.map((error) => `${error.field}: ${error.message}`).join("; ")}`);
    }
    return signedMetadata;
  }

  /**
   * Announce the topics that let buyers discover this peer.
   *
   * Topics are intentionally O(1) in the seller's service count. Service
   * filtering is metadata-driven: the signed metadata document carries the
   * full service catalog (`providers[].services`, `providerPricing.services`,
   * `providerServiceCategories`, `providerServiceApiProtocols`), and buyers
   * filter against that after enumeration. Announcing a per-service topic
   * once gave us topic-targeted discovery, but: (a) the proxy never used it,
   * (b) the CLI already filtered metadata-side anyway, (c) the existing
   * "empty service-topic → fall back to wildcard" path made it best-effort,
   * and (d) it grew the announce cycle linearly with services and recreated
   * the K-closest saturation problem on every popular service infohash.
   *
   * All topics are published in parallel — each announce is independent
   * (separate K-closest fan-out per infohash) and they share no state, so
   * sequencing them just slows the reannounce cycle for no benefit.
   */
  private async _announceTopics(): Promise<number> {
    const topics = new Set<string>(sellerTopics(this.config.identity.peerId));

    if (this.config.offerings) {
      for (const offering of this.config.offerings) {
        topics.add(capabilityTopic(offering.capability, offering.name));
        const normalizedCapability = offering.capability.trim().toLowerCase();
        if (normalizedCapability) {
          topics.add(capabilityTopic(normalizedCapability));
        }
      }
    }

    const results = await Promise.allSettled(
      [...topics].map((topic) => this._tryAnnounceTopic(topic)),
    );
    let failures = 0;
    for (const r of results) {
      if (r.status === "rejected" || (r.status === "fulfilled" && !r.value)) {
        failures += 1;
      }
    }
    return failures;
  }

  private async _tryAnnounceTopic(topic: string): Promise<boolean> {
    try {
      const infoHash = topicToInfoHash(topic);
      const ports = new Set([this.config.signalingPort, this.config.publicSignalingPort ?? this.config.signalingPort]);
      await Promise.all([...ports].map((port) => this.config.dht.announce(infoHash, port)));
      this.config.healthMonitor?.recordAnnounce(true);
      return true;
    } catch (err) {
      this.config.healthMonitor?.recordAnnounce(false);
      debugWarn(`[Announcer] Announce failed for ${topic}: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }
}
