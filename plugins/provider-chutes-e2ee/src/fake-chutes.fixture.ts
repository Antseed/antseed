import crypto, { createCipheriv, createDecipheriv, createPublicKey, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { GpuVerifyFn } from '@antseed/antseed-verifier';
import { CHUTE_ID, CONFIG_ID, chutesInstance, verifyChutesQuote } from '../../../packages/antseed-verifier/src/chutes-evidence.fixture.js';

/** Test-only: Chutes' API and the instances behind it, with real encryption. The server's half is written out here, not taken from crypto.ts. */

export { CHUTE_ID, CONFIG_ID, verifyChutesQuote };
export const MODEL = 'example/Model-TEE';
export const API_KEY = 'cpk-test-key';
export const API_BASE = 'https://api.chutes.ai';
export const passGpu: GpuVerifyFn = async () => ({ ok: true, detail: 'stub' });

const mlKem = crypto as unknown as {
  encapsulate(key: KeyObject): { sharedKey: Buffer; ciphertext: Buffer };
  decapsulate(key: KeyObject, ciphertext: Uint8Array): Buffer;
  generateKeyPairSync(type: 'ml-kem-768'): { publicKey: KeyObject; privateKey: KeyObject };
};

const hkdf = (secret: Uint8Array, ct: Uint8Array, info: string): Buffer => Buffer.from(hkdfSync('sha256', secret, ct.subarray(0, 16), info, 32));

export function seal(key: Buffer, plaintext: Uint8Array | string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function open(key: Buffer, sealed: Buffer): Buffer {
  const decipher = createDecipheriv('chacha20-poly1305', key, sealed.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
}

/** An instance's E2E key pair. */
export function instanceKeys(): { e2ePubkey: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = mlKem.generateKeyPairSync('ml-kem-768');
  return { e2ePubkey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-1184).toString('base64'), privateKey };
}

/** What the instance reads of an encrypted request. */
export function openRequest(blob: Buffer, privateKey: KeyObject): Record<string, unknown> {
  const ct = blob.subarray(0, 1088);
  return JSON.parse(gunzipSync(open(hkdf(mlKem.decapsulate(privateKey, ct), ct, 'e2e-req-v1'), blob.subarray(1088))).toString('utf8')) as Record<string, unknown>;
}

function encapsulateTo(responsePk: unknown, info: string): { ct: Buffer; key: Buffer } {
  const der = Buffer.concat([Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex'), Buffer.from(responsePk as string, 'base64')]);
  const { sharedKey, ciphertext } = mlKem.encapsulate(createPublicKey({ key: der, format: 'der', type: 'spki' }));
  return { ct: ciphertext, key: hkdf(sharedKey, ciphertext, info) };
}

export function sealResponse(responsePk: unknown, plaintext: Uint8Array | string): Buffer {
  const { ct, key } = encapsulateTo(responsePk, 'e2e-resp-v1');
  return Buffer.concat([ct, seal(key, gzipSync(plaintext))]);
}

/** The `e2e_init` event of a stream, and what encrypts each of its chunks. */
export function sealStream(responsePk: unknown): { init: string; chunk: (plaintext: string) => string } {
  const { ct, key } = encapsulateTo(responsePk, 'e2e-stream-v1');
  const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  return { init: event({ e2e_init: ct.toString('base64') }), chunk: (plaintext) => event({ e2e: seal(key, plaintext).toString('base64') }) };
}

export interface FakeInstance {
  id: string;
  keys: ReturnType<typeof instanceKeys>;
  version: string;
  /** The key `/e2e/instances` lists, when it is not the instance's own. */
  listedPubkey?: string;
}

export function fakeInstance(id = 'instance-1', version = '1.6.2'): FakeInstance {
  return { id, version, keys: instanceKeys() };
}

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: Buffer;
  redirect: string | undefined;
  signal: AbortSignal | undefined;
}

export class FakeChutes {
  readonly calls: Call[] = [];
  instances: FakeInstance[] = [fakeInstance()];
  tee = true;
  /** What `/chutes/` lists instead of the one chute. */
  lookupItems: unknown[] | undefined;
  noncesPerListing = 2;
  /** Left out of the listing when undefined. */
  nonceExpiresIn: unknown = 55;
  /** A status to answer chute-wide evidence with, instead of the evidence. */
  chuteEvidenceStatus = 200;
  chuteEvidenceHeaders: Record<string, string> = {};
  /** Answers one instance's evidence request, when it returns something. */
  instanceEvidence: (id: string, call: Call) => Response | Promise<Response> | undefined = () => undefined;
  /** Instances chute-wide evidence leaves out. */
  readonly startedSince = new Set<string>();
  /** Changes an instance's evidence on its way out. */
  tamper: (raw: Record<string, unknown>) => Record<string, unknown> = (raw) => raw;
  /** The requests the instances decrypted. */
  readonly payloads: Record<string, unknown>[] = [];
  /** Answers `/e2e/invoke` before the instance gets the request, when it returns something. */
  refuse: (call: Call) => Response | undefined = () => undefined;
  answer: (payload: Record<string, unknown>) => Response = (payload) =>
    new Response(new Uint8Array(sealResponse(payload['e2e_response_pk'], '{"ok":true}')));
  private _issued = 0;

  count(part: string): number {
    return this.calls.filter((call) => call.url.pathname.includes(part)).length;
  }

  get invokes(): Call[] {
    return this.calls.filter((call) => call.url.pathname === '/e2e/invoke');
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const body = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(input)), headers: new Headers(init?.headers), body, redirect: init?.redirect, signal: init?.signal ?? undefined };
    this.calls.push(call);
    if (call.headers.get('authorization') !== `Bearer ${API_KEY}`) return Response.json({ detail: 'Unauthorized' }, { status: 401 });
    const path = call.url.pathname;
    if (path === '/chutes/' && this.lookupItems) return Response.json({ items: this.lookupItems });
    if (path === '/chutes/') return Response.json({ items: [{ name: `${MODEL}-other`, chute_id: 'other', tee: true }, { name: MODEL, chute_id: CHUTE_ID, tee: this.tee }] });
    if (path === `/e2e/instances/${CHUTE_ID}`) return this._list();
    const nonce = new Uint8Array(Buffer.from(call.url.searchParams.get('nonce') ?? '', 'hex'));
    if (path === `/chutes/${CHUTE_ID}/evidence`) {
      if (this.chuteEvidenceStatus !== 200) return new Response('{}', { status: this.chuteEvidenceStatus, headers: this.chuteEvidenceHeaders });
      return Response.json({ evidence: this.instances.filter(({ id }) => !this.startedSince.has(id)).map((instance) => this._evidence(instance, nonce)) });
    }
    const asked = this.instances.find(({ id }) => path === `/instances/${id}/evidence`);
    if (asked) return await this.instanceEvidence(asked.id, call) ?? Response.json(this._evidence(asked, nonce));
    if (path === '/e2e/invoke') return this._invoke(call);
    return new Response('{}', { status: 404 });
  };

  private _list(): Response {
    return Response.json({
      ...(this.nonceExpiresIn !== undefined ? { nonce_expires_in: this.nonceExpiresIn } : {}),
      instances: this.instances.map(({ id, keys, listedPubkey }) => ({
        instance_id: id,
        e2e_pubkey: listedPubkey ?? keys.e2ePubkey,
        config_id: CONFIG_ID,
        nonces: Array.from({ length: this.noncesPerListing }, () => `nonce-${(this._issued += 1)}`),
      })),
    });
  }

  private _evidence({ id, keys, version }: FakeInstance, nonce: Uint8Array): Record<string, unknown> {
    return this.tamper(chutesInstance(version, nonce, { e2ePubkey: keys.e2ePubkey, instanceId: id }).raw);
  }

  private _invoke(call: Call): Response {
    const refused = this.refuse(call);
    if (refused) return refused;
    const instance = this.instances.find(({ id }) => id === call.headers.get('x-instance-id'))!;
    const payload = openRequest(call.body, instance.keys.privateKey);
    this.payloads.push(payload);
    return this.answer(payload);
  }
}
