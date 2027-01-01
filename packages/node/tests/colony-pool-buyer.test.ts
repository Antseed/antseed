import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Wallet } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { ConnectionState } from '../src/types/connection.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER } from '../src/types/http.js';
import type { SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '../src/types/http.js';
import type { PeerInfo } from '../src/types/peer.js';
import { createTestAppleCa } from '../src/colony-pool/apple-attestation-testing.js';
import { createTestSealedSpark, TEST_PLATFORM_FILES } from '../src/colony-pool/platform-attestation-testing.js';
import { ASSIGNMENT_REFRESH_S } from '../src/colony-pool/client.js';
import { beginWorkerProof, WORKER_PROOF_MAX_AGE_S } from '../src/colony-pool/worker-proof.js';
import { WORKER_CERTIFICATE_USABILITY_MARGIN_S, WORKER_REASSIGN_HEADER } from '../src/colony-pool/worker-crypto.js';
import {
  NodeWorkerE2EClient,
  WORKER_ASSIGN_PATH,
  WORKER_E2E_CAPABILITY,
  WORKER_PROOF_CAPABILITY,
  workerE2EProviderCapability,
  deviceAttestationChallenge,
  deviceAttestationNonce,
  generateWorkerEncryptionKey,
  requestDigest,
  workerAttestationMessage,
  openRequest,
  workerKeyCertificateMessage,
  workerKeyHex,
} from '../src/colony-pool/e2e.js';

const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const PROMPT = 'buyer secret';
const ANSWER = 'worker secret';

type OnResponse = (response: SerializedHttpResponse, metadata: { streamingStart: boolean }) => void;
type OnChunk = (chunk: SerializedHttpResponseChunk) => void | Promise<void>;

const peer: PeerInfo = {
  peerId: 'a'.repeat(40) as PeerInfo['peerId'],
  lastSeen: Date.now(),
  providers: ['colony-pool'],
  providerServiceApiProtocols: { 'colony-pool': { services: { qwen: ['openai-chat-completions'] } } },
  capabilities: [WORKER_E2E_CAPABILITY, WORKER_PROOF_CAPABILITY, workerE2EProviderCapability('colony-pool')],
};
/** The same seller with an ordinary provider next to its colony pool. */
const mixedPeer: PeerInfo = {
  ...peer,
  providers: ['openai', 'colony-pool'],
  providerServiceApiProtocols: {
    openai: { services: { llama: ['openai-chat-completions'] } },
    'colony-pool': { services: { qwen: ['openai-chat-completions'] } },
  },
};
/** An ordinary provider and the colony pool offering the same model. */
function sharedPeer(order: string[]): PeerInfo {
  return {
    ...peer,
    providers: order,
    providerServiceApiProtocols: Object.fromEntries(order.map((provider) => [provider, { services: { qwen: ['openai-chat-completions'] } }])),
  };
}
const SELLER = `0x${'a'.repeat(40)}`;

function chatRequest(requestId: string, stream = false, model = 'qwen'): SerializedHttpRequest {
  return {
    requestId,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: enc({ model, stream, messages: [{ role: 'user', content: PROMPT }] }),
  };
}

/** A stand-in for the payment negotiator that records what the handler tells its payment manager. */
function recordingNegotiator(bpm: Record<string, unknown> = {}, negotiator: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const recorder = (target: Record<string, unknown> = {}) => new Proxy(target, {
    get: (object, prop) => {
      if (prop in object) return object[prop as string];
      if (prop === 'then') return undefined;
      return (...args: unknown[]) => { calls.push({ method: String(prop), args }); return undefined; };
    },
  });
  return { negotiator: recorder({ ...negotiator, bpm: recorder(bpm) }), calls };
}

/** What a first request to a worker sends ahead of itself: the assignment, then the buyer's challenge. */
const ASSIGN_AND_CHALLENGE = [WORKER_ASSIGN_PATH, WORKER_ASSIGN_PATH];
/** The test's sealed Spark: the machine every honest test worker proves it is. */
const spark = createTestSealedSpark();
/** The buyer's own reference of it, and the test CA its chip is certified by. */
const trust = { sealedSparks: [spark.reference], tpmRootCertificate: spark.rootPem };

/** How a test worker, or the pool relaying for it, falls short of a proof. */
type Fault = 'no-claim' | 'self-report' | 'other-machine' | 'other-key' | 'replayed' | 'unlisted-program' | 'not-relayed';

/** The pool's answer to a buyer's challenge for the worker holding `key`, short of a proof by `fault`. */
function proofAnswer(challenge: Record<string, string>, key: Uint8Array, fault?: Fault): unknown {
  if (fault === 'other-key') return spark.prove(challenge);
  if (fault === 'replayed') {
    // Recorded from an earlier challenge of the same machine.
    const earlier = beginWorkerProof(spark.claim, { worker: `0x${'11'.repeat(20)}`, key: Buffer.from(key).toString('hex'), pool: SELLER, expires: 0, certificate: '0x' }, trust);
    return spark.prove(earlier.challenge, { serviceKey: key });
  }
  const files = fault === 'unlisted-program' ? [...TEST_PLATFORM_FILES, { path: '/usr/bin/example-spy', executed: true }] : undefined;
  return spark.prove(challenge, { serviceKey: key, ...(files ? { files } : {}) });
}

/** A Mac worker's proof: its app's report, and Apple's attestation from the pool operator's MDM. */
const appleCa = createTestAppleCa();
function macEvidence(mac: { wallet: Wallet | ReturnType<typeof Wallet.createRandom>; key: { publicKey: Uint8Array }; attestationKey: { hex: string; privateKey: KeyObject } }, nonce: string, only?: 'self-report' | 'apple'): unknown {
  const subject = { worker: mac.wallet.address, key: workerKeyHex(mac.key.publicKey), attestationKey: mac.attestationKey.hex };
  const udid = '00000000-0000-1000-8000-0123456789AB';
  const statement = {
    v: 1 as const, teamId: 'H3M5BXXQR2', signingId: 'com.antseed.colony', cdhash: 'ab'.repeat(20), sip: true, hardenedRuntime: true,
    debuggerDenied: true, keyAppBound: true, os: 'macOS 26.2', serial: 'C02TEST0MD6T', udid, issued: Math.floor(Date.now() / 1000), nonce,
  };
  const signature = sign('sha256', Buffer.from(workerAttestationMessage(subject.worker, subject.key, statement)), { key: mac.attestationKey.privateKey, dsaEncoding: 'der' });
  const challenge = deviceAttestationChallenge(subject, udid);
  return {
    ...(only === 'apple' ? {} : { attestation: { ...statement, signature: signature.toString('base64') } }),
    ...(only === 'self-report' ? {} : { device: { challenge, chain: appleCa.issue({ serialNumber: 'C02TEST0MD6T', udid, nonce: deviceAttestationNonce(subject, challenge) }) } }),
  };
}

const macAttestationKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, hex: `04${Buffer.from(x!, 'base64url').toString('hex')}${Buffer.from(y!, 'base64url').toString('hex')}` };
};

/** How a sealed machine's usage receipt is short of one the buyer pays on. */
type ReceiptFault = 'missing' | 'other-signer' | 'other-request' | 'other-channel' | 'other-counts' | 'other-answer';

/** A pool with workers that really decrypt and encrypt, behind a fake mux. */
function fakePool(opts: { payments?: boolean; bpm?: Record<string, unknown>; negotiator?: Record<string, unknown>; failSigning?: boolean; now?: () => number; workers?: number; recipients?: number; certSeller?: string; unavailableOnce?: boolean; alwaysUnavailable?: boolean; tamper?: 'ciphertext' | 'usage' | 'cache' | 'seller-cost'; usage?: Record<string, unknown>; fault?: Fault | Array<Fault | undefined>; untrusting?: boolean; receipt?: ReceiptFault; mac?: boolean | 'self-report' | 'apple'; streamTamper?: 'no-end' | 'usage' | 'cache' | 'seller-cost' | 'not-sse' | 'padding' | 'start-body'; answerStatus?: number; relabelStatus?: number; certClock?: () => number; maxStreamBufferBytes?: number; failover?: boolean; forgeAnswer?: boolean; noHook?: boolean; assignFails?: boolean; noUsage?: boolean; reassignOnce?: boolean; reassign?: boolean; paymentRequiredOnce?: boolean; sellerRefusal?: { status: number; headers: Record<string, string>; body: string }; onPayment?: () => void; onAssign?: () => void; policy?: (workers: string[]) => { allowedWorkers?: string[] } } = {}) {
  const workers = Array.from({ length: opts.workers ?? 1 }, () => ({ wallet: Wallet.createRandom(), key: generateWorkerEncryptionKey(), attestationKey: macAttestationKey() }));
  let next = 0;
  let unavailable = opts.unavailableOnce === true;
  let reassign = opts.reassignOnce === true;
  let paymentRequired = opts.paymentRequiredOnce === true;
  const handedBack: string[][] = [];
  /** The recipients of every sealed request the pool received, whatever it answered. */
  const sealedFor: string[][] = [];
  const wire: SerializedHttpRequest[] = [];
  const assigned: string[] = [];
  /** Workers the buyer challenged. */
  const challenged: string[] = [];
  const faultOf = (index: number): Fault | undefined => (Array.isArray(opts.fault) ? opts.fault[index] : opts.fault);
  const encryptedFor: string[][] = [];
  const openedModels: string[] = [];
  const respond = (onResponse: OnResponse, requestId: string, statusCode: number, body: unknown) =>
    onResponse({ requestId, statusCode, headers: { 'content-type': 'application/json' }, body: enc(body) }, { streamingStart: false });

  const proxyMux = {
    sendProxyRequest: vi.fn((req: SerializedHttpRequest, onResponse: OnResponse, onChunk: OnChunk) => {
      wire.push(req);
      if (req.path === WORKER_ASSIGN_PATH) {
        const { prove } = JSON.parse(dec(req.body)) as { prove?: { worker: string; challenge: Record<string, string> } };
        if (prove) {
          challenged.push(prove.worker);
          const index = workers.findIndex((w) => w.wallet.address === prove.worker);
          if (faultOf(index) === 'not-relayed') respond(onResponse, req.requestId, 503, { error: { message: 'gone' } });
          else if (opts.mac) respond(onResponse, req.requestId, 200, { evidence: macEvidence(workers[index]!, prove.challenge['nonce']!, typeof opts.mac === 'string' ? opts.mac : undefined) });
          else respond(onResponse, req.requestId, 200, { evidence: proofAnswer(prove.challenge, workers[index]!.key.publicKey, faultOf(index)) });
          return;
        }
        opts.onAssign?.();
        if (opts.assignFails) {
          respond(onResponse, req.requestId, 503, { error: { message: 'No worker is available for qwen' } });
          return;
        }
        const wanted = (JSON.parse(dec(req.body)) as { recipients?: number }).recipients ?? 1;
        const start = next++;
        const chosen = Array.from({ length: Math.min(wanted, workers.length) }, (_, i) => (start + i) % workers.length);
        assigned.push(workers[chosen[0]!]!.wallet.address);
        respond(onResponse, req.requestId, 200, {
          workers: chosen.map((index) => {
            const worker = workers[index]!;
            const key = workerKeyHex(worker.key.publicKey);
            const expires = (opts.certClock?.() ?? Math.floor(Date.now() / 1000)) + 3600;
            const pool = opts.certSeller ?? SELLER;
            const fault = faultOf(index);
            const proof = fault === 'no-claim' ? undefined
              : fault === 'self-report' ? { type: 'mac-self-report', identity: { sip: 'true', hardenedRuntime: 'true' } }
                : fault === 'other-machine' ? createTestSealedSpark().claim : spark.claim;
            const attestationKey = opts.mac ? worker.attestationKey.hex : undefined;
            return {
              worker: worker.wallet.address, key, expires, pool,
              certificate: worker.wallet.signMessageSync(workerKeyCertificateMessage(pool, key, expires, attestationKey)),
              ...(attestationKey ? { attestationKey, proof: { type: 'apple-mda', identity: { attestationKey } } } : proof ? { proof } : {}),
            };
          }),
        });
        return;
      }
      const envelope = JSON.parse(dec(req.body)).antseed_e2e as { recipients: Array<{ worker: string }> } | undefined;
      // An ordinary provider's plaintext answer.
      if (!envelope) {
        respond(onResponse, req.requestId, 200, { choices: [{ message: { content: 'plain answer' } }] });
        return;
      }
      sealedFor.push(envelope.recipients.map((r) => r.worker));
      if (opts.sellerRefusal) {
        // The seller's mux refuses the upload itself, in plain text, before any worker sees it.
        const { status, headers, body } = opts.sellerRefusal;
        onResponse({ requestId: req.requestId, statusCode: status, headers, body: new TextEncoder().encode(body) }, { streamingStart: false });
        return;
      }
      if (paymentRequired) {
        // The seller wants payment before it forwards the request to any worker.
        paymentRequired = false;
        respond(onResponse, req.requestId, 402, { error: 'payment_required' });
        return;
      }
      if (reassign) {
        // Handed back unsent: its worker is busy and another is free.
        reassign = false;
        handedBack.push(envelope.recipients.map((r) => r.worker));
        respond(onResponse, req.requestId, 421, { error: { code: 'worker_reassign', message: 'busy' } });
        return;
      }
      if (unavailable || opts.alwaysUnavailable) {
        unavailable = false;
        respond(onResponse, req.requestId, 421, { error: { code: 'worker_unavailable', message: 'gone' } });
        return;
      }
      const recipients = envelope.recipients.map((r) => r.worker);
      encryptedFor.push(recipients);
      // The pool fails over from the first recipient to the next one without the buyer.
      const answering = (opts.failover || opts.forgeAnswer) && recipients.length > 1 ? recipients[1]! : recipients[0]!;
      const worker = workers.find((w) => w.wallet.address === answering)!;
      const opened = openRequest(req.body, worker.wallet.address, worker.key);
      expect(dec(opened.body)).toContain(PROMPT);
      // The name a worker looks its service up by (openRequest already checked the inner one matches it).
      openedModels.push(opened.model);
      const inner = JSON.parse(dec(opened.body)) as { stream?: boolean };
      if (!opts.mac && opts.receipt !== 'missing') {
        // What the sealed machine knows of the request, and signs its answer's usage for.
        const sent = JSON.parse(dec(req.body)).antseed_e2e as { ct: string; channel?: string };
        const signed = { channel: sent.channel ?? `0x${'00'.repeat(32)}`, request: requestDigest(Buffer.from(sent.ct, 'base64')) };
        opened.sealer.signUsageWith(
          opts.receipt === 'other-signer' ? macAttestationKey().privateKey : spark.signingPrivateKey,
          {
            channel: opts.receipt === 'other-channel' ? `0x${'ee'.repeat(32)}` : signed.channel,
            request: opts.receipt === 'other-request' ? requestDigest(enc('another request')) : signed.request,
          },
        );
      }
      /** A genuine receipt changed on the way. */
      const rewrite = (bytes: Uint8Array): Uint8Array => {
        if (opts.receipt !== 'other-counts' && opts.receipt !== 'other-answer') return bytes;
        const text = dec(bytes);
        if (opts.receipt === 'other-counts') return new TextEncoder().encode(text.replace(/("antseed_usage_receipt":\{"v":1,"inputTokens":)\d+/, '$11'));
        // The receipt of an earlier answer to the same request, moved onto this one.
        const earlier = openRequest(req.body, worker.wallet.address, worker.key).sealer;
        const sent = JSON.parse(dec(req.body)).antseed_e2e as { ct: string; channel: string };
        earlier.signUsageWith(spark.signingPrivateKey, { channel: sent.channel, request: requestDigest(Buffer.from(sent.ct, 'base64')) });
        const moved = JSON.parse(dec(earlier.sealBody(enc({ usage }), 200))).antseed_usage_receipt as unknown;
        return enc({ ...JSON.parse(text) as object, antseed_usage_receipt: moved });
      };
      const usage = opts.usage ?? { prompt_tokens: 10, completion_tokens: 5 };
      if (inner.stream) {
        const contentType = opts.streamTamper === 'not-sse' ? 'application/json' : 'text/event-stream';
        // A start-frame body is outside the worker's sealed chunks: the pool's own bytes.
        const startBody = opts.streamTamper === 'start-body' ? enc('data: {"choices":[{"delta":{"content":"pool says hi"}}]}\n\n') : new Uint8Array();
        onResponse({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': contentType, [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' }, body: startBody }, { streamingStart: true });
        const upstream = `data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`;
        const parts = [opened.sealer.pushStream(enc(upstream).subarray(0, 0), 200), opened.sealer.pushStream(new TextEncoder().encode(upstream), 200)];
        // The pool bills more than the worker's sealed usage in a clear line of its own.
        if (opts.streamTamper === 'usage') parts.push(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [], usage: { ...usage, completion_tokens: 50 } })}\n\n`));
        // The pool bills part of the input as cache hits the worker never reported.
        if (opts.streamTamper === 'cache') parts.push(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [], usage: { ...usage, prompt_cache_hit_tokens: 8 } })}\n\n`));
        // The seller adds its cost estimate to the clear usage, as it does for every token-priced answer.
        if (opts.streamTamper === 'seller-cost') parts.push(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [], usage: { ...usage, estimated_cost: 0.000123 } })}\n\n`));
        // Events the opener ignores: wire bytes without any plaintext.
        if (opts.streamTamper === 'padding') parts.push(new TextEncoder().encode(`data: ${JSON.stringify({ pad: 'x'.repeat(200) })}\n\n`.repeat(50)));
        if (opts.streamTamper !== 'no-end') parts.push(opened.sealer.finishStream(200));
        const sealed = opts.receipt === 'other-counts' ? Buffer.from(rewrite(Buffer.concat(parts))) : Buffer.concat(parts);
        void onChunk({ requestId: req.requestId, data: sealed.subarray(0, 40), done: false });
        void onChunk({ requestId: req.requestId, data: sealed.subarray(40), done: false });
        void onChunk({ requestId: req.requestId, data: new Uint8Array(), done: true });
        return;
      }
      const status = opts.answerStatus ?? 200;
      let sealed = opened.sealer.sealBody(enc(status < 400 ? { choices: [{ message: { content: ANSWER } }], ...(opts.noUsage ? {} : { usage }) } : { error: { message: ANSWER, type: 'invalid_request_error' } }), status);
      if (opts.forgeAnswer) {
        // The second recipient answers but claims to be the first, to be paid in its place.
        const envelope = JSON.parse(dec(sealed)) as { antseed_e2e: { worker: string } };
        envelope.antseed_e2e.worker = recipients[0]!;
        sealed = enc(envelope);
      }
      if (opts.tamper) {
        const envelope = JSON.parse(dec(sealed)) as { antseed_e2e: { ct: string }; usage: { completion_tokens: number; estimated_cost?: number; prompt_cache_hit_tokens?: number } };
        if (opts.tamper === 'seller-cost') {
          envelope.usage.estimated_cost = 0.000123; // the seller's own cost estimate, beside the worker's token counts
        } else if (opts.tamper === 'cache') {
          envelope.usage.prompt_cache_hit_tokens = 8; // the pool bills cache hits the worker never reported
        } else if (opts.tamper === 'ciphertext') {
          const ct = Buffer.from(envelope.antseed_e2e.ct, 'base64');
          ct[0] ^= 1;
          envelope.antseed_e2e.ct = ct.toString('base64');
        } else {
          envelope.usage.completion_tokens *= 10; // the pool bills for more than the worker produced
        }
        sealed = enc(envelope);
      }
      sealed = rewrite(sealed);
      // The pool may relabel the worker's status: the sealed answer binds the one the worker sent.
      onResponse({ requestId: req.requestId, statusCode: opts.relabelStatus ?? status, headers: { 'content-type': 'application/json' }, body: sealed }, { streamingStart: false });
    }),
    cancelProxyRequest: vi.fn(),
    activeRequestCount: () => 0,
  };
  const buyer = Wallet.createRandom();
  const payments = opts.payments || opts.bpm || opts.paymentRequiredOnce
    ? recordingNegotiator(opts.bpm, { ...opts.negotiator, ...(opts.paymentRequiredOnce ? { handle402: async () => { opts.onPayment?.(); return { action: 'retry' }; } } : {}) })
    : null;
  const handler = new BuyerRequestHandler(opts.maxStreamBufferBytes ? { maxStreamBufferBytes: opts.maxStreamBufferBytes } : {}, {
    localPeerId: buyer.address.slice(2).toLowerCase() as PeerInfo['peerId'],
    negotiator: (payments?.negotiator ?? null) as any,
    verificationStorage: null,
    verificationSampler: null,
    getConnection: vi.fn(async () => ({ state: ConnectionState.Open }) as any),
    getMux: vi.fn(() => proxyMux as any),
    getVerificationMux: vi.fn(() => ({} as any)),
    registerPaymentMux: vi.fn(),
    workerE2E: opts.noHook ? undefined : new NodeWorkerE2EClient(opts.failSigning ? { address: buyer.address, signMessage: async () => { throw new Error('signer locked'); } } as never : buyer, {
      ...(opts.recipients ? { recipients: opts.recipients } : {}),
      ...(opts.untrusting ? {} : { ...trust, deviceAttestationRoots: [appleCa.rootPem] }),
      ...(opts.now ? { now: opts.now } : {}),
      // The buyer opted into reassignment of a request the pool hands back busy.
      ...(opts.reassign ? { reassign: true } : {}),
      ...opts.policy?.(workers.map((w) => w.wallet.address)),
    }),
  });
  const deliveries = () => (payments?.calls ?? [])
    .filter((call) => call.method === 'recordWorkerAttribution' || call.method === 'recordWorkerDelivery')
    .map((call) => call.method === 'recordWorkerAttribution' ? 'assigned' : call.args[2] === null ? 'failed' : call.args[2]);
  return { handler, proxyMux, wire, assigned, challenged, workers, deliveries, encryptedFor, sealedFor, handedBack, openedModels, calls: payments?.calls ?? [] };
}

describe('buyer requests to colony pools', () => {
  it('encrypts to an assigned worker, keeps the assignment, and returns the decrypted answer', async () => {
    const pool = fakePool();
    const first = await pool.handler.sendRequest(peer, chatRequest('r1'));
    const second = await pool.handler.sendRequest(peer, chatRequest('r2'));

    expect(JSON.parse(dec(first.body)).choices[0].message.content).toBe(ANSWER);
    expect(JSON.parse(dec(second.body)).choices[0].message.content).toBe(ANSWER);
    expect(pool.assigned).toHaveLength(1);
    const sent = pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH);
    expect(sent).toHaveLength(2);
    for (const req of sent) {
      expect(dec(req.body)).not.toContain(PROMPT);
      expect(JSON.parse(dec(req.body)).antseed_e2e.recipients.map((r: { worker: string }) => r.worker)).toEqual([pool.workers[0]!.wallet.address]);
      expect(JSON.parse(dec(req.body)).model).toBe('qwen');
    }
  });

  it('asks the pool again every two minutes, so a worker that joined later gets work', async () => {
    let clock = Math.floor(Date.now() / 1000);
    const pool = fakePool({ workers: 2, now: () => clock });
    for (let i = 0; i < 5; i++) await pool.handler.sendRequest(peer, chatRequest(`s${i}`));
    clock += ASSIGNMENT_REFRESH_S - 1;
    await pool.handler.sendRequest(peer, chatRequest('s5'));
    expect(pool.assigned).toEqual([pool.workers[0]!.wallet.address]);
    clock += 1;
    await Promise.all([pool.handler.sendRequest(peer, chatRequest('s6')), pool.handler.sendRequest(peer, chatRequest('s7'))]);
    // One call for both: the assign route is rate limited.
    expect(pool.assigned).toEqual(pool.workers.map((w) => w.wallet.address));
    // Each still encrypted for one worker, and the two go to different ones.
    const [a, b] = pool.encryptedFor.slice(-2);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a).not.toEqual(b);
  });

  it('keeps a usable assignment when a refresh is refused, or names workers its channel cannot credit', async () => {
    let clock = Math.floor(Date.now() / 1000);
    const opts = { workers: 2, now: () => clock, assignFails: false };
    const pool = fakePool(opts);
    const firstWorker = pool.workers[0]!.wallet.address;
    await pool.handler.sendRequest(peer, chatRequest('k1'));
    opts.assignFails = true;
    clock += ASSIGNMENT_REFRESH_S;
    expect((await pool.handler.sendRequest(peer, chatRequest('k2'))).statusCode).toBe(200);
    // Served by the workers it already held.
    expect(pool.encryptedFor.at(-1)).toHaveLength(1);
    expect(pool.workers.map((w) => w.wallet.address)).toContain(pool.encryptedFor.at(-1)![0]);
    expect(pool.assigned).toEqual([firstWorker]);
    // Not asked again at once.
    const calls = pool.wire.filter((req) => req.path === WORKER_ASSIGN_PATH).length;
    await pool.handler.sendRequest(peer, chatRequest('k3'));
    expect(pool.wire.filter((req) => req.path === WORKER_ASSIGN_PATH)).toHaveLength(calls);

    const channel = `0x${'ab'.repeat(32)}`;
    const full = fakePool({
      workers: 2, now: () => clock,
      bpm: { getActiveSession: () => ({ sessionId: channel }), creditableWorkers: (_seller: string, assigned: string[]) => assigned.filter((w) => w === full.workers[0]!.wallet.address) },
    });
    await full.handler.sendRequest(peer, chatRequest('f1'));
    clock += ASSIGNMENT_REFRESH_S;
    expect((await full.handler.sendRequest(peer, chatRequest('f2'))).statusCode).toBe(200);
    expect(full.encryptedFor).toEqual([[full.workers[0]!.wallet.address], [full.workers[0]!.wallet.address]]);
  });

  it('rechecks an assignment against the clock once the pool answers, never sealing to one that expired meanwhile', async () => {
    const start = Math.floor(Date.now() / 1000);
    let clock = start;
    // The fake pool certifies keys for an hour; buyers stop using one 5 minutes before it expires.
    const pastUsable = start + 3600 - WORKER_CERTIFICATE_USABILITY_MARGIN_S + 1;
    // Certificates are issued at `start`, the time `pastUsable` is counted from, not the wall clock.
    const late = fakePool({ now: () => clock, certClock: () => start, onAssign: () => { clock = pastUsable; } });
    await expect(late.handler.sendRequest(peer, chatRequest('e1'))).rejects.toThrow(/no longer usable/);
    expect(late.encryptedFor).toHaveLength(0);

    // A usable cached assignment whose refresh fails after it expired: the cached one is not used either.
    clock = start;
    const opts = { now: () => clock, certClock: () => start, assignFails: false, onAssign: () => {} };
    const cached = fakePool(opts);
    expect((await cached.handler.sendRequest(peer, chatRequest('e2'))).statusCode).toBe(200);
    clock = start + ASSIGNMENT_REFRESH_S;
    opts.assignFails = true;
    opts.onAssign = () => { clock = pastUsable; };
    await expect(cached.handler.sendRequest(peer, chatRequest('e3'))).rejects.toThrow();
    expect(cached.encryptedFor).toHaveLength(1);
  });

  it('reassigns after worker_unavailable within a budget, so a busy pool cannot use up the assign rate limit', async () => {
    let clock = Math.floor(Date.now() / 1000);
    const pool = fakePool({ workers: 2, now: () => clock, alwaysUnavailable: true });
    for (let i = 0; i < 40; i++) expect((await pool.handler.sendRequest(peer, chatRequest(`b${i}`))).statusCode).toBe(421);
    expect(pool.assigned).toHaveLength(10);
    clock += 60;
    await pool.handler.sendRequest(peer, chatRequest('later'));
    expect(pool.assigned).toHaveLength(11);
  });

  it('carries the latest payment, encrypts only for the workers the channel can credit, and records them as it chooses', async () => {
    const channel = `0x${'ab'.repeat(32)}`;
    const latest = { channelId: channel, cumulativeAmount: '9000', metadata: '0x00', signature: `0x${'11'.repeat(65)}` };
    let creditable: (assigned: string[]) => string[] = (assigned) => assigned;
    const pool = fakePool({
      workers: 3, recipients: 3,
      bpm: { getActiveSession: () => ({ sessionId: channel }), latestSpendingAuth: () => latest, creditableWorkers: (_seller: string, assigned: string[]) => creditable(assigned) },
    });
    const third = pool.workers[2]!.wallet.address;
    creditable = (assigned) => assigned.filter((w) => w === third);
    expect((await pool.handler.sendRequest(peer, chatRequest('c1'))).statusCode).toBe(200);
    expect(pool.encryptedFor).toEqual([[third]]);
    expect(pool.calls.find((call) => call.method === 'recordWorkerAttribution')?.args.slice(1, 3)).toEqual(['c1', [third]]);
    const sent = pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH);
    expect(JSON.parse(dec(sent[0]!.body)).antseed_e2e.pay).toEqual({ cumulativeAmount: '9000', metadata: '0x00', signature: latest.signature });
    // None of the assigned workers can be credited: refused before anything is sent, and assigned afresh next time.
    creditable = () => [];
    const requestsSent = () => pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH).length;
    const before = requestsSent();
    const assignments = pool.assigned.length;
    await expect(pool.handler.sendRequest(peer, chatRequest('c2'))).rejects.toThrow(/already credits the most workers/);
    expect(requestsSent()).toBe(before);
    creditable = (assigned) => assigned;
    await pool.handler.sendRequest(peer, chatRequest('c3'));
    expect(pool.assigned.length).toBe(assignments + 1);
  });

  it('meters a request retried after its channel filled its worker slots at the provider it was routed to', async () => {
    const first = `0x${'ab'.repeat(32)}`;
    const second = `0x${'cd'.repeat(32)}`;
    const POOL_PRICE = { inputUsdPerMillion: 2, outputUsdPerMillion: 8 };
    // Listed after the pool: a session pricing map keyed by service alone would hold this rate for qwen.
    const OTHER_PRICE = { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 };
    const shared: PeerInfo = {
      ...sharedPeer(['colony-pool', 'openai']),
      providerPricing: {
        'colony-pool': { defaults: POOL_PRICE, services: { qwen: POOL_PRICE } },
        openai: { defaults: OTHER_PRICE, services: { qwen: OTHER_PRICE } },
      },
    };
    let channel = first;
    let slotsFull = true;
    const billing = new Map<string, { context: Record<string, unknown>; tokenPricing?: unknown }>();
    const metered: unknown[] = [];
    const closed: unknown[] = [];
    const pool = fakePool({
      bpm: {
        getActiveSession: () => ({ sessionId: channel }),
        latestSpendingAuth: () => null,
        creditableWorkers: (_seller: string, assigned: string[]) => (slotsFull ? [] : assigned),
        workerSlotsFull: () => slotsFull,
        trackRequestBilling: (requestId: string, entry: { context: Record<string, unknown> }) => billing.set(requestId, entry),
        // What NeedAuth validation prices the request's charge by.
        getRequestBilling: (requestId: string) => billing.get(requestId),
      },
      negotiator: {
        trackRequestBillingContext: (request: SerializedHttpRequest, service: string, route: { provider: string; tokenPricing?: unknown }) => {
          billing.set(request.requestId, { context: { sellerPeerId: shared.peerId, provider: route.provider, service }, tokenPricing: route.tokenPricing });
        },
        // Like the payment manager retiring the session: every request billing entry of the seller goes.
        requestChannelClose: async (_peer: string, _conn: unknown, options: { channelId: string }) => {
          closed.push(options.channelId);
          billing.clear();
          channel = second;
          slotsFull = false;
          return { status: 'closed', channelId: options.channelId };
        },
        estimateCostFromResponse: (_peer: unknown, _response: unknown, _service: unknown, requestId: string) => {
          metered.push(billing.get(requestId)?.tokenPricing);
        },
      },
    });
    const request = chatRequest('rollover-1');
    const response = await pool.handler.sendRequest(shared, { ...request, headers: { ...request.headers, 'x-antseed-provider': 'colony-pool' } });

    expect(JSON.parse(dec(response.body)).choices[0].message.content).toBe(ANSWER);
    expect(closed).toEqual([first]);
    expect(JSON.parse(dec(pool.wire.at(-1)!.body)).antseed_e2e.channel).toBe(second);
    expect(metered).toEqual([POOL_PRICE]);
    expect(billing.get('rollover-1')?.tokenPricing).toEqual(POOL_PRICE);
    expect(billing.get('rollover-1')?.context).toMatchObject({ provider: 'colony-pool', service: 'qwen' });
  });

  it('keeps a channel full of workers open for a request that may not open a reserve', async () => {
    const closed: unknown[] = [];
    const pool = fakePool({
      bpm: { getActiveSession: () => ({ sessionId: `0x${'ab'.repeat(32)}` }), latestSpendingAuth: () => null, creditableWorkers: () => [], workerSlotsFull: () => true },
      negotiator: { requestChannelClose: async (_peer: string, _conn: unknown, options: unknown) => { closed.push(options); return { status: 'closed' }; } },
    });
    await expect(pool.handler.sendRequest(peer, chatRequest('kept-1'), undefined, { noNewReserve: true }))
      .rejects.toMatchObject({ code: 'buyer-session-state', attribution: 'buyer' });
    expect(closed).toEqual([]);
    expect(pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH)).toHaveLength(0);
  });

  it('binds a request for a service the pool prices at zero to the zero channel, with no payment, beside a paid channel', async () => {
    const channel = `0x${'ab'.repeat(32)}`;
    const latest = { channelId: channel, cumulativeAmount: '9000', metadata: '0x00', signature: `0x${'11'.repeat(65)}` };
    const FREE = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const freePeer: PeerInfo = { ...peer, providerPricing: { 'colony-pool': { defaults: FREE, services: { qwen: FREE } } } };
    const pool = fakePool({
      workers: 2, recipients: 2,
      // Every worker is creditable on the paid channel: a free request must not depend on it either way.
      bpm: { getActiveSession: () => ({ sessionId: channel }), latestSpendingAuth: () => latest, creditableWorkers: () => [] },
    });
    const response = await pool.handler.sendRequest(freePeer, chatRequest('free-1'));
    expect(JSON.parse(dec(response.body)).choices[0].message.content).toBe(ANSWER);
    const sent = pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH);
    const envelope = JSON.parse(dec(sent[0]!.body)).antseed_e2e;
    expect(envelope.channel).toBe(`0x${'00'.repeat(32)}`);
    expect(envelope.pay).toBeUndefined();
    // Still signed by the buyer, which is what a worker admits a free request on.
    expect(openRequest(sent[0]!.body, pool.encryptedFor[0]![0]!, pool.workers.find((w) => w.wallet.address === pool.encryptedFor[0]![0])!.key).buyer).not.toBeNull();
    // Encrypted for the workers assigned, not only those the paid channel could credit.
    expect(pool.encryptedFor[0]).toHaveLength(2);
  });

  it('releases the workers it chose when sealing then fails, so they hold no attribution slot', async () => {
    const channel = `0x${'ab'.repeat(32)}`;
    const pool = fakePool({ failSigning: true, bpm: { getActiveSession: () => ({ sessionId: channel }), creditableWorkers: (_seller: string, assigned: string[]) => assigned } });
    await expect(pool.handler.sendRequest(peer, chatRequest('f1'))).rejects.toThrow(/signer locked/);
    const recorded = pool.calls.filter((call) => call.method === 'recordWorkerAttribution' || call.method === 'recordWorkerDelivery').map((call) => [call.method, call.args[0], call.args[1]]);
    expect(recorded).toEqual([['recordWorkerAttribution', peer.peerId, 'f1'], ['recordWorkerDelivery', peer.peerId, 'f1']]);
    expect(pool.calls.find((call) => call.method === 'recordWorkerDelivery')!.args[2]).toBeNull();
    expect(pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH)).toHaveLength(0);
  });

  it('decrypts a streamed answer for the client', async () => {
    const pool = fakePool();
    const chunks: string[] = [];
    const response = await pool.handler.sendRequest(peer, chatRequest('s1', true), {
      onResponseChunk: (chunk) => { chunks.push(dec(chunk.data)); },
    });
    expect(chunks.join('')).toContain(ANSWER);
    expect(chunks.join('')).not.toContain('antseed_e2e');
    expect(dec(response.body)).toContain('[DONE]');
    // Its end comes with the last chunk, once the worker's end marker verified.
    expect(chunks.at(-1)).toContain('[DONE]');
    expect(chunks.slice(0, -1).join('')).not.toContain('[DONE]');
  });

  it('with several recipients, takes other workers once when the pool says the assigned ones are unavailable', async () => {
    const pool = fakePool({ workers: 2, recipients: 2, unavailableOnce: true });
    const response = await pool.handler.sendRequest(peer, chatRequest('u1'));
    expect(response.statusCode).toBe(200);
    expect(pool.assigned).toHaveLength(2);
  });

  it('with one recipient (the default), never sends a request another worker could read', async () => {
    const pool = fakePool({ workers: 2, unavailableOnce: true });
    const response = await pool.handler.sendRequest(peer, chatRequest('u2'));
    expect(response.statusCode).toBe(421);
    expect(pool.assigned).toHaveLength(1);
  });

  it('holds several assigned workers and encrypts each request for one of them, in turn', async () => {
    const pool = fakePool({ workers: 3 });
    for (let i = 0; i < 3; i++) await pool.handler.sendRequest(peer, chatRequest(`r${i}`));
    // One assign call for all three, and each request readable by one worker only.
    expect(pool.assigned).toHaveLength(1);
    expect(pool.encryptedFor).toEqual(pool.workers.map((w) => [w.wallet.address]));
    // The pool is not told it may hand a request back: only its word would say no worker read it.
    const sealedWire = pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH);
    expect(sealedWire.some((req) => 'x-antseed-colony-reassign' in req.headers)).toBe(false);
    expect(JSON.parse(dec(pool.wire[0]!.body))).toMatchObject({ recipients: 3 });
    const optedIn = fakePool({ workers: 3, reassign: true });
    await optedIn.handler.sendRequest(peer, chatRequest('r-opt'));
    expect(optedIn.wire.find((req) => req.path !== WORKER_ASSIGN_PATH)!.headers['x-antseed-colony-reassign']).toBe('1');
  });

  it('keeps a request the pool hands back busy with its worker, unless the buyer opted into reassignment', async () => {
    // The pool's reassignment answer is untrusted: the same prompt is never encrypted for a second worker.
    const kept = fakePool({ workers: 2, reassignOnce: true });
    const busy = await kept.handler.sendRequest(peer, chatRequest('h0'));
    expect(busy.statusCode).toBe(421);
    expect(kept.handedBack).toHaveLength(1);
    expect(kept.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH)).toHaveLength(1);
    expect(kept.encryptedFor).toHaveLength(0);
  });

  it('encrypts a request the pool hands back busy for another held worker when the buyer opted in, without asking the pool again', async () => {
    const pool = fakePool({ workers: 2, reassignOnce: true, reassign: true });
    const response = await pool.handler.sendRequest(peer, chatRequest('h1'));
    expect(response.statusCode).toBe(200);
    expect(pool.handedBack).toHaveLength(1);
    expect(pool.handedBack[0]).toHaveLength(1);
    // Sent again, for the other worker only.
    expect(pool.encryptedFor).toHaveLength(1);
    expect(pool.encryptedFor[0]).toHaveLength(1);
    expect(pool.encryptedFor[0]).not.toEqual(pool.handedBack[0]);
    expect(pool.assigned).toHaveLength(1);
  });

  it('sends a handed-back request to its own worker again when the channel can credit no other, and the pool waits for it', async () => {
    const channel = `0x${'ab'.repeat(32)}`;
    let credited = '';
    // Every attribution slot is taken: only the worker the channel already credits can still be paid.
    const pool = fakePool({
      workers: 3, reassignOnce: true, reassign: true,
      bpm: { getActiveSession: () => ({ sessionId: channel }), creditableWorkers: (_seller: string, assigned: string[]) => assigned.filter((w) => w === credited) },
    });
    credited = pool.workers[0]!.wallet.address;
    const response = await pool.handler.sendRequest(peer, chatRequest('hb1'));
    expect(response.statusCode).toBe(200);
    expect(pool.handedBack).toEqual([[credited]]);
    expect(pool.encryptedFor).toEqual([[credited]]);
    // The retry no longer lets the pool hand it back: it waits for that worker's slot.
    const sent = pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH);
    expect(sent.map((req) => req.headers[WORKER_REASSIGN_HEADER])).toEqual(['1', undefined]);
    expect(pool.assigned).toHaveLength(1);
  });

  it('retries a request after paying for it encrypted for the same worker, never rotating it to another', async () => {
    const pool = fakePool({ workers: 2, paymentRequiredOnce: true });
    const response = await pool.handler.sendRequest(peer, chatRequest('p1'));
    expect(response.statusCode).toBe(200);
    const first = pool.workers[0]!.wallet.address;
    // Only the seller's word says no worker read the first attempt: the retry is readable by the same one.
    expect(pool.sealedFor).toEqual([[first], [first]]);
    // The next request still rotates to the other held worker.
    await pool.handler.sendRequest(peer, chatRequest('p2'));
    expect(pool.sealedFor.at(-1)).toEqual([pool.workers[1]!.wallet.address]);
  });

  it('keeps a paid retry with its worker after the pool assigns others meanwhile', async () => {
    let clock = Math.floor(Date.now() / 1000);
    // The payment takes long enough for the buyer to ask the pool again, which now ranks other workers first.
    const pool = fakePool({ workers: 4, now: () => clock, paymentRequiredOnce: true, onPayment: () => { clock += ASSIGNMENT_REFRESH_S; } });
    expect((await pool.handler.sendRequest(peer, chatRequest('p3'))).statusCode).toBe(200);
    expect(pool.assigned).toHaveLength(2);
    const first = pool.workers[0]!.wallet.address;
    expect(pool.sealedFor).toEqual([[first], [first]]);
  });

  it('keeps a paid retry on the key its first attempt was encrypted to when the worker\'s wallet is reassigned under another', async () => {
    let clock = Math.floor(Date.now() / 1000);
    const sealedBodies = (pool: ReturnType<typeof fakePool>) => pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH).map((req) => req.body);
    // While the buyer pays, another Mac takes over the worker's wallet with a key of its own, and the buyer asks the pool again.
    const kept = fakePool({
      workers: 1, now: () => clock, paymentRequiredOnce: true,
      onPayment: () => { clock += ASSIGNMENT_REFRESH_S; kept.workers[0]!.key = generateWorkerEncryptionKey(); },
    });
    const original = kept.workers[0]!.key;
    // The earlier assignment is still usable: the retry goes to the original key, which the new Mac can't open.
    await expect(kept.handler.sendRequest(peer, chatRequest('p4'))).rejects.toThrow();
    expect(kept.assigned).toHaveLength(2);
    const [first, retry] = sealedBodies(kept);
    for (const body of [first!, retry!]) {
      expect(dec(openRequest(body, kept.workers[0]!.wallet.address, original).body)).toContain(PROMPT);
      expect(() => openRequest(body, kept.workers[0]!.wallet.address, kept.workers[0]!.key)).toThrow();
    }

    // The original key is no longer usable either: the retry fails closed, encrypted to nobody new.
    const refused = fakePool({
      workers: 1, now: () => clock, certClock: () => clock, paymentRequiredOnce: true,
      onPayment: () => { clock += 3_400; refused.workers[0]!.key = generateWorkerEncryptionKey(); },
    });
    await expect(refused.handler.sendRequest(peer, chatRequest('p5'))).rejects.toThrow(/no longer assigned/);
    expect(refused.assigned).toHaveLength(2);
    expect(sealedBodies(refused)).toHaveLength(1);
  });

  it('never seals to a worker certified for the pool contract a seller announced before', async () => {
    const opts: { certSeller?: string; assignFails?: boolean } = {};
    const pool = fakePool(opts);
    expect((await pool.handler.sendRequest(peer, chatRequest('pc1'))).statusCode).toBe(200);
    // Same peer, now paid through a new pool contract its workers certify their keys for.
    const contract = Wallet.createRandom().address;
    const moved: PeerInfo = { ...peer, metadata: { sellerContract: contract } as PeerInfo['metadata'] };
    opts.certSeller = contract;
    expect((await pool.handler.sendRequest(moved, chatRequest('pc2'))).statusCode).toBe(200);
    // Assigned afresh at once, though the old assignment was not due for a refresh.
    expect(pool.assigned).toHaveLength(2);
    // A refresh that fails after a move does not fall back to the old pool's workers.
    const other = Wallet.createRandom().address;
    opts.assignFails = true;
    const sent = pool.encryptedFor.length;
    await expect(pool.handler.sendRequest({ ...peer, metadata: { sellerContract: other } as PeerInfo['metadata'] }, chatRequest('pc3'))).rejects.toThrow();
    expect(pool.encryptedFor).toHaveLength(sent);
  });

  it('refuses a worker key certified for a different seller', async () => {
    const pool = fakePool({ certSeller: Wallet.createRandom().address });
    await expect(pool.handler.sendRequest(peer, chatRequest('x1'))).rejects.toThrow(/not certified for this seller/);
    expect(pool.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH)).toHaveLength(0);
  });

  // Each of these refuses before any prompt is encrypted: only challenges go to the pool.
  it.each<[string, Fault, RegExp]>([
    ['claims no proof', 'no-claim', /claims no proof/],
    ['only reports its own hardening', 'self-report', /unknown proof type/],
    ['is a machine no reference of the buyer names', 'other-machine', /not one a reference names/],
    ['proves another key than the one to encrypt to', 'other-key', /another key/],
    ['answers with evidence for an earlier challenge', 'replayed', /inside the certified TPM|another nonce/],
    ['ran a program the reference does not list', 'unlisted-program', /unexpected programs/],
    ['is never challenged because the pool does not relay it', 'not-relayed', /did not relay/],
  ])('never encrypts to a worker that %s', async (_name, fault, reason) => {
    const pool = fakePool({ fault });
    await expect(pool.handler.sendRequest(peer, chatRequest('pf1'))).rejects.toThrow(reason);
    expect(pool.wire.every((req) => req.path === WORKER_ASSIGN_PATH)).toBe(true);
    expect(pool.sealedFor).toHaveLength(0);
  });

  it.each<[string, ReceiptFault]>([
    ['carries no usage receipt', 'missing'],
    ['carries a receipt the proven machine did not sign', 'other-signer'],
    ['carries a receipt for another request', 'other-request'],
    ['carries a receipt for another channel', 'other-channel'],
    ['carries a receipt whose counts were changed', 'other-counts'],
    ['carries the receipt of another answer', 'other-answer'],
  ])('does not pay for a sealed machine\'s answer that %s', async (_name, receipt) => {
    const pool = fakePool({ receipt, payments: true });
    await expect(pool.handler.sendRequest(peer, chatRequest('rc1'))).rejects.toThrow(/failed verification/);
    expect(pool.deliveries().at(-1)).toBe('failed');
  });

  it('accepts a sealed machine\'s answer that reports no usage, under a receipt of zero counts', async () => {
    const pool = fakePool({ noUsage: true, payments: true });
    expect((await pool.handler.sendRequest(peer, chatRequest('nu1'))).statusCode).toBe(200);
    expect(pool.deliveries().at(-1)).not.toBe('failed');
  });

  it('does not pay for a streamed answer without a receipt that holds', async () => {
    for (const receipt of ['missing', 'other-counts'] as const) {
      const pool = fakePool({ receipt, payments: true });
      await expect(pool.handler.sendRequest(peer, chatRequest('rc2', true), { onResponseChunk: () => {} })).rejects.toThrow(/billed usage that differs/);
      expect(pool.deliveries().at(-1)).toBe('failed');
    }
    const honest = fakePool({ payments: true });
    expect((await honest.handler.sendRequest(peer, chatRequest('rc3', true), { onResponseChunk: () => {} })).statusCode).toBe(200);
    expect(honest.deliveries().at(-1)).not.toBe('failed');
  });

  it('caps what a sealed machine is owed at the counts its receipt signs, never a higher reading of the same usage', async () => {
    // The receipt signs 10 input tokens (8 cached). An older seller's reading of the same usage is 18:
    // the payment manager pays a charge that fits a reading it is given, so it must not be given that one.
    const subset = { input_tokens: 10, output_tokens: 5, prompt_tokens_details: { cached_tokens: 8 } };
    const signedCounts = { inputTokens: 10n, cachedInputTokens: 8n, outputTokens: 5n };
    const buffered = fakePool({ payments: true, usage: subset });
    await buffered.handler.sendRequest(peer, chatRequest('cap1'));
    expect(buffered.deliveries()).toEqual(['assigned', signedCounts]);
    const streamed = fakePool({ payments: true, usage: subset });
    await streamed.handler.sendRequest(peer, chatRequest('cap2', true), { onResponseChunk: () => {} });
    expect(streamed.deliveries()).toEqual(['assigned', signedCounts]);
  });

  it('names the TPM chips of its Spark references when it asks for workers, and asks for Macs only with none', async () => {
    const policyOf = (pool: ReturnType<typeof fakePool>) =>
      (JSON.parse(dec(pool.wire.find((req) => req.path === WORKER_ASSIGN_PATH)!.body)) as { policy?: unknown }).policy;
    const pool = fakePool();
    await pool.handler.sendRequest(peer, chatRequest('ch1'));
    // It always names the proof types it can check: a pool sends a Spark only to a buyer that names it.
    expect(policyOf(pool)).toEqual({ proofs: ['apple-mda', 'sealed-spark'], chips: spark.reference.chips });
    // Its test pool's Macs chain to no root this buyer trusts: only what it asked for is read.
    const none = fakePool({ untrusting: true, mac: true });
    await none.handler.sendRequest(peer, chatRequest('ch2')).catch(() => {});
    expect(policyOf(none)).toEqual({ proofs: ['apple-mda'] });
  });

  it('asks nothing of a pool that cannot relay a challenge, and leaves the request for another seller', async () => {
    const pool = fakePool();
    const older = { ...peer, capabilities: [WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')] };
    await expect(pool.handler.sendRequest(older, chatRequest('up1'))).rejects.toMatchObject({
      attribution: 'peer',
      message: expect.stringMatching(/cannot prove its workers to this buyer.*upgrade the pool/),
    });
    expect(pool.wire).toHaveLength(0);
  });

  it('encrypts to a Mac Apple attests and that reports itself hardened, and needs no receipt from it', async () => {
    const pool = fakePool({ mac: true });
    expect((await pool.handler.sendRequest(peer, chatRequest('mc1'))).statusCode).toBe(200);
  });

  it.each(['self-report', 'apple'] as const)('never encrypts to a Mac proven by %s alone', async (mac) => {
    const pool = fakePool({ mac });
    await expect(pool.handler.sendRequest(peer, chatRequest('mc2'))).rejects.toThrow(/without a valid proof/);
    expect(pool.sealedFor).toHaveLength(0);
  });

  it('never encrypts without a reference of its own, whatever the pool claims to have checked', async () => {
    const pool = fakePool({ untrusting: true });
    await expect(pool.handler.sendRequest(peer, chatRequest('ut1'))).rejects.toThrow(/no reference for a sealed DGX Spark/);
    expect(pool.wire.every((req) => req.path === WORKER_ASSIGN_PATH)).toBe(true);
  });

  it('challenges a key once, and again once its proof ages out', async () => {
    let clock = Math.floor(Date.now() / 1000);
    const pool = fakePool({ now: () => clock });
    expect((await pool.handler.sendRequest(peer, chatRequest('ag1'))).statusCode).toBe(200);
    clock += ASSIGNMENT_REFRESH_S;
    expect((await pool.handler.sendRequest(peer, chatRequest('ag2'))).statusCode).toBe(200);
    expect(pool.assigned).toHaveLength(2);
    expect(pool.challenged).toHaveLength(1);
    clock += WORKER_PROOF_MAX_AGE_S;
    expect((await pool.handler.sendRequest(peer, chatRequest('ag3'))).statusCode).toBe(200);
    expect(pool.challenged).toHaveLength(2);
  });

  it('renews a proof before it runs out, and keeps the one it holds when the renewal fails', async () => {
    let clock = Math.floor(Date.now() / 1000);
    const opts: Parameters<typeof fakePool>[0] = { now: () => clock };
    const pool = fakePool(opts);
    expect((await pool.handler.sendRequest(peer, chatRequest('rn1'))).statusCode).toBe(200);
    // Still valid, but close to running out: the refresh challenges the worker again instead of waiting for that.
    clock += WORKER_PROOF_MAX_AGE_S - 200;
    expect((await pool.handler.sendRequest(peer, chatRequest('rn2'))).statusCode).toBe(200);
    expect(pool.challenged).toHaveLength(2);
    // The next renewal fails (the pool relays nothing): the proof held still stands, so requests go on.
    opts.fault = 'not-relayed';
    clock += WORKER_PROOF_MAX_AGE_S - 200;
    expect((await pool.handler.sendRequest(peer, chatRequest('rn3'))).statusCode).toBe(200);
    expect(pool.challenged).toHaveLength(3);
    // Only until it runs out: then nothing is encrypted to that key.
    clock += 300;
    await expect(pool.handler.sendRequest(peer, chatRequest('rn4'))).rejects.toThrow(/without a valid proof/);
    expect(pool.sealedFor).toHaveLength(3);
  });

  it('refuses the restrictions it no longer has, passed at runtime, instead of ignoring them', () => {
    const client = (options: Record<string, unknown>) => new NodeWorkerE2EClient(Wallet.createRandom(), options);
    expect(() => client({ allowedTeamIds: ['H3M5BXXQR2'] })).toThrow(/allowedTeamIds was removed.*allowedWorkers/);
    expect(() => client({ requireAppleVerifiedBoundMacs: true })).toThrow(/requireAppleVerifiedBoundMacs was removed.*allowedWorkers/);
    expect(() => client({ requireAppleVerifiedBoundMacs: false })).not.toThrow();
  });

  it('encrypts only to workers the buyer allows, refusing the others the pool assigns', async () => {
    // The pool ranks worker 0 first; the buyer allows only worker 1.
    const pool = fakePool({ workers: 2, policy: (workers) => ({ allowedWorkers: [workers[1]!.toUpperCase().replace('0X', '0x')] }) });
    expect((await pool.handler.sendRequest(peer, chatRequest('w1'))).statusCode).toBe(200);
    expect((await pool.handler.sendRequest(peer, chatRequest('w2'))).statusCode).toBe(200);
    expect(pool.encryptedFor).toEqual([[pool.workers[1]!.wallet.address], [pool.workers[1]!.wallet.address]]);
    // The assignment asks the pool for allowed workers only, so it shortlists them before cutting to three.
    const asked = JSON.parse(dec(pool.wire.find((req) => req.path === WORKER_ASSIGN_PATH)!.body)) as { policy?: unknown };
    expect(asked.policy).toEqual({ workers: [pool.workers[1]!.wallet.address.toLowerCase()], proofs: ['apple-mda', 'sealed-spark'], chips: spark.reference.chips });
    // None it allows: nothing is sent.
    const none = fakePool({ workers: 2, policy: () => ({ allowedWorkers: [Wallet.createRandom().address] }) });
    await expect(none.handler.sendRequest(peer, chatRequest('w3'))).rejects.toThrow(/does not allow/);
    expect(none.wire.every((req) => req.path === WORKER_ASSIGN_PATH)).toBe(true);
    expect(() => fakePool({ policy: () => ({ allowedWorkers: ['worker-1'] }) })).toThrow(/worker addresses/);
  });

  it('fails a response whose ciphertext does not verify', async () => {
    const pool = fakePool({ tamper: 'ciphertext' });
    await expect(pool.handler.sendRequest(peer, chatRequest('t1'))).rejects.toThrow(/failed verification/);
  });

  it('fails a response whose billed usage differs from the worker\'s sealed usage', async () => {
    const pool = fakePool({ tamper: 'usage' });
    await expect(pool.handler.sendRequest(peer, chatRequest('t2'))).rejects.toThrow(/failed verification/);
  });

  it('accepts the seller\'s cost estimate beside the worker\'s token counts, buffered or streamed', async () => {
    expect((await fakePool({ tamper: 'seller-cost' }).handler.sendRequest(peer, chatRequest('t3'))).statusCode).toBe(200);
    expect((await fakePool({ streamTamper: 'seller-cost' }).handler.sendRequest(peer, chatRequest('e6', true), { onResponseChunk: () => {} })).statusCode).toBe(200);
  });

  it('fails a stream that ends without the worker\'s end marker, and never shows the client its [DONE]', async () => {
    const pool = fakePool({ streamTamper: 'no-end' });
    const chunks: SerializedHttpResponseChunk[] = [];
    await expect(pool.handler.sendRequest(peer, chatRequest('e1', true), { onResponseChunk: (chunk) => { chunks.push(chunk); } })).rejects.toThrow(/ended without its end marker/);
    const seen = chunks.map((chunk) => dec(chunk.data)).join('');
    // The deltas arrive as they verify; the stream's end does not, and an error event takes its place.
    expect(seen).toContain(ANSWER);
    expect(seen).not.toContain('[DONE]');
    expect(seen.trimEnd().split('\n\n').at(-1)).toMatch(/^event: error\ndata: .*ended without its end marker/);
    expect(chunks.some((chunk) => chunk.done)).toBe(false);
  });

  it('fails a stream whose billed usage differs from the worker\'s sealed usage, and never shows the client its [DONE]', async () => {
    const pool = fakePool({ streamTamper: 'usage' });
    const chunks: SerializedHttpResponseChunk[] = [];
    await expect(pool.handler.sendRequest(peer, chatRequest('e2', true), { onResponseChunk: (chunk) => { chunks.push(chunk); } })).rejects.toThrow(/differs from its worker/);
    const seen = chunks.map((chunk) => dec(chunk.data)).join('');
    expect(seen).not.toContain('[DONE]');
    expect(seen).toContain('event: error');
    expect(chunks.some((chunk) => chunk.done)).toBe(false);
  });

  it('fails an answer whose clear usage bills cache hits the worker\'s sealed usage does not report, buffered or streamed', async () => {
    await expect(fakePool({ tamper: 'cache' }).handler.sendRequest(peer, chatRequest('c1'))).rejects.toThrow(/failed verification/);
    await expect(fakePool({ streamTamper: 'cache' }).handler.sendRequest(peer, chatRequest('c2', true), { onResponseChunk: () => {} }))
      .rejects.toThrow(/differs from its worker/);
  });

  it('passes a worker\'s sealed error through with its status, and fails one the pool relabels as a success', async () => {
    const refused = await fakePool({ answerStatus: 400 }).handler.sendRequest(peer, chatRequest('st1'));
    expect(refused.statusCode).toBe(400);
    expect(JSON.parse(dec(refused.body)).error.message).toBe(ANSWER);
    const started = vi.fn();
    const relabelled = fakePool({ answerStatus: 400, relabelStatus: 200 });
    await expect(relabelled.handler.sendRequest(peer, chatRequest('st2'), { onResponseStart: started })).rejects.toThrow(/failed verification/);
    expect(started).not.toHaveBeenCalled();
    await expect(fakePool({ relabelStatus: 500 }).handler.sendRequest(peer, chatRequest('st3'))).rejects.toThrow(/failed verification/);
  });

  it('passes the seller\'s plain-text upload refusals through to the client, never as the seller\'s protocol violation', async () => {
    const refusals = [
      { status: 413, headers: { 'content-type': 'text/plain', 'x-antseed-max-upload-body-bytes': '67108864' }, body: 'Request body exceeds 67108864 bytes' },
      { status: 408, headers: { 'content-type': 'text/plain' }, body: 'Upload timed out' },
      { status: 503, headers: { 'content-type': 'text/plain', 'retry-after': '1' }, body: 'Seller is at upload capacity' },
    ];
    for (const refusal of refusals) {
      const response = await fakePool({ sellerRefusal: refusal }).handler.sendRequest(peer, chatRequest(`up${refusal.status}`));
      expect(response.statusCode).toBe(refusal.status);
      // As for any seller: its reason reaches the client, adapted only where the client's protocol needs it.
      expect(dec(response.body)).toContain(refusal.body);
      for (const [name, value] of Object.entries(refusal.headers)) {
        if (name !== 'content-type') expect(response.headers[name]).toBe(value);
      }
    }
    // A plain-text success is no worker's answer.
    const unsealed = fakePool({ sellerRefusal: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'ok' } });
    await expect(unsealed.handler.sendRequest(peer, chatRequest('up200'))).rejects.toThrow(/failed verification/);
  });

  it('fails a sealed stream whose start frame carries a body, before any of it reaches the client', async () => {
    const pool = fakePool({ streamTamper: 'start-body' });
    const started = vi.fn();
    const chunks = vi.fn();
    await expect(pool.handler.sendRequest(peer, chatRequest('sb1', true), { onResponseStart: started, onResponseChunk: chunks })).rejects.toThrow(/unsealed body/);
    expect(started).not.toHaveBeenCalled();
    expect(chunks).not.toHaveBeenCalled();
  });

  it('fails a successful worker stream that is not sealed SSE', async () => {
    const pool = fakePool({ streamTamper: 'not-sse' });
    await expect(pool.handler.sendRequest(peer, chatRequest('e3', true), { onResponseChunk: () => {} })).rejects.toThrow(/not sealed SSE/);
  });

  it('bounds the wire bytes of a sealed stream, not only its plaintext', async () => {
    expect((await fakePool({ maxStreamBufferBytes: 4000 }).handler.sendRequest(peer, chatRequest('e4', true), { onResponseChunk: () => {} })).statusCode).toBe(200);
    const pool = fakePool({ streamTamper: 'padding', maxStreamBufferBytes: 4000 });
    await expect(pool.handler.sendRequest(peer, chatRequest('e5', true), { onResponseChunk: () => {} })).rejects.toThrow(/exceeded max buffered size/);
  });

  it('leaves sellers without the capability untouched', async () => {
    const pool = fakePool();
    const plainPeer = { ...peer, capabilities: [] };
    expect(JSON.parse(dec((await pool.handler.sendRequest(plainPeer, chatRequest('p1'))).body)).choices[0].message.content).toBe('plain answer');
    expect(dec(pool.wire[0]!.body)).toContain(PROMPT);
  });

  it('asks the mux to tell the seller when a request is cancelled: sealed, ordinary, or an assign call carrying a proof challenge', async () => {
    const pool = fakePool();
    await pool.handler.sendRequest(mixedPeer, chatRequest('o1', false, 'llama'));
    await pool.handler.sendRequest(mixedPeer, chatRequest('s1'));
    const options = pool.proxyMux.sendProxyRequest.mock.calls.map((call) => [(call[0] as SerializedHttpRequest).path, (call as unknown[])[3]]);
    expect(options).toEqual([
      ['/v1/chat/completions', { cancelRemotely: true }],
      [WORKER_ASSIGN_PATH, { cancelRemotely: true }],
      [WORKER_ASSIGN_PATH, { cancelRemotely: true }],
      ['/v1/chat/completions', { cancelRemotely: true }],
    ]);
  });

  it('encrypts only the colony pool\'s services on a seller that also has an ordinary provider', async () => {
    const pool = fakePool();
    const ordinary = await pool.handler.sendRequest(mixedPeer, chatRequest('m1', false, 'llama'));
    expect(JSON.parse(dec(ordinary.body)).choices[0].message.content).toBe('plain answer');
    expect(pool.wire.map((req) => req.path)).toEqual(['/v1/chat/completions']);
    expect(dec(pool.wire[0]!.body)).toContain(PROMPT);

    const pooled = await pool.handler.sendRequest(mixedPeer, chatRequest('m2'));
    expect(JSON.parse(dec(pooled.body)).choices[0].message.content).toBe(ANSWER);
    expect(dec(pool.wire.at(-1)!.body)).not.toContain(PROMPT);
  });

  it('encrypts by the provider a request is routed to when both offer the same model', async () => {
    const withProvider = (requestId: string, provider: string) => {
      const request = chatRequest(requestId);
      return { ...request, headers: { ...request.headers, 'x-antseed-provider': provider } };
    };
    const pool = fakePool();
    const shared = sharedPeer(['openai', 'colony-pool']);

    const ordinary = await pool.handler.sendRequest(shared, withProvider('s1', 'openai'));
    expect(JSON.parse(dec(ordinary.body)).choices[0].message.content).toBe('plain answer');
    expect(pool.wire.map((req) => req.path)).toEqual(['/v1/chat/completions']);
    expect(dec(pool.wire[0]!.body)).toContain(PROMPT);

    const pooled = await pool.handler.sendRequest(shared, withProvider('s2', 'colony-pool'));
    expect(JSON.parse(dec(pooled.body)).choices[0].message.content).toBe(ANSWER);
    expect(pool.wire.at(-1)!.headers['x-antseed-provider']).toBe('colony-pool');
    expect(dec(pool.wire.at(-1)!.body)).not.toContain(PROMPT);
  });

  it('encrypts by the default route\'s provider when both offer the same model', async () => {
    // The route takes the first provider offering the model, as the seller does, and names it.
    const ordinaryFirst = fakePool();
    await ordinaryFirst.handler.sendRequest(sharedPeer(['openai', 'colony-pool']), chatRequest('d1'));
    expect(ordinaryFirst.wire.map((req) => req.path)).toEqual(['/v1/chat/completions']);
    expect(ordinaryFirst.wire[0]!.headers['x-antseed-provider']).toBe('openai');
    expect(dec(ordinaryFirst.wire[0]!.body)).toContain(PROMPT);

    const poolFirst = fakePool();
    const pooled = await poolFirst.handler.sendRequest(sharedPeer(['colony-pool', 'openai']), chatRequest('d2'));
    expect(JSON.parse(dec(pooled.body)).choices[0].message.content).toBe(ANSWER);
    expect(poolFirst.wire.map((req) => req.path)).toEqual([...ASSIGN_AND_CHALLENGE, '/v1/chat/completions']);
    expect(poolFirst.wire[0]!.headers['x-antseed-provider']).toBe('colony-pool');
    expect(poolFirst.wire.at(-1)!.headers['x-antseed-provider']).toBe('colony-pool');
    expect(dec(poolFirst.wire.at(-1)!.body)).not.toContain(PROMPT);
  });

  it('encrypts a request that names the pool even when the buyer\'s metadata lists the model only for an ordinary provider', async () => {
    // Pools gain models as workers join, so the buyer's view of them can be stale.
    const naming = (requestId: string, provider: string, model: string) => {
      const request = chatRequest(requestId, false, model);
      return { ...request, headers: { ...request.headers, 'x-antseed-provider': provider } };
    };
    const pool = fakePool();
    const answer = await pool.handler.sendRequest(mixedPeer, naming('x1', 'colony-pool', 'llama'));
    expect(JSON.parse(dec(answer.body)).choices[0].message.content).toBe(ANSWER);
    expect(pool.wire.map((req) => req.path)).toEqual([...ASSIGN_AND_CHALLENGE, '/v1/chat/completions']);
    expect(pool.wire[0]!.headers['x-antseed-provider']).toBe('colony-pool');
    expect(pool.wire.at(-1)!.headers['x-antseed-provider']).toBe('colony-pool');
    expect(pool.wire.some((req) => dec(req.body).includes(PROMPT))).toBe(false);

    const noHook = fakePool({ noHook: true });
    await expect(noHook.handler.sendRequest(mixedPeer, naming('x2', 'colony-pool', 'llama'))).rejects.toThrow(/needs worker encryption/);
    expect(noHook.wire).toHaveLength(0);
  });

  it('keeps a request that names an ordinary provider plaintext only when that provider offers the model', async () => {
    const naming = (requestId: string, provider: string, model: string) => {
      const request = chatRequest(requestId, false, model);
      return { ...request, headers: { ...request.headers, 'x-antseed-provider': provider } };
    };
    const pool = fakePool();
    await pool.handler.sendRequest(mixedPeer, naming('y1', 'openai', 'llama'));
    expect(pool.wire.map((req) => req.path)).toEqual(['/v1/chat/completions']);
    expect(dec(pool.wire[0]!.body)).toContain(PROMPT);

    // The named provider does not offer qwen, so the seller would serve it through another provider, possibly its pool.
    const fallback = fakePool();
    await fallback.handler.sendRequest(mixedPeer, naming('y2', 'openai', 'qwen'));
    expect(fallback.wire.some((req) => dec(req.body).includes(PROMPT))).toBe(false);
    // The assignment is left to the seller to place rather than asked of the ordinary provider.
    expect(fallback.wire[0]!.path).toBe(WORKER_ASSIGN_PATH);
    expect(fallback.wire[0]!.headers['x-antseed-provider']).toBeUndefined();
    const noHook = fakePool({ noHook: true });
    await expect(noHook.handler.sendRequest(mixedPeer, naming('y3', 'openai', 'qwen'))).rejects.toThrow(/needs worker encryption/);
    // A pin the seller does not announce is replaced by the ordinary provider offering the model, so that route decides.
    const oldPin = await noHook.handler.sendRequest(mixedPeer, naming('y4', 'unknown', 'llama'));
    expect(JSON.parse(dec(oldPin.body)).choices[0].message.content).toBe('plain answer');
    expect(noHook.wire.pop()!.headers['x-antseed-provider']).toBe('openai');
    // An unknown pin for a pool-only model still fails closed.
    await expect(noHook.handler.sendRequest(mixedPeer, naming('y4b', 'unknown', 'qwen'))).rejects.toThrow(/needs worker encryption/);
    // Unnamed, a model no provider announces falls back to the ordinary provider listed first, which is no proof it is safe.
    await expect(noHook.handler.sendRequest(mixedPeer, chatRequest('y6', false, 'unlisted'))).rejects.toThrow(/needs worker encryption/);
    expect(noHook.wire).toHaveLength(0);
    const unlisted = fakePool();
    await unlisted.handler.sendRequest(mixedPeer, chatRequest('y7', false, 'unlisted'));
    expect(unlisted.wire.some((req) => dec(req.body).includes(PROMPT))).toBe(false);
    expect(unlisted.wire[0]!.path).toBe(WORKER_ASSIGN_PATH);
    expect(unlisted.wire[0]!.headers['x-antseed-provider']).toBeUndefined();

    // A padded ordinary model name is resolved trimmed, as the seller does, and stays plaintext.
    const padded = fakePool({ noHook: true });
    await padded.handler.sendRequest(mixedPeer, chatRequest('y5', false, ' llama '));
    expect(dec(padded.wire[0]!.body)).toContain(PROMPT);
  });

  it('never sends a pool request in the clear when this client cannot encrypt', async () => {
    const pool = fakePool({ noHook: true });
    await expect(pool.handler.sendRequest(peer, chatRequest('h1'))).rejects.toThrow(/needs worker encryption/);
    // A model name with spaces (the seller trims it) and a model no provider announces go nowhere either.
    await expect(pool.handler.sendRequest(peer, chatRequest('h2', false, ' qwen '))).rejects.toThrow(/needs worker encryption/);
    await expect(pool.handler.sendRequest(peer, chatRequest('h3', false, 'unlisted'))).rejects.toThrow(/needs worker encryption/);
    expect(pool.wire).toHaveLength(0);
    // The seller's ordinary provider still works without the hook.
    const ordinary = await pool.handler.sendRequest(mixedPeer, chatRequest('h4', false, 'llama'));
    expect(JSON.parse(dec(ordinary.body)).choices[0].message.content).toBe('plain answer');
  });

  it('encrypts a pool model named with surrounding spaces under the trimmed name its worker serves', async () => {
    const pool = fakePool();
    const answer = await pool.handler.sendRequest(peer, chatRequest('w1', false, ' qwen '));
    expect(JSON.parse(dec(answer.body)).choices[0].message.content).toBe(ANSWER);
    expect(pool.wire.map((req) => req.path)).toEqual([...ASSIGN_AND_CHALLENGE, '/v1/chat/completions']);
    expect(dec(pool.wire.at(-1)!.body)).not.toContain(PROMPT);
    // The pool routes by the trimmed name, and the worker reads the same one inside and out.
    expect(JSON.parse(dec(pool.wire[0]!.body)).model).toBe('qwen');
    expect(JSON.parse(dec(pool.wire.at(-1)!.body)).model).toBe('qwen');
    expect(pool.openedModels).toEqual(['qwen']);
  });

  it('encrypts a padded pool-only model on a seller listing an ordinary provider first', async () => {
    // Untrimmed, " qwen " matches no provider and would fall back to openai, in the clear.
    const pool = fakePool();
    const answer = await pool.handler.sendRequest(mixedPeer, chatRequest('w2', false, ' qwen '));
    expect(JSON.parse(dec(answer.body)).choices[0].message.content).toBe(ANSWER);
    expect(pool.wire.map((req) => req.path)).toEqual([...ASSIGN_AND_CHALLENGE, '/v1/chat/completions']);
    expect(pool.wire.at(-1)!.headers['x-antseed-provider']).toBe('colony-pool');
    expect(pool.wire.some((req) => dec(req.body).includes(PROMPT))).toBe(false);
    const noHook = fakePool({ noHook: true });
    await expect(noHook.handler.sendRequest(mixedPeer, chatRequest('w3', false, ' qwen '))).rejects.toThrow(/needs worker encryption/);
    expect(noHook.wire).toHaveLength(0);
  });

  it('sends nothing but the assignment when the pool assigns no worker', async () => {
    const pool = fakePool({ assignFails: true });
    await expect(pool.handler.sendRequest(peer, chatRequest('a1'))).rejects.toThrow();
    expect(pool.wire.map((req) => req.path)).toEqual([WORKER_ASSIGN_PATH]);
    expect(pool.wire.some((req) => dec(req.body).includes(PROMPT))).toBe(false);
  });

  it('tells the payment manager which requests to a pool seller went to an ordinary provider', async () => {
    const pool = fakePool({ payments: true });
    await pool.handler.sendRequest(mixedPeer, chatRequest('o1', false, 'llama'));
    await pool.handler.sendRequest(mixedPeer, chatRequest('o2'));
    expect(pool.calls.some((call) => call.method === 'markWorkerSeller' && call.args[0] === mixedPeer.peerId)).toBe(true);
    const tracked = pool.calls.filter((call) => call.method === 'trackPoolSellerRequest').map((call) => call.args[1]);
    expect(tracked).toEqual(['o1']);
    // The seller is marked before the payment mux exists, so no claim can arrive first.
    const order = pool.calls.map((call) => call.method);
    expect(order.indexOf('markWorkerSeller')).toBeLessThan(order.indexOf('releaseRequestCoverage'));
  });

  it('keeps tracking requests to a seller that stopped announcing its pool, so their charges are still paid', async () => {
    const pool = fakePool({ bpm: { isWorkerSeller: (seller: string) => pool.calls.some((call) => call.method === 'markWorkerSeller' && call.args[0] === seller) } });
    await pool.handler.sendRequest(mixedPeer, chatRequest('d1', false, 'llama'));
    // The same seller, now announcing only its ordinary provider.
    const dropped: PeerInfo = { ...mixedPeer, providers: ['openai'], providerServiceApiProtocols: { openai: mixedPeer.providerServiceApiProtocols!.openai! }, capabilities: [] };
    expect((await pool.handler.sendRequest(dropped, chatRequest('d2', false, 'llama'))).statusCode).toBe(200);
    expect(pool.calls.filter((call) => call.method === 'trackPoolSellerRequest').map((call) => call.args[1])).toEqual(['d1', 'd2']);
    // A seller never seen with a pool is left alone.
    const other = fakePool({ bpm: { isWorkerSeller: () => false } });
    await other.handler.sendRequest(dropped, chatRequest('d3', false, 'llama'));
    expect(other.calls.some((call) => call.method === 'trackPoolSellerRequest')).toBe(false);
  });

  it('does not encrypt when the colony-pool capability names no provider of the service', async () => {
    const pool = fakePool();
    const unscoped = { ...peer, capabilities: [WORKER_E2E_CAPABILITY, WORKER_PROOF_CAPABILITY] };
    await pool.handler.sendRequest(unscoped, chatRequest('m3'));
    expect(pool.wire.map((req) => req.path)).toEqual(['/v1/chat/completions']);
  });

  it('tells the payment manager whether the worker\'s sealed answer verified, with its authenticated usage', async () => {
    const verified = fakePool({ payments: true });
    await verified.handler.sendRequest(peer, chatRequest('v1'));
    expect(verified.deliveries()).toEqual(['assigned', { inputTokens: 10n, cachedInputTokens: 0n, outputTokens: 5n }]);

    const streamed = fakePool({ payments: true });
    await streamed.handler.sendRequest(peer, chatRequest('v2', true), { onResponseChunk: () => {} });
    expect(streamed.deliveries()).toEqual(['assigned', { inputTokens: 10n, cachedInputTokens: 0n, outputTokens: 5n }]);

    // Cache hits count as the seller bills them, whichever field reports them.
    const cached = fakePool({ payments: true, usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 8 } });
    await cached.handler.sendRequest(peer, chatRequest('v6', true), { onResponseChunk: () => {} });
    expect(cached.deliveries()).toEqual(['assigned', { inputTokens: 10n, cachedInputTokens: 8n, outputTokens: 5n }]);

    // Cache hits under prompt_tokens_details beside fresh input_tokens: the older reading of the same authenticated
    // plaintext (cache hits on top) is kept beside, so an older pool seller's charge can be judged by it.
    const subset = { input_tokens: 10, output_tokens: 5, prompt_tokens_details: { cached_tokens: 8 } };
    const older = { inputTokens: 18n, cachedInputTokens: 8n, outputTokens: 5n };
    const buffered = fakePool({ payments: true, usage: subset, mac: true });
    await buffered.handler.sendRequest(peer, chatRequest('v7'));
    expect(buffered.deliveries()).toEqual(['assigned', { inputTokens: 10n, cachedInputTokens: 8n, outputTokens: 5n, beforeDetailsSubset: older }]);
    const subsetStream = fakePool({ payments: true, usage: subset, mac: true });
    await subsetStream.handler.sendRequest(peer, chatRequest('v8', true), { onResponseChunk: () => {} });
    expect(subsetStream.deliveries()).toEqual(['assigned', { inputTokens: 10n, cachedInputTokens: 8n, outputTokens: 5n, beforeDetailsSubset: older }]);

    const tampered = fakePool({ payments: true, tamper: 'ciphertext' });
    await expect(tampered.handler.sendRequest(peer, chatRequest('v3'))).rejects.toThrow();
    expect(tampered.deliveries()).toEqual(['assigned', 'failed']);

    const truncated = fakePool({ payments: true, streamTamper: 'no-end' });
    await expect(truncated.handler.sendRequest(peer, chatRequest('v4', true), { onResponseChunk: () => {} })).rejects.toThrow();
    expect(truncated.deliveries()).toEqual(['assigned', 'failed']);

    // The first worker was unavailable: its attempt fails, the second worker's verifies.
    const retried = fakePool({ payments: true, workers: 2, recipients: 2, unavailableOnce: true });
    await retried.handler.sendRequest(peer, chatRequest('v5'));
    expect(retried.deliveries()).toEqual(['assigned', 'failed', 'assigned', { inputTokens: 10n, cachedInputTokens: 0n, outputTokens: 5n }]);
  });

  it('prices a worker\'s answer before reporting it verified, so a NeedAuth waiting on it finds what is owed', async () => {
    const pool = fakePool({ payments: true });
    await pool.handler.sendRequest(peer, chatRequest('o1'));
    const order = pool.calls.map((call) => call.method).filter((method) => method === 'estimateCostFromResponse' || method === 'recordWorkerDelivery');
    expect(order).toEqual(['estimateCostFromResponse', 'recordWorkerDelivery']);
  });

  it('encrypts each request for the pool\'s top worker by default, and for the top two when the buyer asks', async () => {
    const single = fakePool({ workers: 3 });
    await single.handler.sendRequest(peer, chatRequest('n1'));
    expect(single.encryptedFor[0]).toEqual([single.workers[0]!.wallet.address]);
    const pool = fakePool({ workers: 3, recipients: 2 });
    await pool.handler.sendRequest(peer, chatRequest('n2'));
    expect(pool.encryptedFor[0]).toEqual([pool.workers[0]!.wallet.address, pool.workers[1]!.wallet.address]);
    expect(() => new NodeWorkerE2EClient(Wallet.createRandom(), { recipients: 4 })).toThrow(/1 to 3/);
  });

  it('takes the answer of the recipient the pool failed over to, without a new assignment, and credits only it', async () => {
    const pool = fakePool({ workers: 2, recipients: 2, failover: true, payments: true });
    const response = await pool.handler.sendRequest(peer, chatRequest('f1'));
    expect(JSON.parse(dec(response.body)).choices[0].message.content).toBe(ANSWER);
    // One assignment, and one challenge to each of the two recipients.
    expect(pool.wire.filter((req) => req.path === WORKER_ASSIGN_PATH)).toHaveLength(3);
    const attribution = pool.calls.find((call) => call.method === 'recordWorkerAttribution')!;
    expect(attribution.args[2]).toEqual([pool.workers[0]!.wallet.address, pool.workers[1]!.wallet.address]);
    const delivery = pool.calls.find((call) => call.method === 'recordWorkerDelivery')!;
    expect(delivery.args[0]).toBe(peer.peerId);
    expect(delivery.args[2]).toEqual({ inputTokens: 10n, cachedInputTokens: 0n, outputTokens: 5n });
    expect(delivery.args[3]).toBe(pool.workers[1]!.wallet.address);
  });

  it('fails an answer one recipient seals but labels as another\'s', async () => {
    const pool = fakePool({ workers: 2, recipients: 2, forgeAnswer: true, payments: true });
    await expect(pool.handler.sendRequest(peer, chatRequest('g1'))).rejects.toThrow(/failed verification/);
    expect(pool.deliveries()).toEqual(['assigned', 'failed']);
  });

  it('applies the buyer\'s trust policy to every recipient, leaving out those that fail it', async () => {
    const mixed = fakePool({ workers: 2, recipients: 2, fault: ['other-key', undefined] });
    expect((await mixed.handler.sendRequest(peer, chatRequest('p1'))).statusCode).toBe(200);
    expect(mixed.encryptedFor[0]).toEqual([mixed.workers[1]!.wallet.address]);
    const none = fakePool({ workers: 2, recipients: 2, fault: ['no-claim', 'self-report'] });
    await expect(none.handler.sendRequest(peer, chatRequest('p2'))).rejects.toThrow();
    expect(none.wire.filter((req) => req.path !== WORKER_ASSIGN_PATH)).toHaveLength(0);
  });
});

describe('a shared pool assignment', () => {
  const worker = { wallet: Wallet.createRandom(), key: generateWorkerEncryptionKey() };
  const assignment = (): SerializedHttpResponse => {
    const key = workerKeyHex(worker.key.publicKey);
    const expires = Math.floor(Date.now() / 1000) + 3600;
    const certificate = worker.wallet.signMessageSync(workerKeyCertificateMessage(SELLER, key, expires));
    return { requestId: 'assign', statusCode: 200, headers: { 'content-type': 'application/json' }, body: enc({ workers: [{ worker: worker.wallet.address, key, expires, pool: SELLER, certificate, proof: spark.claim }] }) };
  };
  /** An assign call the test answers, recording the signal each call ran on. */
  const heldAssign = () => {
    const signals: AbortSignal[] = [];
    let answer: () => void = () => {};
    const assign = vi.fn((body: Uint8Array, signal: AbortSignal) => {
      const { prove } = JSON.parse(dec(body)) as { prove?: { challenge: Record<string, string> } };
      if (prove) return Promise.resolve<SerializedHttpResponse>({ requestId: 'prove', statusCode: 200, headers: {}, body: enc({ evidence: proofAnswer(prove.challenge, worker.key.publicKey) }) });
      signals.push(signal);
      return new Promise<SerializedHttpResponse>((resolve) => { answer = () => resolve(assignment()); });
    });
    return { assign, signals, answer: () => answer() };
  };

  it('fails only the request that stopped waiting, never the others waiting on the same assign call', async () => {
    const client = new NodeWorkerE2EClient(Wallet.createRandom(), trust);
    const { assign, signals, answer } = heldAssign();
    const leaving = new AbortController();
    const cancelled = client.seal(peer, chatRequest('c1'), 'qwen', assign, null, { signal: leaving.signal });
    const waiting = client.seal(peer, chatRequest('c2'), 'qwen', assign, null, { signal: new AbortController().signal });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
    leaving.abort();
    await expect(cancelled).rejects.toThrow(/abort/i);
    // The shared call runs on its own signal: the first request leaving does not cancel it.
    expect(signals[0]!.aborted).toBe(false);
    answer();
    await expect(waiting).resolves.toMatchObject({ recipients: [worker.wallet.address] });
  });

  it('starts no assign call for a request cancelled before it is sealed', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const client = new NodeWorkerE2EClient(Wallet.createRandom());
      const assign = vi.fn(async (): Promise<SerializedHttpResponse> => { throw new Error('No worker is available for qwen'); });
      const cancelled = new AbortController();
      cancelled.abort();
      await expect(client.seal(peer, chatRequest('x1'), 'qwen', assign, null, { signal: cancelled.signal })).rejects.toThrow(/abort/i);
      expect(assign).not.toHaveBeenCalled();
      // An assign call whose only waiter left before it failed: its failure is nobody's unhandled rejection.
      const leaving = new AbortController();
      let fail: () => void = () => {};
      const failing = vi.fn((_body: Uint8Array, _signal: AbortSignal) => new Promise<SerializedHttpResponse>((_resolve, reject) => { fail = () => reject(new Error('No worker is available for qwen')); }));
      const left = client.seal(peer, chatRequest('x2'), 'qwen', failing, null, { signal: leaving.signal });
      await vi.waitFor(() => expect(failing).toHaveBeenCalledOnce());
      leaving.abort();
      await expect(left).rejects.toThrow(/abort/i);
      fail();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('rejects a request cancelled before it reaches the pool, without asking the pool for a worker', async () => {
    const pool = fakePool();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(pool.handler.sendRequest(peer, chatRequest('x3'), undefined, { signal: cancelled.signal })).rejects.toThrow(/abort/i);
    expect(pool.wire).toHaveLength(0);
  });

  it('aborts the shared assign call once every request waiting on it has left, and asks again for the next', async () => {
    const client = new NodeWorkerE2EClient(Wallet.createRandom(), trust);
    const { assign, signals, answer } = heldAssign();
    const a = new AbortController();
    const b = new AbortController();
    const first = client.seal(peer, chatRequest('a1'), 'qwen', assign, null, { signal: a.signal });
    const second = client.seal(peer, chatRequest('b1'), 'qwen', assign, null, { signal: b.signal });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
    a.abort();
    expect(signals[0]!.aborted).toBe(false);
    b.abort();
    await expect(Promise.allSettled([first, second])).resolves.toEqual([expect.objectContaining({ status: 'rejected' }), expect.objectContaining({ status: 'rejected' })]);
    expect(signals[0]!.aborted).toBe(true);
    const next = client.seal(peer, chatRequest('n1'), 'qwen', assign, null);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
    answer();
    await expect(next).resolves.toMatchObject({ recipients: [worker.wallet.address] });
  });
});
