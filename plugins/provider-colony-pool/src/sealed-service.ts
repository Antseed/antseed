import { connect, isIPv4 } from 'node:net';
import { decodeBody, encodeBody, MAX_BUFFERED_RESPONSE_BYTES } from './protocol.js';

/**
 * A sealed inference service (github.com/Antseed/spark-seal): it holds the only
 * decryption key, opens buyers' requests and seals the answers itself, so a
 * worker in front of it relays ciphertext. It speaks JSON lines over TCP, one
 * request a connection.
 */
export interface SealedService {
  /**
   * Its public encryption key and the key it signs usage receipts with
   * (uncompressed P-256, lowercase hex), new each boot, and whether it can serve.
   */
  key(): Promise<{ key: string; signingKey: string; serving: boolean }>;
  /** The public identity of its machine's TPM, for a challenge to be made for (the `sealed-spark` proof). */
  identity(): Promise<{ ekCertificate: string; akPublic: string }>;
  /**
   * Its machine's evidence in answer to a checker's challenge: a TPM quote,
   * the program log and the key recorded at boot. Passed on unread: whoever
   * made the challenge verifies it.
   */
  attest(challenge: { nonce: string; credential: string }): Promise<Record<string, unknown>>;
  /**
   * Runs one sealed request: `accepted` once it could open it, then `start` and
   * the sealed answer. Ends only after a whole answer; anything else throws.
   */
  serve(request: SealedServiceRequest, signal: AbortSignal): AsyncIterable<SealedServiceEvent>;
}

export interface SealedServiceRequest {
  /** The worker the request is sealed to, as the answer names it. */
  worker: string;
  /** The service key the worker certified: a service that has another since (a reboot) refuses. */
  key: string;
  /** A pool's own check, which the service keeps tiny. */
  check: boolean;
  /** The sealed request body. */
  body: Uint8Array;
}

export type SealedServiceEvent =
  | { type: 'accepted' }
  | { type: 'start'; status: number; contentType: string }
  | { type: 'data'; data: Uint8Array };

/** The largest line: the largest buffered answer the pool passes on, in base64, and the JSON around it. */
const MAX_LINE_CHARS = Math.ceil(MAX_BUFFERED_RESPONSE_BYTES / 3) * 4 + 1024;
const KEY_TIMEOUT_MS = 10_000;
/** A TPM quote, retaken until it matches, and a program log of a few MB. */
const ATTEST_TIMEOUT_MS = 50_000;
const PUBLIC_KEY = /^04[0-9a-f]{128}$/;
/**
 * The version of the service's JSON lines this worker speaks (spark-seal's
 * `verify.PROTOCOL`). Every request names it, and a service of another version
 * answers `unsupported_version` before acting on anything.
 */
export const SEALED_SERVICE_PROTOCOL = 3;

/**
 * The service at `address` (`host:port`), which must be on this machine. Its
 * key answer is not authenticated and the worker certifies whatever it says, so
 * it is never read over a network: a service elsewhere is reached through an
 * authenticated tunnel (`ssh -L`). That keeps out whoever is on the network, not
 * another program on either end, and is no evidence that the key is sealed.
 */
export function sealedService(address: string): SealedService {
  const url = new URL(`tcp://${address}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port);
  if (!host || !port || url.pathname || url.username) throw new Error(`The sealed service address must be host:port, not ${address}`);
  if (host !== 'localhost' && host !== '::1' && !(isIPv4(host) && host.startsWith('127.'))) {
    throw new Error(`The sealed service must be on this machine (localhost, 127.0.0.1 or [::1]), not ${host}: reach another through an authenticated tunnel such as ssh -L`);
  }

  // Never asks the resolver, which could point the name at another machine.
  const target = host === 'localhost' ? '127.0.0.1' : host;

  async function* lines(request: Record<string, unknown>, signal: AbortSignal): AsyncGenerator<Record<string, unknown>> {
    const socket = connect({ host: target, port, signal });
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ ...request, v: SEALED_SERVICE_PROTOCOL })}\n`);
    try {
      let buffered = '';
      for await (const chunk of socket) {
        // Only the new chunk can hold the line's end: a long line is not searched again with each one.
        let searchFrom = buffered.length;
        buffered += chunk as string;
        while (true) {
          const end = buffered.indexOf('\n', searchFrom);
          if ((end === -1 ? buffered.length : end) > MAX_LINE_CHARS) throw new Error('The sealed service sent an oversized line');
          if (end === -1) break;
          const reply = JSON.parse(buffered.slice(0, end)) as Record<string, unknown>;
          buffered = buffered.slice(end + 1);
          searchFrom = 0;
          if (reply['error'] === 'unsupported_version') {
            throw new Error(`The sealed service speaks protocol ${String(reply['v'])}, this worker ${SEALED_SERVICE_PROTOCOL}: update them together`);
          }
          if (typeof reply['error'] === 'string') throw new Error('The sealed service refused the request');
          yield reply;
        }
      }
    } finally {
      // Also when the caller stops early: the service then stops the engine.
      socket.destroy();
    }
  }

  return {
    async key() {
      for await (const reply of lines({ op: 'key' }, AbortSignal.timeout(KEY_TIMEOUT_MS))) {
        const { serviceKey, signingKey, serving } = reply;
        if (typeof serviceKey !== 'string' || !PUBLIC_KEY.test(serviceKey) || typeof signingKey !== 'string' || !PUBLIC_KEY.test(signingKey)) break;
        return { key: serviceKey, signingKey, serving: serving === true };
      }
      throw new Error('The sealed service sent no key');
    },
    async identity() {
      for await (const reply of lines({ op: 'identity' }, AbortSignal.timeout(KEY_TIMEOUT_MS))) {
        const { ekCertificate, akPublic } = reply;
        if (typeof ekCertificate !== 'string' || typeof akPublic !== 'string') break;
        return { ekCertificate, akPublic };
      }
      throw new Error('The sealed service sent no identity');
    },
    async attest({ nonce, credential }) {
      for await (const reply of lines({ op: 'attest', nonce, credential }, AbortSignal.timeout(ATTEST_TIMEOUT_MS))) return reply;
      throw new Error('The sealed service sent no evidence');
    },
    async *serve({ worker, key, check, body }, signal) {
      for await (const reply of lines({ op: 'e2e', worker, key, check, body: encodeBody(body) }, signal)) {
        const { accepted, status, contentType, data, end } = reply;
        if (accepted === true) yield { type: 'accepted' };
        else if (typeof status === 'number' && typeof contentType === 'string') yield { type: 'start', status, contentType };
        else if (typeof data === 'string') yield { type: 'data', data: decodeBody(data) };
        else if (end === true) return;
        else throw new Error('The sealed service sent an unknown reply');
      }
      throw new Error('The sealed service cut the answer off');
    },
  };
}
