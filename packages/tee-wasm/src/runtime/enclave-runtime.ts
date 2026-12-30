/**
 * The enclave: two-stage boot, sealed provisioning, attestation, and one signed
 * receipt per request (SPEC sections 3.5, 3.6, 5 and 6).
 *
 * Everything the host OS can see leaves through `EnclaveResponseFrame`s and
 * `EnclaveRequestResult`. Errors thrown from here carry closed codes only,
 * because their text reaches the host as well.
 */
import { randomBytes, type KeyObject } from 'node:crypto';
import {
  ABI_ERR,
  HOST_ABI_VERSION,
  QUOTE_PURPOSE,
  RESPOND_ERROR_CODE,
  policyManifestViolation,
  type AttestationBundleV1,
  type E2eRequestEnvelopeV1,
  type E2eResponseChunkV1,
  type EnclaveConfigDocumentV1,
  type EnclaveSignAlgName,
  type EnvModeInt,
  type HardwareQuoteProvider,
  type Hex32,
  type HostTransformAudit,
  type HostTransformId,
  type PeerIdHex,
  type ProvisioningBundleV1,
  type RespondErrorName,
  type ScrubbedUpstreamErrorCode,
  type SealedCredentialBlobV1,
  type SealedProvisioningBundleV1,
  type TeeExecutionReceiptV1,
  type TlsUpstreamTarget,
  type UpstreamCallProvenanceV1,
  type UpstreamTlsTrustBundle,
  type WasmSandboxErrorCode,
  type WorkloadPolicyManifestV1,
} from '../types.js';
import {
  DuplicateJsonKeyError,
  base64ToBytes,
  bytesToBase64,
  canonicalJcs,
  concatBytes,
  hexToBytes,
  parseJsonBytesStrict,
  sha256Hex,
  sha256JcsHex,
  utf8Bytes,
} from '../crypto/canonical.js';
import {
  computeEgressPolicyHash,
  computeEnclaveInstanceId,
  computeRtmr3EventDigest,
  computeSealedAssetsRootHash,
  computeWorkloadId,
  decryptE2eRequest,
  enclaveSignAlgId,
  encryptE2eResponseChunk,
  generateEnclaveSignKeyPair,
  generateX25519KeyPair,
  hashRequest,
  hashResponse,
  signEnclaveMessage,
  signSecp256k1,
  unsealProvisioningBundle,
  type E2eContext,
  type E2eIdentity,
  type EnclaveSignKeyPair,
  type PlainHttpRequest,
} from '../crypto/keys.js';
import {
  buildAntseedRdV2,
  computeBundleDigest,
  receiptSigningBytes,
  sellerBoundSigningBytes,
} from '../crypto/report-data.js';
import { computeTlsTrustBundleHash } from '../tls/ca-fixtures.js';
import { PinnedEgressClient, PinnedEgressError, type PinnedEgressResult } from '../tls/pinned-egress.js';
import {
  WasmSandboxError,
  type AbiFailure,
  type HostAbiCallbacks,
  type HostCallContext,
  type UpstreamExchange,
  type UpstreamFailure,
} from '../wasm/abi.js';
import { validateAndInstrumentWasm, type InstrumentedWasmModule } from '../wasm/fuel.js';
import { WasmSandbox, type SandboxResult, type WasmSandboxOptions } from '../wasm/sandbox.js';
import {
  computeBillingAudit,
  evaluateAntiDecoy,
  extractDeliveredText,
  type ModelAliasMap,
} from './anti-decoy.js';
import { applyHostTransform } from './host-transforms.js';
import { HARDWARE_SEAL_KEY_BYTES, OAuthCredentialManager, SealedCredentialStore } from './oauth-credentials.js';
import {
  PromptEnvelopeError,
  buildUpstreamPromptEnvelope,
  parseBuyerRequest,
  type ParsedBuyerRequest,
} from './prompt-envelope.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type EnclaveRuntimeErrorCode =
  | 'ERR_WRONG_STATE'
  | 'ERR_LOADER_LOCKED'
  | 'ERR_SEALED_BUNDLE_REJECTED'
  | 'ERR_PROVISIONING_REJECTED'
  | 'ERR_KEY_EXPIRED'
  | 'ERR_E2E_ENVELOPE_REJECTED'
  | 'ERR_REPLAYED_REQUEST'
  | 'ERR_DUPLICATE_JSON_KEY'
  | 'ERR_INVALID_REQUEST';

export class EnclaveRuntimeError extends Error {
  override readonly name = 'EnclaveRuntimeError';
  constructor(readonly code: EnclaveRuntimeErrorCode, reason: string, options?: { cause?: unknown }) {
    super(`${code}: ${reason}`, options);
  }
}

// ---------------------------------------------------------------------------
// Buyer <-> enclave wire
// ---------------------------------------------------------------------------

export type EnclaveWireRequest =
  | { transport: 'e2e'; envelope: E2eRequestEnvelopeV1 }
  /** The host OS terminates the transport and reads everything. */
  | { transport: 'plaintext'; identity: Omit<E2eIdentity, 'sellerPeerId'>; request: PlainHttpRequest };

export type EnclaveResponseFrame =
  | { type: 'head'; statusCode: number; contentType: string; streaming: boolean }
  | { type: 'e2e-chunk'; chunk: E2eResponseChunkV1 }
  | { type: 'plain-chunk'; bytes: Uint8Array }
  /** The definitive status: a stream that failed midway ends with a non-2xx one. */
  | { type: 'end'; statusCode: number }
  | { type: 'receipt'; receipt: TeeExecutionReceiptV1 };

export interface UpstreamTransportFailure {
  upstreamId: string;
  code: ScrubbedUpstreamErrorCode;
  /** Fixed text or a TLS error code, never upstream text. */
  reason: string;
}

/** What the host learns besides the frames. Contains no buyer or upstream content. */
export interface EnclaveRequestResult {
  receipt: TeeExecutionReceiptV1;
  statusCode: number;
  /** Set when the guest was killed. */
  trap?: WasmSandboxErrorCode;
  /** The guest's own return value, when it returned. */
  guestReturnCode?: number;
  /** Calls that ended before a trustworthy response existed, so they have no provenance entry. */
  upstreamFailures: UpstreamTransportFailure[];
}

export interface EnclaveRequestHandler {
  handleRequest(req: EnclaveWireRequest, onFrame: (frame: EnclaveResponseFrame) => void): Promise<EnclaveRequestResult>;
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export type EnclaveState = 'BOOT_INIT' | 'PROVISIONING' | 'SERVING' | 'TERMINATED';

export const RUNTIME_VERSION = 'antseed-enclave-runtime-poc-1';
export const ENCLAVE_KEY_LIFETIME_MS = 86_400_000;
const MAX_IDENTIFIER_BYTES = 256;
const PEER_ID_RE = /^[0-9a-f]{40}$/;
/** Guests address assets by i32. */
const ASSET_ID_RE = /^(?:0|[1-9][0-9]{0,8})$/;

export interface EnclaveRuntimeOptions {
  peerId: PeerIdHex;
  quoteProvider: HardwareQuoteProvider;
  tlsTrustBundle: UpstreamTlsTrustBundle;
  /** Measured floor for the enclave clock, ms since epoch. */
  buildFloorTs: number;
  /**
   * upstreamId -> model aliases. Host-supplied and unmeasured: it decides which
   * calls the audits count as primary, and the buyer recomputes that from its
   * own signed trust manifest.
   */
  modelAliasMaps?: Readonly<Record<string, ModelAliasMap>>;
  /** Untrusted routing: upstreamId -> network address. */
  connectTargets?: Readonly<Record<string, { address: string; port: number }>>;
  enclaveSignAlg?: EnclaveSignAlgName;
  sandbox?: Pick<WasmSandboxOptions, 'sandboxBackend' | 'guestCpuTimeoutMs' | 'wallTimeoutMs'>;
  upstreamTimeoutMs?: number;
  /**
   * 32 bytes that only this machine's TEE can derive, stable across restarts.
   * Copied. Default: random, so sealed credentials end with this instance.
   */
  hardwareSealKey?: Uint8Array;
  /** upstreamId -> the newest sealed credential the host kept. Untrusted. */
  persistedSealedCredentials?: Readonly<Record<string, SealedCredentialBlobV1>>;
  /**
   * upstreamId -> lowest acceptable rotation version. Models a hardware
   * monotonic counter: whoever can lower it can bring back an old credential.
   */
  minCredentialVersions?: Readonly<Record<string, number>>;
  /**
   * Called after every token rotation with ciphertext for the host to store.
   * Returning or resolving confirms storage. If it throws or rejects, the request
   * fails and the next one offers the same blob again.
   */
  onSealedCredential?: (blob: SealedCredentialBlobV1) => Promise<void> | void;
  /** Untrusted routing: upstreamId -> address of its OAuth2 token endpoint. */
  oauthConnectTargets?: Readonly<Record<string, { address: string; port: number }>>;
  /** Refresh this long before expiry. Default 30 s. */
  oauthRefreshSkewMs?: number;
  /**
   * TEST ONLY (RT-20b): the host rolls the enclave clock back after boot. Used
   * for TLS validity and for every timestamp in receipts.
   */
  simulatedEnclaveClockMs?: number;
}

/** Everything that exists only while serving. */
interface ServingState {
  configDoc: EnclaveConfigDocumentV1;
  runtimeConfigHash: Hex32;
  enclaveInstanceId: Hex32;
  policy: WorkloadPolicyManifestV1;
  sandbox: WasmSandbox;
  assets: Readonly<Record<string, string>>;
  egress: PinnedEgressClient;
  credentials: OAuthCredentialManager;
  signKey: EnclaveSignKeyPair;
}

export class EnclaveRuntime implements EnclaveRequestHandler {
  readonly #options: Omit<EnclaveRuntimeOptions, 'hardwareSealKey'>;
  readonly #hardwareSealKey: Uint8Array;
  readonly #trustBundle: UpstreamTlsTrustBundle;
  readonly tlsTrustBundleHash: Hex32;
  #state: EnclaveState = 'BOOT_INIT';
  #loaderLocked = false;
  #sealKey: { privateKey: KeyObject; publicKeyHex: Hex32 } | null = null;
  #serving: ServingState | null = null;
  /** Response keys depend only on these values, so each may be served once (AES-GCM nonce reuse). */
  readonly #seenBuyerEphPubs = new Set<string>();
  readonly #seenRequests = new Set<string>();
  #nextReceiptSeq = 0;

  constructor(options: EnclaveRuntimeOptions) {
    const { hardwareSealKey = randomBytes(HARDWARE_SEAL_KEY_BYTES), ...rest } = options;
    this.#options = rest;
    this.#hardwareSealKey = Uint8Array.from(hardwareSealKey);
    this.#trustBundle = structuredClone(options.tlsTrustBundle);
    this.tlsTrustBundleHash = computeTlsTrustBundleHash(this.#trustBundle);
  }

  get state(): EnclaveState { return this.#state; }
  get loaderLocked(): boolean { return this.#loaderLocked; }
  /** `K_sign` exists only after the workload is locked and measured. */
  get hasSigningKey(): boolean { return this.#serving !== null; }

  /** Tells the host whether to repair its storage or the seller to provision again. Contains no secret. */
  credentialStatus(upstreamId: string) {
    const { credentials } = this.#requireServing();
    return {
      lifecycle: credentials.lifecycleState(upstreamId),
      persistence: credentials.persistenceState(upstreamId),
      rotationVersion: credentials.rotationVersion(upstreamId),
    };
  }

  /** Stage 1: creates `K_seal` and nothing else. */
  boot(): void {
    if (this.#state !== 'BOOT_INIT') throw new EnclaveRuntimeError('ERR_WRONG_STATE', 'already booted');
    this.#sealKey = generateX25519KeyPair();
    this.#state = 'PROVISIONING';
  }

  async getProvisioningQuote(nonce32: Uint8Array) {
    if (this.#state !== 'PROVISIONING' || !this.#sealKey) {
      throw new EnclaveRuntimeError('ERR_WRONG_STATE', 'provisioning quotes exist only in PROVISIONING');
    }
    const { peerId } = this.#options;
    const enclaveEncPubKey = this.#sealKey.publicKeyHex;
    const { tlsTrustBundleHash } = this;
    const quote = await this.#options.quoteProvider.generateQuote(
      buildAntseedRdV2(QUOTE_PURPOSE.PROVISION, nonce32, { peerId, enclaveEncPubKey, tlsTrustBundleHash }),
    );
    return { quote, peerId, enclaveEncPubKey, tlsTrustBundleHash };
  }

  /**
   * Stage 2. A bundle that does not decrypt leaves the enclave waiting; one that
   * decrypts but breaks a rule terminates it. The body has no `await`, so no
   * other call can observe or enter a half-finished transition.
   */
  async provision(sealedBundle: SealedProvisioningBundleV1): Promise<void> {
    const sealKey = this.#sealKey;
    if (this.#state !== 'PROVISIONING' || this.#loaderLocked || !sealKey) {
      throw new EnclaveRuntimeError('ERR_LOADER_LOCKED', `provision() in state ${this.#state}`);
    }
    const { peerId, quoteProvider, buildFloorTs } = this.#options;
    let bundle: ProvisioningBundleV1;
    try {
      bundle = unsealProvisioningBundle({
        sealed: sealedBundle, sealPrivateKey: sealKey.privateKey, peerId, tlsTrustBundleHash: this.tlsTrustBundleHash,
      });
    } catch (error) {
      throw new EnclaveRuntimeError('ERR_SEALED_BUNDLE_REJECTED', 'cannot open the sealed bundle', { cause: error });
    }

    let serving: ServingState;
    let store: SealedCredentialStore | undefined;
    try {
      const module = this.#validateWorkload(bundle);
      const { policyManifest: policy, sealedAssets = {} } = bundle;
      const hashes = {
        executionMode: policy.executionMode,
        wasmModuleHash: module.validated.sha256,
        policyManifestHash: sha256JcsHex(policy),
        sealedAssetsRootHash: computeSealedAssetsRootHash(sealedAssets),
        egressPolicyHash: computeEgressPolicyHash(policy.allowedUpstreams),
      };
      const workloadId = computeWorkloadId(hashes);
      const { connectTargets, oauthConnectTargets, simulatedEnclaveClockMs } = this.#options;
      store = new SealedCredentialStore(this.#hardwareSealKey);
      // The two need each other, but only once requests arrive.
      const credentials: OAuthCredentialManager = new OAuthCredentialManager({
        upstreams: policy.allowedUpstreams.map((id) => this.#upstream(id)),
        credentials: bundle,
        exchange: (grant) => egress.exchangeOAuthToken(grant),
        nowMs: () => egress.enclaveClockMs(),
        refreshSkewMs: this.#options.oauthRefreshSkewMs,
        sealing: {
          store,
          workloadId,
          persistedSealedCredentials: this.#options.persistedSealedCredentials,
          minCredentialVersions: this.#options.minCredentialVersions,
          onSealedCredential: this.#options.onSealedCredential,
        },
      });
      const egress: PinnedEgressClient = new PinnedEgressClient({
        trustBundle: this.#trustBundle,
        credentialManager: credentials,
        buildFloorTs,
        ...(connectTargets ? { connectTargets } : {}),
        ...(oauthConnectTargets ? { oauthConnectTargets } : {}),
        ...(simulatedEnclaveClockMs === undefined ? {} : { simulatedEnclaveClockMs }),
      });
      const sandbox = new WasmSandbox(module, { ...this.#options.sandbox, maxUpstreamCalls: policy.maxUpstreamCalls });

      this.#loaderLocked = true;
      quoteProvider.extendRtmr3(computeRtmr3EventDigest(workloadId));
      const signKey = generateEnclaveSignKeyPair(this.#options.enclaveSignAlg);

      const bootedAtMs = Date.now();
      const configDoc: EnclaveConfigDocumentV1 = Object.freeze({
        version: 1,
        runtimeVersion: RUNTIME_VERSION,
        hostAbiVersion: HOST_ABI_VERSION,
        tlsTrustBundleHash: this.tlsTrustBundleHash,
        egressClass: policy.egressClass,
        workloadId,
        ...hashes,
        allowedUpstreams: [...policy.allowedUpstreams].sort(),
        enclaveSignAlg: signKey.alg,
        enclaveSignPubKey: signKey.publicKeyHex,
        enclaveEncPubKey: sealKey.publicKeyHex,
        peerId,
        ...(bundle.erc8004AgentId === undefined ? {} : { erc8004AgentId: bundle.erc8004AgentId }),
        ...(bundle.sellerContract === undefined ? {} : { sellerContract: bundle.sellerContract }),
        bootedAtMs,
        keyExpiresAtMs: bootedAtMs + ENCLAVE_KEY_LIFETIME_MS,
      });
      serving = {
        configDoc,
        runtimeConfigHash: sha256JcsHex(configDoc),
        enclaveInstanceId: computeEnclaveInstanceId(enclaveSignAlgId(signKey.alg), hexToBytes(signKey.publicKeyHex)),
        policy: Object.freeze(policy),
        sandbox,
        assets: sealedAssets,
        egress,
        credentials,
        signKey,
      };
    } catch (error) {
      store?.wipe();
      this.terminate();
      throw new EnclaveRuntimeError('ERR_PROVISIONING_REJECTED', 'workload violates the enclave policy', { cause: error });
    }
    this.#serving = serving;
    this.#state = 'SERVING';
  }

  #validateWorkload(bundle: ProvisioningBundleV1): InstrumentedWasmModule {
    const { policyManifest: policy, sealedAssets = {} } = bundle;
    const violation = policyManifestViolation(policy);
    if (violation) throw new TypeError(violation);
    if (bundle.executionMode !== policy.executionMode || bundle.egressClass !== policy.egressClass) {
      throw new TypeError('bundle and policy manifest disagree on mode or egress class');
    }
    for (const id of policy.allowedUpstreams) this.#upstream(id);
    for (const [id, content] of Object.entries(sealedAssets)) {
      if (!ASSET_ID_RE.test(id) || typeof content !== 'string') throw new TypeError('assets must map decimal ids to text');
    }
    return validateAndInstrumentWasm(
      base64ToBytes(bundle.wasmBytesB64),
      { executionMode: policy.executionMode, maxMemoryPages: policy.maxMemoryPages },
      BigInt(policy.maxFuel),
    );
  }

  #upstream(id: string): TlsUpstreamTarget {
    const upstream = this.#trustBundle.upstreams.find((u) => u.upstreamId === id);
    if (!upstream) throw new TypeError('upstream is not in the TLS trust bundle');
    return upstream;
  }

  /** Drops all secrets. JavaScript can only wipe byte arrays; the rest is released to the collector. */
  terminate(): void {
    this.#serving?.credentials.wipe();
    this.#hardwareSealKey.fill(0);
    this.#serving?.signKey.privateKey.fill(0);
    this.#serving = null;
    this.#sealKey = null;
    this.#state = 'TERMINATED';
  }

  #requireServing(): ServingState {
    if (this.#state !== 'SERVING' || !this.#serving) {
      throw new EnclaveRuntimeError('ERR_WRONG_STATE', `not serving (state ${this.#state})`);
    }
    return this.#serving;
  }

  // -------------------------------------------------------------------------
  // Attestation
  // -------------------------------------------------------------------------

  /** `sellerPrivKey` is the seller's `peerId` key. It lives outside the enclave in production. */
  async getInteractiveAttestation(challengeNonce32: Uint8Array, sellerPrivKey: Uint8Array): Promise<AttestationBundleV1> {
    const { configDoc, policy, runtimeConfigHash } = this.#requireServing();
    const quote = await this.#options.quoteProvider.generateQuote(buildAntseedRdV2(
      QUOTE_PURPOSE.INTERACTIVE, challengeNonce32, this.#servingIngredients(configDoc, runtimeConfigHash),
    ));
    const evidence = { quoteB64: bytesToBase64(quote), configDoc, policyManifest: policy };
    return structuredClone({
      version: 1 as const,
      ...evidence,
      sellerBoundSignature: signSecp256k1(
        sellerBoundSigningBytes(challengeNonce32, computeBundleDigest(evidence), configDoc.peerId),
        sellerPrivKey,
      ),
    });
  }

  /** For public listings. Algorithm A never accepts it for a session. */
  async getDiscoveryQuote(nonce32: Uint8Array, chainAnchorHash: Hex32): Promise<Uint8Array> {
    const { configDoc, runtimeConfigHash } = this.#requireServing();
    return this.#options.quoteProvider.generateQuote(buildAntseedRdV2(
      QUOTE_PURPOSE.DISCOVERY, nonce32, { ...this.#servingIngredients(configDoc, runtimeConfigHash), chainAnchorHash },
    ));
  }

  #servingIngredients({ peerId, enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey }: EnclaveConfigDocumentV1, runtimeConfigHash: Hex32) {
    return { peerId, enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey, runtimeConfigHash };
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  /**
   * Rejects before any response byte exists when the request is replayed,
   * undecryptable or malformed. Otherwise always resolves with a signed receipt,
   * for failures too.
   */
  async handleRequest(
    req: EnclaveWireRequest,
    onFrame: (frame: EnclaveResponseFrame) => void,
  ): Promise<EnclaveRequestResult> {
    const serving = this.#requireServing();
    if (serving.egress.enclaveClockMs() >= serving.configDoc.keyExpiresAtMs) {
      throw new EnclaveRuntimeError('ERR_KEY_EXPIRED', 'the enclave signing key has expired');
    }
    const opened = this.#openRequest(req);
    const buyer = parseBuyer(opened.request);
    return new RequestExecution({
      serving,
      upstreams: this.#profiles(serving.policy, buyer),
      aliasMapFor: (id) => this.#options.modelAliasMaps?.[id] ?? {},
      upstreamTimeoutMs: this.#options.upstreamTimeoutMs,
      buildFloorTs: this.#options.buildFloorTs,
      takeReceiptSeq: () => this.#nextReceiptSeq++,
      opened,
      buyer,
      sink: new ResponseSink(onFrame, opened.e2e),
    }).run();
  }

  /** Synchronous, so that two copies of one request cannot both pass the replay check. */
  #openRequest(req: EnclaveWireRequest): OpenedRequest {
    let opened: OpenedRequest;
    if (req.transport === 'e2e') {
      if (this.#seenBuyerEphPubs.has(req.envelope.buyerEphPubKey)) {
        throw new EnclaveRuntimeError('ERR_REPLAYED_REQUEST', 'buyer ephemeral key was already served');
      }
      try {
        const { request, context, buyerEphPub } = decryptE2eRequest({
          envelope: req.envelope, enclavePrivateKey: this.#sealKey!.privateKey, expectedSellerPeerId: this.#options.peerId,
        });
        opened = { identity: context, request, e2e: context, buyerEphPubHash: sha256Hex(buyerEphPub) };
      } catch {
        throw new EnclaveRuntimeError('ERR_E2E_ENVELOPE_REJECTED', 'cannot open the E2E request');
      }
    } else {
      opened = { identity: { ...req.identity, sellerPeerId: this.#options.peerId }, request: req.request };
    }

    const { buyerPeerId, channelId, requestId } = opened.identity;
    const isIdentifier = (v: unknown): boolean =>
      typeof v === 'string' && v.length > 0 && utf8Bytes(v).length <= MAX_IDENTIFIER_BYTES;
    if (typeof buyerPeerId !== 'string' || !PEER_ID_RE.test(buyerPeerId) || !isIdentifier(channelId) || !isIdentifier(requestId)) {
      throw new EnclaveRuntimeError('ERR_INVALID_REQUEST', 'malformed request identity');
    }
    // Scoped to the buyer's channel: two buyers may both call a request "req-1".
    const requestKey = canonicalJcs([buyerPeerId, channelId, requestId]);
    if (this.#seenRequests.has(requestKey)) {
      throw new EnclaveRuntimeError('ERR_REPLAYED_REQUEST', 'requestId was already served');
    }
    this.#seenRequests.add(requestKey);
    if (req.transport === 'e2e') this.#seenBuyerEphPubs.add(req.envelope.buyerEphPubKey);
    return opened;
  }

  /** `profile_id` -> upstream, in the seller's policy order. A reseller only gets upstreams that speak the buyer's API. */
  #profiles(policy: WorkloadPolicyManifestV1, buyer: ParsedBuyerRequest): TlsUpstreamTarget[] {
    const upstreams = policy.allowedUpstreams.map((id) => this.#upstream(id));
    return policy.executionMode === 'mode_a_open_reseller'
      ? upstreams.filter((u) => u.apiFormat === buyer.apiFormat)
      : upstreams;
  }
}

interface OpenedRequest {
  identity: E2eIdentity;
  request: PlainHttpRequest;
  e2e?: E2eContext;
  buyerEphPubHash?: Hex32;
}

/** The parser's own messages may quote the buyer's plaintext, so they stay inside. */
function parseBuyer(request: PlainHttpRequest): ParsedBuyerRequest {
  if (request.method !== 'POST') throw new EnclaveRuntimeError('ERR_INVALID_REQUEST', 'only POST is served');
  try {
    return parseBuyerRequest(request.bodyBytes, request.path);
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) {
      throw new EnclaveRuntimeError('ERR_DUPLICATE_JSON_KEY', 'the request body has a duplicate JSON key');
    }
    throw new EnclaveRuntimeError('ERR_INVALID_REQUEST', 'the request body is malformed');
  }
}

// ---------------------------------------------------------------------------
// Response sink
// ---------------------------------------------------------------------------

const EMPTY = new Uint8Array(0);

/** The only path for response bytes out of the enclave: numbers, encrypts and records them. */
class ResponseSink {
  private readonly delivered: Uint8Array[] = [];
  private seq = 0;
  private closed = false;
  startedAtMs: number | undefined;

  constructor(
    private readonly emit: (frame: EnclaveResponseFrame) => void,
    private readonly e2e: E2eContext | undefined,
  ) {}

  get started(): boolean { return this.startedAtMs !== undefined; }
  get deliveredBytes(): Buffer { return concatBytes(...this.delivered); }

  open(statusCode: number, contentType: string, streaming: boolean, nowMs: number): void {
    this.startedAtMs = nowMs;
    this.emit({ type: 'head', statusCode, contentType, streaming });
  }

  write(bytes: Uint8Array, isFinal: boolean): void {
    // A killed guest's upstream call may still deliver data after the final chunk.
    if (this.closed) throw new Error('response sink is closed');
    this.closed = isFinal;
    this.delivered.push(Uint8Array.from(bytes));
    if (this.e2e) this.emit({ type: 'e2e-chunk', chunk: encryptE2eResponseChunk(this.e2e, this.seq++, isFinal, bytes) });
    else if (bytes.length > 0) this.emit({ type: 'plain-chunk', bytes: Uint8Array.from(bytes) });
  }

  finish(statusCode: number, receipt: TeeExecutionReceiptV1): void {
    this.emit({ type: 'end', statusCode });
    this.emit({ type: 'receipt', receipt });
  }

  /** Stops all output without a final chunk, so the buyer sees a truncated response. */
  abandon(): void {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// One request
// ---------------------------------------------------------------------------

interface CallRecord {
  provenance: UpstreamCallProvenanceV1;
  body: Buffer;
  contentType: string;
  text: string;
  usageAuthoritative: boolean;
}

/** Accepted by a `respond_*` call; released only once the guest has returned. */
interface PendingResponse {
  statusCode: number;
  contentType: string;
  body: Uint8Array;
}

interface RequestExecutionInput {
  serving: ServingState;
  upstreams: readonly TlsUpstreamTarget[];
  aliasMapFor: (upstreamId: string) => ModelAliasMap;
  upstreamTimeoutMs: number | undefined;
  buildFloorTs: number;
  takeReceiptSeq: () => number;
  opened: OpenedRequest;
  buyer: ParsedBuyerRequest;
  sink: ResponseSink;
}

const JSON_TYPE = 'application/json';
const SSE_TYPE = 'text/event-stream';
const SYNTHESIZED_CONTENT_TYPES = [JSON_TYPE, 'text/plain', SSE_TYPE];

class RequestExecution {
  private readonly calls: CallRecord[] = [];
  private readonly upstreamFailures: UpstreamTransportFailure[] = [];
  private lastUpstreamError: ScrubbedUpstreamErrorCode | undefined;
  private pending: PendingResponse | undefined;
  /** The upstream call behind the delivered response. */
  private source: CallRecord | undefined;
  private transform: { id: HostTransformId; audit: HostTransformAudit } | undefined;

  constructor(private readonly in_: RequestExecutionInput) {}

  private get service(): string { return this.in_.buyer.canonicalModel; }
  private now(): number { return this.in_.serving.egress.enclaveClockMs(); }

  async run(): Promise<EnclaveRequestResult> {
    const { serving, sink, opened } = this.in_;
    let outcome: SandboxResult | undefined;
    let trap: WasmSandboxError | undefined;
    try {
      outcome = await serving.sandbox.run({
        reqMeta: canonicalJcs(this.guestMeta()),
        reqBody: opened.request.bodyBytes,
        readonlyAssets: serving.assets,
        callbacks: this.callbacks(),
      });
    } catch (error) {
      if (!(error instanceof WasmSandboxError)) {
        sink.abandon();
        throw error;
      }
      trap = error;
    }

    const disposition = outcome?.sinkState === 'COMMITTED' ? outcome.outputDisposition! : 'error_sanitized';
    if (disposition === 'error_sanitized') {
      const statusCode = this.failResponse(outcome, trap);
      return this.conclude(statusCode, disposition, outcome, trap);
    }
    if (sink.started) sink.write(EMPTY, true);
    else this.release(this.pending!);
    return this.conclude(this.pending?.statusCode ?? 200, disposition, outcome, trap);
  }

  private guestMeta() {
    const { buyer, upstreams, aliasMapFor } = this.in_;
    const modelFor = (upstreamId: string | undefined): string => {
      const aliases = upstreamId === undefined ? undefined : aliasMapFor(upstreamId);
      return aliases && Object.hasOwn(aliases, this.service) ? aliases[this.service]![0] ?? this.service : this.service;
    };
    const [primary, fallback] = upstreams.map((u) => u.upstreamId);
    return {
      path: buyer.path,
      stream: buyer.stream,
      model: modelFor(primary),
      upstreamId: primary,
      primaryUpstreamId: primary,
      ...(fallback === undefined ? {} : { fallbackUpstreamId: fallback, fallbackModel: modelFor(fallback) }),
    };
  }

  // -------------------------------------------------------------------------
  // Host callbacks
  // -------------------------------------------------------------------------

  private callbacks(): HostAbiCallbacks {
    return {
      precheckEnvelope: (profileId, env, mode) => {
        const built = this.buildEnvelope(profileId, env, mode, false);
        return typeof built === 'number' ? built : ABI_ERR.OK;
      },
      callUpstreamSealed: (profileId, env, mode, ctx) =>
        this.callUpstream(profileId, env, mode, ctx, { inspectable: false, stream: this.in_.buyer.stream }),
      callUpstreamInspectable: async (profileId, env, mode, ctx) => {
        if (!this.in_.serving.policy.allowInspectableIntermediate) return { ok: false, errno: ABI_ERR.ERR_EPERM };
        // Guests read the body as one JSON document, so SSE is never requested here.
        const outcome = await this.callUpstream(profileId, env, mode, ctx, { inspectable: true, stream: false });
        return outcome.ok ? { ...outcome, body: (outcome.ref as CallRecord).body } : outcome;
      },
      streamUpstreamToBuyer: async (profileId, env, mode, ctx) => {
        const { buyer, sink } = this.in_;
        const outcome = await this.callUpstream(profileId, env, mode, ctx, {
          inspectable: false,
          stream: buyer.stream,
          onChunk: (chunk) => {
            if (!sink.started) sink.open(200, SSE_TYPE, true, this.now());
            sink.write(chunk, false);
          },
        });
        if (outcome.ok) this.acceptVerbatim(outcome.ref as CallRecord);
        return outcome;
      },
      respondFromHandle: (handle) => {
        this.acceptVerbatim(handle.ref as CallRecord);
        return ABI_ERR.OK;
      },
      respondTransformHandle: (handle, opId, meta) => {
        const call = handle.ref as CallRecord;
        const result = applyHostTransform(opId, call.body, call.text, meta);
        if (!result.ok) return result.errno;
        this.source = call;
        this.transform = { id: result.audit.op, audit: result.audit };
        this.pending = { statusCode: 200, contentType: JSON_TYPE, body: result.responseBytes };
        return ABI_ERR.OK;
      },
      respondBytes: (statusCode, headers, body) => {
        const contentType = synthesizedContentType(headers);
        if (contentType === undefined) return ABI_ERR.ERR_INVALID_ARG;
        this.pending = { statusCode, contentType, body };
        return ABI_ERR.OK;
      },
      respondError: (httpStatus, code) => {
        const name = (Object.keys(RESPOND_ERROR_CODE) as RespondErrorName[]).find((n) => RESPOND_ERROR_CODE[n] === code)!;
        this.pending = { statusCode: httpStatus, contentType: JSON_TYPE, body: this.errorBody(name) };
      },
    };
  }

  private acceptVerbatim(call: CallRecord): void {
    this.source = call;
    this.pending = { statusCode: 200, contentType: call.contentType, body: call.body };
  }

  private buildEnvelope(profileId: number, envBytes: Uint8Array, envMode: EnvModeInt, stream: boolean) {
    const upstream = this.in_.upstreams[profileId];
    if (!upstream) return ABI_ERR.ERR_NOT_FOUND;
    try {
      return buildUpstreamPromptEnvelope({
        envBytes,
        envMode,
        buyer: this.in_.buyer,
        advertisedService: this.service,
        policy: this.in_.serving.policy,
        upstream,
        aliasMap: this.in_.aliasMapFor(upstream.upstreamId),
        stream,
      });
    } catch (error) {
      if (error instanceof PromptEnvelopeError) return error.errno;
      throw error;
    }
  }

  private async callUpstream(
    profileId: number,
    envBytes: Uint8Array,
    envMode: EnvModeInt,
    ctx: HostCallContext,
    kind: { inspectable: boolean; stream: boolean; onChunk?: (chunk: Buffer) => void },
  ): Promise<UpstreamExchange | UpstreamFailure> {
    const built = this.buildEnvelope(profileId, envBytes, envMode, kind.stream);
    if (typeof built === 'number') return { ok: false, errno: built };
    const { egress, policy } = this.in_.serving;
    let result: PinnedEgressResult;
    try {
      result = await egress.request({
        upstreamId: built.upstreamId,
        path: built.path,
        bodyBytes: built.bodyBytes,
        stream: kind.stream,
        signal: ctx.signal,
        ...(kind.onChunk ? { onChunk: kind.onChunk } : {}),
        ...(this.in_.upstreamTimeoutMs === undefined ? {} : { timeoutMs: this.in_.upstreamTimeoutMs }),
      });
    } catch (error) {
      if (!(error instanceof PinnedEgressError)) throw error;
      this.lastUpstreamError = error.code;
      this.upstreamFailures.push({ upstreamId: built.upstreamId, code: error.code, reason: error.reason });
      return { ok: false, errno: egressErrno(error.code) };
    }
    // After an abort the receipt may already be signed; it must not change any more.
    if (ctx.signal.aborted) return { ok: false, errno: ABI_ERR.ERR_STREAM_ABORTED };
    this.lastUpstreamError = result.scrubbedErrorCode;

    const isModeA = policy.executionMode.startsWith('mode_a_');
    const upstream = this.in_.upstreams[profileId]!;
    const { tls } = result;
    const record: CallRecord = {
      body: result.body,
      contentType: result.isSse ? SSE_TYPE : JSON_TYPE,
      text: result.extractedText,
      usageAuthoritative: result.usageAuthoritative,
      provenance: {
        callIndex: this.calls.length,
        upstreamId: result.upstreamId,
        upstreamHost: result.upstreamHost,
        upstreamPath: result.upstreamPath,
        httpMethod: result.httpMethod,
        httpStatus: result.httpStatus,
        ...tls,
        requestedModel: built.requestedModel,
        servedModel: result.servedModel,
        upstreamRequestId: result.upstreamRequestId,
        // In Mode B this hash would let anyone test guesses of the private prompt.
        ...(isModeA ? { sanitizedUpstreamReqHash: sha256Hex(built.bodyBytes) } : {}),
        upstreamRespHash: result.upstreamRespHash,
        streamCompletedCleanly: result.streamCompletedCleanly,
        inspectable: kind.inspectable,
        upstreamPrivacyClass: upstream.upstreamPrivacyClass,
        authScheme: result.authScheme,
        credentialClass: result.credentialClass,
        promptBinding: built.promptBinding,
        usage: result.usage,
        ...(result.scrubbedErrorCode ? { scrubbedErrorCode: result.scrubbedErrorCode } : {}),
        startedAtMs: result.startedAtMs,
        completedAtMs: result.completedAtMs,
      },
    };
    this.calls.push(record);
    return {
      ok: true,
      httpStatus: result.httpStatus,
      streamCompletedCleanly: result.streamCompletedCleanly,
      servedModel: result.servedModel,
      ref: record,
    };
  }

  // -------------------------------------------------------------------------
  // Completion
  // -------------------------------------------------------------------------

  private errorBody(code: string, trap?: WasmSandboxErrorCode): Buffer {
    return utf8Bytes(canonicalJcs({
      type: 'error',
      error: { type: 'antseed_error', code, message: code, trap, upstreamErrorCode: this.lastUpstreamError },
    }));
  }

  /** Sends a closed error, whatever the guest had prepared. Returns its status. */
  private failResponse(outcome: SandboxResult | undefined, trap: WasmSandboxError | undefined): number {
    const { sink } = this.in_;
    if (!trap && outcome?.sinkState === 'COMMITTED') {
      this.release(this.pending!); // the guest's own respond_error
      return this.pending!.statusCode;
    }
    const code = trap ? 'WORKLOAD_TRAPPED' : outcome?.sinkState === 'ABORTED' ? 'UPSTREAM_ERROR' : 'NO_RESPONSE';
    const statusCode = 502;
    const body = this.errorBody(code, trap?.code);
    if (sink.started) sink.write(concatBytes(utf8Bytes('event: error\ndata: '), body, utf8Bytes('\n\n')), true);
    else this.release({ statusCode, contentType: JSON_TYPE, body });
    return statusCode;
  }

  private release(response: PendingResponse): void {
    this.in_.sink.open(response.statusCode, response.contentType, false, this.now());
    this.in_.sink.write(response.body, true);
  }

  private conclude(
    statusCode: number,
    disposition: TeeExecutionReceiptV1['outputDisposition'],
    outcome: SandboxResult | undefined,
    trap: WasmSandboxError | undefined,
  ): EnclaveRequestResult {
    const { serving, opened, buyer, sink, aliasMapFor } = this.in_;
    const { configDoc, policy } = serving;
    const upstreamCalls = this.calls.map((c) => c.provenance);
    const succeeded = disposition !== 'error_sanitized';
    const synthesized = disposition === 'wasm_synthesized';
    const source = succeeded && !synthesized ? this.source : undefined;
    const responseBytes = sink.deliveredBytes;
    const deliveredText = synthesized ? extractDeliveredText(responseBytes) : '';

    const unsigned: Omit<TeeExecutionReceiptV1, 'enclaveSignature'> = {
      version: 1,
      requestId: opened.identity.requestId,
      channelId: opened.identity.channelId,
      receiptSeq: this.in_.takeReceiptSeq(),
      buyerPeerId: opened.identity.buyerPeerId,
      sellerPeerId: configDoc.peerId,
      advertisedService: this.service,
      statusCode,
      buyerRequestHash: hashRequest(opened.request),
      buyerResponseHash: hashResponse(responseBytes),
      e2eEncrypted: opened.e2e !== undefined,
      ...(opened.buyerEphPubHash === undefined ? {} : { buyerEphPubHash: opened.buyerEphPubHash }),
      enclaveInstanceId: serving.enclaveInstanceId,
      enclaveSignAlg: configDoc.enclaveSignAlg,
      runtimeConfigHash: serving.runtimeConfigHash,
      workloadId: configDoc.workloadId,
      executionMode: configDoc.executionMode,
      egressClass: configDoc.egressClass,
      wasmModuleHash: configDoc.wasmModuleHash,
      egressPolicyHash: configDoc.egressPolicyHash,
      outputDisposition: disposition,
      ...(source ? { verbatimCallIndex: source.provenance.callIndex } : {}),
      ...(disposition === 'host_audited_transform'
        ? { hostTransformId: this.transform!.id, transformAudit: this.transform!.audit } : {}),
      upstreamCalls,
      ...(synthesized
        ? {
            antiDecoy: evaluateAntiDecoy({
              upstreamCalls,
              responseTexts: this.calls.map((c) => c.text),
              deliveredText,
              advertisedService: this.service,
              aliasMapFor,
              policy,
            }),
          }
        : {}),
      billingAudit: computeBillingAudit({
        policy,
        advertisedService: this.service,
        aliasMapFor,
        outputDisposition: disposition,
        statusCode,
        upstreamCalls,
        ...(source ? { deliveredCall: source.provenance } : {}),
        deliveredTextBytes: utf8Bytes(deliveredText).length,
        buyerVisibleFreshInputTokens: buyer.buyerVisibleFreshInputTokens,
        isUsageAuthoritative: (call) => this.calls[call.callIndex]!.usageAuthoritative,
      }),
      // A guest killed by a timer cannot report its fuel; its full budget is the only safe bound.
      fuelConsumed: Number(outcome?.fuelConsumed ?? trap?.fuelConsumed ?? BigInt(policy.maxFuel)),
      timeAnchor: { source: 'build-floor', anchorTimeMs: this.in_.buildFloorTs },
      responseStartedAtMs: sink.startedAtMs!,
      responseCompletedAtMs: this.now(),
    };
    const { alg, privateKey } = serving.signKey;
    const receipt = { ...unsigned, enclaveSignature: signEnclaveMessage(alg, receiptSigningBytes(unsigned), privateKey) };
    sink.finish(statusCode, receipt);
    return {
      receipt,
      statusCode,
      ...(trap ? { trap: trap.code } : {}),
      ...(outcome ? { guestReturnCode: outcome.returnCode } : {}),
      upstreamFailures: this.upstreamFailures,
    };
  }
}

/**
 * The dispatcher allows a retry after the first two. The rest are refusals by
 * policy or for want of a credential, which a second attempt cannot change.
 */
function egressErrno(code: ScrubbedUpstreamErrorCode): AbiFailure {
  switch (code) {
    case 'UPSTREAM_TLS_FAILED': return ABI_ERR.ERR_UPSTREAM_TLS;
    case 'UPSTREAM_TIMEOUT':
    case 'UPSTREAM_TRUNCATED': return ABI_ERR.ERR_STREAM_ABORTED;
    default: return ABI_ERR.ERR_UPSTREAM_HTTP;
  }
}

/** `{"content-type": <one of three>}` and nothing else: headers must not carry guest text. */
function synthesizedContentType(headers: Uint8Array): string | undefined {
  try {
    const parsed = parseJsonBytesStrict<Record<string, unknown>>(headers);
    const contentType = parsed['content-type'];
    const isClosed = Object.keys(parsed).length === 1 && SYNTHESIZED_CONTENT_TYPES.includes(contentType as string);
    return isClosed ? (contentType as string) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The untrusted host in between
// ---------------------------------------------------------------------------

export interface HostTransportProxyOptions {
  /** Active attack: replaces one frame with any number of frames. */
  tamper?: (frame: EnclaveResponseFrame, index: number) => readonly EnclaveResponseFrame[];
}

/**
 * The seller's host OS on the path between buyer and enclave. Every message
 * crosses it as serialized bytes, all of which it records.
 */
export class HostTransportProxy {
  readonly observedWireBuffers: Buffer[] = [];
  /** Payload bytes per direction, joined so that a needle split across frames is still found. */
  private readonly streams = { toEnclave: [] as Uint8Array[], toBuyer: [] as Uint8Array[] };

  constructor(
    private readonly enclave: EnclaveRequestHandler,
    private readonly options: HostTransportProxyOptions = {},
  ) {}

  async forward(
    request: EnclaveWireRequest,
    deliver: (frame: EnclaveResponseFrame) => void,
  ): Promise<EnclaveRequestResult> {
    const wire = encodeWireRequest(request);
    this.observe('toEnclave', wire);
    let index = 0;
    return this.enclave.handleRequest(decodeWireRequest(wire), (frame) => {
      const frameWire = encodeWireFrame(frame);
      this.observe('toBuyer', frameWire);
      const received = decodeWireFrame(frameWire);
      for (const out of this.options.tamper?.(received, index++) ?? [received]) deliver(out);
    });
  }

  /** Searches for the text as raw, JSON-escaped, hex and base64 (all three alignments) bytes. */
  containsPlaintext(needle: string): boolean {
    if (needle === '') throw new RangeError('empty needle');
    const raw = utf8Bytes(needle);
    const base64Forms = [0, 1, 2].map((shift) => {
      const encoded = concatBytes(Buffer.alloc(shift), raw).toString('base64').replace(/=+$/, '');
      // Characters that also depend on neighbouring bytes are cut from both ends.
      const start = Math.ceil((shift * 8) / 6);
      return encoded.slice(start, Math.floor(((shift + raw.length) * 8) / 6));
    });
    const forms = [needle, JSON.stringify(needle).slice(1, -1), raw.toString('hex'), ...base64Forms].filter((f) => f !== '');
    const haystacks = [...this.observedWireBuffers, concatBytes(...this.streams.toEnclave), concatBytes(...this.streams.toBuyer)];
    return haystacks.some((haystack) => forms.some((form) => haystack.includes(form)));
  }

  private observe(direction: 'toEnclave' | 'toBuyer', wire: Buffer): void {
    this.observedWireBuffers.push(wire);
    const [, payload] = splitWire(wire);
    this.streams[direction].push(payload);
  }
}

/** Wire format: one JSON header line, then raw payload bytes (plaintext transport only). */
function joinWire(header: unknown, payload: Uint8Array = EMPTY): Buffer {
  return concatBytes(utf8Bytes(`${JSON.stringify(header)}\n`), payload);
}
function splitWire(wire: Buffer): [header: Buffer, payload: Buffer] {
  const lf = wire.indexOf(0x0a);
  return [wire.subarray(0, lf), wire.subarray(lf + 1)];
}

function encodeWireRequest(req: EnclaveWireRequest): Buffer {
  if (req.transport === 'e2e') return joinWire(req);
  const { method, path, bodyBytes } = req.request;
  return joinWire({ transport: 'plaintext', identity: req.identity, method, path }, bodyBytes);
}
function decodeWireRequest(wire: Buffer): EnclaveWireRequest {
  const [head, payload] = splitWire(wire);
  const header = parseJsonBytesStrict<
    Extract<EnclaveWireRequest, { transport: 'e2e' }>
    | { transport: 'plaintext'; identity: Omit<E2eIdentity, 'sellerPeerId'>; method: string; path: string }
  >(head);
  if (header.transport === 'e2e') return header;
  const { identity, method, path } = header;
  return { transport: 'plaintext', identity, request: { method, path, bodyBytes: Uint8Array.from(payload) } };
}

function encodeWireFrame(frame: EnclaveResponseFrame): Buffer {
  return frame.type === 'plain-chunk' ? joinWire({ type: frame.type }, frame.bytes) : joinWire(frame);
}
function decodeWireFrame(wire: Buffer): EnclaveResponseFrame {
  const [head, payload] = splitWire(wire);
  const header = parseJsonBytesStrict<EnclaveResponseFrame>(head);
  return header.type === 'plain-chunk' ? { type: 'plain-chunk', bytes: Uint8Array.from(payload) } : header;
}
