/**
 * The seller, the buyer and the trust root, wired together for the demo and the
 * tests. Holds keys that no single party would hold in production.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BADGE_TIER_ORDER,
  DEFAULT_MAX_OUTPUT_LENGTH_RATIO_BPS,
  DEFAULT_MIN_SHINGLE_OVERLAP_BPS,
  MODE_CAPABILITIES,
  claimPassed,
  resolveUpstreamAuthPolicy,
  type AntseedTeeTrustManifest,
  type AttestationBundleV1,
  type EnclaveSession,
  type ExecutionMode,
  type NeedAuthClaim,
  type OAuthTokenEndpointConfig,
  type PeerIdHex,
  type SessionClaimId,
  type TeeBadgeTier,
  type TeeBadgeVerdict,
  type TeeExecutionReceiptV1,
  type TlsUpstreamTarget,
  type UpstreamAuthPolicy,
  type UpstreamCredential,
  type UpstreamTlsTrustBundle,
  type WorkloadPolicyManifestV1,
} from './types.js';
import { bytesToBase64, bytesToHex, concatBytes, sha256Hex, utf8Bytes } from './crypto/canonical.js';
import { SimulatedTdxAuthority, SimulatedTdxQuoteProvider, type SimulatedTdxQuoteProviderOptions } from './crypto/hardware-quote.js';
import {
  E2eResponseDecryptor,
  encryptE2eRequest,
  generateSecp256k1KeyPair,
  sealProvisioningBundle,
  type Secp256k1KeyPair,
} from './crypto/keys.js';
import { computeTlsTrustBundleHash, type CertificateCredential } from './tls/ca-fixtures.js';
import {
  EnclaveRuntime,
  HostTransportProxy,
  type EnclaveRequestResult,
  type EnclaveResponseFrame,
  type EnclaveRuntimeOptions,
  type EnclaveWireRequest,
} from './runtime/enclave-runtime.js';
import type { ModelAliasMap } from './runtime/anti-decoy.js';
import { evaluateTeeBadge } from './verifier/badge-evaluator.js';
import { verifyExecutionReceipt, type ReceiptContext, type ReceiptVerificationResult } from './verifier/receipt-verifier.js';
import { verifyEnclaveSession, verifyProvisioningQuote, type SessionVerificationResult } from './verifier/session-verifier.js';
import {
  TrustManifestStore,
  sessionTrustViolation,
  signTrustManifest,
  type TrustManifestVerdict,
  type UnsignedTrustManifest,
} from './verifier/trust-manifest.js';

export const OPUS = 'claude-opus-4-6';
export const HAIKU = 'claude-haiku-4-5';
/** A service sold under its own name and served by either provider. */
export const FRONTIER_SERVICE = 'antseed-frontier';
export const FRONTIER_FALLBACK_MODEL = 'gpt-5.5';
export const API_KEYS = { anthropic: 'sk-ant-SUPERSECRET-anthropic-0001', openai: 'sk-SUPERSECRET-openai-0002' } as const;

const HOUR_MS = 3_600_000;

export const GUEST_NAMES = [
  'mode_a_reseller', 'mode_a_router', 'mode_b_private_agent', 'mode_b_host_transform', 'mode_b_private_synth',
] as const;
export type GuestName = (typeof GUEST_NAMES)[number];

/** The compiled Zig guest. */
export function guestWasm(name: GuestName): Uint8Array {
  return readFileSync(fileURLToPath(new URL(`../guests/dist/${name}.wasm`, import.meta.url)));
}

type ConnectTargets = NonNullable<EnclaveRuntimeOptions['connectTargets']>;

// ---------------------------------------------------------------------------
// Trust root
// ---------------------------------------------------------------------------

export interface PocWorld {
  trustBundle: UpstreamTlsTrustBundle;
  connectTargets: ConnectTargets;
  oauthConnectTargets: ConnectTargets;
  authority: SimulatedTdxAuthority;
  pck: CertificateCredential;
  seller: Secp256k1KeyPair;
  buildFloorTs: number;
  modelAliasMaps: Record<string, Record<string, string[]>>;
  rootSigners: Secp256k1KeyPair[];
  trustedRootSigners: string[];
  unsignedManifest: UnsignedTrustManifest;
  trustManifest: AntseedTeeTrustManifest;
}

/** The manifest entry carries the measured rules, without the root certificate that only the enclave needs. */
function manifestAuthPolicy(u: TlsUpstreamTarget): UpstreamAuthPolicy {
  const { allowedAuthSchemes, credentialClass, enforcesStatelessStoreFalse, fixedHeaders, oauthTokenEndpoint } = u;
  const { rootCertPem: _measuredOnly, ...endpoint } = oauthTokenEndpoint ?? {};
  return {
    ...(allowedAuthSchemes ? { allowedAuthSchemes } : {}),
    ...(credentialClass ? { credentialClass } : {}),
    ...(enforcesStatelessStoreFalse === undefined ? {} : { enforcesStatelessStoreFalse }),
    ...(fixedHeaders ? { fixedHeaders } : {}),
    ...(oauthTokenEndpoint ? { oauthTokenEndpoint: endpoint as OAuthTokenEndpointConfig } : {}),
  };
}

export function createWorld(
  trustBundle: UpstreamTlsTrustBundle, connectTargets: ConnectTargets, oauthConnectTargets: ConnectTargets = {},
): PocWorld {
  const now = Date.now();
  const authority = SimulatedTdxAuthority.create();
  const pck = authority.issuePck();
  const image = new SimulatedTdxQuoteProvider({ authority, pck }).getMeasurements();
  // Early enough for RT-20b's rolled-back clock, which must fail on the certificate instead.
  const buildFloorTs = now - 72 * HOUR_MS;
  const modelAliasMaps: PocWorld['modelAliasMaps'] = {
    anthropic: { [FRONTIER_SERVICE]: [OPUS] },
    openai: { [FRONTIER_SERVICE]: [FRONTIER_FALLBACK_MODEL] },
  };
  const rootSigners = [generateSecp256k1KeyPair(), generateSecp256k1KeyPair(), generateSecp256k1KeyPair()];
  const unsignedManifest: UnsignedTrustManifest = {
    version: 1,
    manifestGeneration: 1,
    hardwareRootCaPem: authority.rootCaPem,
    approvedRuntimeImages: [{
      mrtd: bytesToHex(image.mrTd),
      rtmr0: bytesToHex(image.rtMr0),
      rtmr1: bytesToHex(image.rtMr1),
      rtmr2: bytesToHex(image.rtMr2),
      tlsTrustBundleHash: computeTlsTrustBundleHash(trustBundle),
      buildFloorTs,
      status: 'active',
    }],
    approvedModeAWasmModules: [
      { wasmModuleHash: sha256Hex(guestWasm('mode_a_reseller')), executionMode: 'mode_a_open_reseller', status: 'active' },
      { wasmModuleHash: sha256Hex(guestWasm('mode_a_router')), executionMode: 'mode_a_open_logic', status: 'active' },
    ],
    approvedUpstreams: trustBundle.upstreams.map((u) => ({
      upstreamId: u.upstreamId,
      host: u.host,
      allowedPaths: u.allowedPaths,
      issuerSpkiPins: u.issuerSpkiPins,
      minSctCount: u.minSctCount,
      allowedCtLogIds: u.allowedCtLogIds,
      modelAliasMap: modelAliasMaps[u.upstreamId] ?? {},
      ...manifestAuthPolicy(u),
      status: 'active',
    })),
    revokedEnclaveKeys: [],
    validFromMs: now - HOUR_MS,
    validUntilMs: now + 24 * HOUR_MS,
  };
  return {
    trustBundle,
    connectTargets,
    oauthConnectTargets,
    authority,
    pck,
    seller: generateSecp256k1KeyPair(),
    buildFloorTs,
    modelAliasMaps,
    rootSigners,
    trustedRootSigners: rootSigners.map((s) => s.publicKeyHex),
    unsignedManifest,
    trustManifest: signTrustManifest(unsignedManifest, rootSigners.slice(0, 2)),
  };
}

// ---------------------------------------------------------------------------
// Seller
// ---------------------------------------------------------------------------

export interface EnclaveSpec {
  mode: ExecutionMode;
  wasm: Uint8Array;
  policy?: Partial<WorkloadPolicyManifestV1>;
  sealedAssets?: Record<string, string>;
  /** Default: `API_KEYS`, except where `upstreamCredentials` has an entry. */
  upstreamApiKeys?: Record<string, string>;
  upstreamCredentials?: Record<string, UpstreamCredential>;
  /** Overrides on the measured TD. */
  td?: Partial<Omit<SimulatedTdxQuoteProviderOptions, 'authority'>>;
  runtime?: Partial<Pick<
    EnclaveRuntimeOptions,
    'connectTargets' | 'sandbox' | 'simulatedEnclaveClockMs' | 'enclaveSignAlg' | 'upstreamTimeoutMs'
    | 'hardwareSealKey' | 'persistedSealedCredentials' | 'minCredentialVersions' | 'onSealedCredential'
    | 'oauthConnectTargets' | 'oauthRefreshSkewMs'
  >> & { modelAliasMaps?: Record<string, ModelAliasMap> };
}

export function defaultPolicy(mode: ExecutionMode, overrides: Partial<WorkloadPolicyManifestV1> = {}): WorkloadPolicyManifestV1 {
  const capability = MODE_CAPABILITIES[mode];
  return {
    version: 1,
    name: `poc-${mode}`,
    workloadVersion: '1.0.0',
    executionMode: mode,
    egressClass: mode.startsWith('mode_b_') ? 'sealed_kb_plus_canonical_llm' : 'canonical_llm_only',
    billingContract: mode.startsWith('mode_b_') ? 'margin_in_rate' : 'exact_upstream_usage',
    allowedUpstreams: ['anthropic'],
    allowInspectableIntermediate: capability.allowedHostImports.includes('upstream_call_inspectable'),
    maxUpstreamCalls: capability.maxUpstreamCalls,
    maxInjectedSystemBytes: 8192,
    maxInjectedContextBytes: 32768,
    maxTotalInjectedBytes: 40960,
    maxOverheadTokens: 0,
    maxOutputLengthRatioBps: DEFAULT_MAX_OUTPUT_LENGTH_RATIO_BPS,
    minShingleOverlapBps: DEFAULT_MIN_SHINGLE_OVERLAP_BPS,
    maxFuel: Number(capability.maxFuel),
    maxMemoryPages: capability.maxMemoryPages,
    ...overrides,
  };
}

export interface BootedEnclave {
  runtime: EnclaveRuntime;
  quoteProvider: SimulatedTdxQuoteProvider;
  /** Seals the workload to this enclave, after checking its stage-1 quote. */
  seal: (options?: { skipQuoteCheck?: boolean }) => ReturnType<typeof sealFor>;
}

async function sealFor(world: PocWorld, spec: EnclaveSpec, runtime: EnclaveRuntime, skipQuoteCheck: boolean) {
  const nonce32 = randomBytes(32);
  const stage1 = await runtime.getProvisioningQuote(nonce32);
  if (!skipQuoteCheck) await verifyProvisioningQuote({ ...world, ...stage1, nonce32 });
  const policyManifest = defaultPolicy(spec.mode, spec.policy);
  const { upstreamCredentials } = spec;
  const upstreamApiKeys = spec.upstreamApiKeys
    ?? Object.fromEntries(Object.entries(API_KEYS).filter(([id]) => !Object.hasOwn(upstreamCredentials ?? {}, id)));
  return sealProvisioningBundle({
    peerId: stage1.peerId,
    enclaveEncPubKey: stage1.enclaveEncPubKey,
    tlsTrustBundleHash: stage1.tlsTrustBundleHash,
    bundle: {
      executionMode: policyManifest.executionMode,
      egressClass: policyManifest.egressClass,
      wasmBytesB64: bytesToBase64(spec.wasm),
      policyManifest,
      ...(spec.sealedAssets ? { sealedAssets: spec.sealedAssets } : {}),
      upstreamApiKeys,
      ...(upstreamCredentials ? { upstreamCredentials } : {}),
    },
  });
}

/** Stage 1 only. */
export function bootEnclave(world: PocWorld, spec: EnclaveSpec): BootedEnclave {
  const quoteProvider = new SimulatedTdxQuoteProvider({ authority: world.authority, pck: world.pck, ...spec.td });
  const runtime = new EnclaveRuntime({
    peerId: world.seller.peerId,
    quoteProvider,
    tlsTrustBundle: world.trustBundle,
    buildFloorTs: world.buildFloorTs,
    modelAliasMaps: world.modelAliasMaps,
    connectTargets: world.connectTargets,
    oauthConnectTargets: world.oauthConnectTargets,
    ...spec.runtime,
  });
  runtime.boot();
  return { runtime, quoteProvider, seal: (o) => sealFor(world, spec, runtime, o?.skipQuoteCheck ?? false) };
}

/** Both stages. A TD that the seller itself would refuse is provisioned anyway: the seller is the attacker. */
export async function launchEnclave(world: PocWorld, spec: EnclaveSpec): Promise<BootedEnclave> {
  const booted = bootEnclave(world, spec);
  await booted.runtime.provision(await booted.seal({ skipQuoteCheck: spec.td !== undefined }));
  return booted;
}

// ---------------------------------------------------------------------------
// Buyer
// ---------------------------------------------------------------------------

/** What a buyer insists on before a prompt leaves its machine. */
export interface BuyerPolicy {
  /** Refuse plaintext transport. */
  requireE2e?: boolean;
  /** The weakest tier this session may be able to earn. */
  minTier?: TeeBadgeTier;
  requireFullTe?: boolean;
  /** The prompt may be readable only inside the enclave and by the upstream. Implies E2E. */
  requireNodeConfidential?: boolean;
}

export interface BuyerClientOptions {
  policy?: BuyerPolicy;
  /** Default: `Date.now`. */
  clock?: () => number;
  /** Share one store between sessions so that a manifest rollback is noticed across them. */
  manifestStore?: TrustManifestStore;
}

export type SessionDenialReason =
  | 'session_not_verified'
  | 'seller_peer_id_mismatch'
  | 'confidential_transport_required'
  | 'node_confidentiality_unavailable'
  | 'full_te_required'
  | 'min_tier_unmet'
  /** From `sessionTrustViolation`. */
  | (string & {});

/** Thrown before anything is encrypted or sent. */
export class SessionUnusableError extends Error {
  override readonly name = 'SessionUnusableError';
  constructor(readonly reason: SessionDenialReason, detail?: string) {
    super(detail === undefined ? reason : `${reason}: ${detail}`);
  }
}

const REQUIRED_SESSION_CLAIMS: readonly SessionClaimId[] = [
  'seller-node-tee-genuine', 'seller-node-measured-runtime', 'seller-enclave-key-bound', 'seller-wasm-policy', 'seller-bound',
];

export interface BuyerRequestOptions {
  body: unknown;
  path?: string;
  requestId?: string;
  /** Default true. */
  e2e?: boolean;
  /** The seller this prompt is meant for; defaults to the seller the buyer connected to. */
  sellerPeerId?: PeerIdHex;
  needAuth?: NeedAuthClaim;
  /** The service the buyer picked; defaults to the body's `model`. */
  advertisedService?: string;
  /** Default true: an error answer earns no badge. */
  expectSuccess2xx?: boolean;
  /** Default: a new passive proxy. */
  proxy?: HostTransportProxy;
  onPlaintext?: (chunk: Buffer) => void;
}

export interface BuyerOutcome {
  requestId: string;
  statusCode: number;
  contentType: string;
  responseBytes: Buffer;
  text: string;
  /** What the seller's host delivered; it may have been stripped or replaced. */
  receipt: TeeExecutionReceiptV1 | undefined;
  verification: ReceiptVerificationResult;
  badge: TeeBadgeVerdict;
  verifyMs: number;
  /** Why the encrypted transport failed, if it did. */
  transportError?: string;
  /** Host-side diagnostics. A real buyer does not get these. */
  host: EnclaveRequestResult;
  proxy: HostTransportProxy;
  ctx: ReceiptContext;
}

export class BuyerClient {
  readonly keys: Secp256k1KeyPair = generateSecp256k1KeyPair();
  readonly channelId = `channel-${randomBytes(8).toString('hex')}`;
  attestation!: SessionVerificationResult;

  readonly manifestStore: TrustManifestStore;
  private readonly policy: BuyerPolicy;
  private readonly clock: () => number;

  /** Throws `TrustRootConfigError` for unusable root signers. */
  private constructor(
    private readonly world: PocWorld,
    private readonly runtime: EnclaveRuntime,
    options: BuyerClientOptions,
  ) {
    this.manifestStore = options.manifestStore ?? new TrustManifestStore(world.trustedRootSigners);
    this.policy = options.policy ?? {};
    this.clock = options.clock ?? Date.now;
  }

  /** Runs Algorithm A with a fresh nonce. The result may be a failure. */
  static async connect(
    world: PocWorld,
    runtime: EnclaveRuntime,
    tamper: (bundle: AttestationBundleV1) => AttestationBundleV1 = (b) => b,
    options: BuyerClientOptions = {},
  ): Promise<BuyerClient> {
    const client = new BuyerClient(world, runtime, options);
    const challengeNonce32 = randomBytes(32);
    const bundle = tamper(await runtime.getInteractiveAttestation(challengeNonce32, world.seller.privateKey));
    client.attestation = await verifyEnclaveSession({
      ...world, bundle, challengeNonce32, peerId: world.seller.peerId, manifestStore: client.manifestStore, nowMs: client.clock(),
    });
    return client;
  }

  get session(): EnclaveSession {
    const { session, failureReason } = this.attestation;
    if (!session) throw new Error(`no verified session: ${failureReason ?? 'unknown'}`);
    return session;
  }

  /** The badge when the seller offers receipts but this session did not verify, or none has arrived. */
  badgeWithoutReceipt(receiptExpected: boolean): TeeBadgeVerdict {
    const { session } = this.attestation;
    return evaluateTeeBadge({
      session: this.attestation,
      receiptExpected,
      sessionViolation: session && sessionTrustViolation(session, this.manifestStore.current, this.clock()),
    });
  }

  /** Takes effect for the open session at once: at the next send and at the next receipt. */
  updateTrustManifest(manifest: AntseedTeeTrustManifest): TrustManifestVerdict {
    return this.manifestStore.accept(manifest, this.clock());
  }

  /**
   * The only way to a session a prompt may be sent on. Everything a receipt would
   * later be refused for, and that is known now, is refused here first: a badge
   * that turns red after the prompt has leaked is too late.
   */
  requireUsableSession(opts: Pick<BuyerRequestOptions, 'e2e' | 'sellerPeerId'> = {}): EnclaveSession {
    const { ok, session, claims, failureReason } = this.attestation;
    if (!ok || !session || !REQUIRED_SESSION_CLAIMS.every((id) => claimPassed(claims, id))) {
      throw new SessionUnusableError('session_not_verified', failureReason);
    }
    const violation = sessionTrustViolation(session, this.manifestStore.current, this.clock());
    if (violation !== undefined) throw new SessionUnusableError(violation);
    if ((opts.sellerPeerId ?? this.world.seller.peerId) !== session.peerId) {
      throw new SessionUnusableError('seller_peer_id_mismatch');
    }

    const { requireE2e, requireNodeConfidential, requireFullTe, minTier } = this.policy;
    if (opts.e2e === false && (requireE2e || requireNodeConfidential)) {
      throw new SessionUnusableError('confidential_transport_required');
    }
    if (requireNodeConfidential && session.egressClass === 'external_tools') {
      throw new SessionUnusableError('node_confidentiality_unavailable', session.egressClass);
    }
    // Any allowed upstream may be the one that serves this prompt.
    const withHistory = session.approvedUpstreams.find((u) => {
      const { credentialClass, enforcesStateless } = resolveUpstreamAuthPolicy(u);
      return credentialClass === 'consumer_oauth' || !enforcesStateless;
    });
    if (requireNodeConfidential && withHistory) {
      throw new SessionUnusableError('node_confidentiality_unavailable', `${withHistory.upstreamId} may keep an account history`);
    }
    const { badgeTier, fullTeVerified } = MODE_CAPABILITIES[session.executionMode];
    if (requireFullTe && !fullTeVerified) throw new SessionUnusableError('full_te_required', session.executionMode);
    if (minTier !== undefined && BADGE_TIER_ORDER.indexOf(badgeTier) < BADGE_TIER_ORDER.indexOf(minTier)) {
      throw new SessionUnusableError('min_tier_unmet', `${badgeTier} is below ${minTier}`);
    }
    return session;
  }

  /** Throws `SessionUnusableError`. */
  buildRequest(options: BuyerRequestOptions) {
    const session = this.requireUsableSession(options);
    const request = {
      method: 'POST',
      path: options.path ?? '/v1/messages',
      bodyBytes: typeof options.body === 'string' ? utf8Bytes(options.body) : utf8Bytes(JSON.stringify(options.body)),
    };
    const requestId = options.requestId ?? `req-${randomBytes(8).toString('hex')}`;
    const identity = { buyerPeerId: this.keys.peerId, channelId: this.channelId, requestId };
    if (options.e2e === false) {
      const wire: EnclaveWireRequest = { transport: 'plaintext', identity, request };
      return { wire, requestId, request };
    }
    const sealed = encryptE2eRequest({
      ...identity, sellerPeerId: session.peerId, enclaveEncPubKey: session.enclaveEncPubKey, request,
    });
    const wire: EnclaveWireRequest = { transport: 'e2e', envelope: sealed.envelope };
    return { wire, requestId, request, e2e: sealed };
  }

  /** Rejects with `SessionUnusableError` before the seller's host sees a single byte. */
  async send(options: BuyerRequestOptions): Promise<BuyerOutcome> {
    this.requireUsableSession(options);
    const { wire, requestId, request, e2e } = this.buildRequest(options);
    const proxy = options.proxy ?? new HostTransportProxy(this.runtime);
    const decryptor = e2e && new E2eResponseDecryptor(e2e.context);
    const chunks: Buffer[] = [];
    let statusCode = 0;
    let contentType = '';
    let receipt: TeeExecutionReceiptV1 | undefined;
    let transportError: string | undefined;

    const accept = (bytes: Buffer): void => {
      if (bytes.length === 0) return;
      chunks.push(bytes);
      options.onPlaintext?.(bytes);
    };
    const host = await proxy.forward(wire, (frame: EnclaveResponseFrame) => {
      if (transportError !== undefined && frame.type !== 'receipt') return;
      try {
        switch (frame.type) {
          case 'head': ({ statusCode, contentType } = frame); break;
          case 'end': ({ statusCode } = frame); break;
          case 'receipt': ({ receipt } = frame); break;
          case 'e2e-chunk':
            if (!decryptor) throw new Error('unexpected encrypted chunk');
            accept(decryptor.push(frame.chunk));
            break;
          case 'plain-chunk':
            // Downgrade protection: once the buyer encrypts, plaintext can only come from the host.
            if (decryptor) throw new Error('plaintext chunk on an E2E response');
            accept(Buffer.from(frame.bytes));
            break;
        }
      } catch (error) {
        transportError = (error as Error).message;
      }
    });
    if (decryptor && transportError === undefined) {
      try {
        decryptor.assertComplete();
      } catch (error) {
        transportError = (error as Error).message;
      }
    }

    const responseBytes = concatBytes(...chunks);
    const ctx: ReceiptContext = {
      requestId,
      channelId: this.channelId,
      buyerPeerId: this.keys.peerId,
      sellerPeerId: this.world.seller.peerId,
      advertisedService: options.advertisedService ?? (options.body as { model: string }).model,
      request,
      responseBytes,
      statusCode,
      usedE2e: e2e !== undefined,
      ...(e2e ? { buyerEphPub: e2e.buyerEphPub, e2eStreamComplete: transportError === undefined } : {}),
      ...(options.needAuth ? { needAuth: options.needAuth } : {}),
      expectSuccess2xx: options.expectSuccess2xx ?? true,
    };
    return {
      requestId, statusCode, contentType, responseBytes, text: responseBytes.toString('utf8'), receipt,
      ...this.judge(receipt, ctx),
      ...(transportError === undefined ? {} : { transportError }),
      host, proxy, ctx,
    };
  }

  /** Algorithm B and the badge for one receipt. */
  judge(receipt: TeeExecutionReceiptV1 | undefined, ctx: ReceiptContext) {
    const startedAt = performance.now();
    const verification = verifyExecutionReceipt({
      receipt, session: this.session, ctx, nowMs: this.clock(), manifestStore: this.manifestStore,
    });
    const verifyMs = performance.now() - startedAt;
    const badge = evaluateTeeBadge({ session: this.attestation, receipt: verification, receiptExpected: true });
    return { verification, badge, verifyMs };
  }
}

/** The assistant text in an Anthropic SSE transcript. */
export function anthropicSseText(transcript: string): string {
  return [...transcript.matchAll(/^data: (\{"type":"content_block_delta".*\})$/gm)]
    .map((m) => (JSON.parse(m[1]!) as { delta: { text: string } }).delta.text)
    .join('');
}
