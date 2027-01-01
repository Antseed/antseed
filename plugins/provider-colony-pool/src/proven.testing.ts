import { generateKeyPairSync, sign } from 'node:crypto';
import { Wallet } from 'ethers';
import WebSocket from 'ws';
import {
  generateWorkerEncryptionKey,
  inspectRequest,
  openRequest,
  requestDigest,
  workerAttestationMessage,
  workerKeyCertificateMessage,
  workerKeyHex,
  type WorkerAttestation,
  type WorkerEncryptionKey,
} from '@antseed/node/worker-e2e';
import { createTestAppleCa, createTestSealedSpark } from '@antseed/node/worker-e2e/testing';
import type { DeviceAttestor } from './mdm.js';
import { parsePoolFrame, workerAuthMessage } from './protocol.js';
import type { SealedService, SealedServiceEvent, SealedServiceRequest } from './sealed-service.js';
import { PoolWorker, type PoolWorkerOptions } from './worker.js';

/** The test machine every honest sealed test worker proves it is, and the pool's and buyer's reference of it. */
export const testSpark = createTestSealedSpark();
/** The test stand-in for Apple's attestation CA. */
export const testAppleCa = createTestAppleCa();
export const TEST_TRUST = {
  sealedSparks: [testSpark.reference],
  tpmRootCertificate: testSpark.rootPem,
  deviceAttestationRoots: [testAppleCa.rootPem],
};

/**
 * An assignment request as a buyer that challenges workers itself sends it: it names the proof types it
 * can check. A request that names none is a buyer of an earlier release, which is assigned Macs only.
 */
export function challengingBuyer<T extends Record<string, unknown>>(body: T): T & { policy: Record<string, unknown> } {
  const policy = (body['policy'] ?? {}) as Record<string, unknown>;
  return { ...body, policy: { proofs: ['apple-mda', 'sealed-spark'], ...policy } };
}

/** An uncompressed P-256 key pair, as a sealed machine's signing key or a Mac's attestation key. */
function signingPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]) };
}

/** The test machine's signing key: what `testEvidence` says it recorded at boot. */
export const testSigning = signingPair();

/** The evidence the test machine gives for `challenge`, holding `key` (and `testSigning`). */
export const testEvidence = (challenge: Record<string, string>, key: WorkerEncryptionKey): Record<string, unknown> =>
  ({ ...testSpark.prove(challenge, { serviceKey: key.publicKey, signingKey: testSigning.publicKey }) });

const CHECK_MAX_TOKENS = 16;

/**
 * A sealed service in this process, in front of an OpenAI-compatible stand-in:
 * it alone holds the decryption key, proves the test machine, seals what the
 * stand-in answers and signs what that used.
 */
export class UpstreamSealedService implements SealedService {
  /** How it signs receipts; a test may take it away or swap it. */
  receiptKey: typeof testSigning.privateKey | null = testSigning.privateKey;
  /** What it signs the receipt for, when a test wants another request or channel than the one asked. */
  signFor: { channel?: string; request?: string } = {};
  /** Changes the sealed bytes on their way out, as a faulty service would. */
  tamper: (bytes: Uint8Array) => Uint8Array = (bytes) => bytes;

  constructor(
    private readonly upstreamUrl: string,
    private readonly models: Record<string, string>,
    public encryptionKey: WorkerEncryptionKey = generateWorkerEncryptionKey(),
  ) {}

  async key(): Promise<{ key: string; signingKey: string; serving: boolean }> {
    return { key: workerKeyHex(this.encryptionKey.publicKey), signingKey: testSigning.publicKey.toString('hex'), serving: true };
  }

  async identity(): Promise<{ ekCertificate: string; akPublic: string }> {
    return { ...testSpark.identity };
  }

  async attest(challenge: { nonce: string; credential: string }): Promise<Record<string, unknown>> {
    return testEvidence(challenge, this.encryptionKey);
  }

  async *serve({ worker, check, body }: SealedServiceRequest, signal: AbortSignal): AsyncIterable<SealedServiceEvent> {
    const inspected = inspectRequest(body, worker);
    const opened = openRequest(body, worker, this.encryptionKey);
    if (this.receiptKey) {
      opened.sealer.signUsageWith(this.receiptKey, { channel: opened.channel ?? `0x${'00'.repeat(32)}`, request: requestDigest(inspected.ciphertext), ...this.signFor });
    }
    const sent = JSON.parse(new TextDecoder().decode(opened.body)) as Record<string, unknown>;
    sent['model'] = this.models[opened.model];
    if (check) sent['max_tokens'] = CHECK_MAX_TOKENS;
    if (sent['stream'] === true) sent['stream_options'] = { include_usage: true };
    yield { type: 'accepted' };
    const res = await fetch(new URL('/v1/chat/completions', this.upstreamUrl), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sent), signal,
    });
    const contentType = res.headers.get('content-type') ?? '';
    yield { type: 'start', status: res.status, contentType };
    if (contentType.includes('text/event-stream') && res.body) {
      for await (const part of res.body) yield { type: 'data', data: opened.sealer.pushStream(part, res.status) };
      yield { type: 'data', data: this.tamper(opened.sealer.finishStream(res.status)) };
    } else {
      yield { type: 'data', data: this.tamper(opened.sealer.sealBody(new Uint8Array(await res.arrayBuffer()), res.status)) };
    }
  }
}

export type UpstreamWorkerOptions = Omit<PoolWorkerOptions, 'sealedService' | 'services'> & {
  /** The OpenAI-compatible stand-in behind the sealed service. */
  baseUrl: string;
  /** Service → the model name sent to the stand-in. */
  services: Record<string, string>;
  encryptionKey?: WorkerEncryptionKey;
};

/** A real PoolWorker in front of an `UpstreamSealedService`; the service is returned beside it. */
export function upstreamWorker({ baseUrl, services, encryptionKey, ...options }: UpstreamWorkerOptions): PoolWorker & { service: UpstreamSealedService } {
  const service = new UpstreamSealedService(baseUrl, services, encryptionKey);
  return Object.assign(new PoolWorker({ ...options, sealedService: service, services: Object.keys(services) }), { service });
}

export const TEST_UDID = '00000000-0000-1000-8000-0123456789AB';
export const TEST_SERIAL = 'C02TEST0MD6T';

/** The operator's MDM, answering with test-CA attestations of the Mac asked about. */
export function fakeMdm(report: { sip?: boolean; secureBoot?: string; thirdPartyKexts?: boolean; serialNumber?: string } = {}): DeviceAttestor & { asked: string[] } {
  return {
    asked: [],
    async attest(udid, nonce) {
      this.asked.push(udid);
      return testAppleCa.issue({ ...report, serialNumber: report.serialNumber ?? TEST_SERIAL, udid, nonce });
    },
  };
}

export interface TestMacOptions {
  poolUrl: string;
  services: string[];
  /** Fields the app reports other than a hardened Mac's. */
  report?: Partial<WorkerAttestation>;
  /** Answers `attest` frames with nothing, or signs them with another key. */
  silent?: boolean;
  forged?: boolean;
  /** Sends no attestation key: not a Mac the pool can challenge. */
  unkeyed?: boolean;
  models?: Record<string, string>;
  /** The worker's wallet, for a second connection of one worker. */
  wallet?: TestMac['wallet'];
}

/** The Mac app on the wire, as the pool sees it joining and being challenged. */
export class TestMac {
  readonly wallet: ReturnType<typeof Wallet.createRandom>;
  readonly encryptionKey = generateWorkerEncryptionKey();
  private readonly attestation = signingPair();
  report: Partial<WorkerAttestation>;
  welcomed = false;
  helloSent = false;
  /** The pinned models the challenge listed. */
  pins: Record<string, string> | undefined;
  closeCode: number | null = null;
  error = '';
  private ws: WebSocket | null = null;

  constructor(private readonly opts: TestMacOptions) {
    this.wallet = opts.wallet ?? Wallet.createRandom();
    this.report = opts.report ?? {};
  }

  get address(): string {
    return this.wallet.address.toLowerCase();
  }

  /** Replaces the services it offers, as the app does once a model loads. */
  offer(services: string[]): void {
    this.ws?.send(JSON.stringify({ t: 'services', services }));
  }

  private attest(nonce: string): WorkerAttestation {
    const statement = {
      v: 1 as const, teamId: 'H3M5BXXQR2', signingId: 'com.antseed.colony', cdhash: 'ab'.repeat(20), sip: true, hardenedRuntime: true,
      debuggerDenied: true, keyAppBound: true, os: 'macOS 26.2', serial: TEST_SERIAL, udid: TEST_UDID,
      issued: Math.floor(Date.now() / 1000), nonce, ...this.report,
    };
    const signer = this.opts.forged ? signingPair() : this.attestation;
    const signature = sign('sha256', Buffer.from(workerAttestationMessage(this.wallet.address, workerKeyHex(this.encryptionKey.publicKey), statement)), { key: signer.privateKey, dsaEncoding: 'der' });
    return { ...statement, signature: signature.toString('base64') };
  }

  start(): void {
    const ws = new WebSocket(this.opts.poolUrl);
    this.ws = ws;
    const key = workerKeyHex(this.encryptionKey.publicKey);
    const attestationKey = this.opts.unkeyed ? undefined : this.attestation.publicKey.toString('hex');
    ws.on('error', () => {});
    ws.on('close', (code) => { this.closeCode = code; });
    ws.on('message', async (data) => {
      const frame = parsePoolFrame(data.toString());
      const send = (out: unknown): void => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(out)); };
      if (frame?.t === 'challenge') {
        this.pins = frame.models;
        const expires = Math.floor(Date.now() / 1000) + 24 * 3600;
        send({
          t: 'hello',
          address: this.wallet.address,
          signature: await this.wallet.signMessage(workerAuthMessage(frame.pool, frame.nonce)),
          services: this.opts.services,
          maxConcurrency: 1,
          serveFree: true,
          encryption: {
            key, expires, certificate: await this.wallet.signMessage(workerKeyCertificateMessage(frame.seller, key, expires, attestationKey)),
            ...(attestationKey ? { attestationKey } : {}),
          },
          attestation: this.attest(frame.nonce),
          ...(this.opts.models ? { models: this.opts.models } : {}),
        });
        this.helloSent = true;
      } else if (frame?.t === 'attest') {
        if (!this.opts.silent) send({ t: 'attestation', attestation: this.attest(frame.nonce) });
      } else if (frame?.t === 'welcome') {
        this.welcomed = true;
      } else if (frame?.t === 'error') {
        this.error = frame.message;
      }
    });
  }

  stop(): void {
    this.ws?.close(1000);
  }
}
