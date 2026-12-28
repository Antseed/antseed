import type { Identity } from "../p2p/identity.js";
import { signData } from "../p2p/identity.js";
import type { DHTNode } from "./dht-node.js";
import { capabilityTopic, sellerTopics, topicToInfoHash } from "./dht-node.js";
import type { PeerOffering } from "../types/capability.js";
import type { DomainVerificationClaim, DomainVerificationMethod, GithubVerificationClaim, PeerMetadata, PeerVerifications, ProviderAnnouncement, ServiceCapabilities, ServiceHealth, ServicePerformance } from "./peer-metadata.js";
import type { ProviderPricingMatrixEntry } from "@antseed/protocol/peer-pricing";
import { billedServicePricing } from "@antseed/buyer-core/pricing";
import { METADATA_VERSION } from "./peer-metadata.js";
import { hasExtendedTokenPricing } from "@antseed/protocol/token-pricing";
import { MAX_METADATA_HTTP_RESPONSE_SIZE } from "./http-metadata-resolver.js";
import { MAX_PEER_CAPABILITIES } from "./metadata-validator.js";
import {
  MAX_DOMAIN_LENGTH,
  MAX_DOMAIN_VERIFICATION_CLAIMS,
  MAX_GITHUB_REPOSITORY_LENGTH,
  MAX_GITHUB_USERNAME_LENGTH,
  MAX_GITHUB_VERIFICATION_CLAIMS,
  validateMetadata,
} from "./metadata-validator.js";

import type { ServiceApiProtocol } from "../types/service-api.js";
import { isKnownServiceApiProtocol } from "../types/service-api.js";
import type { ServiceUnitBillingModelsV1 } from "../types/billing.js";
import { encodeMetadataForSigning, getMetadataCodec, negotiateMetadataVersion, SERVED_METADATA_VERSIONS } from "./metadata-codec.js";
import { serviceMap, SIGNATURE_LENGTH } from "./metadata/wire.js";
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
    /** The part of `serviceCapabilities` that is never dropped (see `AntseedNode.registerProvider`). Absent: all of it. */
    configuredCapabilities?: Record<string, ServiceCapabilities>;
    /** Current self health check results per service, read on every refresh. */
    serviceHealth?: () => Record<string, ServiceHealth> | undefined;
    /** Read on every refresh: how each service served buyers lately. */
    servicePerformance?: () => Record<string, ServicePerformance> | undefined;
    maxConcurrency: number;
    /** Runtime availability predicate. Unavailable providers are omitted. */
    isAvailable?: () => boolean;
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The versions, with the newest one's reason: the others nearly always fail for the same one. */
function describeVersions(reasons: Map<number, string>): string {
  const versions = [...reasons.keys()].map((version) => `v${version}`);
  return `${versions.join(", ")}: ${[...reasons.values()].at(-1)}${versions.length > 1 ? ` (${versions.at(-1)})` : ""}.`;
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
  /** The versions warned about since all were last served in full. A busy seller goes over a limit and back many times a minute. */
  private readonly _warnedVersions = new Map<number, "cut" | "not served">();
  private _storedSeq = 0;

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
  private _storeSigned({ seq, signed }: { seq: number; signed: Map<number, PeerMetadata> }): void {
    if (seq < this._storedSeq) return;
    this._storedSeq = seq;
    this._signedByVersion = signed;
    this._latestMetadata = signed.get(Math.max(...signed.keys())) ?? null;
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
  private async _buildSignedMetadata(includeOnChainReputation = true): Promise<{ seq: number; signed: Map<number, PeerMetadata> }> {
    const reputation = includeOnChainReputation ? await this._onChainReputation() : null;
    const seq = ++this._snapshotSeq;
    const providers: ProviderAnnouncement[] = this.config.providers
      .filter((provider) => provider.isAvailable?.() !== false)
      .map((p) => {
        const pricing = p.pricing ?? this.config.pricing.get(p.provider) ?? {
          defaults: {
            inputUsdPerMillion: 0,
            outputUsdPerMillion: 0,
          },
        };
        const providerAnnouncement: ProviderAnnouncement = {
          provider: p.provider,
          // A copy: a provider may change its list in place, and buyers would get the new one under the old signature.
          services: [...p.services],
          defaultPricing: pricing.defaults,
          maxConcurrency: p.maxConcurrency,
          currentLoad: this.loadMap.get(p.provider) ?? 0,
        };
        if (pricing.services) {
          providerAnnouncement.servicePricing = Object.fromEntries(
            Object.entries(pricing.services)
              // A price may be kept for a service that is not on offer now; an extended one would fail the whole document.
              .filter(([service, price]) => p.services.includes(service) || !hasExtendedTokenPricing(price))
              .map(([service, price]) => [service, billedServicePricing(price)]),
          );
        }
        const normalizedServiceCategories = this._normalizeServiceCategories(p.serviceCategories, p.services);
        if (normalizedServiceCategories) {
          providerAnnouncement.serviceCategories = normalizedServiceCategories;
        }
        const normalizedServiceApiProtocols = this._normalizeServiceApiProtocols(p.serviceApiProtocols, p.services);
        if (normalizedServiceApiProtocols) {
          providerAnnouncement.serviceApiProtocols = normalizedServiceApiProtocols;
        }
        const normalizedServiceUnitBillingModels = this._normalizeServiceUnitBillingModels(p.serviceUnitBillingModels, p.services);
        if (normalizedServiceUnitBillingModels) {
          providerAnnouncement.serviceUnitBillingModels = normalizedServiceUnitBillingModels;
        }
        const normalizedServiceCapabilities = this._normalizeServiceCapabilities(p.serviceCapabilities, p.services);
        if (normalizedServiceCapabilities) {
          providerAnnouncement.serviceCapabilities = normalizedServiceCapabilities;
        }
        const normalizedServiceHealth = this._normalizeServiceMeasurements(p.serviceHealth?.(), p.services);
        if (normalizedServiceHealth) {
          providerAnnouncement.serviceHealth = normalizedServiceHealth;
        }
        const normalizedServicePerformance = this._normalizeServiceMeasurements(p.servicePerformance?.(), p.services);
        if (normalizedServicePerformance) {
          providerAnnouncement.servicePerformance = normalizedServicePerformance;
        }
        return providerAnnouncement;
      });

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
    // One that fails is tried again without the capabilities the host filled.
    const signed = new Map<number, PeerMetadata>();
    const trimmed = new Map<number, string>();
    const failures = new Map<number, string>();
    let configuredOnly: PeerMetadata | null | undefined;
    for (const version of SERVED_METADATA_VERSIONS) {
      const sign = (metadata: PeerMetadata) => this._validateAndSignMetadata(getMetadataCodec(version).fromLatest(metadata));
      try {
        signed.set(version, sign(latest));
      } catch (err) {
        if (configuredOnly === undefined) configuredOnly = this._withoutFilledCapabilities(latest);
        try {
          if (!configuredOnly) throw err;
          signed.set(version, sign(configuredOnly));
          trimmed.set(version, errorMessage(err));
        } catch (finalErr) {
          failures.set(version, errorMessage(finalErr));
        }
      }
    }
    this._warnOnNews(trimmed, failures, signed.size === 0);
    if (signed.size === 0) throw new Error(`Invalid metadata snapshot: ${describeVersions(failures)}`);
    return { seq, signed };
  }

  /** Tells the seller what its announcement lacks and what to do, when a version is newly cut or newly not served. */
  private _warnOnNews(trimmed: Map<number, string>, failures: Map<number, string>, nothingSigned: boolean): void {
    if (trimmed.size + failures.size === 0) this._warnedVersions.clear();
    const newlyCut = [...trimmed.keys()].filter((version) => !this._warnedVersions.has(version));
    const newlyNotServed = [...failures.keys()].filter((version) => this._warnedVersions.get(version) !== "not served");
    if (newlyCut.length + newlyNotServed.length === 0) return;
    for (const version of newlyCut) this._warnedVersions.set(version, "cut");
    for (const version of newlyNotServed) this._warnedVersions.set(version, "not served");
    const parts: string[] = [];
    if (nothingSigned && this._signedByVersion.size > 0) {
      // Buyers drop a document of that age, and only a new one renews it.
      parts.push(`This seller's listing couldn't be updated, so buyers get the last valid one until it is 30 minutes old, then no longer find the seller. Metadata ${describeVersions(failures)}`);
    } else if (nothingSigned) {
      parts.push(`This seller can't be announced, so new buyers don't find it. Metadata ${describeVersions(failures)}`);
    } else if (failures.size > 0) {
      parts.push(`Metadata not served, so buyers get an older version, without the services, prices and details only a newer one carries: ${describeVersions(failures)}`);
    }
    if (trimmed.size > 0) {
      parts.push(`Announced without the capabilities filled in from the upstreams at start, because buyers would refuse the full listing: ${describeVersions(trimmed)}`);
    }
    if ([...trimmed.values(), ...failures.values()].some((reason) => /size \d+ exceeds max/.test(reason))) {
      parts.push("Offer fewer services, or set fewer categories, capabilities and context tiers for them.");
    }
    console.warn(`[Announcer] ${parts.join(" ")}`);
  }

  /**
   * `latest` without the capability fields the host filled, or null when it has none.
   * A field that one provider configured stays for every provider of that name, so
   * upstreams that share a name still announce the same.
   */
  private _withoutFilledCapabilities(latest: PeerMetadata): PeerMetadata | null {
    const keyOf = (provider: string, service: string, field: string) => JSON.stringify([provider.toLowerCase(), service, field]);
    const configured = new Set<string>();
    for (const { provider, configuredCapabilities, serviceCapabilities } of this.config.providers) {
      for (const [service, caps] of Object.entries(configuredCapabilities ?? serviceCapabilities ?? {})) {
        // A host may name a field or service it has no value for: that configures nothing.
        for (const [field, value] of Object.entries(caps ?? {})) {
          if (value !== undefined) configured.add(keyOf(provider, service, field));
        }
      }
    }
    let dropped = false;
    const providers = latest.providers.map((announcement) => {
      const kept: Record<string, ServiceCapabilities> = serviceMap();
      for (const [service, caps] of Object.entries(announcement.serviceCapabilities ?? {})) {
        const fields = Object.entries(caps).filter(([field]) => configured.has(keyOf(announcement.provider, service, field)));
        if (fields.length < Object.keys(caps).length) dropped = true;
        kept[service] = Object.fromEntries(fields) as ServiceCapabilities;
      }
      return { ...announcement, serviceCapabilities: this._normalizeServiceCapabilities(kept, announcement.services) };
    });
    return dropped ? { ...latest, providers } : null;
  }

  /** Signs `metadata` when buyers will accept it: a document that is invalid or too large costs no signature. */
  private _validateAndSignMetadata(metadata: PeerMetadata): PeerMetadata {
    // Every signature has the same length, so this has the size of the signed document.
    const unsigned: PeerMetadata = { ...metadata, signature: "0".repeat(SIGNATURE_LENGTH * 2) };
    const errors = validateMetadata(unsigned).map((error) => `${error.field}: ${error.message}`);
    // Buyers download the document as JSON, up to a limit of its own.
    const jsonSize = Buffer.byteLength(JSON.stringify(unsigned));
    if (jsonSize > MAX_METADATA_HTTP_RESPONSE_SIZE) errors.push(`JSON size ${jsonSize} exceeds max ${MAX_METADATA_HTTP_RESPONSE_SIZE}`);
    if (errors.length > 0) throw new Error(errors.join("; "));
    return { ...metadata, signature: bytesToHex(signData(this.config.identity.wallet, encodeMetadataForSigning(metadata))) };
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

  /** Copies of the live per-service measurements (health, performance) for services the provider lists. */
  private _normalizeServiceMeasurements<T extends object>(
    measurements: Record<string, T> | undefined,
    supportedServices: string[],
  ): Record<string, T> | undefined {
    if (!measurements) return undefined;
    const hasWildcardServices = supportedServices.length === 0;
    const supportedServiceSet = new Set(supportedServices);
    const normalized: Record<string, T> = serviceMap();
    for (const [service, measurement] of Object.entries(measurements)) {
      if (!hasWildcardServices && !supportedServiceSet.has(service)) continue;
      normalized[service] = { ...measurement };
    }
    return Object.keys(normalized).length > 0 ? normalized : undefined;
  }

  private _normalizeServiceCategories(
    serviceCategories: Record<string, string[]> | undefined,
    supportedServices: string[],
  ): Record<string, string[]> | undefined {
    if (!serviceCategories) {
      return undefined;
    }

    const hasWildcardServices = supportedServices.length === 0;
    const supportedServiceSet = new Set(supportedServices);
    const normalized: Record<string, string[]> = serviceMap();
    for (const [service, categories] of Object.entries(serviceCategories)) {
      if (!hasWildcardServices && !supportedServiceSet.has(service)) {
        continue;
      }
      const deduped = Array.from(
        new Set(
          categories
            .map((category) => category.trim().toLowerCase())
            .filter((category) => category.length > 0),
        ),
      );
      if (deduped.length === 0) {
        continue;
      }
      normalized[service] = deduped;
    }

    return Object.keys(normalized).length > 0 ? normalized : undefined;
  }

  private _normalizeServiceApiProtocols(
    serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
    supportedServices: string[],
  ): Record<string, ServiceApiProtocol[]> | undefined {
    if (!serviceApiProtocols) {
      return undefined;
    }

    const hasWildcardServices = supportedServices.length === 0;
    const supportedServiceSet = new Set(supportedServices);
    const normalized: Record<string, ServiceApiProtocol[]> = serviceMap();
    for (const [service, protocols] of Object.entries(serviceApiProtocols)) {
      if (!hasWildcardServices && !supportedServiceSet.has(service)) {
        continue;
      }
      const deduped = Array.from(
        new Set(
          protocols
            .map((protocol) => protocol.trim().toLowerCase())
            .filter((protocol): protocol is ServiceApiProtocol => isKnownServiceApiProtocol(protocol)),
        ),
      );
      if (deduped.length === 0) {
        continue;
      }
      normalized[service] = deduped;
    }

    return Object.keys(normalized).length > 0 ? normalized : undefined;
  }

  private _normalizeServiceUnitBillingModels(
    serviceUnitBillingModels: ServiceUnitBillingModelsV1 | undefined,
    supportedServices: string[],
  ): ServiceUnitBillingModelsV1 | undefined {
    if (!serviceUnitBillingModels) {
      return undefined;
    }

    const hasWildcardServices = supportedServices.length === 0;
    const supportedServiceSet = new Set(supportedServices);
    const normalized: ServiceUnitBillingModelsV1 = serviceMap();
    for (const [service, protocolModels] of Object.entries(serviceUnitBillingModels)) {
      if (!hasWildcardServices && !supportedServiceSet.has(service)) {
        continue;
      }
      const entries = Object.entries(protocolModels)
        .filter(([protocol, model]) => isKnownServiceApiProtocol(protocol) && model?.version === 1 && Array.isArray(model.components));
      if (entries.length === 0) {
        continue;
      }
      normalized[service] = Object.fromEntries(entries) as ServiceUnitBillingModelsV1[string];
    }

    return Object.keys(normalized).length > 0 ? normalized : undefined;
  }

  private _normalizeServiceCapabilities(
    serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
    supportedServices: string[],
  ): Record<string, ServiceCapabilities> | undefined {
    if (!serviceCapabilities) {
      return undefined;
    }

    const hasWildcardServices = supportedServices.length === 0;
    const supportedServiceSet = new Set(supportedServices);
    const normalized: Record<string, ServiceCapabilities> = serviceMap();
    for (const [service, caps] of Object.entries(serviceCapabilities)) {
      if (!hasWildcardServices && !supportedServiceSet.has(service)) {
        continue;
      }
      if (!caps || typeof caps !== "object" || Object.keys(caps).length === 0) {
        continue;
      }
      normalized[service] = caps;
    }

    return Object.keys(normalized).length > 0 ? normalized : undefined;
  }
}
