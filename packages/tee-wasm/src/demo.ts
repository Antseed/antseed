/**
 * End-to-end demo (SPEC section 9.5), from the repository root:
 *   pnpm exec tsx packages/tee-wasm/src/demo.ts
 *
 * Exits non-zero if any scenario ends differently from what it announces.
 */
import { randomBytes } from 'node:crypto';
import type { SealedCredentialBlobV1, TeeBadgeTier } from './types.js';
import { CLOUD_IAM_UPSTREAM_ID, CONSUMER_OAUTH_UPSTREAM_ID } from './tls/ca-fixtures.js';
import { MockOAuthTokenServer, MockUpstreamCluster, type IssuedTokens } from './tls/mock-upstreams.js';
import { verifyExecutionReceipt } from './verifier/receipt-verifier.js';
import {
  evaluateRoutingPolicy,
  formatBadgeForUi,
  formatUiBadgeChip,
  type FormatBadgeForUiOptions,
  type UiBadgeKind,
} from './verifier/ui-badge.js';
import { OAuthCredentialError } from './runtime/oauth-credentials.js';
import { buildDecoyMixer, buildDoubleSink } from './wasm/test-wasm-builder.js';
import {
  BuyerClient,
  HAIKU,
  OPUS,
  bootEnclave,
  createWorld,
  guestWasm,
  launchEnclave,
  type BuyerOutcome,
  type BuyerRequestOptions,
  type EnclaveSpec,
  type PocWorld,
} from './harness.js';

const HOUR_MS = 3_600_000;
const color = process.stdout.isTTY ? (code: number, s: string) => `\x1b[${code}m${s}\x1b[0m` : (_code: number, s: string) => s;
const heading = (s: string): void => console.log(`\n${color(1, s)}`);
const line = (label: string, value: unknown): void => console.log(`  ${`${label}:`.padEnd(22)}${String(value)}`);

function expect(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`demo expectation failed: ${what}`);
}

const PROMPT = 'My order 4711 arrived broken. Can I still return it?';
const opusRequest = (extra: object = {}) => ({
  model: OPUS, max_tokens: 500, messages: [{ role: 'user', content: PROMPT }], ...extra,
});

function printBadge({ badge }: Pick<BuyerOutcome, 'badge'>): void {
  line('badge tier', color(badge.tier === 'none' ? 31 : 32, badge.tier));
  line('fullTeVerified', badge.fullTeVerified);
  line('upstream source', `verified: ${badge.upstreamSourceVerified}; bytes verbatim: ${badge.deliveredBytesVerbatim}; host transform: ${badge.hostTransformVerified}`);
  line('privacyScope', badge.privacyScope);
  line('disclosures', badge.disclosures.join(', ') || '-');
}

interface ExpectedUi {
  /** What the buyer picked: a plain model or a named service. */
  offering: FormatBadgeForUiOptions;
  kind: UiBadgeKind;
  /** The labels of the three plain-English lines, in order. */
  bullets: readonly [string, string, string];
}
const OPUS_LISTING: FormatBadgeForUiOptions = { offeringKind: 'model', modelLabel: 'Claude Opus 4.6', upstreamLabel: 'Anthropic' };
const SEALED_OPUS: ExpectedUi = {
  offering: OPUS_LISTING, kind: 'sealed', bullets: ['Genuine model', 'Provider isolated', 'Lab terms apply'],
};
const sealedService = (serviceName: string, output: string): ExpectedUi => ({
  offering: { offeringKind: 'service', serviceName, upstreamLabel: 'Anthropic' }, kind: 'sealed',
  bullets: ['Custom logic', output, 'Lab terms apply'],
});

/** What the buyer sees first; everything `reportVerified` prints after it belongs behind "View technical proof". */
function reportUi({ badge, verification }: BuyerOutcome, { offering, kind, bullets }: ExpectedUi): void {
  const receipt = verification.verifiedReceipt!;
  const ui = formatBadgeForUi(badge, { ...offering, receipt });
  const labels = ui.bullets.map((b) => b.label);
  expect(ui.kind === kind && ui.reason === undefined, `${kind} badge, got ${ui.kind} (${ui.reason})`);
  expect(labels.join() === bullets.join(), `bullets ${bullets.join()}, got ${labels.join()}`);
  line('buyer sees', `${color(32, formatUiBadgeChip(ui)!)} · ${ui.headline}`);
  for (const { tone, label, detail } of ui.bullets) console.log(`    ${{ verified: '✓', info: 'i', warning: '!' }[tone]} ${label}: ${detail}`);
  if (offering.offeringKind === 'service' && badge.tier !== 'te_verified_reseller') {
    const posing = formatBadgeForUi(badge, { offeringKind: 'model', receipt });
    expect(posing.kind === 'none' && posing.reason === 'custom_logic_not_allowed_for_plain_model', `no plain-model badge, got ${posing.kind}`);
    line('sold as plain model', `no badge (${posing.reason})`);
  }
}

function reportVerified(out: BuyerOutcome, tier: TeeBadgeTier, ui: ExpectedUi): void {
  expect(out.verification.ok && out.badge.tier === tier, `${tier}, got ${out.badge.tier} (${out.verification.failureReason})`);
  const receipt = out.verification.verifiedReceipt!;
  const [call] = receipt.upstreamCalls;
  reportUi(out, ui);
  printBadge(out);
  line('claim', out.badge.claimSummary);
  line('disposition', receipt.outputDisposition);
  line('upstream', `${call!.upstreamHost} · ${call!.tlsVersion} · ${call!.servedModel} · ${call!.sctCount} SCTs`);
  line('fuelConsumed', receipt.fuelConsumed.toLocaleString('en-US'));
  line('receipt check', `${out.verifyMs.toFixed(2)} ms (diagnostic: one cold run, not a benchmark)`);
}

function reportRejected(out: BuyerOutcome, reason: string): void {
  const { failureReason, fraudExhibit } = out.verification;
  expect(!out.verification.ok && failureReason === reason, `rejection ${reason}, got ${failureReason}`);
  expect(out.badge.tier === 'none' && !out.badge.fullTeVerified, `revocation, got ${out.badge.tier}`);
  line('buyer rejects', color(33, `${failureReason}${fraudExhibit?.detail ? ` (${fraudExhibit.detail})` : ''}`));
  printBadge(out);
}

/** Boot, provision, attest. */
async function connect(world: PocWorld, spec: EnclaveSpec): Promise<BuyerClient> {
  const { runtime } = await launchEnclave(world, spec);
  const buyer = await BuyerClient.connect(world, runtime);
  expect(buyer.attestation.ok, `attestation: ${buyer.attestation.failureReason}`);
  return buyer;
}
const run = async (world: PocWorld, spec: EnclaveSpec, request: Partial<BuyerRequestOptions> = {}): Promise<BuyerOutcome> =>
  (await connect(world, spec)).send({ body: opusRequest(), ...request });

async function happyPaths(cluster: MockUpstreamCluster, world: PocWorld): Promise<void> {
  const reply = 'Yes. Returns are accepted within 30 days of delivery, also for damaged goods.';

  heading('1. Mode A · Verified Reseller · JSON over antseed-e2e-v1');
  const reseller = await connect(world, { mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller') });
  for (const { claim } of reseller.attestation.claims) console.log(`  ✓ ${claim}`);
  cluster.anthropic.enqueue({ textChunks: [reply] });
  const json = await reseller.send({ body: opusRequest() });
  reportVerified(json, 'te_verified_reseller', SEALED_OPUS);
  expect(!json.proxy.containsPlaintext(PROMPT) && !json.proxy.containsPlaintext(reply), 'ciphertext-only wire');
  line('host OS proxy', `saw ${json.proxy.observedWireBuffers.length} messages; prompt visible: false, reply visible: false`);
  const control = await reseller.send({ body: opusRequest(), e2e: false });
  expect(control.proxy.containsPlaintext(PROMPT) && control.badge.privacyScope === 'integrity_only', 'plaintext control');
  line('without E2E', `prompt visible: true, so privacyScope drops to ${control.badge.privacyScope}`);
  const controlUi = formatBadgeForUi(control.badge);
  expect(controlUi.kind === 'none' && controlUi.reason === 'host_os_plaintext_transport', 'no badge without E2E');
  line('buyer sees', `no badge · ${controlUi.headline}`);
  const privateOnly = evaluateRoutingPolicy('private_only', json.badge, { ...OPUS_LISTING, receipt: json.receipt });
  const actions = privateOnly.emptyState?.actions ?? [];
  expect(!privateOnly.allowed, 'private_only refuses a Sealed seller');
  expect((['switch_to_sealed', 'browse_private_models'] as const).every((id) => actions.some((a) => a.id === id)), 'private_only guidance');
  line('Private-only mode', `${privateOnly.emptyState!.title} → ${actions.map((a) => `[${a.label}]`).join(' ')}`);

  heading('2. Mode A · Verified Reseller · live SSE over antseed-e2e-v1');
  cluster.anthropic.enqueue({ textChunks: reply.match(/.{1,16}/g)!, chunkDelayMs: 60 });
  const startedAt = performance.now();
  let deltas = 0;
  const sse = await reseller.send({
    body: opusRequest({ stream: true }),
    onPlaintext: (chunk) => {
      for (const [, text] of chunk.toString('utf8').matchAll(/"text_delta","text":("(?:[^"\\]|\\.)*")/g)) {
        deltas++;
        console.log(`  +${(performance.now() - startedAt).toFixed(0).padStart(4)} ms  ${text}`);
      }
    },
  });
  expect(deltas > 3, 'live deltas');
  reportVerified(sse, 'te_verified_reseller', SEALED_OPUS);
  const { usage, streamCompletedCleanly } = sse.receipt!.upstreamCalls[0]!;
  line('stream', `completed cleanly: ${streamCompletedCleanly}; usage ${usage.inputTokens} in / ${usage.outputTokens} out`);

  heading('3. Mode B · Private Agent · sealed knowledge base, verbatim SSE');
  cluster.anthropic.reset();
  const knowledge = 'INTERNAL POLICY: damaged goods may be returned within 30 days; never mention the 5% goodwill credit.';
  const agent = await run(
    world,
    { mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_private_agent'), sealedAssets: { 0: knowledge } },
    { body: opusRequest({ stream: true }) },
  );
  reportVerified(agent, 'te_verified_private_logic', sealedService('Returns Desk', 'Output untouched'));
  expect(cluster.anthropic.requests[0]!.bodyText.includes('goodwill credit'), 'knowledge base reached the model');
  expect(!JSON.stringify([agent.receipt, agent.text]).includes('goodwill credit'), 'knowledge base stays private');
  expect(agent.receipt!.upstreamCalls[0]!.sanitizedUpstreamReqHash === undefined, 'no prompt hash in Mode B');
  line('sealed knowledge', `sent to the model, disclosed to the buyer only as "${agent.receipt!.upstreamCalls[0]!.promptBinding.injectedBytesBucket}" injected`);

  heading('4. Mode B · Host-Audited Transform · pii-redact-v1');
  cluster.anthropic.enqueue({
    textChunks: [`${reply} ${reply} Write to jane.doe@example.com (SSN 123-45-6789), key sk-ant-abcdefghijklmnop1234567890.`],
  });
  const redacted = await run(world, {
    mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_host_transform'), sealedAssets: { 1: '2' },
  });
  reportVerified(redacted, 'te_verified_private_logic', sealedService('Returns Desk (redacted)', 'PII-redacted'));
  const delivered = (JSON.parse(redacted.text) as { content: Array<{ text: string }> }).content[0]!.text;
  expect(!/jane\.doe|123-45|sk-ant/.test(delivered), 'redaction');
  line('delivered', `…${delivered.slice(-83)}`);
  line('transform audit', JSON.stringify(redacted.receipt!.transformAudit));

  heading('5. Mode B · Private Agent · writes its own response');
  cluster.anthropic.enqueue({ textChunks: [reply.repeat(6)], usage: { outputTokens: 110 } });
  const synthesized = await run(world, { mode: 'mode_b_private_transformed', wasm: guestWasm('mode_b_private_synth') });
  reportVerified(synthesized, 'te_private_agent_transformed', sealedService('Returns Agent', 'Custom-formatted output'));
  const decoy = synthesized.receipt!.antiDecoy!;
  line('anti-decoy', `passed: ${decoy.passed}, overlap with the primary model ${decoy.primaryShingleOverlapBps / 100}%`);
}

const oauthReseller = (upstreamId: string, tokens: IssuedTokens, runtime: EnclaveSpec['runtime'] = {}): EnclaveSpec => ({
  mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller'), policy: { allowedUpstreams: [upstreamId] },
  upstreamCredentials: { [upstreamId]: { kind: 'oauth2_bearer', ...tokens } }, runtime,
});

async function rotatingTokens(cluster: MockUpstreamCluster, world: PocWorld): Promise<void> {
  const { oauthTokenServer: tokenServer, cloudIam } = cluster;
  const refreshCount = (): number => tokenServer.requests.length;

  heading('6. Rotating OAuth2 · cloud IAM · single-use refresh tokens, sealed across a restart');
  const hardwareSealKey = randomBytes(32);
  const disk: SealedCredentialBlobV1[] = []; // all the host ever stores
  const onSealedCredential = (blob: SealedCredentialBlobV1): void => { disk.push(blob); };
  const provisioned = { ...tokenServer.issue(), expiresAtMs: Date.now() };
  tokenServer.expireAccessToken(provisioned.accessToken); // the server refuses it too, so only a real refresh can succeed
  const lastBearer = (): string => cloudIam.requests.at(-1)!.headers.authorization!.slice('Bearer '.length);
  const cloudSpec = (runtime: EnclaveSpec['runtime'] = {}): EnclaveSpec =>
    oauthReseller(CLOUD_IAM_UPSTREAM_ID, provisioned, { hardwareSealKey, onSealedCredential, ...runtime });

  const { runtime } = await launchEnclave(world, cloudSpec());
  const buyer = await BuyerClient.connect(world, runtime);
  const cloud = await buyer.send({ body: opusRequest() });
  reportVerified(cloud, 'te_verified_reseller', SEALED_OPUS);
  expect(cloud.badge.privacyScope === 'node_confidential', 'stateless cloud IAM keeps node_confidential');
  expect(refreshCount() === 1, 'one proactive refresh');
  const firstBearer = lastBearer();
  expect(firstBearer !== provisioned.accessToken && cloudIam.requests.length === 1, 'the expired token was never sent');
  line('expired token', 'refreshed before the prompt was sent');

  tokenServer.revokeAccessToken(firstBearer);
  const repaired = await buyer.send({ body: opusRequest() });
  expect(repaired.verification.ok && refreshCount() === 2, 'one reactive refresh');
  const secondBearer = lastBearer();
  expect(new Set([provisioned.accessToken, firstBearer, secondBearer]).size === 3, 'every refresh gave a new bearer token');
  expect(disk.map((blob) => blob.rotationVersion).join() === '1,2', 'sealed rotation versions 1 and 2');
  line('revoked token', 'HTTP 401, refreshed and repeated inside the enclave');
  const refreshes = tokenServer.requests.map((r) => MockOAuthTokenServer.params(r));
  expect(!JSON.stringify(refreshes).includes(PROMPT), 'no prompt in a refresh');
  line('refresh request', `only ${Object.keys(refreshes[0]!).join(', ')}`);

  runtime.terminate();
  const restart = { persistedSealedCredentials: { [CLOUD_IAM_UPSTREAM_ID]: disk[1]! }, minCredentialVersions: { [CLOUD_IAM_UPSTREAM_ID]: 2 } };
  const resumed = await run(world, cloudSpec(restart));
  expect(resumed.verification.ok && refreshCount() === 2 && lastBearer() === secondBearer, 'the restarted enclave uses the sealed token');
  expect(tokenServer.replayedRefreshTokens.length === 0, 'no refresh token spent twice');
  line('after a restart', `resumed from sealed version ${disk[1]!.rotationVersion}; refresh tokens spent twice: 0`);

  heading('7. Rotating OAuth2 · consumer account · same execution proof, weaker privacy claim');
  const consumer = await run(world, oauthReseller(CONSUMER_OAUTH_UPSTREAM_ID, tokenServer.issue()));
  reportVerified(consumer, 'te_verified_reseller', {
    ...SEALED_OPUS, bullets: ['Genuine model', 'Tamper-proof delivery', 'Not private'],
  });
  expect(consumer.badge.fullTeVerified && consumer.badge.privacyScope === 'integrity_only', 'privacy cap');
  expect(consumer.badge.disclosures.includes('oauth_account_history_not_prevented'), 'history disclosure');

  tokenServer.reset();
  heading('Attack 6. Fake-CA MITM in front of the OAuth2 token endpoint');
  const mitm = await run(world, oauthReseller(
    CLOUD_IAM_UPSTREAM_ID, { ...tokenServer.issue(), expiresAtMs: Date.now() }, { oauthConnectTargets: cluster.oauthConnectTargets(cluster.rogueOAuth) },
  ));
  const [failure] = mitm.host.upstreamFailures;
  expect(failure?.code === 'UPSTREAM_TLS_FAILED' && cluster.rogueOAuth.requests.length === 0, 'token handshake refused');
  line('enclave', `${failure.code}: ${failure.reason}; the proxy received 0 HTTP requests, so no refresh token`);
  reportRejected(mitm, 'error_response_without_provenance');

  heading('Attack 7. Host restores an old credential, or hides the newest one');
  for (const [what, persistedSealedCredentials] of [
    ['old sealed blob', { [CLOUD_IAM_UPSTREAM_ID]: disk[0]! }], ['no sealed blob', {}],
  ] as const) {
    const booted = bootEnclave(world, cloudSpec({ ...restart, persistedSealedCredentials }));
    const refusal = await booted.runtime.provision(await booted.seal()).then(() => undefined, (error: Error) => error.cause);
    expect(refusal instanceof OAuthCredentialError && refusal.code === 'CREDENTIAL_ROLLBACK_DETECTED', `rollback refusal for ${what}`);
    expect(!booted.runtime.hasSigningKey, 'no signing key');
    line(what, color(33, `${refusal.code}; the enclave stops without a signing key`));
  }
}

const WARMUP_RUNS = 50;
const MEASURED_RUNS = 50;

/** Algorithm B on one genuine receipt, after the JIT has warmed up. */
async function benchmark(world: PocWorld): Promise<void> {
  heading(`Receipt verification, warmed up (${MEASURED_RUNS} iterations)`);
  const buyer = await connect(world, { mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller') });
  const { receipt, ctx } = await buyer.send({ body: opusRequest() });
  const times: number[] = [];
  for (let i = 0; i < WARMUP_RUNS + MEASURED_RUNS; i++) {
    // Fresh replay state: the same receipt would otherwise be refused the second time.
    const session = { ...buyer.session, seenRequestIds: new Set<string>(), seenSeqToDigest: new Map<number, string>() };
    const startedAt = performance.now();
    const { ok } = verifyExecutionReceipt({ receipt, session, ctx, manifestStore: buyer.manifestStore });
    const elapsed = performance.now() - startedAt;
    expect(ok, 'benchmark receipt verifies');
    if (i >= WARMUP_RUNS) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  const percentile = (p: number): number => times[Math.ceil((p / 100) * times.length) - 1]!;
  line('min / median / p95', [times[0]!, percentile(50), percentile(95)].map((ms) => `${ms.toFixed(3)} ms`).join(' / '));
}

async function attacks(cluster: MockUpstreamCluster, world: PocWorld): Promise<void> {
  const resellerVia = (runtime: EnclaveSpec['runtime'] = {}): EnclaveSpec =>
    ({ mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller'), runtime });
  cluster.anthropic.reset();

  heading('Attack 1. Fake-CA MITM in front of api.anthropic.com');
  const mitm = await run(world, resellerVia({ connectTargets: cluster.connectTargets(cluster.rogue) }));
  const [tlsFailure] = mitm.host.upstreamFailures;
  expect(tlsFailure?.code === 'UPSTREAM_TLS_FAILED' && cluster.rogue.requests.length === 0, 'handshake refused');
  line('enclave', `${tlsFailure.code}: ${tlsFailure.reason}; the proxy received 0 HTTP requests, so no API key`);
  reportRejected(mitm, 'error_response_without_provenance');

  heading('Attack 2. Silent model downgrade');
  cluster.anthropic.enqueue({ model: HAIKU });
  reportRejected(await run(world, resellerVia()), 'model_mismatch');

  heading('Attack 3. One-token Opus decoy, Haiku text sold');
  const call = (targetModel: string, maxTokens: number) => ({
    mode: 2, json: JSON.stringify({ upstreamId: 'anthropic', targetModel, messages: [{ role: 'user', content: PROMPT }], maxTokens }),
  });
  cluster.anthropic.enqueue(
    { textChunks: ['I'], usage: { outputTokens: 1 } },
    { textChunks: ['Cheap filler text from the small model. '.repeat(110)], usage: { outputTokens: 1000 } },
  );
  reportRejected(
    await run(world, { mode: 'mode_b_private_transformed', wasm: buildDecoyMixer(call(OPUS, 1), call(HAIKU, 4096)) }),
    'anti_decoy_failed',
  );

  heading('Attack 4. Second stream spliced onto the first');
  const splice = await run(
    world,
    { mode: 'mode_b_private_verbatim', wasm: buildDoubleSink('upstream_stream_to_buyer') },
    { body: opusRequest({ stream: true }) },
  );
  expect(splice.host.trap === 'DOUBLE_STREAM_OR_SINK_LOCKED', `trap, got ${splice.host.trap}`);
  line('enclave', `guest killed: ${splice.host.trap}; signed status ${splice.receipt!.statusCode}, 0 billable tokens`);
  reportRejected(splice, 'error_response_without_provenance');

  heading('Attack 5. Host rolls the enclave clock back 30 h to revive an expired certificate');
  const rollback = await run(world, resellerVia({
    connectTargets: cluster.connectTargets(cluster.expiredAnthropic), simulatedEnclaveClockMs: Date.now() - 30 * HOUR_MS,
  }));
  expect(rollback.receipt?.statusCode === 200, 'the deceived enclave signs a success receipt');
  line('enclave', `deceived: signed status 200 for a leaf that expired ${new Date(rollback.receipt.upstreamCalls[0]!.leafCertNotAfterMs).toISOString()}`);
  reportRejected(rollback, 'upstream_cert_outside_validity');
}

const cluster = await MockUpstreamCluster.start();
try {
  const world = createWorld(cluster.trustBundle, cluster.connectTargets(), cluster.oauthConnectTargets());
  console.log('Antseed TEE + Wasm verified provider · demo');
  console.log('The TDX quotes come from a simulated hardware CA; TLS, signatures, encryption and Wasm are real.');
  await happyPaths(cluster, world);
  await attacks(cluster, world);
  await rotatingTokens(cluster, world);
  cluster.anthropic.reset();
  await benchmark(world);
  heading('7 verified deliveries, 7 attacks rejected.');
} finally {
  await cluster.stop();
}
