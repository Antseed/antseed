/**
 * Hardened in-enclave TLS 1.3 egress client (SPEC sections 4.2 and 4.4).
 *
 * Order of operations per call: policy checks -> TLS connect -> full chain
 * verification, including the CT SCTs inside the leaf certificate -> only then is
 * the HTTP request (and with it the credential) written.
 *
 * Model calls and OAuth2 token refreshes share one transport, so both get
 * exactly these checks.
 */
import { X509Certificate, createHash } from 'node:crypto';
import * as http from 'node:http';
import { isIP } from 'node:net';
import * as tls from 'node:tls';
import {
  resolveUpstreamAuthPolicy,
  upstreamAuthPolicyViolation,
  type AuthScheme,
  type CredentialClass,
  type CtLogKeyConfig,
  type Hex32,
  type ProvisioningBundleV1,
  type ScrubbedUpstreamErrorCode,
  type TlsUpstreamTarget,
  type UpstreamTlsTrustBundle,
  type UpstreamUsage,
} from '../types.js';
import { parseJsonBytesStrict, parseJsonStrict, sha256Hex, utf8Bytes, utf8Decode } from '../crypto/canonical.js';
import {
  OAuthCredentialError,
  OAuthCredentialManager,
  assertValidTokenResponse,
  isRootCaPem,
  type ActiveCredential,
  type CredentialSource,
  type ExchangeFailureFacts,
  type OAuthRefreshGrant,
  type OAuthTokenResponse,
} from '../runtime/oauth-credentials.js';
import { getCertSpkiSha256, verifyCertScts } from './ca-fixtures.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Raised when no trustworthy upstream response exists, so no provenance can be
 * recorded. `reason` is always a fixed string or a TLS error code chosen here,
 * never upstream-supplied text.
 */
export class PinnedEgressError extends Error implements ExchangeFailureFacts {
  override readonly name = 'PinnedEgressError';
  /** False: no byte of the HTTP request left the enclave. True: some or all may have. */
  readonly requestTransmitted?: boolean;
  /** Set when the genuine server answered with complete response headers. */
  readonly httpStatus?: number;

  constructor(readonly code: ScrubbedUpstreamErrorCode, readonly reason: string, facts: ExchangeFailureFacts = {}) {
    super(`${code}: ${reason}`);
    if (facts.requestTransmitted !== undefined) this.requestTransmitted = facts.requestTransmitted;
    if (facts.httpStatus !== undefined) this.httpStatus = facts.httpStatus;
  }
}

export interface TlsProvenance {
  tlsVersion: 'TLSv1.3';
  tlsCipher: string;
  leafCertSha256: Hex32;
  leafSpkiSha256: Hex32;
  issuerSpkiSha256: Hex32;
  leafCertNotBeforeMs: number;
  leafCertNotAfterMs: number;
  sctCount: number;
  ctLogIds: string[];
}

export interface PinnedEgressRequest {
  upstreamId: string;
  path: string;
  bodyBytes: Uint8Array;
  /** Whether the body asks for SSE. A response in the other format fails closed. */
  stream: boolean;
  /**
   * SSE only. Receives raw upstream bytes as they arrive, always ending on an
   * event boundary so an upstream error event can be withheld in full.
   */
  onChunk?: (chunk: Buffer) => void;
  timeoutMs?: number;
  /** Aborting ends the call at once, exactly as if its deadline had passed. */
  signal?: AbortSignal;
}

export interface PinnedEgressResult {
  upstreamId: string;
  upstreamHost: string;
  upstreamPath: string;
  httpMethod: 'POST';
  httpStatus: number;
  authScheme: AuthScheme;
  credentialClass: CredentialClass;
  tls: TlsProvenance;
  isSse: boolean;
  /**
   * Exact upstream bytes when the call succeeded. A failed SSE call holds only
   * the bytes already released through `onChunk`; any other failure is empty.
   */
  body: Buffer;
  /** SHA-256 over the received body bytes; the empty hash when the body was discarded unread. */
  upstreamRespHash: Hex32;
  servedModel: string;
  upstreamRequestId: string;
  usage: UpstreamUsage;
  /** False when the upstream reported no usage; `usage` is then all zeros. */
  usageAuthoritative: boolean;
  extractedText: string;
  streamCompletedCleanly: boolean;
  /** Set iff the call failed (non-200, truncated, timed out or malformed). */
  scrubbedErrorCode?: ScrubbedUpstreamErrorCode;
  startedAtMs: number;
  completedAtMs: number;
}

export interface ConnectTarget {
  address: string;
  port: number;
}

export interface PinnedEgressClientOptions {
  trustBundle: UpstreamTlsTrustBundle;
  /** upstreamId -> API key. Copied into a private field and never exposed. */
  upstreamApiKeys?: Readonly<Record<string, string>>;
  /** Credentials without sealed persistence. Each listed upstream is checked at once. */
  upstreamCredentials?: ProvisioningBundleV1['upstreamCredentials'];
  /** Replaces both of the above. The enclave runtime uses this. */
  credentialManager?: CredentialSource;
  /** The enclave clock may never read earlier than this measured floor. */
  buildFloorTs: number;
  /**
   * upstreamId -> network address. Untrusted routing only: SNI, `Host` and all
   * certificate checks always use the pinned `upstream.host`.
   */
  connectTargets?: Readonly<Record<string, ConnectTarget>>;
  /** The same for each upstream's OAuth2 token endpoint; its pinned host is always used for the checks. */
  oauthConnectTargets?: Readonly<Record<string, ConnectTarget>>;
  oauthRefreshSkewMs?: number;
  /**
   * TEST ONLY (RT-20b). Models a host that rolled back the enclave clock:
   * certificate validity is judged at this instant instead of wall-clock time.
   * Every other check is unchanged.
   */
  simulatedEnclaveClockMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const TOKEN_EXCHANGE_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const ANTHROPIC_VERSION = '2023-06-01';

const ZERO_USAGE: Readonly<UpstreamUsage> = {
  inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, freshInputTokens: 0,
};

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class PinnedEgressClient {
  readonly #apiKeys: ReadonlyMap<string, string>;
  readonly #credentials: CredentialSource | undefined;
  readonly #trustBundle: UpstreamTlsTrustBundle;
  readonly #transport: PinnedTransport;
  readonly #connectTargets: PinnedEgressClientOptions['connectTargets'];
  readonly #oauthConnectTargets: PinnedEgressClientOptions['oauthConnectTargets'];

  /** Throws `OAuthCredentialError` for unusable `upstreamCredentials`. */
  constructor(options: PinnedEgressClientOptions) {
    this.#trustBundle = structuredClone(options.trustBundle);
    this.#transport = new PinnedTransport(this.#trustBundle, options.buildFloorTs, options.simulatedEnclaveClockMs);
    this.#connectTargets = options.connectTargets;
    this.#oauthConnectTargets = options.oauthConnectTargets;
    const { credentialManager, upstreamApiKeys = {}, upstreamCredentials } = options;
    this.#apiKeys = new Map(credentialManager ? [] : Object.entries(upstreamApiKeys));
    this.#credentials = credentialManager ?? (upstreamCredentials && new OAuthCredentialManager({
      upstreams: Object.keys(upstreamCredentials).map((id) => this.#upstream(id)),
      credentials: { upstreamApiKeys, upstreamCredentials },
      exchange: (grant) => this.exchangeOAuthToken(grant),
      nowMs: () => this.enclaveClockMs(),
      refreshSkewMs: options.oauthRefreshSkewMs,
    }));
  }

  enclaveClockMs(): number {
    return this.#transport.nowMs();
  }

  /**
   * Resolves for any response from the genuine upstream, including scrubbed
   * HTTP errors and truncated streams (check `scrubbedErrorCode`). Rejects with
   * `PinnedEgressError` when policy, TLS or transport failed before that point.
   *
   * A bearer token refused with HTTP 401 is refreshed and the request sent once
   * more. Nothing was delivered or billed by then, so callers see one call.
   */
  async request(req: PinnedEgressRequest): Promise<PinnedEgressResult> {
    const upstream = this.#upstream(req.upstreamId);
    assertPathAllowed(upstream, req.path);
    if (upstreamAuthPolicyViolation(upstream) !== undefined) {
      throw new PinnedEgressError('UPSTREAM_POLICY_DENIED', 'the upstream has an invalid credential policy');
    }
    const deadline = new Deadline(req.timeoutMs ?? DEFAULT_TIMEOUT_MS, req.signal);
    try {
      const credential = await this.#credentialFor(upstream, deadline);
      const result = await this.#send(upstream, req, credential, deadline);
      if (result.httpStatus !== 401 || credential.scheme !== 'oauth2_bearer' || !this.#credentials) return result;
      let accessToken: string;
      try {
        accessToken = await deadline.race(this.#credentials.refreshOn401(upstream.upstreamId, credential.accessToken));
      } catch (error) {
        if (error instanceof PinnedEgressError || error instanceof OAuthCredentialError) return result; // the scrubbed 401
        throw error;
      }
      return await this.#send(upstream, req, { scheme: 'oauth2_bearer', accessToken }, deadline);
    } finally {
      deadline.clear();
    }
  }

  /**
   * Redeems a refresh token at the measured `oauthTokenEndpoint`. The request
   * is built here from the grant alone. A refusal is dropped unread, because
   * its body may echo the refresh token or the client secret.
   */
  async exchangeOAuthToken(grant: OAuthRefreshGrant): Promise<OAuthTokenResponse> {
    const upstream = this.#upstream(grant.upstreamId);
    const denied = (reason: string) => new PinnedEgressError('UPSTREAM_POLICY_DENIED', reason, { requestTransmitted: false });
    if (!resolveUpstreamAuthPolicy(upstream).allowedAuthSchemes.includes('oauth2_bearer')) {
      throw denied('oauth2_bearer not allowed for this upstream');
    }
    const endpoint = upstream.oauthTokenEndpoint;
    if (!endpoint || upstreamAuthPolicyViolation(upstream) !== undefined || !isRootCaPem(endpoint.rootCertPem)) {
      throw denied('no valid OAuth token endpoint is pinned');
    }
    const payload = {
      grant_type: 'refresh_token',
      refresh_token: grant.refreshToken,
      ...(grant.clientId === undefined ? {} : { client_id: grant.clientId }),
      ...(grant.clientSecret === undefined ? {} : { client_secret: grant.clientSecret }),
    };
    const isForm = endpoint.requestEncoding === 'form';
    const bodyBytes = utf8Bytes(isForm ? new URLSearchParams(payload).toString() : JSON.stringify(payload));
    const deadline = new Deadline(TOKEN_EXCHANGE_TIMEOUT_MS);
    try {
      return await this.#transport.post({
        endpoint,
        connectTarget: this.#oauthConnectTargets?.[grant.upstreamId],
        path: endpoint.path,
        headers: {
          ...lowerCaseNames(endpoint.fixedHeaders),
          host: hostHeader(endpoint.host),
          'content-type': isForm ? 'application/x-www-form-urlencoded' : 'application/json',
          'content-length': bodyBytes.byteLength,
          accept: 'application/json',
          'accept-encoding': 'identity',
          connection: 'close',
        },
        bodyBytes,
        deadline,
        consume: (res, _tls, startedAtMs) => readTokenResponse(res, startedAtMs, deadline),
      });
    } catch (error) {
      if (error instanceof PinnedEgressError) throw new PinnedEgressError(error.code, `OAuth token endpoint: ${error.reason}`, error);
      throw error;
    } finally {
      deadline.clear();
    }
  }

  #upstream(upstreamId: string): TlsUpstreamTarget {
    const upstream = this.#trustBundle.upstreams.find((u) => u.upstreamId === upstreamId);
    if (!upstream) throw new PinnedEgressError('UPSTREAM_POLICY_DENIED', 'unknown upstream');
    return upstream;
  }

  /** Decides by policy first, so that a scheme the upstream does not allow can never cause a refresh. */
  async #credentialFor(upstream: TlsUpstreamTarget, deadline: Deadline): Promise<ActiveCredential> {
    const { upstreamId } = upstream;
    const assertAllowed = (scheme: AuthScheme): void => {
      if (!resolveUpstreamAuthPolicy(upstream).allowedAuthSchemes.includes(scheme)) {
        throw new PinnedEgressError('UPSTREAM_POLICY_DENIED', 'authentication scheme not allowed');
      }
    };
    const apiKey = this.#apiKeys.get(upstreamId);
    if (apiKey !== undefined || !this.#credentials) {
      assertAllowed('api_key');
      if (!apiKey) throw new PinnedEgressError('UPSTREAM_AUTH_FAILED', 'no API key provisioned');
      if (!/^[\x21-\x7e]+$/.test(apiKey)) {
        throw new PinnedEgressError('UPSTREAM_AUTH_FAILED', 'provisioned API key is malformed');
      }
      return { scheme: 'api_key', secret: apiKey };
    }
    try {
      assertAllowed(this.#credentials.credentialScheme(upstreamId));
      const credential = await deadline.race(this.#credentials.getCredential(upstreamId));
      assertAllowed(credential.scheme); // the source may be a custom one that answers differently now
      return credential;
    } catch (error) {
      if (error instanceof OAuthCredentialError) throw new PinnedEgressError('UPSTREAM_AUTH_FAILED', error.reason);
      throw error;
    }
  }

  #send(
    upstream: TlsUpstreamTarget, req: PinnedEgressRequest, credential: ActiveCredential, deadline: Deadline,
  ): Promise<PinnedEgressResult> {
    return this.#transport.post({
      endpoint: upstream,
      connectTarget: this.#connectTargets?.[upstream.upstreamId],
      path: req.path,
      headers: buildHeaders(upstream, req, credential),
      bodyBytes: req.bodyBytes,
      deadline,
      consume: (res, tlsProvenance, startedAtMs) =>
        this.#consume(req, upstream, credential.scheme, res, tlsProvenance, startedAtMs, deadline),
    });
  }

  async #consume(
    req: PinnedEgressRequest,
    upstream: TlsUpstreamTarget,
    authScheme: AuthScheme,
    res: http.IncomingMessage,
    tlsProvenance: TlsProvenance,
    startedAtMs: number,
    deadline: Deadline,
  ): Promise<PinnedEgressResult> {
    const httpStatus = res.statusCode ?? 0;
    const isSse = /^text\/event-stream\s*(?:;|$)/i.test(res.headers['content-type'] ?? '');
    const base = {
      upstreamId: upstream.upstreamId,
      upstreamHost: upstream.host,
      upstreamPath: req.path,
      httpMethod: 'POST',
      httpStatus,
      authScheme,
      credentialClass: resolveUpstreamAuthPolicy(upstream).credentialClass,
      tls: tlsProvenance,
      isSse,
      startedAtMs,
    } as const;
    const failed = (scrubbedErrorCode: ScrubbedUpstreamErrorCode, respHash: Hex32): PinnedEgressResult => ({
      ...base,
      body: Buffer.alloc(0),
      upstreamRespHash: respHash,
      servedModel: '',
      upstreamRequestId: '',
      usage: { ...ZERO_USAGE },
      usageAuthoritative: false,
      extractedText: '',
      streamCompletedCleanly: false,
      scrubbedErrorCode,
      completedAtMs: this.enclaveClockMs(),
    });

    const emptyHash = sha256Hex(new Uint8Array(0));
    if (httpStatus !== 200) {
      // The error body and headers may echo secrets: drop the socket without reading them.
      discard(res);
      return failed(mapHttpStatus(httpStatus), emptyHash);
    }
    if (isSse !== req.stream) {
      discard(res);
      return failed('UPSTREAM_SERVER_ERROR', emptyHash);
    }

    const facts = new ResponseFacts(sseProtocolFor(upstream.apiFormat, req.path));
    const sse = isSse ? new SseParser(facts) : undefined;
    const released: Buffer[] = [];
    const read = await readBody(res, deadline, MAX_RESPONSE_BYTES, (raw) => {
      const events = sse ? sse.push(raw) : raw;
      if (events.length === 0) return;
      released.push(events);
      if (sse) req.onChunk?.(events);
    });
    const body = Buffer.concat(released);

    if (!sse) {
      if (read.failure) return failed(read.failure, read.sha256);
      try {
        facts.ingestJson(parseJsonBytesStrict(body));
      } catch {
        return failed('UPSTREAM_SERVER_ERROR', read.sha256);
      }
    }

    // Even after a clean EOF, SSE needs its terminal event and no dangling partial event.
    const truncated = sse !== undefined && (!facts.sawTerminalEvent || sse.hasPartialEvent);
    const failure = read.failure ?? (truncated ? 'UPSTREAM_TRUNCATED' : undefined);
    // The fault that ended a stream may have been its usage. The call still needs a record.
    let usage = { ...ZERO_USAGE };
    try {
      usage = facts.usage();
    } catch {
      if (failure === undefined) return failed('UPSTREAM_SERVER_ERROR', read.sha256);
    }
    return {
      ...base,
      body,
      upstreamRespHash: read.sha256,
      servedModel: facts.servedModel,
      upstreamRequestId: facts.upstreamRequestId,
      usage,
      usageAuthoritative: facts.usageAuthoritative,
      extractedText: facts.text,
      streamCompletedCleanly: failure === undefined,
      ...(failure ? { scrubbedErrorCode: failure } : {}),
      completedAtMs: this.enclaveClockMs(),
    };
  }
}

// ---------------------------------------------------------------------------
// Shared transport
// ---------------------------------------------------------------------------

/** What `PinnedTransport` checks a server against: an upstream or an OAuth2 token endpoint. */
interface PinnedEndpoint {
  host: string;
  rootCertPem: string;
  issuerSpkiPins: readonly Hex32[];
  minSctCount: number;
  allowedCtLogIds: readonly string[];
}

interface PinnedPost<T> {
  endpoint: PinnedEndpoint;
  connectTarget: ConnectTarget | undefined;
  path: string;
  headers: http.OutgoingHttpHeaders;
  bodyBytes: Uint8Array;
  deadline: Deadline;
  /** Called only for a response that passed every transport check. */
  consume: (res: http.IncomingMessage, tls: TlsProvenance, startedAtMs: number) => Promise<T>;
}

/** The only way out of the enclave: one POST over one fresh, fully verified TLS 1.3 connection. */
class PinnedTransport {
  readonly nowMs: () => number;
  readonly #clockIsSimulated: boolean;

  constructor(
    private readonly trustBundle: Pick<UpstreamTlsTrustBundle, 'ctLogs'>,
    private readonly buildFloorTs: number,
    simulatedClockMs: number | undefined,
  ) {
    this.#clockIsSimulated = simulatedClockMs !== undefined;
    if (simulatedClockMs === undefined) {
      this.nowMs = () => Date.now();
    } else {
      const origin = performance.now();
      this.nowMs = () => Math.floor(simulatedClockMs + performance.now() - origin);
    }
  }

  async post<T>({ endpoint, connectTarget, path, headers, bodyBytes, deadline, consume }: PinnedPost<T>): Promise<T> {
    const facts: ExchangeFailureFacts = { requestTransmitted: false };
    let socket: tls.TLSSocket | undefined;
    try {
      const startedAtMs = this.nowMs();
      if (startedAtMs < this.buildFloorTs) {
        throw new PinnedEgressError('UPSTREAM_TLS_FAILED', 'enclave clock is before the build floor');
      }
      socket = await this.#connect(endpoint, connectTarget ?? { address: endpoint.host, port: 443 }, deadline);
      const provenance = verifyPeerChain(socket, endpoint, this.trustBundle.ctLogs, this.nowMs());
      facts.requestTransmitted = true;
      const res = await sendRequest(socket, path, headers, bodyBytes, deadline);
      facts.httpStatus = res.statusCode;
      assertAdmissible(res);
      return await consume(res, provenance, startedAtMs);
    } catch (error) {
      throw error instanceof PinnedEgressError ? new PinnedEgressError(error.code, error.reason, facts) : error;
    } finally {
      socket?.destroy();
    }
  }

  #connect(endpoint: PinnedEndpoint, target: ConnectTarget, deadline: Deadline): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: target.address,
        port: target.port,
        // TLS has no SNI for IP literals (RFC 6066).
        servername: isIP(endpoint.host) ? '' : endpoint.host,
        checkServerIdentity: (_name, cert) => tls.checkServerIdentity(endpoint.host, cert),
        // An explicit `ca` replaces the default roots, including NODE_EXTRA_CA_CERTS.
        ca: [endpoint.rootCertPem],
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ALPNProtocols: ['http/1.1'],
        // OpenSSL judges validity by wall clock, so under a simulated clock its verdict is
        // read from `authorizationError` in verifyPeerChain, where only validity-date
        // errors are tolerated. The handshake still proves possession of the leaf key.
        rejectUnauthorized: !this.#clockIsSimulated,
      });
      const cancel = deadline.onExpire(() => {
        socket.destroy();
        reject(new PinnedEgressError('UPSTREAM_TIMEOUT', 'TLS connect timed out'));
      });
      socket.once('secureConnect', () => {
        cancel();
        resolve(socket);
      });
      // Permanent listener: late socket errors surface through the HTTP response instead.
      socket.on('error', (error: NodeJS.ErrnoException) => {
        cancel();
        reject(new PinnedEgressError('UPSTREAM_TLS_FAILED', error.code ?? 'TLS handshake failed'));
      });
    });
  }
}

/** Redirects and compressed bodies are refused before a body byte is read. */
function assertAdmissible(res: http.IncomingMessage): void {
  const httpStatus = res.statusCode ?? 0;
  if (httpStatus >= 300 && httpStatus < 400) {
    throw new PinnedEgressError('UPSTREAM_POLICY_DENIED', 'redirect refused');
  }
  const encoding = res.headers['content-encoding'];
  if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') {
    throw new PinnedEgressError('UPSTREAM_POLICY_DENIED', 'non-identity content encoding refused');
  }
}

/** Drops a response whose body and headers may echo secrets, without reading it. */
function discard(res: http.IncomingMessage): void {
  res.on('error', () => {});
  res.destroy();
}

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

const hostHeader = (host: string): string => (isIP(host) === 6 ? `[${host}]` : host);

/** Header names are case-insensitive but object keys are not: lower-cased, a later key always replaces an earlier one. */
const lowerCaseNames = (headers: Readonly<Record<string, string>> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

/** The complete header set. Nothing from the guest, buyer or seller is ever forwarded here. */
function buildHeaders(
  upstream: TlsUpstreamTarget, req: PinnedEgressRequest, credential: ActiveCredential,
): http.OutgoingHttpHeaders {
  const isAnthropic = upstream.apiFormat === 'anthropic';
  const authorization: http.OutgoingHttpHeaders = credential.scheme === 'oauth2_bearer'
    ? { authorization: `Bearer ${credential.accessToken}` }
    : isAnthropic ? { 'x-api-key': credential.secret } : { authorization: `Bearer ${credential.secret}` };
  return {
    ...lowerCaseNames(upstream.fixedHeaders), // `request` has checked that these contain none of the names below
    host: hostHeader(upstream.host),
    'content-type': 'application/json',
    'content-length': req.bodyBytes.byteLength,
    accept: req.stream ? 'text/event-stream' : 'application/json',
    'accept-encoding': 'identity',
    connection: 'close',
    ...authorization,
    ...(isAnthropic ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
  };
}

// ---------------------------------------------------------------------------
// OAuth2 token response
// ---------------------------------------------------------------------------

/** Below this an `expires_at` is in seconds: as milliseconds it would lie in 1973. */
const MIN_EPOCH_MS = 100_000_000_000;
/** No real access token lives longer than a year; a larger number is an error or an attempt to stop rotation. */
const MAX_OAUTH_TOKEN_LIFETIME_SECS = 31_536_000;
const MAX_OAUTH_TOKEN_LIFETIME_MS = MAX_OAUTH_TOKEN_LIFETIME_SECS * 1000;
/** How far `expires_in` and `expires_at` in one answer may disagree. */
const EXPIRY_CONFLICT_TOLERANCE_MS = 60_000;

/**
 * Checks the raw fields before any arithmetic. Counted from before the request,
 * so the token never seems to live longer than it does. `undefined`: refuse.
 */
function parseTokenExpiry({ expires_in: expiresIn, expires_at: expiresAt }: JsonObject, startedAtMs: number): number | undefined {
  const isInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
  const candidates: number[] = [];
  if (expiresIn !== undefined) {
    if (!isInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_OAUTH_TOKEN_LIFETIME_SECS) return undefined;
    candidates.push(startedAtMs + expiresIn * 1000);
  }
  if (expiresAt !== undefined) {
    if (!isInteger(expiresAt)) return undefined;
    const atMs = expiresAt < MIN_EPOCH_MS ? expiresAt * 1000 : expiresAt;
    if (atMs <= startedAtMs || atMs > startedAtMs + MAX_OAUTH_TOKEN_LIFETIME_MS) return undefined;
    candidates.push(atMs);
  }
  if (candidates.length === 0) return undefined;
  const earliest = Math.min(...candidates);
  return Math.max(...candidates) - earliest > EXPIRY_CONFLICT_TOLERANCE_MS ? undefined : earliest;
}

/** Strict JSON only. Every error text is fixed, because a parser message could quote a token. */
async function readTokenResponse(res: http.IncomingMessage, startedAtMs: number, deadline: Deadline): Promise<OAuthTokenResponse> {
  const status = res.statusCode ?? 0;
  if (status !== 200) {
    discard(res);
    const code = mapHttpStatus(status);
    // A refused grant is an authentication failure, whichever 4xx the server chose.
    throw new PinnedEgressError(code === 'UPSTREAM_BAD_REQUEST' ? 'UPSTREAM_AUTH_FAILED' : code, 'refresh refused');
  }
  const chunks: Buffer[] = [];
  const read = await readBody(res, deadline, MAX_TOKEN_RESPONSE_BYTES, (raw) => chunks.push(raw));
  if (read.failure) throw new PinnedEgressError(read.failure, 'incomplete token response');
  const malformed = new PinnedEgressError('UPSTREAM_AUTH_FAILED', 'malformed token response');
  let body: JsonObject | undefined;
  try {
    body = asObject(parseJsonBytesStrict(Buffer.concat(chunks)));
  } catch {
    throw malformed;
  }
  // `String(['bearer'])` is 'bearer' too, so the type is checked first.
  if (typeof body?.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer') throw malformed;
  const expiresAtMs = parseTokenExpiry(body, startedAtMs);
  if (expiresAtMs === undefined) throw malformed;
  const response = {
    accessToken: body.access_token,
    ...(body.refresh_token === undefined || body.refresh_token === null ? {} : { refreshToken: body.refresh_token }),
    expiresAtMs,
  } as OAuthTokenResponse;
  try {
    assertValidTokenResponse(response);
  } catch {
    throw malformed;
  }
  return response;
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

function assertPathAllowed(upstream: TlsUpstreamTarget, path: string): void {
  if (/[?#\r\n]/.test(path) || path.includes('..') || !upstream.allowedPaths.includes(path)) {
    throw new PinnedEgressError('UPSTREAM_POLICY_DENIED', 'path not allowed');
  }
}

function mapHttpStatus(status: number): ScrubbedUpstreamErrorCode {
  switch (status) {
    case 401:
    case 403: return 'UPSTREAM_AUTH_FAILED';
    case 408:
    case 504: return 'UPSTREAM_TIMEOUT';
    case 429: return 'UPSTREAM_RATE_LIMITED';
    case 503:
    case 529: return 'UPSTREAM_OVERLOADED'; // 529 is Anthropic's overloaded status
    default: return status >= 400 && status < 500 ? 'UPSTREAM_BAD_REQUEST' : 'UPSTREAM_SERVER_ERROR';
  }
}

/** One wall-clock budget shared by credential refresh, connect, headers and body. */
class Deadline {
  private readonly listeners = new Set<() => void>();
  private readonly timer: NodeJS.Timeout;
  private expired = false;
  private readonly expire = (): void => {
    this.expired = true;
    for (const listener of [...this.listeners]) listener();
  };

  constructor(ms: number, private readonly signal?: AbortSignal) {
    this.timer = setTimeout(this.expire, ms);
    signal?.addEventListener('abort', this.expire, { once: true });
    if (signal?.aborted) this.expired = true;
  }
  onExpire(listener: () => void): () => void {
    this.listeners.add(listener);
    // Expiry between two phases must still reach the next phase, but never synchronously.
    if (this.expired) queueMicrotask(() => { if (this.listeners.has(listener)) listener(); });
    return () => this.listeners.delete(listener);
  }
  /** Stops waiting for shared work at expiry, without cancelling it for others. */
  race<T>(work: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = this.onExpire(() => reject(new PinnedEgressError('UPSTREAM_TIMEOUT', 'no credential before the deadline')));
      work.finally(cancel).then(resolve, reject);
    });
  }
  clear(): void {
    clearTimeout(this.timer);
    this.signal?.removeEventListener('abort', this.expire);
    this.listeners.clear();
  }
}

// ---------------------------------------------------------------------------
// Certificate chain verification
// ---------------------------------------------------------------------------

/** The only OpenSSL verdicts a simulated clock may override; both are re-checked below. */
const VALIDITY_DATE_ERRORS: readonly string[] = ['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID'];

/** Leaf first; stops at the self-signed root that Node appends from the pinned store. */
function collectPeerChain(leaf: tls.DetailedPeerCertificate): X509Certificate[] {
  const chain: X509Certificate[] = [];
  const seen = new Set<string>();
  let current: tls.DetailedPeerCertificate | undefined = leaf;
  while (current?.raw && !seen.has(current.fingerprint256)) {
    seen.add(current.fingerprint256);
    chain.push(new X509Certificate(current.raw));
    current = current.issuerCertificate;
  }
  return chain;
}

/** Everything that must hold before a request byte is written. */
function verifyPeerChain(
  socket: tls.TLSSocket,
  endpoint: PinnedEndpoint,
  ctLogs: readonly CtLogKeyConfig[],
  enclaveClockMs: number,
): TlsProvenance {
  const deny = (reason: string): never => {
    throw new PinnedEgressError('UPSTREAM_TLS_FAILED', reason);
  };

  if (socket.getProtocol() !== 'TLSv1.3') deny('TLS 1.3 required');
  if (!socket.authorized) {
    // Reachable only under a simulated clock; otherwise the handshake already failed.
    const code = String(socket.authorizationError);
    if (!VALIDITY_DATE_ERRORS.includes(code)) deny(code);
  }

  const peerCert = socket.getPeerCertificate(true);
  if (!peerCert?.raw) deny('no peer certificate');
  if (tls.checkServerIdentity(endpoint.host, peerCert) !== undefined) deny('certificate SAN mismatch');

  const [leaf, issuer] = collectPeerChain(peerCert);
  if (!leaf || !issuer) return deny('incomplete certificate chain');
  // The anchor is the pinned PEM itself, never a certificate taken from the wire.
  const root = new X509Certificate(endpoint.rootCertPem);
  if (leaf.ca || !issuer.ca || !root.ca) deny('unexpected CA flags in chain');
  if (!leaf.checkIssued(issuer) || !leaf.verify(issuer.publicKey)) deny('leaf not signed by issuer');
  if (!issuer.checkIssued(root) || !issuer.verify(root.publicKey)) deny('issuer not signed by pinned root');

  const issuerSpkiSha256 = getCertSpkiSha256(issuer.raw);
  if (!endpoint.issuerSpkiPins.includes(issuerSpkiSha256)) deny('issuer SPKI not pinned');

  for (const cert of [leaf, issuer, root]) {
    const notBefore = Date.parse(cert.validFrom);
    const notAfter = Date.parse(cert.validTo);
    if (!(notBefore <= enclaveClockMs && enclaveClockMs <= notAfter)) {
      deny('certificate outside its validity window');
    }
  }

  const { allowedCtLogIds, minSctCount } = endpoint;
  const ctLogIds = verifyCertScts({ leafCertDer: leaf.raw, ctLogs, allowedCtLogIds, nowMs: enclaveClockMs });
  if (ctLogIds.length < minSctCount) deny('insufficient valid SCTs');

  return {
    tlsVersion: 'TLSv1.3',
    tlsCipher: socket.getCipher().name,
    leafCertSha256: sha256Hex(leaf.raw),
    leafSpkiSha256: getCertSpkiSha256(leaf.raw),
    issuerSpkiSha256,
    leafCertNotBeforeMs: Date.parse(leaf.validFrom),
    leafCertNotAfterMs: Date.parse(leaf.validTo),
    sctCount: ctLogIds.length,
    ctLogIds,
  };
}

// ---------------------------------------------------------------------------
// HTTP over the verified socket
// ---------------------------------------------------------------------------

function sendRequest(
  socket: tls.TLSSocket,
  path: string,
  headers: http.OutgoingHttpHeaders,
  bodyBytes: Uint8Array,
  deadline: Deadline,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      method: 'POST',
      path,
      headers,
      // Plain `http` framing over the already-verified TLS socket. Connecting first
      // guarantees no request byte is written before verifyPeerChain has passed.
      createConnection: () => socket,
    });
    const cancel = deadline.onExpire(() => {
      reject(new PinnedEgressError('UPSTREAM_TIMEOUT', 'no response headers before the deadline'));
      outgoing.destroy();
    });
    outgoing.once('response', (res) => {
      cancel();
      resolve(res);
    });
    outgoing.on('error', () => {
      cancel();
      reject(new PinnedEgressError('UPSTREAM_TRUNCATED', 'connection lost before response headers'));
    });
    outgoing.end(bodyBytes);
  });
}

interface BodyReadResult {
  sha256: Hex32;
  failure?: ScrubbedUpstreamErrorCode;
}

/** Thrown by the SSE parser to stop the read; `code` becomes the call's scrubbed error. */
class UpstreamStreamFault extends Error {
  constructor(readonly code: ScrubbedUpstreamErrorCode) {
    super(code);
  }
}

function readBody(
  res: http.IncomingMessage,
  deadline: Deadline,
  maxBytes: number,
  onRaw: (raw: Buffer) => void,
): Promise<BodyReadResult> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let total = 0;
    let settled = false;

    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cancel();
      action();
      res.destroy();
    };
    const finish = (failure?: ScrubbedUpstreamErrorCode): void => settle(() => resolve({
      sha256: hash.digest('hex'),
      ...(failure ? { failure } : {}),
    }));
    const cancel = deadline.onExpire(() => finish('UPSTREAM_TIMEOUT'));

    res.on('data', (raw: Buffer) => {
      if (settled) return;
      total += raw.length;
      if (total > maxBytes) return finish('UPSTREAM_SERVER_ERROR');
      hash.update(raw);
      try {
        onRaw(raw);
      } catch (error) {
        if (error instanceof UpstreamStreamFault) finish(error.code);
        else settle(() => reject(error as Error)); // the caller's onChunk threw
      }
    });
    // `end` fires only for a fully framed message; `complete` double-checks that.
    res.on('end', () => finish(res.complete ? undefined : 'UPSTREAM_TRUNCATED'));
    res.on('aborted', () => finish('UPSTREAM_TRUNCATED'));
    res.on('error', () => finish('UPSTREAM_TRUNCATED'));
    res.on('close', () => finish('UPSTREAM_TRUNCATED'));
  });
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function asObjects(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) return [];
  return value.map(asObject).filter((item) => item !== undefined);
}

/** One streaming protocol per endpoint. They differ in event shapes and in how a stream ends. */
type SseProtocol = 'anthropic-messages' | 'openai-chat' | 'openai-responses';

function sseProtocolFor(format: TlsUpstreamTarget['apiFormat'], path: string): SseProtocol {
  if (format === 'anthropic') return 'anthropic-messages';
  return path === '/v1/responses' ? 'openai-responses' : 'openai-chat';
}

/** The event that ends a complete stream. Chat Completions ends with the literal `[DONE]` instead. */
const TERMINAL_EVENT_TYPE: Readonly<Record<SseProtocol, string | undefined>> = {
  'anthropic-messages': 'message_stop',
  'openai-chat': undefined,
  'openai-responses': 'response.completed',
};

/** Accumulates model, id, usage and text from one JSON body or a sequence of SSE events. */
class ResponseFacts {
  servedModel = '';
  upstreamRequestId = '';
  text = '';
  sawTerminalEvent = false;
  /** Latest value of each usage field; streaming usage is cumulative. */
  private readonly rawUsage: JsonObject = Object.create(null) as JsonObject;

  constructor(private readonly protocol: SseProtocol) {}

  /** The upstream itself reported both counts. An empty or partial `usage` object is not enough to bill from. */
  get usageAuthoritative(): boolean {
    const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const { input, output } = this.reportedCounts();
    return isCount(input) && isCount(output);
  }

  private reportedCounts(): { input: unknown; output: unknown } {
    const u = this.rawUsage;
    return this.protocol === 'openai-chat'
      ? { input: u.prompt_tokens, output: u.completion_tokens }
      : { input: u.input_tokens, output: u.output_tokens };
  }

  ingestJson(value: unknown): void {
    const obj = asObject(value);
    if (!obj) throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
    this.ingestIdentityAndUsage(obj);
    switch (this.protocol) {
      case 'anthropic-messages':
        for (const block of asObjects(obj.content)) {
          if (block.type === 'text') this.appendText(block.text);
        }
        break;
      case 'openai-chat':
        for (const choice of asObjects(obj.choices)) this.appendText(asObject(choice.message)?.content);
        break;
      case 'openai-responses':
        for (const item of asObjects(obj.output)) {
          for (const part of asObjects(item.content)) {
            if (part.type === 'output_text') this.appendText(part.text);
          }
        }
        break;
    }
    this.usage(); // validate now so malformed counts fail this call
  }

  ingestSseEvent(eventName: string, data: string): void {
    // Anything after the terminal marker could not be bound to the finished message.
    if (this.sawTerminalEvent) throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
    if (this.protocol === 'openai-chat' && data === '[DONE]') {
      this.sawTerminalEvent = true;
      return;
    }

    const obj = asObject(parseJsonStrict(data));
    if (!obj) throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
    const type = obj.type ?? eventName;
    const error = asObject(obj.error);
    if (type === 'error' || type === 'response.failed' || error) {
      throw new UpstreamStreamFault(mapStreamErrorType(error?.type));
    }

    switch (this.protocol) {
      case 'anthropic-messages': {
        const message = asObject(obj.message);
        if (message) this.ingestIdentityAndUsage(message);
        this.mergeUsage(obj.usage);
        const delta = asObject(obj.delta);
        if (type === 'content_block_delta' && delta?.type === 'text_delta') this.appendText(delta.text);
        break;
      }
      case 'openai-chat':
        this.ingestIdentityAndUsage(obj);
        for (const choice of asObjects(obj.choices)) this.appendText(asObject(choice.delta)?.content);
        break;
      case 'openai-responses': {
        const response = asObject(obj.response); // lifecycle events nest the message; deltas have none
        if (response) this.ingestIdentityAndUsage(response);
        if (type === 'response.output_text.delta') this.appendText(obj.delta);
        break;
      }
    }
    this.usage();
    if (type === TERMINAL_EVENT_TYPE[this.protocol]) this.sawTerminalEvent = true;
  }

  /**
   * Normalises to `input = fresh + cached`. Anthropic reports cache reads
   * outside `input_tokens`; OpenAI reports them as a subset of the prompt count.
   */
  usage(): UpstreamUsage {
    const u = this.rawUsage;
    if (this.protocol === 'anthropic-messages') {
      const freshInputTokens = tokenCount(u.input_tokens) + tokenCount(u.cache_creation_input_tokens);
      const cachedInputTokens = tokenCount(u.cache_read_input_tokens);
      return {
        inputTokens: freshInputTokens + cachedInputTokens,
        outputTokens: tokenCount(u.output_tokens),
        cachedInputTokens,
        freshInputTokens,
      };
    }
    const { input, output } = this.reportedCounts();
    const inputTokens = tokenCount(input);
    const details = asObject(this.protocol === 'openai-chat' ? u.prompt_tokens_details : u.input_tokens_details);
    const cachedInputTokens = tokenCount(details?.cached_tokens);
    if (cachedInputTokens > inputTokens) throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
    return {
      inputTokens,
      outputTokens: tokenCount(output),
      cachedInputTokens,
      freshInputTokens: inputTokens - cachedInputTokens,
    };
  }

  private ingestIdentityAndUsage(obj: JsonObject): void {
    if (typeof obj.model === 'string') {
      // One response is served by one model; a mid-stream switch is never legitimate.
      if (this.servedModel !== '' && this.servedModel !== obj.model) {
        throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
      }
      this.servedModel = obj.model;
    }
    if (typeof obj.id === 'string' && this.upstreamRequestId === '') this.upstreamRequestId = obj.id;
    this.mergeUsage(obj.usage);
  }

  private mergeUsage(value: unknown): void {
    for (const [key, count] of Object.entries(asObject(value) ?? {})) {
      if (count !== null) this.rawUsage[key] = count;
    }
  }

  private appendText(value: unknown): void {
    if (typeof value === 'string') this.text += value;
  }
}

function tokenCount(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
  }
  return value;
}

function mapStreamErrorType(type: unknown): ScrubbedUpstreamErrorCode {
  switch (type) {
    case 'overloaded_error': return 'UPSTREAM_OVERLOADED';
    case 'rate_limit_error': return 'UPSTREAM_RATE_LIMITED';
    case 'authentication_error':
    case 'permission_error': return 'UPSTREAM_AUTH_FAILED';
    case 'invalid_request_error': return 'UPSTREAM_BAD_REQUEST';
    default: return 'UPSTREAM_SERVER_ERROR';
  }
}

const LF = 0x0a;

/**
 * Incremental SSE parser. `push` returns the raw bytes of all events completed
 * so far, so bytes are released only after their event was accepted. Comment
 * lines (`: ...`) pass through but never reach `ResponseFacts`.
 */
class SseParser {
  private pending: Buffer = Buffer.alloc(0);
  /** Start of the first line in `pending` that has not been processed yet. */
  private lineStart = 0;
  private eventName = '';
  private dataLines: string[] = [];

  constructor(private readonly facts: ResponseFacts) {}

  push(raw: Buffer): Buffer {
    let scanFrom = this.pending.length;
    this.pending = this.pending.length === 0 ? raw : Buffer.concat([this.pending, raw]);
    let releasedEnd = 0;
    for (;;) {
      const lf = this.pending.indexOf(LF, scanFrom);
      if (lf === -1) break;
      const isBlank = this.processLine(this.pending.subarray(this.lineStart, lf));
      this.lineStart = lf + 1;
      scanFrom = lf + 1;
      if (isBlank) releasedEnd = lf + 1;
    }
    const released = this.pending.subarray(0, releasedEnd);
    this.pending = this.pending.subarray(releasedEnd);
    this.lineStart -= releasedEnd;
    return released;
  }

  get hasPartialEvent(): boolean {
    return this.pending.length > 0;
  }

  /** Returns true for the blank line that ends an event. */
  private processLine(bytes: Buffer): boolean {
    let line: string;
    try {
      line = utf8Decode(bytes);
    } catch {
      throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
    }
    if (line.endsWith('\r')) line = line.slice(0, -1);
    // A bare CR is also an SSE line break; refuse it so no other parser can disagree with us.
    if (line.includes('\r')) throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR');
    if (line === '') {
      this.dispatch();
      return true;
    }
    if (line.startsWith(':')) return false;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') this.eventName = value;
    else if (field === 'data') this.dataLines.push(value);
    return false;
  }

  private dispatch(): void {
    const { eventName, dataLines } = this;
    this.eventName = '';
    this.dataLines = [];
    if (dataLines.length === 0) return;
    try {
      this.facts.ingestSseEvent(eventName, dataLines.join('\n'));
    } catch (error) {
      if (error instanceof UpstreamStreamFault) throw error;
      throw new UpstreamStreamFault('UPSTREAM_SERVER_ERROR'); // invalid or duplicate-key JSON
    }
  }
}
