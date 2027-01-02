/**
 * Upstream credentials that live only inside the enclave (SPEC section 4.4):
 * static API keys, and OAuth2 bearer tokens that the enclave rotates itself.
 *
 * A rotating refresh token works once. So two callers may never spend the same
 * one, and the host may never bring an older one back. Every rotated credential
 * leaves the enclave only as a `SealedCredentialBlobV1`, and it is not used before
 * the host has confirmed that it stored that blob.
 */
import { X509Certificate, randomBytes } from 'node:crypto';
import {
  resolveUpstreamAuthPolicy,
  upstreamAuthPolicyViolation,
  type AuthScheme,
  type Hex32,
  type ProvisioningBundleV1,
  type SealedCredentialBlobV1,
  type TlsUpstreamTarget,
  type UpstreamCredential,
} from '../types.js';
import {
  base64ToBytes,
  bytesToBase64,
  canonicalJcs,
  concatBytes,
  hexToBytes,
  lengthPrefixedUtf8,
  parseJsonBytesStrict,
  sha256,
  utf8Bytes,
} from '../crypto/canonical.js';
import { aesGcmOpen, aesGcmSeal, hkdfSha256 } from '../crypto/keys.js';

export type OAuthCredentialErrorCode =
  | 'CREDENTIAL_ROLLBACK_DETECTED'
  | 'CREDENTIAL_UNSEAL_FAILED'
  | 'CREDENTIAL_CROSS_WORKLOAD_REPLAY'
  | 'CREDENTIAL_CLIENT_MISMATCH'
  | 'CREDENTIAL_POLICY_DENIED'
  | 'CREDENTIAL_INVALID'
  /** The bearer token ran out and there is no refresh token. */
  | 'CREDENTIAL_EXPIRED'
  /** Rotated, but the host did not confirm that it stored the new credential. The next use tries again. */
  | 'CREDENTIAL_PERSISTENCE_FAILED'
  /** The refresh token may already be spent, so it is never sent again. */
  | 'CREDENTIAL_OUTCOME_UNKNOWN'
  /** The token server refused the refresh token. */
  | 'CREDENTIAL_REPROVISION_REQUIRED';

/** `reason` is always fixed text chosen here: no token, secret or upstream text, because errors reach the host. */
export class OAuthCredentialError extends Error {
  override readonly name = 'OAuthCredentialError';
  constructor(readonly code: OAuthCredentialErrorCode, readonly reason: string) {
    super(`${code}: ${reason}`);
  }
}

export type OAuthBearerCredential = Extract<UpstreamCredential, { kind: 'oauth2_bearer' }>;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Visible ASCII, so a credential can never add a header or a second line. */
const TOKEN_RE = /^[\x21-\x7e]{1,16384}$/;
const isCredentialToken = (value: unknown): value is string => typeof value === 'string' && TOKEN_RE.test(value);

/** Values that only ever travel in an encoded body may contain spaces (RFC 6749, appendix A). */
const isGrantValue = (value: unknown): value is string => typeof value === 'string' && /^[\x20-\x7e]{1,16384}$/.test(value);

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isVersion = isTimestamp;
const isOptional = (value: unknown, check: (v: unknown) => boolean): boolean => value === undefined || check(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function hasValidTokenFields(c: Record<string, unknown>): boolean {
  return isCredentialToken(c.accessToken) && isTimestamp(c.expiresAtMs) && isOptional(c.refreshToken, isGrantValue)
    && isOptional(c.clientId, isGrantValue) && isOptional(c.clientSecret, isGrantValue)
    && isOptional(c.scopes, (v) => Array.isArray(v) && v.every(isCredentialToken));
}

/** A private copy with the known fields only. */
function parseCredential(value: unknown): UpstreamCredential {
  if (isObject(value) && value.kind === 'api_key' && isCredentialToken(value.secret)) {
    return { kind: 'api_key', secret: value.secret };
  }
  if (isObject(value) && value.kind === 'oauth2_bearer' && hasValidTokenFields(value)) {
    return { kind: 'oauth2_bearer', ...tokenFields(value as unknown as OAuthBearerCredential) };
  }
  throw new OAuthCredentialError('CREDENTIAL_INVALID', 'malformed upstream credential');
}

function tokenFields(c: Omit<OAuthBearerCredential, 'kind'>): Omit<OAuthBearerCredential, 'kind'> {
  return {
    accessToken: c.accessToken,
    expiresAtMs: c.expiresAtMs,
    ...(c.refreshToken === undefined ? {} : { refreshToken: c.refreshToken }),
    ...(c.clientId === undefined ? {} : { clientId: c.clientId }),
    ...(c.clientSecret === undefined ? {} : { clientSecret: c.clientSecret }),
    ...(c.scopes === undefined ? {} : { scopes: [...c.scopes] }),
  };
}

/** Parses as a CA certificate. `upstreamAuthPolicyViolation` has checked that the text holds only one. */
export function isRootCaPem(pem: unknown): boolean {
  try {
    return typeof pem === 'string' && new X509Certificate(pem).ca;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sealed persistence
// ---------------------------------------------------------------------------

const SEAL_DOMAIN = 'antseed-cred-seal-v1';
export const HARDWARE_SEAL_KEY_BYTES = 32;

export interface CredentialIdentity {
  workloadId: Hex32;
  upstreamId: string;
}

const floorKey = ({ workloadId, upstreamId }: CredentialIdentity): string => canonicalJcs([workloadId, upstreamId]);

/**
 * Encrypts rotated credentials for storage by the untrusted host. Encryption
 * alone would let the host return an old blob, so the store also remembers the
 * lowest rotation version it may accept.
 *
 * Sealing does not raise that floor: until the host has stored the new blob, the
 * old one is the only one it can come back with. `raiseMinRotationVersion` does,
 * once storage is confirmed. The floor lives in memory. Across restarts it must
 * come from something the host cannot reset, such as a hardware monotonic counter.
 */
export class SealedCredentialStore {
  readonly #hardwareSealKey: Uint8Array;
  readonly #floors = new Map<string, number>();
  #wiped = false;

  /** Copies the key; the caller keeps ownership of its own bytes. */
  constructor(hardwareSealKey: Uint8Array) {
    if (hardwareSealKey.length !== HARDWARE_SEAL_KEY_BYTES) {
      throw new RangeError(`hardwareSealKey must be ${HARDWARE_SEAL_KEY_BYTES} bytes`);
    }
    this.#hardwareSealKey = Uint8Array.from(hardwareSealKey);
  }

  minRotationVersion(id: CredentialIdentity): number {
    return this.#floors.get(floorKey(id)) ?? 0;
  }

  /** Only ever raises the floor. */
  raiseMinRotationVersion(id: CredentialIdentity, version: number): void {
    // A malformed number would make every later comparison false, which would accept anything.
    if (!isVersion(version)) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'malformed minimum rotation version');
    this.#floors.set(floorKey(id), Math.max(version, this.minRotationVersion(id)));
  }

  seal(id: CredentialIdentity, credential: OAuthBearerCredential, rotationVersion: number): SealedCredentialBlobV1 {
    this.#assertUsable();
    if (!isVersion(rotationVersion) || rotationVersion < this.minRotationVersion(id)) {
      throw new OAuthCredentialError('CREDENTIAL_ROLLBACK_DETECTED', 'rotation version may not go back');
    }
    const iv = randomBytes(12);
    const plaintext = utf8Bytes(canonicalJcs({ ...tokenFields(credential), rotationVersion }));
    const key = this.#deriveKey(id);
    try {
      const sealed = aesGcmSeal(key, iv, sealAad(id, rotationVersion), plaintext);
      return { version: 1, ...pickIdentity(id), rotationVersion, ivB64: bytesToBase64(iv), ...sealed };
    } finally {
      key.fill(0);
      plaintext.fill(0);
    }
  }

  /** `blob` is untrusted JSON from the host. Raises the floor to its version on success. */
  unseal(
    blob: SealedCredentialBlobV1,
    expected: CredentialIdentity & { minRotationVersion?: number },
  ): { credential: OAuthBearerCredential; rotationVersion: number } {
    this.#assertUsable();
    const failed = (): never => {
      throw new OAuthCredentialError('CREDENTIAL_UNSEAL_FAILED', 'sealed credential does not authenticate');
    };
    if (!isObject(blob) || blob.version !== 1 || !isVersion(blob.rotationVersion)) return failed();
    if (blob.workloadId !== expected.workloadId || blob.upstreamId !== expected.upstreamId) {
      throw new OAuthCredentialError('CREDENTIAL_CROSS_WORKLOAD_REPLAY', 'sealed for another workload or upstream');
    }
    if (expected.minRotationVersion !== undefined) this.raiseMinRotationVersion(expected, expected.minRotationVersion);
    if (blob.rotationVersion < this.minRotationVersion(expected)) {
      throw new OAuthCredentialError('CREDENTIAL_ROLLBACK_DETECTED', 'sealed credential is older than one already used');
    }

    const key = this.#deriveKey(expected);
    let plaintext: Buffer | undefined;
    let opened: unknown;
    try {
      plaintext = aesGcmOpen(key, base64ToBytes(blob.ivB64, 12), sealAad(expected, blob.rotationVersion), blob);
      opened = parseJsonBytesStrict(plaintext);
    } catch {
      return failed();
    } finally {
      key.fill(0);
      plaintext?.fill(0);
    }
    if (!isObject(opened) || opened.rotationVersion !== blob.rotationVersion || !hasValidTokenFields(opened)) return failed();
    this.raiseMinRotationVersion(expected, blob.rotationVersion);
    return {
      credential: { kind: 'oauth2_bearer', ...tokenFields(opened as unknown as OAuthBearerCredential) },
      rotationVersion: blob.rotationVersion,
    };
  }

  wipe(): void {
    this.#hardwareSealKey.fill(0);
    this.#wiped = true;
  }

  /** A wiped key is all zeros, which anyone could derive from. */
  #assertUsable(): void {
    if (this.#wiped) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'credential store was wiped');
  }

  #deriveKey(id: CredentialIdentity): Buffer {
    const domain = utf8Bytes(SEAL_DOMAIN);
    const info = concatBytes(domain, hexToBytes(id.workloadId, 32), lengthPrefixedUtf8(id.upstreamId));
    return hkdfSha256(this.#hardwareSealKey, sha256(domain), info, 32);
  }
}

const pickIdentity = ({ workloadId, upstreamId }: CredentialIdentity): CredentialIdentity => ({ workloadId, upstreamId });

const sealAad = (id: CredentialIdentity, rotationVersion: number): Buffer =>
  utf8Bytes(canonicalJcs({ domain: SEAL_DOMAIN, ...pickIdentity(id), rotationVersion }));

// ---------------------------------------------------------------------------
// Token exchange contract (implemented by the pinned egress client)
// ---------------------------------------------------------------------------

/** Everything a refresh request is built from. There is no field a prompt or a guest value could travel in. */
export interface OAuthRefreshGrant {
  upstreamId: string;
  refreshToken: string;
  clientId?: string;
  clientSecret?: string;
}

export interface OAuthTokenResponse {
  accessToken: string;
  /** Absent when the server does not rotate: the old one stays valid (RFC 6749 section 6). */
  refreshToken?: string;
  expiresAtMs: number;
}

/** Throws a fixed-text `OAuthCredentialError` for tokens that could not be used safely. */
export function assertValidTokenResponse(response: OAuthTokenResponse): void {
  if (!hasValidTokenFields({ ...response })) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'malformed token response');
}

/** Rejects with an error that carries `ExchangeFailureFacts` when it knows them. */
export type OAuthTokenExchange = (grant: OAuthRefreshGrant) => Promise<OAuthTokenResponse>;

export interface ExchangeFailureFacts {
  /** False only if no byte of the HTTP request, and so no refresh token, left the enclave. */
  requestTransmitted?: boolean | undefined;
  /** Status of the genuine, pinned token server, if it answered. */
  httpStatus?: number | undefined;
}

/**
 * Whether the refresh token can be used again. A server may spend it before the
 * answer reaches us, so anything not known to be harmless counts as unknown.
 */
function lifecycleAfterFailure(error: unknown): CredentialLifecycleState {
  const { requestTransmitted, httpStatus } = (error ?? {}) as ExchangeFailureFacts;
  if (requestTransmitted === false) return 'ready';
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403) return 'reprovision_required';
  // Rate limits and redirects are complete answers that say the grant was not processed.
  if (httpStatus !== undefined && (httpStatus === 429 || (httpStatus >= 300 && httpStatus < 400))) return 'ready';
  return 'outcome_unknown';
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export const DEFAULT_REFRESH_SKEW_MS = 30_000;

export interface CredentialSealingOptions {
  store: SealedCredentialStore;
  workloadId: Hex32;
  /** upstreamId -> what the host kept from earlier runs. Untrusted. */
  persistedSealedCredentials?: Readonly<Record<string, SealedCredentialBlobV1>> | undefined;
  /** upstreamId -> lowest acceptable rotation version, from a counter the host cannot reset. */
  minCredentialVersions?: Readonly<Record<string, number>> | undefined;
  /**
   * Hands each newly sealed credential to the host. Returning, or resolving, is
   * the host's confirmation that it is on disk; until then the new credential is
   * not used. After a failure it is called again with the same blob. Without a
   * callback nothing is persisted and rotated credentials end with the enclave.
   */
  onSealedCredential?: ((blob: SealedCredentialBlobV1) => Promise<void> | void) | undefined;
}

export interface OAuthCredentialManagerOptions {
  /** Exactly the upstreams this workload may call; credentials for any other are ignored. */
  upstreams: readonly TlsUpstreamTarget[];
  credentials: Pick<ProvisioningBundleV1, 'upstreamApiKeys' | 'upstreamCredentials'>;
  exchange: OAuthTokenExchange;
  /** The enclave clock. */
  nowMs: () => number;
  refreshSkewMs?: number | undefined;
  /** Without it, rotated tokens exist in memory only. */
  sealing?: CredentialSealingOptions | undefined;
}

/** What one upstream request is authenticated with. */
export type ActiveCredential =
  | { scheme: 'api_key'; secret: string }
  | { scheme: 'oauth2_bearer'; accessToken: string };

/** Where the pinned egress client gets its credentials from. */
export interface CredentialSource {
  /** Known without any I/O, so that policy is checked before a refresh could start. */
  credentialScheme(upstreamId: string): AuthScheme;
  getCredential(upstreamId: string): Promise<ActiveCredential>;
  refreshOn401(upstreamId: string, failedAccessToken: string): Promise<string>;
}

export type CredentialLifecycleState =
  | 'ready'
  | 'refreshing'
  /** Rotated; waiting for the host to confirm storage. */
  | 'persistence_pending'
  /** A refresh ended without a usable answer after it was sent. Final. */
  | 'outcome_unknown'
  /** The token server refused the refresh token. Final. */
  | 'reprovision_required';

export type CredentialPersistenceState = 'persisted' | 'persistence_pending' | 'ephemeral';

interface CredentialState<C extends UpstreamCredential = UpstreamCredential> {
  credential: C;
  rotationVersion: number;
  lifecycle: CredentialLifecycleState;
  /** The current credential, as long as the host has not confirmed storage. */
  persistencePending?: { version: number; blob?: SealedCredentialBlobV1 };
}

export class OAuthCredentialManager implements CredentialSource {
  readonly #options: OAuthCredentialManagerOptions;
  readonly #states = new Map<string, CredentialState>();
  /** At most one refresh or storage retry per upstream: everyone who needs its result waits for the same one. */
  readonly #inFlightRefresh = new Map<string, Promise<string>>();
  #wiped = false;

  /** Throws `OAuthCredentialError` unless every upstream has exactly one permitted, current credential. */
  constructor(options: OAuthCredentialManagerOptions) {
    // Only what is needed later: the bundle's other secrets are not kept.
    this.#options = { ...options, credentials: {} };
    const skew = options.refreshSkewMs;
    if (skew !== undefined && !isTimestamp(skew)) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'malformed refresh skew');
    for (const id of Object.keys(options.sealing?.persistedSealedCredentials ?? {})) {
      if (!options.upstreams.some((u) => u.upstreamId === id)) {
        throw new OAuthCredentialError('CREDENTIAL_CROSS_WORKLOAD_REPLAY', 'sealed credential for an upstream outside this workload');
      }
    }
    for (const upstream of options.upstreams) {
      const credential = resolveCredential(upstream, options.credentials);
      this.#states.set(upstream.upstreamId, this.#restore(upstream.upstreamId, credential));
    }
  }

  credentialScheme(upstreamId: string): AuthScheme {
    return this.#state(upstreamId).credential.kind;
  }

  /** Refreshes first when the access token has expired or is about to. */
  async getCredential(upstreamId: string): Promise<ActiveCredential> {
    const { credential } = this.#state(upstreamId);
    return credential.kind === 'api_key'
      ? { scheme: 'api_key', secret: credential.secret }
      : { scheme: 'oauth2_bearer', accessToken: await this.getAccessToken(upstreamId) };
  }

  async getAccessToken(upstreamId: string): Promise<string> {
    const state = this.#oauthState(upstreamId);
    const { accessToken, expiresAtMs, refreshToken } = state.credential;
    if (refreshToken === undefined) {
      if (this.#options.nowMs() >= expiresAtMs) {
        throw new OAuthCredentialError('CREDENTIAL_EXPIRED', 'bearer token has expired and cannot be refreshed');
      }
      return accessToken;
    }
    if (!state.persistencePending && this.#isFresh(state.credential)) return accessToken;
    return this.#singleFlight(upstreamId, async () => {
      if (state.persistencePending) {
        await this.#persist(upstreamId, state);
        if (this.#isFresh(state.credential)) return state.credential.accessToken;
      }
      return this.#rotate(upstreamId, state);
    });
  }

  /**
   * After the upstream refused `failedAccessToken`. If another caller has
   * rotated it meanwhile, the current token is returned without a new refresh.
   */
  async refreshOn401(upstreamId: string, failedAccessToken: string): Promise<string> {
    const state = this.#oauthState(upstreamId);
    const { accessToken, expiresAtMs, refreshToken } = state.credential;
    if (refreshToken === undefined) {
      throw this.#options.nowMs() >= expiresAtMs
        ? new OAuthCredentialError('CREDENTIAL_EXPIRED', 'bearer token has expired and cannot be refreshed')
        : new OAuthCredentialError('CREDENTIAL_INVALID', 'bearer token was refused and cannot be refreshed');
    }
    if (accessToken !== failedAccessToken || state.persistencePending) {
      const current = await this.getAccessToken(upstreamId);
      if (current !== failedAccessToken) return current;
    }
    return this.#singleFlight(upstreamId, () => this.#rotate(upstreamId, state));
  }

  /** The number of rotations so far, counting those of earlier runs. */
  rotationVersion(upstreamId: string): number {
    return this.#state(upstreamId).rotationVersion;
  }

  /** For diagnostics. An API key is always `ready`. */
  lifecycleState(upstreamId: string): CredentialLifecycleState {
    return this.#state(upstreamId).lifecycle;
  }

  /** `ephemeral`: nobody stores rotations of this credential, so they end with the enclave. */
  persistenceState(upstreamId: string): CredentialPersistenceState {
    if (this.#state(upstreamId).persistencePending) return 'persistence_pending';
    return this.#options.sealing?.onSealedCredential ? 'persisted' : 'ephemeral';
  }

  /** JavaScript strings cannot be overwritten, so tokens are released to the collector; the seal key is zeroed. */
  wipe(): void {
    this.#wiped = true;
    this.#states.clear();
    this.#options.sealing?.store.wipe();
  }

  #state(upstreamId: string): CredentialState {
    const state = this.#states.get(upstreamId);
    if (!state) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'no credential for this upstream');
    return state;
  }

  #oauthState(upstreamId: string): CredentialState<OAuthBearerCredential> {
    const state = this.#state(upstreamId);
    if (state.credential.kind !== 'oauth2_bearer') throw new OAuthCredentialError('CREDENTIAL_INVALID', 'not an OAuth2 credential');
    return state as CredentialState<OAuthBearerCredential>;
  }

  #isFresh({ expiresAtMs }: OAuthBearerCredential): boolean {
    const { nowMs, refreshSkewMs = DEFAULT_REFRESH_SKEW_MS } = this.#options;
    return nowMs() < expiresAtMs - refreshSkewMs;
  }

  #assertNotWiped(): void {
    if (this.#wiped) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'the enclave terminated during the refresh');
  }

  #restore(upstreamId: string, credential: UpstreamCredential): CredentialState {
    const provisioned: CredentialState = { credential, rotationVersion: 0, lifecycle: 'ready' };
    const { sealing } = this.#options;
    if (!sealing) return provisioned;
    const own = <T>(map: Readonly<Record<string, T>> | undefined): T | undefined =>
      (map && Object.hasOwn(map, upstreamId) ? map[upstreamId] : undefined);
    const blob = own(sealing.persistedSealedCredentials);
    if (credential.kind === 'api_key') {
      if (blob !== undefined) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'an API key has no sealed rotation state');
      return provisioned;
    }

    const id = { workloadId: sealing.workloadId, upstreamId };
    const minVersion = own(sealing.minCredentialVersions);
    if (minVersion !== undefined) sealing.store.raiseMinRotationVersion(id, minVersion);
    if (blob === undefined) {
      // The bundle holds version 0, whose refresh token was spent long ago.
      if (sealing.store.minRotationVersion(id) > 0) {
        throw new OAuthCredentialError('CREDENTIAL_ROLLBACK_DETECTED', 'the current sealed credential is missing');
      }
      return provisioned;
    }
    const restored = sealing.store.unseal(blob, id);
    // A grant belongs to the client it was issued to. Its secret may have been changed since, so that comes from the bundle.
    if (restored.credential.clientId !== credential.clientId) {
      throw new OAuthCredentialError('CREDENTIAL_CLIENT_MISMATCH', 'sealed credential belongs to a different OAuth client');
    }
    const { refreshToken: _spent, ...client } = credential;
    const { accessToken, expiresAtMs, refreshToken } = restored.credential;
    return {
      credential: { ...client, accessToken, expiresAtMs, ...(refreshToken === undefined ? {} : { refreshToken }) },
      rotationVersion: restored.rotationVersion,
      lifecycle: 'ready',
    };
  }

  /** `work` runs only if nothing is running yet. */
  #singleFlight(upstreamId: string, work: () => Promise<string>): Promise<string> {
    const running = this.#inFlightRefresh.get(upstreamId);
    if (running) return running;
    // Registered before the first await, so a second caller always finds it.
    const started = work().finally(() => this.#inFlightRefresh.delete(upstreamId));
    this.#inFlightRefresh.set(upstreamId, started);
    return started;
  }

  /**
   * Belongs to no single request: a caller that gives up must not cancel it,
   * because the server may already have spent the old refresh token.
   */
  async #rotate(upstreamId: string, state: CredentialState<OAuthBearerCredential>): Promise<string> {
    if (state.lifecycle === 'outcome_unknown') {
      throw new OAuthCredentialError('CREDENTIAL_OUTCOME_UNKNOWN', 'an earlier refresh may have spent the refresh token');
    }
    if (state.lifecycle === 'reprovision_required') {
      throw new OAuthCredentialError('CREDENTIAL_REPROVISION_REQUIRED', 'the token server refused the refresh token');
    }
    const { refreshToken, clientId, clientSecret } = state.credential;
    if (refreshToken === undefined) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'no refresh token');
    // Before the exchange: a token that could not be numbered afterwards would be lost.
    const version = state.rotationVersion + 1;
    if (!isVersion(version)) throw new OAuthCredentialError('CREDENTIAL_INVALID', 'rotation version exhausted');

    state.lifecycle = 'refreshing';
    let granted: OAuthTokenResponse;
    try {
      granted = await this.#options.exchange({
        upstreamId,
        refreshToken,
        ...(clientId === undefined ? {} : { clientId }),
        ...(clientSecret === undefined ? {} : { clientSecret }),
      });
      assertValidTokenResponse(granted);
    } catch (error) {
      state.lifecycle = lifecycleAfterFailure(error);
      throw error;
    }
    this.#assertNotWiped();

    // From here on the old refresh token is spent, so the new one is kept whatever happens to its storage.
    state.credential = {
      ...state.credential,
      accessToken: granted.accessToken,
      expiresAtMs: granted.expiresAtMs,
      refreshToken: granted.refreshToken ?? refreshToken,
    };
    state.rotationVersion = version;
    state.persistencePending = { version };
    state.lifecycle = 'persistence_pending';
    await this.#persist(upstreamId, state);
    return state.credential.accessToken;
  }

  /** Raises the rollback floor only after the host has confirmed storage. */
  async #persist(upstreamId: string, state: CredentialState<OAuthBearerCredential>): Promise<void> {
    const { persistencePending: pending, credential } = state;
    if (!pending) return;
    const { sealing } = this.#options;
    if (sealing) {
      const id = { workloadId: sealing.workloadId, upstreamId };
      if (sealing.onSealedCredential) {
        try {
          pending.blob ??= sealing.store.seal(id, credential, pending.version);
          await sealing.onSealedCredential({ ...pending.blob });
        } catch {
          // The host's own error text is dropped: it could be anything.
          throw new OAuthCredentialError('CREDENTIAL_PERSISTENCE_FAILED', 'the host did not store the rotated credential');
        }
        this.#assertNotWiped();
      }
      sealing.store.raiseMinRotationVersion(id, pending.version);
    }
    delete state.persistencePending;
    state.lifecycle = 'ready';
  }
}

/** Finds, checks and copies the one credential of an upstream. */
function resolveCredential(
  upstream: TlsUpstreamTarget,
  { upstreamApiKeys, upstreamCredentials }: OAuthCredentialManagerOptions['credentials'],
): UpstreamCredential {
  const id = upstream.upstreamId;
  const own = (map: unknown): unknown => (isObject(map) && Object.hasOwn(map, id) ? map[id] : undefined);
  const apiKey = own(upstreamApiKeys);
  const listed = own(upstreamCredentials);
  if (apiKey !== undefined && listed !== undefined) {
    throw new OAuthCredentialError('CREDENTIAL_INVALID', 'two credentials for one upstream');
  }
  if (apiKey === undefined && listed === undefined) {
    throw new OAuthCredentialError('CREDENTIAL_INVALID', 'missing credential for an allowed upstream');
  }
  const credential = parseCredential(listed ?? { kind: 'api_key', secret: apiKey });
  const { oauthTokenEndpoint: endpoint } = upstream;
  if (upstreamAuthPolicyViolation(upstream) !== undefined || (endpoint && !isRootCaPem(endpoint.rootCertPem))) {
    throw new OAuthCredentialError('CREDENTIAL_POLICY_DENIED', 'the upstream has an invalid credential policy');
  }
  if (!resolveUpstreamAuthPolicy(upstream).allowedAuthSchemes.includes(credential.kind)) {
    throw new OAuthCredentialError('CREDENTIAL_POLICY_DENIED', 'authentication scheme not allowed for this upstream');
  }
  return credential;
}
