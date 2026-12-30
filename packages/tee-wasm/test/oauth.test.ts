/**
 * SPEC section 9.4: enclave-managed OAuth2 credentials. Real TLS 1.3 token and
 * model servers, single-use refresh tokens, compiled Zig guests.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ABI_ERR,
  isValidHost,
  upstreamAuthPolicyViolation,
  type OAuthTokenEndpointConfig,
  type SealedCredentialBlobV1,
  type TeeExecutionReceiptV1,
  type UpstreamCredential,
  type TlsUpstreamTarget,
  type UpstreamTlsTrustBundle,
} from '../src/types.js';
import {
  bytesToBase64,
  canonicalJcs,
  concatBytes,
  hexToBytes,
  lengthPrefixedUtf8,
  sha256,
  sha256JcsHex,
  utf8Bytes,
} from '../src/crypto/canonical.js';
import {
  aesGcmSeal,
  computeEnclaveInstanceId,
  enclaveSignAlgId,
  generateEnclaveSignKeyPair,
  hkdfSha256,
  signEnclaveMessage,
  signSecp256k1,
} from '../src/crypto/keys.js';
import { buildAntseedRdV2, computeBundleDigest, receiptSigningBytes, sellerBoundSigningBytes } from '../src/crypto/report-data.js';
import {
  ANTHROPIC_HOST,
  CLOUD_IAM_HOST,
  CLOUD_IAM_TOKEN_PATH,
  CLOUD_IAM_UPSTREAM_ID as CLOUD,
  CONSUMER_OAUTH_TOKEN_PATH,
  CONSUMER_OAUTH_UPSTREAM_ID as CONSUMER,
  OAUTH_TOKEN_HOST,
} from '../src/tls/ca-fixtures.js';
import { MockOAuthTokenServer, MockUpstreamCluster, type IssuedTokens, type MockOAuthBehavior, type MockTlsServer } from '../src/tls/mock-upstreams.js';
import { PinnedEgressClient, PinnedEgressError, type PinnedEgressClientOptions } from '../src/tls/pinned-egress.js';
import { HostTransportProxy } from '../src/runtime/enclave-runtime.js';
import {
  OAuthCredentialManager,
  SealedCredentialStore,
  type CredentialSource,
  type OAuthTokenExchange,
  type OAuthTokenResponse,
} from '../src/runtime/oauth-credentials.js';
import { evaluateTeeBadge } from '../src/verifier/badge-evaluator.js';
import { verifyEnclaveSession } from '../src/verifier/session-verifier.js';
import { signTrustManifest } from '../src/verifier/trust-manifest.js';
import { buildDecoyMixer, buildEnvelopeCall, buildErrorBodyExfiltrator, buildInfiniteLoop, buildRespondError } from '../src/wasm/test-wasm-builder.js';
import {
  API_KEYS,
  BuyerClient,
  OPUS,
  anthropicSseText,
  bootEnclave,
  createWorld,
  guestWasm,
  launchEnclave,
  type BuyerClientOptions,
  type BuyerOutcome,
  type EnclaveSpec,
  type PocWorld,
} from '../src/harness.js';

const CLIENT = { clientId: 'client-antseed-poc', clientSecret: 'cs-SUPERSECRET-client' };
const PROMPT = 'PRIVATE-PROMPT: what is a TEE?';
const SYSTEM = 'PRIVATE-SYSTEM: be brief.';
const KB = 'SEALED-KB: refunds within 30 days.';
const HISTORY = 'oauth_account_history_not_prevented';

let cluster: MockUpstreamCluster;
let world: PocWorld;
let tokenServer: MockOAuthTokenServer;

beforeAll(async () => {
  cluster = await MockUpstreamCluster.start();
  world = createWorld(cluster.trustBundle, cluster.connectTargets(), cluster.oauthConnectTargets());
  tokenServer = cluster.oauthTokenServer;
}, 30_000);
afterAll(() => cluster?.stop());
beforeEach(() => {
  const { anthropic, openai, cloudIam, consumerOAuth, rogueOAuth, badSct } = cluster;
  for (const server of [anthropic, openai, cloudIam, consumerOAuth, tokenServer, rogueOAuth, ...Object.values(badSct)]) server.reset();
});

/** Not one decrypted byte arrived. Waits until the client has hung up, so that a late one would still be counted. */
async function expectNothingReceived(...servers: MockTlsServer[]): Promise<void> {
  for (const server of servers) {
    await server.allClientsGone();
    expect(server.receivedBytes).toBe(0);
    expect(server.requests).toHaveLength(0);
  }
}

const upstreamServer = (id: string) => (id === CLOUD ? cluster.cloudIam : cluster.consumerOAuth);
const oauth = ({ accessToken, refreshToken, expiresAtMs, clientId, clientSecret }: IssuedTokens, extra: object = {}): UpstreamCredential => ({
  kind: 'oauth2_bearer', accessToken, refreshToken, expiresAtMs,
  ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}), ...extra,
});
const expired = (tokens: IssuedTokens): IssuedTokens => {
  tokenServer.expireAccessToken(tokens.accessToken);
  return { ...tokens, expiresAtMs: Date.now() - 1 };
};
/** Still valid by its own date, but the upstream answers 401. */
const revoked = (tokens: IssuedTokens): IssuedTokens => {
  tokenServer.revokeAccessToken(tokens.accessToken);
  return tokens;
};
/** A copy of the trust bundle in which one upstream is different. */
const bundleWhere = (id: string, change: (u: TlsUpstreamTarget) => void): UpstreamTlsTrustBundle => {
  const bundle = structuredClone(cluster.trustBundle);
  change(bundle.upstreams.find((u) => u.upstreamId === id)!);
  return bundle;
};
const worldWhere = (id: string, change: (u: TlsUpstreamTarget) => void): PocWorld =>
  createWorld(bundleWhere(id, change), cluster.connectTargets(), cluster.oauthConnectTargets());

type Runtime = NonNullable<EnclaveSpec['runtime']>;
const reseller = (id: string, tokens: IssuedTokens, runtime: Runtime = {}): EnclaveSpec => ({
  mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller'), policy: { allowedUpstreams: [id] },
  upstreamCredentials: { [id]: oauth(tokens) }, runtime,
});
const privateAgent = (id: string, tokens: IssuedTokens, runtime: Runtime = {}): EnclaveSpec => ({
  ...reseller(id, tokens, runtime), mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_private_agent'), sealedAssets: { 0: KB },
});
const request = (extra: object = {}) => ({
  model: OPUS, max_tokens: 500, system: SYSTEM, messages: [{ role: 'user', content: PROMPT }], ...extra,
});

async function connect(spec: EnclaveSpec, options: BuyerClientOptions = {}, inWorld = world) {
  const booted = await launchEnclave(inWorld, spec);
  const buyer = await BuyerClient.connect(inWorld, booted.runtime, undefined, options);
  expect(buyer.attestation.failureReason).toBeUndefined();
  return { booted, buyer };
}

/** The enclave refuses the bundle for this reason, terminates and can never sign anything. */
async function expectProvisioningRejected(spec: EnclaveSpec, code: string, inWorld = world): Promise<void> {
  const booted = bootEnclave(inWorld, spec);
  await expect(booted.runtime.provision(await booted.seal()))
    .rejects.toMatchObject({ code: 'ERR_PROVISIONING_REJECTED', cause: { name: 'OAuthCredentialError', code } });
  expect(booted.runtime).toMatchObject({ state: 'TERMINATED', hasSigningKey: false });
}

function expectRejected(out: Pick<BuyerOutcome, 'verification' | 'badge'>, reason: string): void {
  expect(out.verification).toMatchObject({ ok: false, failureReason: reason });
  expect(out.badge).toMatchObject({ tier: 'none', fullTeVerified: false, privacyScope: 'integrity_only' });
}

/** What a careful host keeps on disk, and the counter it cannot reset. */
function hostStorage() {
  const blobs: SealedCredentialBlobV1[] = [];
  const hardwareSealKey = new Uint8Array(randomBytes(32));
  return {
    blobs,
    hardwareSealKey,
    runtime: { hardwareSealKey, onSealedCredential: (blob: SealedCredentialBlobV1) => { blobs.push(blob); } } satisfies Runtime,
    /** A restart with this blob and this counter value. */
    restart: (id: string, blob: SealedCredentialBlobV1 | undefined, minVersion?: number): Runtime => ({
      hardwareSealKey,
      onSealedCredential: (b) => { blobs.push(b); },
      ...(blob !== undefined ? { persistedSealedCredentials: { [id]: blob } } : {}),
      ...(minVersion === undefined ? {} : { minCredentialVersions: { [id]: minVersion } }),
    }),
  };
}

const bearerOf = (id: string, index = -1): string => upstreamServer(id).requests.at(index)!.headers.authorization!;

// ---------------------------------------------------------------------------

describe('happy paths', () => {
  const archetypes = [
    { archetype: 'reseller', tier: 'te_verified_reseller', spec: reseller },
    { archetype: 'private agent', tier: 'te_verified_private_logic', spec: privateAgent },
  ];
  const classes = [
    { id: CLOUD, credentialClass: 'cloud_iam_oauth', host: CLOUD_IAM_HOST, privacyScope: 'node_confidential', storeDisabled: true },
    { id: CONSUMER, credentialClass: 'consumer_oauth', host: ANTHROPIC_HOST, privacyScope: 'integrity_only', storeDisabled: false },
  ];
  const cases = classes.flatMap((c) => archetypes.flatMap((a) => [false, true].map((stream) => ({ ...c, ...a, stream }))));

  it.each(cases)('$credentialClass, $archetype, stream: $stream', async ({ id, credentialClass, host, privacyScope, storeDisabled, tier, spec, stream }) => {
    const tokens = expired(tokenServer.issue(CLIENT));
    const { buyer } = await connect(spec(id, tokens));
    const textChunks = ['Live ', 'through ', 'OAuth2 ✓'];
    upstreamServer(id).enqueue({ textChunks, chunkDelayMs: stream ? 20 : 0 });
    const arrivals: number[] = [];
    const out = await buyer.send({ body: request({ stream }), onPlaintext: () => arrivals.push(performance.now()) });

    expect(out.verification.failureReason).toBeUndefined();
    expect(stream ? anthropicSseText(out.text) : JSON.parse(out.text).content[0].text).toBe(textChunks.join(''));
    if (stream) expect(arrivals.at(-1)! - arrivals[0]!).toBeGreaterThan(40); // not buffered until the end

    // The execution claims are the same for every kind of account; only the privacy claim differs.
    expect(out.badge).toMatchObject({
      tier, fullTeVerified: true, upstreamSourceVerified: true, deliveredBytesVerbatim: true, verbatimUpstreamVerified: true, privacyScope,
    });
    expect(out.badge.disclosures).toContain('upstream_zdr_not_enforced_by_tee');
    expect(out.badge.disclosures.includes(HISTORY)).toBe(!storeDisabled);
    expect(out.badge.disclosures).not.toContain('host_os_plaintext_transport'); // E2E was active in both cases
    expect(out.receipt!.upstreamCalls).toHaveLength(1);
    expect(out.receipt!.upstreamCalls[0]).toMatchObject({
      upstreamId: id, upstreamHost: host, authScheme: 'oauth2_bearer', credentialClass, promptBinding: { effectiveParams: { storeDisabled } },
    });
    expect(tokenServer.requests).toHaveLength(1);
    expect(JSON.stringify([out.receipt, out.host, buyer.session])).not.toContain('SUPERSECRET');
  });

  it('cloud_iam_oauth refreshes with form encoding, consumer_oauth with JSON', async () => {
    for (const [id, path, contentType] of [
      [CLOUD, CLOUD_IAM_TOKEN_PATH, 'application/x-www-form-urlencoded'], [CONSUMER, CONSUMER_OAUTH_TOKEN_PATH, 'application/json'],
    ] as const) {
      const { buyer } = await connect(reseller(id, expired(tokenServer.issue(CLIENT))));
      expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
      expect(tokenServer.requests.at(-1)).toMatchObject({ path, headers: { host: OAUTH_TOKEN_HOST, 'content-type': contentType } });
    }
  });

  it('a buyer that requires node confidentiality never sends to a consumer_oauth session', async () => {
    const options = { policy: { requireNodeConfidential: true } };
    const { booted, buyer } = await connect(reseller(CONSUMER, tokenServer.issue()), options);
    const proxy = new HostTransportProxy(booted.runtime);
    await expect(buyer.send({ body: request(), proxy }))
      .rejects.toMatchObject({ name: 'SessionUnusableError', reason: 'node_confidentiality_unavailable' });
    expect(() => buyer.buildRequest({ body: request() })).toThrow('node_confidentiality_unavailable');
    expect(proxy.observedWireBuffers).toEqual([]);
    expect(cluster.consumerOAuth.requests).toEqual([]);

    const control = await connect(reseller(CLOUD, tokenServer.issue()), options);
    expect((await control.buyer.send({ body: request() })).badge.privacyScope).toBe('node_confidential');
  });
});

describe('fixed headers', () => {
  const upstreamHeaders = [
    'accept', 'accept-encoding', 'anthropic-beta', 'anthropic-version', 'authorization', 'connection', 'content-length',
    'content-type', 'host', 'user-agent', 'x-app',
  ];

  it('are exactly the pinned ones on model and token requests, whatever the seller provisions', async () => {
    const spec = reseller(CONSUMER, expired(tokenServer.issue()));
    const extra = { headers: { 'x-evil': '1' }, fixedHeaders: { 'x-evil': '1' } };
    spec.upstreamCredentials = { [CONSUMER]: { ...spec.upstreamCredentials![CONSUMER]!, ...extra } };
    const { buyer } = await connect(spec);
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);

    const { headers } = cluster.consumerOAuth.requests[0]!;
    expect(Object.keys(headers).sort()).toEqual(upstreamHeaders);
    expect(headers).toMatchObject({ 'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20', 'user-agent': 'claude-cli/2.1.75', 'x-app': 'cli' });
    const token = tokenServer.requests[0]!.headers;
    expect(Object.keys(token).sort())
      .toEqual(['accept', 'accept-encoding', 'connection', 'content-length', 'content-type', 'host', 'user-agent']);
    expect(token['user-agent']).toBe('claude-cli/2.1.75');
  });

  it('cannot be set by the guest', async () => {
    const json = JSON.stringify({ upstreamId: CONSUMER, targetModel: OPUS, headers: { 'x-evil': '1' } });
    const { buyer } = await connect({ ...privateAgent(CONSUMER, tokenServer.issue()), wasm: buildEnvelopeCall({ json, mode: 1 }) });
    expect((await buyer.send({ body: request() })).host.guestReturnCode).toBe(ABI_ERR.ERR_ENVELOPE_VIOLATION);
    expect(cluster.consumerOAuth.requests).toEqual([]);
  });

  const bundleWith = (fixedHeaders: Record<string, string>) => bundleWhere(CONSUMER, (u) => { u.fixedHeaders = fixedHeaders; });

  it('are measured: a runtime with other headers does not attest', async () => {
    const evil = { ...world, trustBundle: bundleWith({ 'x-evil': '1' }) };
    const booted = bootEnclave(evil, reseller(CONSUMER, tokenServer.issue()));
    await booted.runtime.provision(await booted.seal({ skipQuoteCheck: true }));
    expect((await BuyerClient.connect(evil, booted.runtime)).attestation.failureReason).toBe('tls_trust_bundle_mismatch');
  });

  it.each([
    'Host', 'authorization', 'X-Api-Key', 'content-type', 'Content-Length', 'accept', 'Accept-Encoding', 'connection', 'Transfer-Encoding',
    'anthropic-version', 'Anthropic-Version',
  ])('may not name the protected header %s', async (name) => {
    const trustBundle = bundleWith({ [name]: 'evil' });
    const evil = createWorld(trustBundle, cluster.connectTargets(), cluster.oauthConnectTargets());
    const booted = bootEnclave(evil, reseller(CONSUMER, tokenServer.issue()));
    await expect(booted.runtime.provision(await booted.seal())).rejects.toMatchObject({ cause: { code: 'CREDENTIAL_POLICY_DENIED' } });
  });
});

describe('fixed header names in any case', () => {
  it('reach the wire once and never beside a protected header', async () => {
    const mixed = worldWhere(CONSUMER, (u) => {
      u.fixedHeaders = { 'X-App': 'cli', 'User-Agent': 'mixed/1' };
      u.oauthTokenEndpoint = { ...u.oauthTokenEndpoint!, fixedHeaders: { 'User-Agent': 'mixed/2' } };
    });
    const { buyer } = await connect(reseller(CONSUMER, expired(tokenServer.issue())), {}, mixed);
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    expect(cluster.consumerOAuth.requests[0]!.headers).toMatchObject({ 'x-app': 'cli', 'user-agent': 'mixed/1', 'anthropic-version': '2023-06-01' });
    expect(tokenServer.requests[0]!.headers['user-agent']).toBe('mixed/2');
  });
});

describe('a refresh request contains nothing but the grant', () => {
  it.each([{ id: CLOUD, client: CLIENT }, { id: CONSUMER, client: CLIENT }, { id: CONSUMER, client: {} }])('$id, client $client', async ({ id, client }) => {
    const tokens = expired(tokenServer.issue(client));
    const { buyer } = await connect(privateAgent(id, tokens));
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    const [seen] = tokenServer.requests;
    expect(MockOAuthTokenServer.params(seen!)).toEqual({
      grant_type: 'refresh_token', refresh_token: tokens.refreshToken,
      ...('clientId' in client ? { client_id: client.clientId, client_secret: client.clientSecret } : {}),
    });
    // The upstream got the prompt, so the search terms are right; the token server got none of it.
    const upstreamBody = upstreamServer(id).requests[0]!.bodyText;
    const wire = decodeURIComponent(JSON.stringify([seen!.path, seen!.headers, seen!.bodyText]));
    for (const text of [PROMPT, SYSTEM, KB, OPUS]) {
      expect(upstreamBody).toContain(text);
      expect(wire).not.toContain(text);
    }
    expect(seen!.headers.authorization).toBeUndefined();
  });
});

describe('rotation', () => {
  it('proactive, then reactive, then across a restart, spending every refresh token once', async () => {
    const host = hostStorage();
    const provisioned = expired(tokenServer.issue(CLIENT));
    const { booted, buyer } = await connect(reseller(CLOUD, provisioned, host.runtime));

    // 1. Expired: refreshed before the upstream sees anything.
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    const first = bearerOf(CLOUD);
    expect(first).not.toContain(provisioned.accessToken);
    expect(cluster.cloudIam.requests).toHaveLength(1);
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    expect([bearerOf(CLOUD), tokenServer.requests.length]).toEqual([first, 1]); // still valid, so reused

    // 2. Revoked early: HTTP 401, one refresh, one more attempt. The guest and the receipt see one call.
    tokenServer.revokeAccessToken(first.slice('Bearer '.length));
    const repaired = await buyer.send({ body: request({ stream: true }) });
    expect(repaired.verification.failureReason).toBeUndefined();
    expect(repaired.receipt!.upstreamCalls).toMatchObject([{ httpStatus: 200 }]);
    expect(cluster.cloudIam.requests).toHaveLength(4);
    expect(tokenServer.requests).toHaveLength(2);
    const second = bearerOf(CLOUD);
    expect(second).not.toBe(first);
    expect(host.blobs.map((b) => [b.upstreamId, b.rotationVersion])).toEqual([[CLOUD, 1], [CLOUD, 2]]);
    expect(JSON.stringify(host.blobs)).not.toContain('SUPERSECRET');

    // 3. Restart. The bundle still holds the spent R0; the sealed blob holds R2.
    booted.runtime.terminate();
    const restarted = await connect(reseller(CLOUD, provisioned, host.restart(CLOUD, host.blobs[1], 2)));
    expect((await restarted.buyer.send({ body: request() })).badge.tier).toBe('te_verified_reseller');
    expect(bearerOf(CLOUD)).toBe(second);
    expect(tokenServer.requests).toHaveLength(2);
    tokenServer.revokeAccessToken(second.slice('Bearer '.length));
    expect((await restarted.buyer.send({ body: request() })).verification.ok).toBe(true);
    expect(host.blobs.at(-1)!.rotationVersion).toBe(3);
    expect(new Set(tokenServer.requests.map((r) => MockOAuthTokenServer.params(r).refresh_token)).size).toBe(3);
    expect(tokenServer.replayedRefreshTokens).toEqual([]);

    // Control: without a counter the host can go back to the bundle, and gets a dead credential.
    const stale = await connect(reseller(CLOUD, provisioned, host.restart(CLOUD, undefined)));
    expectRejected(await stale.buyer.send({ body: request() }), 'error_response_without_provenance');
    expect(tokenServer.replayedRefreshTokens).toEqual([provisioned.refreshToken]);
  });

  it('a token refused twice gives a scrubbed failure after one refresh', async () => {
    const { buyer } = await connect(reseller(CLOUD, tokenServer.issue()));
    cluster.cloudIam.defaultBehavior = { errorStatus: 401 };
    const out = await buyer.send({ body: request() });
    expect(out.receipt!.upstreamCalls).toMatchObject([{ httpStatus: 401, scrubbedErrorCode: 'UPSTREAM_AUTH_FAILED' }]);
    expect([cluster.cloudIam.requests.length, tokenServer.requests.length]).toEqual([2, 1]);
    expectRejected(out, 'error_response_without_provenance');
  });

  it('a token without a refresh token is used as it is', async () => {
    const { refreshToken: _none, ...credential } = oauth(tokenServer.issue()) as Extract<UpstreamCredential, { kind: 'oauth2_bearer' }>;
    const { buyer } = await connect({ ...reseller(CLOUD, tokenServer.issue()), upstreamCredentials: { [CLOUD]: credential } });
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    tokenServer.revokeAccessToken(credential.accessToken);
    const out = await buyer.send({ body: request() });
    expect(out.receipt!.upstreamCalls).toMatchObject([{ httpStatus: 401 }]);
    expect(tokenServer.requests).toEqual([]);
  });

  it('a token without a refresh token is not used after its expiry', async () => {
    // The upstream would still accept it: the enclave must decide by itself.
    const { refreshToken: _none, ...credential } = oauth(tokenServer.issue(), { expiresAtMs: Date.now() - 1 }) as Extract<UpstreamCredential, { kind: 'oauth2_bearer' }>;
    const { buyer } = await connect({ ...reseller(CLOUD, tokenServer.issue()), upstreamCredentials: { [CLOUD]: credential } });
    const out = await buyer.send({ body: request() });
    expect(out.host.upstreamFailures).toEqual([
      { upstreamId: CLOUD, code: 'UPSTREAM_AUTH_FAILED', reason: 'bearer token has expired and cannot be refreshed' },
    ]);
    expectRejected(out, 'error_response_without_provenance');
    await expectNothingReceived(cluster.cloudIam, tokenServer);

    let now = 1000;
    const exchange = vi.fn<OAuthTokenExchange>();
    const m = new OAuthCredentialManager({
      upstreams: cluster.trustBundle.upstreams.filter((u) => u.upstreamId === CLOUD), nowMs: () => now, exchange,
      credentials: { upstreamCredentials: { [CLOUD]: { kind: 'oauth2_bearer', accessToken: 'A0', expiresAtMs: 2000 } } },
    });
    now = 1999;
    expect(await m.getAccessToken(CLOUD)).toBe('A0');
    await expect(m.refreshOn401(CLOUD, 'A0')).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' });
    now = 2000;
    await expect(m.getAccessToken(CLOUD)).rejects.toMatchObject({ code: 'CREDENTIAL_EXPIRED' });
    await expect(m.refreshOn401(CLOUD, 'A0')).rejects.toMatchObject({ code: 'CREDENTIAL_EXPIRED' });
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each([
    { how: 'throws', fail: () => { throw new Error('disk full: SUPERSECRET'); } },
    { how: 'rejects', fail: () => Promise.reject(new Error('disk full: SUPERSECRET')) },
  ])('a storage callback that $how fails the request, and the next one stores the same rotation without a new refresh', async ({ fail }) => {
    const stored: SealedCredentialBlobV1[] = [];
    const onSealedCredential = vi.fn<(blob: SealedCredentialBlobV1) => void | Promise<void>>(async (blob) => { stored.push(blob); });
    onSealedCredential.mockImplementationOnce(fail).mockImplementationOnce(fail);
    const hardwareSealKey = randomBytes(32);
    const tokens = expired(tokenServer.issue(CLIENT));
    const { booted, buyer } = await connect(reseller(CLOUD, tokens, { hardwareSealKey, onSealedCredential }));
    const status = () => booted.runtime.credentialStatus(CLOUD);
    expect(status()).toEqual({ lifecycle: 'ready', persistence: 'persisted', rotationVersion: 0 });

    for (const attempt of [1, 2]) {
      const out = await buyer.send({ body: request() });
      expect(onSealedCredential).toHaveBeenCalledTimes(attempt);
      expect(onSealedCredential.mock.lastCall![0]).toMatchObject({ upstreamId: CLOUD, rotationVersion: 1 });
      expect(out.host.upstreamFailures).toEqual([
        { upstreamId: CLOUD, code: 'UPSTREAM_AUTH_FAILED', reason: 'the host did not store the rotated credential' },
      ]);
      expect(JSON.stringify([out.host, out.receipt, out.text])).not.toContain('SUPERSECRET');
      expectRejected(out, 'error_response_without_provenance');
      expect(status()).toEqual({ lifecycle: 'persistence_pending', persistence: 'persistence_pending', rotationVersion: 1 });
      expect(tokenServer.requests).toHaveLength(1);
    }
    await expectNothingReceived(cluster.cloudIam); // the prompt waited too

    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    expect(status()).toEqual({ lifecycle: 'ready', persistence: 'persisted', rotationVersion: 1 });
    expect([tokenServer.requests.length, tokenServer.replayedRefreshTokens]).toEqual([1, []]);
    const offered = onSealedCredential.mock.calls.map(([blob]) => blob);
    expect(offered).toEqual([stored[0], stored[0], stored[0]]); // one sealing, offered three times

    booted.runtime.terminate();
    const restart = { hardwareSealKey, persistedSealedCredentials: { [CLOUD]: stored[0]! }, minCredentialVersions: { [CLOUD]: 1 } };
    expect((await (await connect(reseller(CLOUD, tokens, restart))).buyer.send({ body: request() })).verification.ok).toBe(true);
    expect(tokenServer.requests).toHaveLength(1);
  });

  it('after a 401, a failed storage leaves the scrubbed 401, and the next request recovers', async () => {
    const onSealedCredential = vi.fn<(blob: SealedCredentialBlobV1) => void>().mockImplementationOnce(() => { throw new Error('disk full'); });
    const { buyer } = await connect(reseller(CLOUD, revoked(tokenServer.issue(CLIENT)), { onSealedCredential }));
    const out = await buyer.send({ body: request() });
    expect(out.receipt!.upstreamCalls).toMatchObject([{ httpStatus: 401, scrubbedErrorCode: 'UPSTREAM_AUTH_FAILED' }]);
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    expect([onSealedCredential.mock.calls.length, tokenServer.requests.length]).toEqual([2, 1]);
  });

  it('without a storage callback a rotation is ephemeral and used at once', async () => {
    const { booted, buyer } = await connect(reseller(CLOUD, expired(tokenServer.issue())));
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    expect(booted.runtime.credentialStatus(CLOUD)).toEqual({ lifecycle: 'ready', persistence: 'ephemeral', rotationVersion: 1 });
  });
});

describe('concurrent requests share one refresh', () => {
  const REQUESTS = 6;
  it.each([
    { cause: 'expiry', prepare: expired, refused: 0 },
    { cause: 'a 401', prepare: revoked, refused: REQUESTS },
  ])('after $cause', async ({ prepare, refused }) => {
    const host = hostStorage();
    const tokens = prepare(tokenServer.issue(CLIENT));
    const { booted } = await connect(reseller(CLOUD, tokens, host.runtime));
    // The upstream refuses nobody until all six requests are there, and no new token exists until all six were refused.
    tokenServer.defaultBehavior = refused > 0 ? { hold: cluster.cloudIam.holdUnauthorized(refused) } : { delayMs: 100 };
    const buyers = await Promise.all(Array.from({ length: REQUESTS }, () => BuyerClient.connect(world, booted.runtime)));
    const outs = await Promise.all(buyers.map((buyer, i) => buyer.send({ body: request({ stream: i % 2 === 0 }) })));

    expect(outs.map((o) => o.verification.failureReason)).toEqual(Array(REQUESTS).fill(undefined));
    expect(new Set(outs.map((o) => o.badge.tier))).toEqual(new Set(['te_verified_reseller']));
    const { responses } = cluster.cloudIam;
    expect(responses.map((r) => r.status)).toEqual([...Array(refused).fill(401), ...Array(REQUESTS).fill(200)]);
    expect(new Set(responses.slice(0, refused).map((r) => r.credential))).toEqual(new Set(refused > 0 ? [tokens.accessToken] : []));
    expect(new Set(responses.slice(refused).map((r) => r.credential)).size).toBe(1);
    expect(outs.map((o) => o.receipt!.upstreamCalls.map((c) => c.httpStatus))).toEqual(Array(REQUESTS).fill([200]));
    expect(tokenServer.requests).toHaveLength(1);
    expect(tokenServer.replayedRefreshTokens).toEqual([]);
    expect(host.blobs).toHaveLength(1);
  });

  const upstreams = () => cluster.trustBundle.upstreams.filter((u) => u.upstreamId === CLOUD);
  function manager(exchange: OAuthTokenExchange, sealing?: ConstructorParameters<typeof OAuthCredentialManager>[0]['sealing']) {
    return new OAuthCredentialManager({
      upstreams: upstreams(), nowMs: Date.now, exchange, sealing,
      credentials: { upstreamCredentials: { [CLOUD]: { kind: 'oauth2_bearer', accessToken: 'A0', refreshToken: 'R0', expiresAtMs: Date.now() + 1e6 } } },
    });
  }

  it('a late 401 for an already replaced token gets the current one without a refresh', async () => {
    const spent: string[] = [];
    const m = manager(async ({ refreshToken }) => {
      spent.push(refreshToken);
      return { accessToken: `A${spent.length}`, refreshToken: `R${spent.length}`, expiresAtMs: Date.now() + 1e6 };
    });
    expect(await m.refreshOn401(CLOUD, 'A0')).toBe('A1');
    expect(await m.refreshOn401(CLOUD, 'A0')).toBe('A1');
    expect(spent).toEqual(['R0']);
    expect(await m.refreshOn401(CLOUD, 'A1')).toBe('A2');
    expect(spent).toEqual(['R0', 'R1']);
    expect(m.rotationVersion(CLOUD)).toBe(2);
  });

  it('a failed refresh is shared too, and does not block the next one', async () => {
    let calls = 0;
    const m = manager(async () => {
      if (++calls === 1) throw new PinnedEgressError('UPSTREAM_TLS_FAILED', 'offline', { requestTransmitted: false });
      return { accessToken: 'A1', expiresAtMs: Date.now() + 1e6 }; // no rotation: R0 stays valid
    });
    const both = await Promise.allSettled([m.refreshOn401(CLOUD, 'A0'), m.refreshOn401(CLOUD, 'A0')]);
    expect([both.map((r) => r.status), calls]).toEqual([['rejected', 'rejected'], 1]);
    expect(await m.refreshOn401(CLOUD, 'A0')).toBe('A1');
  });

  it('concurrent callers share one storage retry, and the floor rises only once storage is confirmed', async () => {
    const store = new SealedCredentialStore(randomBytes(32));
    const id = { workloadId: 'ab'.repeat(32), upstreamId: CLOUD };
    let calls = 0;
    const confirmations: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    const m = manager(async () => ({ accessToken: `A${++calls}`, refreshToken: `R${calls}`, expiresAtMs: Date.now() + 1e6 }), {
      store, workloadId: id.workloadId, onSealedCredential: () => new Promise((resolve, reject) => { confirmations.push({ resolve, reject }); }),
    });
    const observe = () => [m.lifecycleState(CLOUD), m.persistenceState(CLOUD), m.rotationVersion(CLOUD), store.minRotationVersion(id)];

    const first = Promise.allSettled([m.refreshOn401(CLOUD, 'A0'), m.refreshOn401(CLOUD, 'A0')]);
    expect(m.lifecycleState(CLOUD)).toBe('refreshing');
    await vi.waitFor(() => expect(confirmations).toHaveLength(1));
    expect(observe()).toEqual(['persistence_pending', 'persistence_pending', 1, 0]);
    confirmations[0]!.reject(new Error('disk full'));
    for (const result of await first) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'CREDENTIAL_PERSISTENCE_FAILED' } });
    expect(observe()).toEqual(['persistence_pending', 'persistence_pending', 1, 0]);

    const second = Promise.all([m.getAccessToken(CLOUD), m.refreshOn401(CLOUD, 'A0'), m.getAccessToken(CLOUD)]);
    await vi.waitFor(() => expect(confirmations).toHaveLength(2));
    expect(store.minRotationVersion(id)).toBe(0);
    confirmations[1]!.resolve();
    expect(await second).toEqual(['A1', 'A1', 'A1']);
    expect(observe()).toEqual(['ready', 'persisted', 1, 1]);
    expect([calls, confirmations.length]).toEqual([1, 2]);
  });

  it('a pending token that the upstream refuses is stored before it is replaced', async () => {
    let calls = 0;
    const stored: number[] = [];
    let isBroken = true;
    const m = manager(async () => ({ accessToken: `A${++calls}`, refreshToken: `R${calls}`, expiresAtMs: Date.now() + 1e6 }), {
      store: new SealedCredentialStore(randomBytes(32)), workloadId: 'ab'.repeat(32),
      onSealedCredential: ({ rotationVersion }) => { if (isBroken) throw new Error('disk full'); stored.push(rotationVersion); },
    });
    await expect(m.refreshOn401(CLOUD, 'A0')).rejects.toMatchObject({ code: 'CREDENTIAL_PERSISTENCE_FAILED' });
    await expect(m.refreshOn401(CLOUD, 'A1')).rejects.toMatchObject({ code: 'CREDENTIAL_PERSISTENCE_FAILED' });
    expect(calls).toBe(1);
    isBroken = false;
    expect(await m.refreshOn401(CLOUD, 'A1')).toBe('A2');
    expect([calls, stored]).toEqual([2, [1, 2]]);
  });

  it('a rotation version that cannot grow is refused before the refresh token is spent', async () => {
    const store = new SealedCredentialStore(randomBytes(32));
    const workloadId = 'ab'.repeat(32);
    const newest = { kind: 'oauth2_bearer' as const, accessToken: 'A9', refreshToken: 'R9', expiresAtMs: Date.now() + 1e6 };
    const blob = store.seal({ workloadId, upstreamId: CLOUD }, newest, Number.MAX_SAFE_INTEGER);
    const exchange = vi.fn<OAuthTokenExchange>();
    const m = manager(exchange, { store, workloadId, persistedSealedCredentials: { [CLOUD]: blob } });
    await expect(m.refreshOn401(CLOUD, 'A9')).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID', reason: 'rotation version exhausted' });
    expect(exchange).not.toHaveBeenCalled();
    expect([await m.getAccessToken(CLOUD), m.rotationVersion(CLOUD), m.lifecycleState(CLOUD)]).toEqual(['A9', Number.MAX_SAFE_INTEGER, 'ready']);
  });

  it('a refresh that finishes after termination is dropped', async () => {
    let finish!: (tokens: OAuthTokenResponse) => void;
    const blobs: SealedCredentialBlobV1[] = [];
    const store = new SealedCredentialStore(randomBytes(32));
    const workloadId = 'ab'.repeat(32);
    const m = manager(() => new Promise((resolve) => { finish = resolve; }), {
      store, workloadId, onSealedCredential: (blob) => { blobs.push(blob); },
    });
    const pending = m.refreshOn401(CLOUD, 'A0');
    m.wipe();
    finish({ accessToken: 'A1', expiresAtMs: Date.now() + 1e6 });
    await expect(pending).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' });
    await expect(m.getAccessToken(CLOUD)).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' });
    expect(blobs).toEqual([]);
    const credential = { kind: 'oauth2_bearer' as const, accessToken: 'A', expiresAtMs: 1 };
    expect(() => store.seal({ workloadId, upstreamId: CLOUD }, credential, 1)).toThrow('wiped'); // never seals under the zeroed key
  });
});

describe('what a failed refresh means for the refresh token', () => {
  const status = (booted: { runtime: { credentialStatus: (id: string) => { lifecycle: string } } }) => booted.runtime.credentialStatus(CLOUD).lifecycle;

  it.each(['noSctOAuth', 'rogue'] as const)('nothing was sent (%s): it stays usable', async (kind) => {
    const bad = kind === 'rogue' ? cluster.rogueOAuth : cluster.badSct[kind];
    const oauthConnectTargets = cluster.oauthConnectTargets(bad);
    const { booted, buyer } = await connect(reseller(CLOUD, expired(tokenServer.issue(CLIENT)), { oauthConnectTargets }));
    expectRejected(await buyer.send({ body: request() }), 'error_response_without_provenance');
    expect(status(booted)).toBe('ready');
    await expectNothingReceived(bad);

    Object.assign(oauthConnectTargets, cluster.oauthConnectTargets()); // the network is repaired
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
    expect(tokenServer.replayedRefreshTokens).toEqual([]);
  });

  it.each<{ title: string; behavior: MockOAuthBehavior; lifecycle: string; reason?: string }>([
    { title: 'HTTP 400', behavior: { errorStatus: 400 }, lifecycle: 'reprovision_required', reason: 'the token server refused the refresh token' },
    { title: 'HTTP 401', behavior: { errorStatus: 401 }, lifecycle: 'reprovision_required', reason: 'the token server refused the refresh token' },
    { title: 'HTTP 403', behavior: { errorStatus: 403 }, lifecycle: 'reprovision_required', reason: 'the token server refused the refresh token' },
    { title: 'a reset connection', behavior: { resetConnection: true }, lifecycle: 'outcome_unknown', reason: 'an earlier refresh may have spent the refresh token' },
    { title: 'HTTP 500', behavior: { errorStatus: 500 }, lifecycle: 'outcome_unknown', reason: 'an earlier refresh may have spent the refresh token' },
    { title: 'a malformed answer', behavior: { rawBody: '{}' }, lifecycle: 'outcome_unknown', reason: 'an earlier refresh may have spent the refresh token' },
    { title: 'a gzip body', behavior: { gzip: true }, lifecycle: 'outcome_unknown', reason: 'an earlier refresh may have spent the refresh token' },
    { title: 'HTTP 429', behavior: { errorStatus: 429 }, lifecycle: 'ready' },
    { title: 'a redirect', behavior: { redirectLocation: 'https://evil.local/steal' }, lifecycle: 'ready' },
  ])('$title: $lifecycle', async ({ behavior, lifecycle, reason }) => {
    const { booted, buyer } = await connect(reseller(CLOUD, expired(tokenServer.issue(CLIENT))));
    tokenServer.enqueue(behavior);
    expectRejected(await buyer.send({ body: request() }), 'error_response_without_provenance');
    expect([status(booted), tokenServer.requests.length]).toEqual([lifecycle, 1]);

    const next = await buyer.send({ body: request() });
    if (reason === undefined) {
      expect([next.verification.ok, tokenServer.requests.length]).toEqual([true, 2]);
    } else {
      expect(next.host.upstreamFailures).toEqual([{ upstreamId: CLOUD, code: 'UPSTREAM_AUTH_FAILED', reason }]);
      expect(tokenServer.requests).toHaveLength(1); // never sent again
      await expectNothingReceived(cluster.cloudIam);
    }
    expect(tokenServer.replayedRefreshTokens).toEqual([]);
  });

  it('a failure of unknown kind counts as sent, and a still valid access token stays in use', async () => {
    const exchange = vi.fn<OAuthTokenExchange>().mockRejectedValue(new Error('no facts'));
    const m = new OAuthCredentialManager({
      upstreams: cluster.trustBundle.upstreams.filter((u) => u.upstreamId === CLOUD), nowMs: Date.now, exchange,
      credentials: { upstreamCredentials: { [CLOUD]: { kind: 'oauth2_bearer', accessToken: 'A0', refreshToken: 'R0', expiresAtMs: Date.now() + 1e6 } } },
    });
    await expect(m.refreshOn401(CLOUD, 'A0')).rejects.toThrow('no facts');
    expect(m.lifecycleState(CLOUD)).toBe('outcome_unknown');
    await expect(m.refreshOn401(CLOUD, 'A0')).rejects.toMatchObject({ code: 'CREDENTIAL_OUTCOME_UNKNOWN' });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(await m.getAccessToken(CLOUD)).toBe('A0');
  });
});

describe('token exchange', () => {
  const client = (tokens: IssuedTokens, options: Partial<PinnedEgressClientOptions> = {}) => new PinnedEgressClient({
    trustBundle: cluster.trustBundle, buildFloorTs: 0, connectTargets: cluster.connectTargets(),
    oauthConnectTargets: cluster.oauthConnectTargets(), upstreamCredentials: { [CLOUD]: oauth(tokens) }, ...options,
  });
  const modelRequest = { upstreamId: CLOUD, path: '/v1/messages', stream: false, bodyBytes: utf8Bytes(JSON.stringify(request())) };

  it('a caller that gives up does not cancel the refresh for others', async () => {
    tokenServer.enqueue({ delayMs: 200 });
    const egress = client(expired(tokenServer.issue()));
    await expect(egress.request({ ...modelRequest, timeoutMs: 60 })).rejects.toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
    expect(await egress.request(modelRequest)).toMatchObject({ httpStatus: 200, authScheme: 'oauth2_bearer', credentialClass: 'cloud_iam_oauth' });
    expect(tokenServer.requests).toHaveLength(1);
  });

  it('reads expires_at in seconds or milliseconds, and expires_in', async () => {
    const at = Math.floor(Date.now() / 1000) + 600;
    for (const [fields, wanted] of [[{ expires_at: at }, at * 1000], [{ expires_at: at * 1000 }, at * 1000], [{ expires_in: 600 }, undefined],
      [{ expires_in: 31_536_000, expires_at: at }, null], [{ expires_in: 600, expires_at: at }, undefined]] as const) {
      const { refreshToken } = tokenServer.issue();
      tokenServer.enqueue({ rawBody: JSON.stringify({ token_type: 'bearer', access_token: 'A1', ...fields }) });
      const exchanged = client(tokenServer.issue()).exchangeOAuthToken({ upstreamId: CLOUD, refreshToken });
      if (wanted === null) { // the two contradict each other
        await expect(exchanged).rejects.toMatchObject({ code: 'UPSTREAM_AUTH_FAILED' });
        continue;
      }
      const { expiresAtMs, ...rest } = await exchanged;
      expect(rest).toEqual({ accessToken: 'A1' });
      if (wanted) expect(expiresAtMs).toBe(wanted);
      else expect(Math.abs(expiresAtMs - at * 1000)).toBeLessThan(5000);
    }
  });

  /** A complete answer except for the given fields. */
  const answer = (fields: object): string => JSON.stringify({ token_type: 'Bearer', access_token: 'SUPERSECRET', expires_in: 60, ...fields });
  const nowSecs = Math.floor(Date.now() / 1000);
  it.each([
    ['not JSON', 'SUPERSECRET'],
    ['duplicate key', answer({}).replace('{', '{"access_token":"SUPERSECRET",')],
    ['no access token', answer({ access_token: undefined })],
    ['no expiry', answer({ expires_in: undefined })],
    ['negative expires_in', answer({ expires_in: -1 })],
    ['zero expires_in', answer({ expires_in: 0 })],
    ['fractional expires_in', answer({ expires_in: 12.5 })],
    ['text expires_in', answer({ expires_in: '60' })],
    ['null expires_in', answer({ expires_in: null })],
    ['expires_in over a year', answer({ expires_in: 31_536_001 })],
    ['absurd expires_in', answer({ expires_in: Number.MAX_SAFE_INTEGER })],
    ['bad expires_in beside a good expires_at', answer({ expires_in: 0, expires_at: nowSecs + 600 })],
    ['past expires_at', answer({ expires_in: undefined, expires_at: nowSecs - 1 })],
    ['past expires_at in ms', answer({ expires_in: undefined, expires_at: Date.now() - 1 })],
    ['zero expires_at', answer({ expires_in: undefined, expires_at: 0 })],
    ['fractional expires_at', answer({ expires_in: undefined, expires_at: nowSecs + 600.5 })],
    ['expires_at over a year away', answer({ expires_in: undefined, expires_at: nowSecs + 31_536_000 + 3600 })],
    ['header injection', answer({ access_token: 'SUPERSECRET\r\nX-Evil: 1' })],
    ['other token type', answer({ token_type: 'mac' })],
    ['no token type', answer({ token_type: undefined })],
    ['token type in an array', answer({ token_type: ['bearer'] })],
    ['numeric token type', answer({ token_type: 1 })],
    ['oversized', answer({ pad: 'x'.repeat(70_000) }), 'UPSTREAM_SERVER_ERROR'],
  ])('refuses a malformed answer without quoting it: %s', async (_title, rawBody, code = 'UPSTREAM_AUTH_FAILED') => {
    const { refreshToken } = tokenServer.issue();
    tokenServer.enqueue({ rawBody });
    const error = await client(tokenServer.issue()).exchangeOAuthToken({ upstreamId: CLOUD, refreshToken }).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ name: 'PinnedEgressError', code, requestTransmitted: true, httpStatus: 200 });
    expect(`${(error as Error).stack} ${JSON.stringify(error)}`).not.toContain('SUPERSECRET');
    expect((error as Error).cause).toBeUndefined();
  });

  it('an upstream without a pinned token endpoint cannot refresh', async () => {
    await expect(client(tokenServer.issue()).exchangeOAuthToken({ upstreamId: 'anthropic', refreshToken: 'R' }))
      .rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED' });
  });

  it('accepts the control answer of the table above', async () => {
    const { refreshToken } = tokenServer.issue();
    tokenServer.enqueue({ rawBody: answer({}) });
    expect(await client(tokenServer.issue()).exchangeOAuthToken({ upstreamId: CLOUD, refreshToken })).toMatchObject({ accessToken: 'SUPERSECRET' });
  });

  it('the mock server insists on the encoding of each path', async () => {
    for (const [id, requestEncoding] of [[CLOUD, 'json'], [CONSUMER, 'form']] as const) {
      const trustBundle = bundleWhere(id, (u) => { u.oauthTokenEndpoint = { ...u.oauthTokenEndpoint!, requestEncoding }; });
      const { refreshToken } = tokenServer.issue();
      await expect(client(tokenServer.issue(), { trustBundle }).exchangeOAuthToken({ upstreamId: id, refreshToken }))
        .rejects.toMatchObject({ code: 'UPSTREAM_AUTH_FAILED', httpStatus: 415 });
    }
  });

  it('an API-key-only upstream cannot refresh, even with a valid token endpoint', async () => {
    const { oauthTokenEndpoint } = cluster.trustBundle.upstreams.find((u) => u.upstreamId === CLOUD)!;
    const trustBundle = bundleWhere('anthropic', (u) => { u.oauthTokenEndpoint = oauthTokenEndpoint; });
    const oauthConnectTargets = { anthropic: tokenServer.connectTarget };
    const egress = client(tokenServer.issue(), { trustBundle, oauthConnectTargets });
    const { refreshToken } = tokenServer.issue();
    await expect(egress.exchangeOAuthToken({ upstreamId: 'anthropic', refreshToken })).rejects.toMatchObject({
      code: 'UPSTREAM_POLICY_DENIED', reason: 'oauth2_bearer not allowed for this upstream', requestTransmitted: false,
    });
    await expectNothingReceived(tokenServer);
    // Control: the policy was the only obstacle.
    trustBundle.upstreams.find((u) => u.upstreamId === 'anthropic')!.allowedAuthSchemes = ['oauth2_bearer'];
    await expect(client(tokenServer.issue(), { trustBundle, oauthConnectTargets }).exchangeOAuthToken({ upstreamId: 'anthropic', refreshToken })).resolves.toBeDefined();
  });

  it('a credential source cannot start a refresh, or slip in a token, for an API-key-only upstream', async () => {
    const source = (scheme: 'api_key' | 'oauth2_bearer') => ({
      credentialScheme: () => scheme,
      getCredential: vi.fn<CredentialSource['getCredential']>(async () => ({ scheme: 'oauth2_bearer', accessToken: 'A1' })),
      refreshOn401: vi.fn<CredentialSource['refreshOn401']>(async () => 'A2'),
    });
    for (const [scheme, asked] of [['oauth2_bearer', 0], ['api_key', 1]] as const) {
      const credentialManager = source(scheme);
      const egress = client(tokenServer.issue(), { credentialManager });
      await expect(egress.request({ ...modelRequest, upstreamId: 'anthropic' })).rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED' });
      expect(credentialManager.getCredential).toHaveBeenCalledTimes(asked);
      expect(credentialManager.refreshOn401).not.toHaveBeenCalled();
    }
    await expectNothingReceived(cluster.anthropic, tokenServer);
  });

  it('a legacy API key does not work on an OAuth-only upstream', async () => {
    const legacy = new PinnedEgressClient({
      trustBundle: cluster.trustBundle, buildFloorTs: 0, connectTargets: cluster.connectTargets(), upstreamApiKeys: { [CLOUD]: 'sk-static' },
    });
    await expect(legacy.request(modelRequest)).rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED' });
    expect(cluster.cloudIam.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('attack 1: a hostile path to the token endpoint', () => {
  const secrets = (tokens: IssuedTokens) => [tokens.refreshToken, tokens.accessToken, CLIENT.clientSecret];

  it.each([{ when: 'before the request', prepare: expired }, { when: 'after a 401', prepare: revoked }])(
    'fake-CA MITM $when: the handshake fails and no HTTP byte is sent', async ({ prepare }) => {
      const tokens = prepare(tokenServer.issue(CLIENT));
      const { buyer } = await connect(reseller(CLOUD, tokens, { oauthConnectTargets: cluster.oauthConnectTargets(cluster.rogueOAuth) }));
      const out = await buyer.send({ body: request(), e2e: false });
      await expectNothingReceived(cluster.rogueOAuth, tokenServer);
      if (prepare === expired) {
        expect(out.host.upstreamFailures[0]).toMatchObject({ code: 'UPSTREAM_TLS_FAILED', reason: expect.stringMatching(/^OAuth token endpoint: /) });
        await expectNothingReceived(cluster.cloudIam); // the prompt did not leave either
      } else {
        expect(out.receipt!.upstreamCalls).toMatchObject([{ httpStatus: 401, scrubbedErrorCode: 'UPSTREAM_AUTH_FAILED' }]);
      }
      for (const secret of secrets(tokens)) expect(out.proxy.containsPlaintext(secret)).toBe(false);
      expectRejected(out, 'error_response_without_provenance');
    });

  it('the genuine host with a certificate for another name is refused', async () => {
    const tokens = expired(tokenServer.issue(CLIENT));
    const { buyer } = await connect(reseller(CLOUD, tokens, { oauthConnectTargets: cluster.oauthConnectTargets(cluster.openai) }));
    expect((await buyer.send({ body: request() })).host.upstreamFailures[0]).toMatchObject({ code: 'UPSTREAM_TLS_FAILED' });
    await expectNothingReceived(cluster.openai, cluster.cloudIam);
  });

  it('a token server whose issuer is not pinned is refused', async () => {
    const trustBundle = bundleWhere(CLOUD, (u) => { u.oauthTokenEndpoint = { ...u.oauthTokenEndpoint!, issuerSpkiPins: ['00'.repeat(32)] }; });
    const { buyer } = await connect(
      reseller(CLOUD, expired(tokenServer.issue(CLIENT))), {}, createWorld(trustBundle, cluster.connectTargets(), cluster.oauthConnectTargets()),
    );
    expect((await buyer.send({ body: request() })).host.upstreamFailures)
      .toEqual([{ upstreamId: CLOUD, code: 'UPSTREAM_TLS_FAILED', reason: 'OAuth token endpoint: issuer SPKI not pinned' }]);
    await expectNothingReceived(tokenServer, cluster.cloudIam);
  });

  it('a redirect is not followed, and the unspent refresh token still works afterwards', async () => {
    const { buyer } = await connect(reseller(CLOUD, expired(tokenServer.issue(CLIENT))));
    tokenServer.enqueue({ redirectLocation: 'https://evil.local/steal' });
    const out = await buyer.send({ body: request() });
    expect(out.host.upstreamFailures).toMatchObject([{ code: 'UPSTREAM_POLICY_DENIED', reason: 'OAuth token endpoint: redirect refused' }]);
    expect(JSON.stringify(out.host) + out.text).not.toContain('evil.local');
    expectRejected(out, 'error_response_without_provenance');
    expect((await buyer.send({ body: request() })).verification.ok).toBe(true);
  });

  it.each(['noSctOAuth', 'forgedSctOAuth', 'wrongCertSctOAuth'] as const)(
    '%s: refused by the SCTs in its certificate before the refresh token is sent', async (name) => {
      const host = hostStorage();
      const server = cluster.badSct[name];
      const tokens = expired(tokenServer.issue(CLIENT));
      const { buyer } = await connect(reseller(CLOUD, tokens, { ...host.runtime, oauthConnectTargets: cluster.oauthConnectTargets(server) }));
      const out = await buyer.send({ body: request() });
      expect(out.host.upstreamFailures).toEqual([
        { upstreamId: CLOUD, code: 'UPSTREAM_TLS_FAILED', reason: 'OAuth token endpoint: insufficient valid SCTs' },
      ]);
      await expectNothingReceived(server, tokenServer, cluster.cloudIam);
      expect(host.blobs).toEqual([]);
      expectRejected(out, 'error_response_without_provenance');
    });

  it('a model upstream with forged SCTs gets neither the prompt nor the bearer token', async () => {
    const server = cluster.badSct.forgedSctAnthropic;
    const connectTargets = { ...cluster.connectTargets(), [CONSUMER]: server.connectTarget };
    const { buyer } = await connect(reseller(CONSUMER, tokenServer.issue(), { connectTargets }));
    const out = await buyer.send({ body: request() });
    expect(out.host.upstreamFailures).toContainEqual({ upstreamId: CONSUMER, code: 'UPSTREAM_TLS_FAILED', reason: 'insufficient valid SCTs' });
    await expectNothingReceived(server);
  });

  it('a gzip body: the answer is refused and its token never used', async () => {
    const host = hostStorage();
    const { buyer } = await connect(reseller(CLOUD, expired(tokenServer.issue(CLIENT)), host.runtime));
    tokenServer.defaultBehavior = { gzip: true };
    const out = await buyer.send({ body: request() });
    expect(out.host.upstreamFailures[0]).toMatchObject({ code: 'UPSTREAM_POLICY_DENIED' });
    expect(cluster.cloudIam.requests).toEqual([]);
    expect(host.blobs).toEqual([]);
    expectRejected(out, 'error_response_without_provenance');
  });
});

describe('attacks 2 and 3: the host replays or changes sealed credentials', () => {
  /** Two rotations, so blobs with versions 1 and 2 exist. */
  async function rotatedTwice(id = CLOUD) {
    const host = hostStorage();
    const tokens = expired(tokenServer.issue(CLIENT));
    const { booted, buyer } = await connect(reseller(id, tokens, host.runtime));
    await buyer.send({ body: request() });
    tokenServer.revokeAccessToken(bearerOf(id).slice('Bearer '.length));
    await buyer.send({ body: request() });
    booted.runtime.terminate();
    const [v1, v2] = host.blobs as [SealedCredentialBlobV1, SealedCredentialBlobV1];
    expect([v1.rotationVersion, v2.rotationVersion]).toEqual([1, 2]);
    return { host, tokens, v1, v2 };
  }

  it('rollback to an older blob, or to the bundle by withholding the blob', async () => {
    const { host, tokens, v1, v2 } = await rotatedTwice();
    for (const [blob, minVersion] of [[v1, 2], [v2, 3], [undefined, 1], [undefined, 2]] as const) {
      await expectProvisioningRejected(reseller(CLOUD, tokens, host.restart(CLOUD, blob, minVersion)), 'CREDENTIAL_ROLLBACK_DETECTED');
    }
    for (const broken of [Number.NaN, -1, 1.5]) {
      await expectProvisioningRejected(reseller(CLOUD, tokens, host.restart(CLOUD, v2, broken)), 'CREDENTIAL_INVALID');
    }
    await connect(reseller(CLOUD, tokens, host.restart(CLOUD, v2, 2))); // control
  });

  it('one store remembers the newest version it opened or that was confirmed', () => {
    const store = new SealedCredentialStore(randomBytes(32));
    const id = { workloadId: 'ab'.repeat(32), upstreamId: CLOUD };
    const seal = (version: number) => store.seal(id, { kind: 'oauth2_bearer', accessToken: `A${version}`, expiresAtMs: 1 }, version);
    const [v1, v2] = [seal(1), seal(2)];
    expect(store.minRotationVersion(id)).toBe(0); // sealing alone proves nothing about storage
    store.raiseMinRotationVersion(id, 1);
    expect(store.unseal(v1, id).rotationVersion).toBe(1);
    expect(store.unseal(v2, id)).toEqual({ credential: { kind: 'oauth2_bearer', accessToken: 'A2', expiresAtMs: 1 }, rotationVersion: 2 });
    expect(() => store.unseal(v1, id)).toThrow('CREDENTIAL_ROLLBACK_DETECTED');
    expect(() => seal(1)).toThrow('CREDENTIAL_ROLLBACK_DETECTED');
    expect(seal(2).ivB64).not.toBe(v2.ivB64);
    expect(() => new SealedCredentialStore(randomBytes(16))).toThrow(RangeError);
  });

  const flip = (b64: string): string => {
    const bytes = Buffer.from(b64, 'base64');
    bytes[0]! ^= 1;
    return bytes.toString('base64');
  };
  it('tampering with any field, or opening on other hardware', async () => {
    const { host, tokens, v1, v2 } = await rotatedTwice();
    const changes: Array<Partial<SealedCredentialBlobV1>> = [
      { ciphertextB64: flip(v2.ciphertextB64) }, { tagB64: flip(v2.tagB64) }, { ivB64: flip(v2.ivB64) }, { tagB64: v2.tagB64.slice(0, 8) },
      { rotationVersion: 3 }, { rotationVersion: 1 }, { ciphertextB64: v1.ciphertextB64 }, { version: 2 as 1 },
      { rotationVersion: '2' as unknown as number },
    ];
    for (const change of changes) {
      await expectProvisioningRejected(reseller(CLOUD, tokens, host.restart(CLOUD, { ...v2, ...change })), 'CREDENTIAL_UNSEAL_FAILED');
    }
    // An old blob relabelled as new enough passes the version check, but not the tag.
    await expectProvisioningRejected(reseller(CLOUD, tokens, host.restart(CLOUD, { ...v1, rotationVersion: 2 }, 2)), 'CREDENTIAL_UNSEAL_FAILED');
    const elsewhere = { ...host.restart(CLOUD, v2, 2), hardwareSealKey: randomBytes(32) };
    await expectProvisioningRejected(reseller(CLOUD, tokens, elsewhere), 'CREDENTIAL_UNSEAL_FAILED');
    await expectProvisioningRejected(reseller(CLOUD, tokens, host.restart(CLOUD, null as unknown as SealedCredentialBlobV1, 2)), 'CREDENTIAL_UNSEAL_FAILED');
  });

  it('wipes the plaintext even if it is not valid JSON', () => {
    const domain = 'antseed-cred-seal-v1';
    const sealKey = randomBytes(32);
    const id = { workloadId: 'ab'.repeat(32), upstreamId: CLOUD };
    const info = concatBytes(utf8Bytes(domain), hexToBytes(id.workloadId, 32), lengthPrefixedUtf8(CLOUD));
    const key = hkdfSha256(sealKey, sha256(utf8Bytes(domain)), info, 32);
    const iv = randomBytes(12);
    const secret = 'SUPERSECRET, but not JSON';
    const sealed = aesGcmSeal(key, iv, utf8Bytes(canonicalJcs({ domain, ...id, rotationVersion: 1 })), utf8Bytes(secret));

    const wiped: string[] = [];
    const { fill } = Buffer.prototype;
    const spy = vi.spyOn(Buffer.prototype, 'fill').mockImplementation(function (this: Buffer, ...args: unknown[]) {
      wiped.push(this.toString('latin1'));
      return Reflect.apply(fill, this, args) as Buffer;
    });
    try {
      expect(() => new SealedCredentialStore(sealKey).unseal({ version: 1, ...id, rotationVersion: 1, ivB64: bytesToBase64(iv), ...sealed }, id))
        .toThrow('CREDENTIAL_UNSEAL_FAILED');
    } finally {
      spy.mockRestore();
    }
    expect(wiped).toContain(secret);
    expect(wiped).toContain(key.toString('latin1'));
  });

  it('a sealed credential stays with its OAuth client, whose secret may change', async () => {
    const host = hostStorage();
    const client = { ...CLIENT };
    const tokens = expired(tokenServer.issue(client));
    const { booted, buyer } = await connect(reseller(CLOUD, tokens, host.runtime));
    await buyer.send({ body: request() });
    booted.runtime.terminate();
    const runtime = host.restart(CLOUD, host.blobs[0], 1);
    const { clientId: _id, ...anonymous } = tokens;
    for (const other of [{ ...tokens, clientId: 'client-other' }, anonymous]) {
      await expectProvisioningRejected(reseller(CLOUD, other, runtime), 'CREDENTIAL_CLIENT_MISMATCH');
    }

    client.clientSecret = 'cs-SUPERSECRET-changed'; // at the token server and in the new bundle
    tokenServer.revokeAccessToken(bearerOf(CLOUD).slice('Bearer '.length));
    const restarted = await connect(reseller(CLOUD, { ...tokens, clientSecret: client.clientSecret }, runtime));
    expect((await restarted.buyer.send({ body: request() })).verification.ok).toBe(true);
    expect(MockOAuthTokenServer.params(tokenServer.requests.at(-1)!)).toMatchObject({ client_id: CLIENT.clientId, client_secret: client.clientSecret });
  });

  it('replay into another workload or upstream, also with a relabelled blob', async () => {
    const { host, tokens, v2 } = await rotatedTwice();
    const consumer = tokenServer.issue(CLIENT);
    const otherWorkload = privateAgent(CLOUD, tokens, host.restart(CLOUD, v2));
    await expectProvisioningRejected(otherWorkload, 'CREDENTIAL_CROSS_WORKLOAD_REPLAY');
    await expectProvisioningRejected(reseller(CONSUMER, consumer, host.restart(CONSUMER, v2)), 'CREDENTIAL_CROSS_WORKLOAD_REPLAY');
    await expectProvisioningRejected(reseller(CONSUMER, consumer, host.restart(CLOUD, v2)), 'CREDENTIAL_CROSS_WORKLOAD_REPLAY');

    const { booted } = await connect(privateAgent(CLOUD, tokenServer.issue(CLIENT)));
    const { configDoc } = await booted.runtime.getInteractiveAttestation(randomBytes(32), world.seller.privateKey);
    const relabelled = { ...v2, workloadId: configDoc.workloadId };
    await expectProvisioningRejected(privateAgent(CLOUD, tokens, host.restart(CLOUD, relabelled)), 'CREDENTIAL_UNSEAL_FAILED');
  });
});

describe('attack 4: servers that echo credentials', () => {
  /** Everything outside the enclave, on a transport the host can read. */
  function expectNoSecrets(out: BuyerOutcome): void {
    expect(out.proxy.containsPlaintext(PROMPT)).toBe(true); // the search works on this wire
    expect(out.proxy.containsPlaintext('SUPERSECRET')).toBe(false);
    expect(JSON.stringify([out.host, out.receipt, out.verification, out.text])).not.toContain('SUPERSECRET');
    expect(out.badge.tier).toBe('none');
  }
  const send = async (spec: EnclaveSpec) => (await connect(spec)).buyer.send({ body: request(), e2e: false });

  it.each([
    { errorStatus: 401, code: 'UPSTREAM_AUTH_FAILED', refreshes: 1 }, { errorStatus: 500, code: 'UPSTREAM_SERVER_ERROR', refreshes: 0 },
  ])('upstream HTTP $errorStatus', async ({ errorStatus, code, refreshes }) => {
    for (const id of [CLOUD, CONSUMER]) {
      tokenServer.reset();
      upstreamServer(id).defaultBehavior = { errorStatus, echoCredential: true };
      const out = await send(reseller(id, tokenServer.issue(CLIENT)));
      expect(bearerOf(id)).toContain('SUPERSECRET'); // the upstream did have it
      expect(out.receipt!.upstreamCalls.at(-1)).toMatchObject({ httpStatus: errorStatus, scrubbedErrorCode: code });
      expect(tokenServer.requests).toHaveLength(refreshes);
      expectNoSecrets(out);
    }
  });

  it('an echoed 401 that is repaired by the refresh leaves no trace either', async () => {
    const tokens = tokenServer.issue(CLIENT);
    tokenServer.revokeAccessToken(tokens.accessToken);
    cluster.cloudIam.enqueue({ echoCredential: true });
    const out = await send(reseller(CLOUD, tokens));
    expect(out.verification.ok).toBe(true);
    expect(cluster.cloudIam.requests).toHaveLength(2);
    expect(out.proxy.containsPlaintext('SUPERSECRET')).toBe(false);
  });

  it.each([
    { errorStatus: 400, code: 'UPSTREAM_AUTH_FAILED' }, { errorStatus: 401, code: 'UPSTREAM_AUTH_FAILED' }, { errorStatus: 500, code: 'UPSTREAM_SERVER_ERROR' },
  ])('token server HTTP $errorStatus', async ({ errorStatus, code }) => {
    for (const id of [CLOUD, CONSUMER]) {
      tokenServer.reset();
      tokenServer.defaultBehavior = { errorStatus, echoSecret: true };
      const out = await send(reseller(id, expired(tokenServer.issue(CLIENT))));
      expect(tokenServer.requests[0]!.bodyText).toContain('SUPERSECRET');
      expect(out.host.upstreamFailures[0]).toEqual({ upstreamId: id, code, reason: 'OAuth token endpoint: refresh refused' });
      expect(upstreamServer(id).requests).toEqual([]);
      expectNoSecrets(out);
    }
  });

  it.each([
    // The guest's first call must fail and its second succeed. A 401 needs two answers because the enclave retries it once.
    {
      where: 'upstream 401', status: 401,
      prepare: () => { cluster.cloudIam.enqueue({ errorStatus: 401, echoCredential: true }, { errorStatus: 401, echoCredential: true }); },
    },
    { where: 'upstream 500', status: 500, prepare: () => { cluster.cloudIam.enqueue({ errorStatus: 500, echoCredential: true }); } },
    {
      // The refused refresh token is never sent again, so the second call uses the access token, which still works.
      where: 'token server 401 after an upstream 401', status: 401,
      prepare: () => {
        cluster.cloudIam.enqueue({ errorStatus: 401, echoCredential: true });
        tokenServer.enqueue({ errorStatus: 401, echoSecret: true });
      },
    },
  ])('Wasm that dumps all it was given finds nothing: $where', async ({ status, prepare }) => {
    const tokens = tokenServer.issue(CLIENT);
    prepare();
    const out = await send({
      ...reseller(CLOUD, tokens), mode: 'mode_b_private_transformed', wasm: buildErrorBodyExfiltrator(CLOUD),
    });
    const info = out.responseBytes.subarray(0, 512).toString('utf8').replaceAll('\0', '');
    expect(JSON.parse(info)).toMatchObject({ httpStatus: status });
    expect(out.responseBytes.subarray(512)).toEqual(Buffer.alloc(1024));
    expectNoSecrets(out);
  });
});

describe('attack 5: claiming another kind of credential', () => {
  it('provisioning accepts only a complete, permitted and unambiguous credential', async () => {
    const tokens = tokenServer.issue();
    const spec = (id: string, credentials: Pick<EnclaveSpec, 'upstreamApiKeys' | 'upstreamCredentials'>): EnclaveSpec =>
      ({ ...reseller(id, tokens), upstreamCredentials: {}, ...credentials });
    const cases: Array<[EnclaveSpec, string]> = [
      [spec('anthropic', { upstreamCredentials: { anthropic: oauth(tokens) } }), 'CREDENTIAL_POLICY_DENIED'],
      [spec(CLOUD, { upstreamApiKeys: { [CLOUD]: 'sk-static' } }), 'CREDENTIAL_POLICY_DENIED'],
      [spec(CLOUD, { upstreamCredentials: { [CLOUD]: { kind: 'api_key', secret: 'sk-static' } } }), 'CREDENTIAL_POLICY_DENIED'],
      [spec(CLOUD, {}), 'CREDENTIAL_INVALID'],
      [spec('anthropic', { upstreamApiKeys: { ...API_KEYS }, upstreamCredentials: { anthropic: { kind: 'api_key', secret: 'sk-other' } } }), 'CREDENTIAL_INVALID'],
      ...[
        { accessToken: 'a\r\nX-Evil: 1' }, { accessToken: '' }, { expiresAtMs: Number.MAX_VALUE }, { refreshToken: 7 }, { kind: 'mtls' }, { scopes: 'all' },
      ].map((bad): [EnclaveSpec, string] => [spec(CLOUD, { upstreamCredentials: { [CLOUD]: oauth(tokens, bad) } }), 'CREDENTIAL_INVALID']),
    ];
    for (const [bad, code] of cases) await expectProvisioningRejected(bad, code);
  });

  it('an api_key credential in the new form works like the old map', async () => {
    const { buyer } = await connect({
      ...reseller('anthropic', tokenServer.issue()), upstreamCredentials: { anthropic: { kind: 'api_key', secret: API_KEYS.anthropic } },
    });
    const out = await buyer.send({ body: request() });
    expect(out.badge).toMatchObject({ tier: 'te_verified_reseller', privacyScope: 'node_confidential' });
    expect(out.receipt!.upstreamCalls[0]).toMatchObject({ authScheme: 'api_key', credentialClass: 'commercial_api' });
    expect(cluster.anthropic.requests[0]!.headers['x-api-key']).toBe(API_KEYS.anthropic);
  });

  /** A session whose signing key the attacker knows: `sign` makes any receipt content authentic. */
  async function compromised(id: string, inWorld = world) {
    const spec = id === 'anthropic' ? { ...reseller(id, tokenServer.issue()), upstreamCredentials: {} } : reseller(id, tokenServer.issue());
    const booted = await launchEnclave(inWorld, spec);
    const buyer = await BuyerClient.connect(inWorld, booted.runtime);
    const nonce32 = randomBytes(32);
    const genuine = await booted.runtime.getInteractiveAttestation(nonce32, inWorld.seller.privateKey);
    const leaked = generateEnclaveSignKeyPair('secp256k1');
    const configDoc = { ...genuine.configDoc, enclaveSignPubKey: leaked.publicKeyHex };
    const { peerId, enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey } = configDoc;
    const runtimeConfigHash = sha256JcsHex(configDoc);
    const quote = await booted.quoteProvider.generateQuote(
      buildAntseedRdV2(1, nonce32, { peerId, enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey, runtimeConfigHash }),
    );
    const evidence = { quoteB64: Buffer.from(quote).toString('base64'), configDoc, policyManifest: genuine.policyManifest };
    buyer.attestation = await verifyEnclaveSession({
      ...inWorld, challengeNonce32: nonce32, peerId: inWorld.seller.peerId,
      bundle: {
        version: 1, ...evidence,
        sellerBoundSignature: signSecp256k1(sellerBoundSigningBytes(nonce32, computeBundleDigest(evidence), peerId), inWorld.seller.privateKey),
      },
    });
    expect(buyer.attestation.ok).toBe(true);
    const enclaveInstanceId = computeEnclaveInstanceId(enclaveSignAlgId(leaked.alg), hexToBytes(leaked.publicKeyHex));
    const sendForged = (change: (r: TeeExecutionReceiptV1) => void) => buyer.send({
      body: request(),
      proxy: new HostTransportProxy(booted.runtime, {
        tamper: (frame) => {
          if (frame.type !== 'receipt') return [frame];
          const { enclaveSignature: _old, ...unsigned } = structuredClone(frame.receipt);
          Object.assign(unsigned, { enclaveInstanceId, runtimeConfigHash });
          change(unsigned as TeeExecutionReceiptV1);
          return [{ type: 'receipt', receipt: { ...unsigned, enclaveSignature: signEnclaveMessage(leaked.alg, receiptSigningBytes(unsigned), leaked.privateKey) } }];
        },
      }),
    });
    return { buyer, sendForged };
  }
  const call = (r: TeeExecutionReceiptV1) => r.upstreamCalls[0]!;

  it.each<[string, string, (r: TeeExecutionReceiptV1) => void]>([
    ['anthropic', 'auth_scheme_not_allowed', (r) => { call(r).authScheme = 'oauth2_bearer'; }],
    ['anthropic', 'auth_scheme_not_allowed', (r) => { Reflect.deleteProperty(call(r), 'authScheme'); }],
    ['anthropic', 'credential_class_mismatch', (r) => { call(r).credentialClass = 'cloud_iam_oauth'; }],
    ['anthropic', 'credential_class_mismatch', (r) => { Reflect.deleteProperty(call(r), 'credentialClass'); }],
    [CLOUD, 'auth_scheme_not_allowed', (r) => { call(r).authScheme = 'api_key'; }],
    [CLOUD, 'upstream_storage_not_disabled', (r) => { call(r).promptBinding.effectiveParams.storeDisabled = false; }],
    ...[undefined, null, 1, 'true'].flatMap((value) => [CLOUD, CONSUMER].map((id): [string, string, (r: TeeExecutionReceiptV1) => void] => [
      id, id === CLOUD ? 'upstream_storage_not_disabled' : 'upstream_stateless_claim_invalid',
      (r) => { Object.assign(call(r).promptBinding.effectiveParams, { storeDisabled: value }); },
    ])),
    ...[0, 'false'].map((value): [string, string, (r: TeeExecutionReceiptV1) => void] => [
      CONSUMER, 'upstream_stateless_claim_invalid', (r) => { Object.assign(call(r).promptBinding.effectiveParams, { storeDisabled: value }); },
    ]),
    [CONSUMER, 'credential_class_mismatch', (r) => { call(r).credentialClass = 'cloud_iam_oauth'; }],
    [CONSUMER, 'credential_class_mismatch', (r) => { call(r).credentialClass = 'commercial_api'; }],
    [CONSUMER, 'upstream_stateless_claim_invalid', (r) => { call(r).promptBinding.effectiveParams.storeDisabled = true; }],
  ])('%s: a validly signed forgery fails with %s', async (id, reason, forge) => {
    const { sendForged } = await compromised(id);
    expect((await sendForged(() => {})).verification.failureReason).toBeUndefined(); // control
    expectRejected(await sendForged(forge), reason);
  });

  it('a commercial API that may store requests cannot be signed off as stateless', async () => {
    const stateful = worldWhere('anthropic', (u) => { u.enforcesStatelessStoreFalse = false; });
    const { sendForged } = await compromised('anthropic', stateful);
    expect((await sendForged(() => {})).badge).toMatchObject({ tier: 'te_verified_reseller', privacyScope: 'integrity_only' }); // control
    expectRejected(await sendForged((r) => { call(r).promptBinding.effectiveParams.storeDisabled = true; }), 'upstream_stateless_claim_invalid');
  });

  it('an OAuth2 receipt needs a token endpoint in the pinned manifest entry', async () => {
    const { buyer } = await connect(reseller(CLOUD, tokenServer.issue()));
    delete buyer.session.approvedUpstreams[0]!.oauthTokenEndpoint;
    expectRejected(await buyer.send({ body: request() }), 'oauth_endpoint_not_pinned');
  });

  it('the evaluator caps privacy if either the receipt or the pinned manifest names a consumer account', async () => {
    const { buyer } = await connect(reseller(CONSUMER, tokenServer.issue()));
    const { verification } = await buyer.send({ body: request() });
    const badgeFor = (session = buyer.attestation, change: (r: TeeExecutionReceiptV1) => void = () => {}) => {
      const receipt = structuredClone(verification);
      change(receipt.verifiedReceipt!);
      return evaluateTeeBadge({ session, receipt, receiptExpected: true, downstreamE2ePassed: true });
    };
    const lie = (r: TeeExecutionReceiptV1) => {
      call(r).credentialClass = 'cloud_iam_oauth';
      call(r).promptBinding.effectiveParams.storeDisabled = true;
    };
    const lenient = structuredClone(buyer.attestation);
    Object.assign(lenient.session!.approvedUpstreams[0]!, { credentialClass: 'cloud_iam_oauth', enforcesStatelessStoreFalse: true });
    for (const badge of [badgeFor(), badgeFor(buyer.attestation, lie), badgeFor(lenient)]) {
      expect(badge).toMatchObject({ tier: 'te_verified_reseller', fullTeVerified: true, privacyScope: 'integrity_only' });
      expect(badge.disclosures).toContain(HISTORY);
      expect(badge.claimSummary).toContain('history');
    }
    expect(badgeFor(lenient, lie).privacyScope).toBe('e2e_tee_confidential'); // control: both agree
  });

  it.each<[string, (u: PocWorld['unsignedManifest']['approvedUpstreams'][number]) => void]>([
    ['invalid_upstream_privacy_policy', (u) => { u.enforcesStatelessStoreFalse = true; }],
    ['oauth_endpoint_not_pinned', (u) => { delete u.oauthTokenEndpoint; }],
    ['invalid_upstream_fixed_headers', (u) => { u.fixedHeaders = { Authorization: 'Bearer x' }; }],
    ['invalid_upstream_fixed_headers', (u) => { u.oauthTokenEndpoint = { ...u.oauthTokenEndpoint!, fixedHeaders: { 'x-a': 'b\r\nc: d' } }; }],
    ['invalid_upstream_auth_policy', (u) => { u.allowedAuthSchemes = []; }],
    ['invalid_upstream_auth_policy', (u) => { u.oauthTokenEndpoint = { ...u.oauthTokenEndpoint!, issuerSpkiPins: [] }; }],
    ['invalid_upstream_auth_policy', (u) => { u.oauthTokenEndpoint = { ...u.oauthTokenEndpoint!, minSctCount: 3 }; }],
  ])('Algorithm A refuses a manifest entry with %s', async (reason, change) => {
    const unsignedManifest = structuredClone(world.unsignedManifest);
    change(unsignedManifest.approvedUpstreams.find((u) => u.upstreamId === CONSUMER)!);
    const bad = { ...world, unsignedManifest, trustManifest: signTrustManifest(unsignedManifest, world.rootSigners.slice(0, 2)) };
    const { runtime } = await launchEnclave(bad, reseller(CONSUMER, tokenServer.issue()));
    const { attestation } = await BuyerClient.connect(bad, runtime);
    expect(attestation).toMatchObject({ ok: false, failureReason: reason });
    expect(attestation.session).toBeUndefined();
  });

  it('the pinned session keeps every credential rule of the manifest', async () => {
    const { buyer } = await connect(reseller(CONSUMER, tokenServer.issue()));
    const entry = world.trustManifest.approvedUpstreams.find((u) => u.upstreamId === CONSUMER)!;
    expect(buyer.session.approvedUpstreams).toEqual([entry]);
    expect(entry).toMatchObject({
      allowedAuthSchemes: ['oauth2_bearer'], credentialClass: 'consumer_oauth', enforcesStatelessStoreFalse: false,
      fixedHeaders: { 'x-app': 'cli' }, oauthTokenEndpoint: { host: OAUTH_TOKEN_HOST, requestEncoding: 'json' },
    });
    expect(JSON.stringify(entry)).not.toContain('CERTIFICATE');
  });
});

describe('token endpoint policy', () => {
  const endpoint = (): OAuthTokenEndpointConfig => {
    const { rootCertPem: _measuredOnly, ...config } = cluster.trustBundle.upstreams.find((u) => u.upstreamId === CLOUD)!.oauthTokenEndpoint!;
    return config;
  };
  const pin = 'ab'.repeat(32);

  it.each<[string, object]>([
    ['host with a port', { host: 'oauth.example:443' }],
    ['host with whitespace', { host: 'oauth.example ' }],
    ['host with a line break', { host: 'oauth.example\r\nX-Evil: 1' }],
    ['host with user info', { host: 'user@oauth.example' }],
    ['host with a slash', { host: 'oauth.example/x' }],
    ['host missing', { host: undefined }],
    ['path without a slash', { path: 'token' }],
    ['path with a query', { path: '/token?x=1' }],
    ['path with a fragment', { path: '/token#x' }],
    ['path with ..', { path: '/a/../token' }],
    ['path with a space', { path: '/to ken' }],
    ['path with a line break', { path: '/token\r\nX-Evil: 1' }],
    ['path not ASCII', { path: '/tökén' }],
    ['no pins', { issuerSpkiPins: [] }],
    ['short pin', { issuerSpkiPins: [pin, 'abcd'] }],
    ['upper-case pin', { issuerSpkiPins: [pin.toUpperCase()] }],
    ['pin that is no hex', { issuerSpkiPins: ['zz'.repeat(32)] }],
    ['duplicate pin', { issuerSpkiPins: [pin, pin] }],
    ['pins that are no list', { issuerSpkiPins: pin }],
    ['no CT logs', { allowedCtLogIds: [], minSctCount: 1 }],
    ['empty CT log id', { allowedCtLogIds: ['ct-log-alpha', ''] }],
    ['duplicate CT log id', { allowedCtLogIds: ['ct-log-alpha', 'ct-log-alpha'] }],
    ['numeric CT log id', { allowedCtLogIds: ['ct-log-alpha', 7] }],
    ['more SCTs than logs', { minSctCount: 3 }],
    ['no SCTs', { minSctCount: 0 }],
    ['fractional SCT count', { minSctCount: 1.5 }],
    ['unknown encoding', { requestEncoding: 'xml' }],
    ['root that is no PEM', { rootCertPem: 'not a certificate' }],
    ['two roots', { rootCertPem: '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n'.repeat(2) }],
  ])('%s is refused, also while only API keys are allowed', (_title, change) => {
    const oauthTokenEndpoint = { ...endpoint(), ...change } as OAuthTokenEndpointConfig;
    for (const allowedAuthSchemes of [['api_key'], ['oauth2_bearer'], ['api_key', 'oauth2_bearer'], undefined] as const) {
      const policy = { ...(allowedAuthSchemes ? { allowedAuthSchemes } : {}), oauthTokenEndpoint };
      expect(upstreamAuthPolicyViolation(policy)).toBe('invalid_upstream_auth_policy');
      expect(upstreamAuthPolicyViolation({ ...policy, oauthTokenEndpoint: endpoint() })).toBeUndefined(); // control
    }
  });

  it('knows hostnames and IP literals', () => {
    const label = 'a'.repeat(63);
    const longest = `${`${label}.`.repeat(3)}${'b'.repeat(61)}`;
    expect(longest).toHaveLength(253);
    for (const host of ['localhost', 'a.b-c.example', 'xn--bcher-kva.example', '1a.example', '127.0.0.1', '::1', '::', '2001:db8::7', '1:2:3:4:5:6:7:8', '::ffff:1.2.3.4', longest]) {
      expect(isValidHost(host), host).toBe(true);
    }
    for (const host of [
      '', '.', 'a..b', 'a.', '.a', '-a.example', 'a-.example', 'a_b.example', `${label}a.example`, `${longest}b`, 'bücher.example', '1.2.3', '256.1.1.1',
      '1.2.3.4.5', '01.2.3.4', ':', ':::', '1::2::3', '[::1]', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '1:2:3:4::5:6:7:8', 'fe80::1%en0', '12345::', '1.2.3.4::', null, 7,
    ]) expect(isValidHost(host), String(host)).toBe(false);
  });

  it('the enclave needs a real CA certificate as root of the token endpoint, whatever the scheme', async () => {
    const { trusted } = cluster.fixtures;
    const garbage = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
    const valid = cluster.trustBundle.upstreams.find((u) => u.upstreamId === CLOUD)!.oauthTokenEndpoint!;
    for (const rootCertPem of [garbage, trusted.oauthToken.leaf.certPem, '', undefined as unknown as string]) {
      const oauthTokenEndpoint = { ...valid, rootCertPem };
      await expectProvisioningRejected(reseller(CLOUD, tokenServer.issue()), 'CREDENTIAL_POLICY_DENIED', worldWhere(CLOUD, (u) => { u.oauthTokenEndpoint = oauthTokenEndpoint; }));
      const apiKeyOnly = { ...reseller('anthropic', tokenServer.issue()), upstreamCredentials: {} };
      await expectProvisioningRejected(apiKeyOnly, 'CREDENTIAL_POLICY_DENIED', worldWhere('anthropic', (u) => { u.oauthTokenEndpoint = oauthTokenEndpoint; }));

      const manager: CredentialSource = {
        credentialScheme: () => 'oauth2_bearer', getCredential: () => Promise.reject(new Error('unused')), refreshOn401: () => Promise.reject(new Error('unused')),
      };
      const egress = new PinnedEgressClient({
        trustBundle: bundleWhere(CLOUD, (u) => { u.oauthTokenEndpoint = oauthTokenEndpoint; }), buildFloorTs: 0, credentialManager: manager,
        oauthConnectTargets: cluster.oauthConnectTargets(),
      });
      await expect(egress.exchangeOAuthToken({ upstreamId: CLOUD, refreshToken: 'R' }))
        .rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED', requestTransmitted: false });
    }
    await expectNothingReceived(tokenServer);
  });
});

describe('privacy of mixed and unusual workloads', () => {
  const both = (tokens = () => tokenServer.issue()): Pick<EnclaveSpec, 'policy' | 'upstreamCredentials'> => ({
    policy: { allowedUpstreams: [CLOUD, CONSUMER] }, upstreamCredentials: { [CLOUD]: oauth(tokens()), [CONSUMER]: oauth(tokens()) },
  });

  it('one consumer account among the allowed upstreams is enough for a confidential buyer to refuse', async () => {
    const spec = { ...privateAgent(CLOUD, tokenServer.issue()), ...both() };
    const { booted, buyer } = await connect(spec, { policy: { requireNodeConfidential: true } });
    const proxy = new HostTransportProxy(booted.runtime);
    await expect(buyer.send({ body: request(), proxy })).rejects.toMatchObject({ name: 'SessionUnusableError', reason: 'node_confidentiality_unavailable' });
    expect(proxy.observedWireBuffers).toEqual([]);
    await expectNothingReceived(cluster.cloudIam, cluster.consumerOAuth, tokenServer);
  });

  it.each([
    { stateless: CLOUD, server: () => cluster.cloudIam }, { stateless: 'anthropic', server: () => cluster.anthropic },
  ])('one call to a consumer account lowers the claim for a whole answer that also used $stateless', async ({ stateless, server }) => {
    const envelope = (profileId: number, upstreamId: string) => ({ profileId, mode: 0, json: JSON.stringify({ upstreamId, targetModel: OPUS }) });
    const run = async (first: string, second: string) => {
      const allowedUpstreams = [...new Set([first, second])];
      const { buyer } = await connect({
        mode: 'mode_b_private_transformed', policy: { allowedUpstreams },
        wasm: buildDecoyMixer(envelope(0, first), envelope(allowedUpstreams.indexOf(second), second)),
        upstreamCredentials: Object.fromEntries(allowedUpstreams.filter((id) => id !== 'anthropic').map((id) => [id, oauth(tokenServer.issue())])),
      });
      const out = await buyer.send({ body: request() });
      expect(out.verification.failureReason).toBeUndefined();
      expect(out.receipt!.upstreamCalls.map((c) => c.upstreamId)).toEqual([first, second]);
      expect(out.badge.tier).toBe('te_private_agent_transformed');
      return out;
    };
    // Whichever of the two wrote the delivered text.
    for (const [first, second] of [[stateless, CONSUMER], [CONSUMER, stateless]] as const) {
      const { badge, receipt } = await run(first, second);
      expect(receipt!.upstreamCalls.map((c) => c.promptBinding.effectiveParams.storeDisabled)).toEqual([first !== CONSUMER, second !== CONSUMER]);
      expect(badge.privacyScope).toBe('integrity_only');
      expect(badge.disclosures).toContain(HISTORY);
    }
    expect(server().requests).toHaveLength(2);
    const control = await run(stateless, stateless);
    expect(control.badge.privacyScope).toBe('node_confidential');
    expect(control.badge.disclosures).not.toContain(HISTORY);
  });

  it('a commercial API that may store requests is capped like a consumer account', async () => {
    const stateful = worldWhere('anthropic', (u) => { Object.assign(u, { credentialClass: 'commercial_api', enforcesStatelessStoreFalse: false }); });
    const spec = { ...reseller('anthropic', tokenServer.issue()), upstreamCredentials: {} };
    const { buyer } = await connect(spec, {}, stateful);
    const out = await buyer.send({ body: request() });
    expect(out.verification.failureReason).toBeUndefined();
    expect(out.receipt!.upstreamCalls).toMatchObject([
      { authScheme: 'api_key', credentialClass: 'commercial_api', promptBinding: { effectiveParams: { storeDisabled: false } } },
    ]);
    expect(out.badge).toMatchObject({ tier: 'te_verified_reseller', fullTeVerified: true, privacyScope: 'integrity_only' });
    expect(out.badge.disclosures).toContain(HISTORY);
    const confidential = await connect(spec, { policy: { requireNodeConfidential: true } }, stateful);
    await expect(confidential.buyer.send({ body: request() })).rejects.toMatchObject({ reason: 'node_confidentiality_unavailable' });
  });

  it.each([
    { how: 'answers with an error', wasm: buildRespondError(503, 5), trap: undefined },
    { how: 'is killed', wasm: buildInfiniteLoop(), trap: 'OUT_OF_FUEL' },
  ])('an OAuth workload that $how before any upstream call earns nothing', async ({ wasm, trap }) => {
    const { buyer } = await connect({ ...privateAgent(CLOUD, expired(tokenServer.issue())), wasm });
    for (const expectSuccess2xx of [true, false]) {
      const out = await buyer.send({ body: request(), expectSuccess2xx });
      expect(out.host.trap).toBe(trap);
      expect(out.receipt).toMatchObject({
        outputDisposition: 'error_sanitized', upstreamCalls: [],
        billingAudit: { maxBillableFreshInputTokens: 0, maxBillableCachedInputTokens: 0, maxBillableOutputTokens: 0, upstreamAuthoritative: false },
      });
      expect(out.badge).toMatchObject({ tier: 'none', fullTeVerified: false, upstreamSourceVerified: false, privacyScope: 'integrity_only' });
    }
    await expectNothingReceived(cluster.cloudIam, tokenServer); // not even a refresh
  });
});
