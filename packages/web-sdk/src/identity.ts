/**
 * Browser-side connection and SDP auth built on @antseed/protocol wire helpers.
 */

import { Wallet, sha256, type Signer } from 'ethers';
import {
  INTRO_AUTH_MAX_SKEW_MS,
  MSG_SIGNING_DOMAIN,
  buildConnectionAuthPayload,
  buildConnectionAuthPayloadV2,
  buildSdpAuthPayload,
  type ConnectionAuthEnvelope,
} from '@antseed/protocol/connection-auth';
import { toPeerId, type PeerId } from '@antseed/protocol/peer-id';
import { bytesToHex, verifyUtf8 } from '@antseed/protocol/signing';

export type { ConnectionAuthEnvelope };

const NONCE_BYTES = 16;
const NONCE_HEX_REGEX = /^[0-9a-f]{32}$/;
const SIG_HEX_REGEX = /^[0-9a-f]{130}$/;

function randomNonceHex(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

async function sha256Hex(data: string): Promise<string> {
  const encoded = new TextEncoder().encode(data);
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    return bytesToHex(new Uint8Array(digest));
  }
  return sha256(encoded).slice(2).toLowerCase();
}

export function signerFromPrivateKey(privateKeyHex: string): Wallet {
  const key = privateKeyHex.startsWith('0x') ? privateKeyHex : `0x${privateKeyHex}`;
  return new Wallet(key);
}

export async function peerIdOf(signer: Signer): Promise<PeerId> {
  return toPeerId((await signer.getAddress()).slice(2).toLowerCase());
}

export async function buildHelloEnvelope(
  signer: Signer,
  capabilities?: string[],
): Promise<ConnectionAuthEnvelope> {
  const peerId = await peerIdOf(signer);
  const ts = Date.now();
  const nonce = randomNonceHex();
  if (capabilities !== undefined) {
    const payload = buildConnectionAuthPayloadV2('hello', peerId, ts, nonce, capabilities, null);
    const sig = (await signer.signMessage(MSG_SIGNING_DOMAIN + payload)).slice(2).toLowerCase();
    return { peerId, ts, nonce, sig, v: 2 };
  }
  const payload = buildConnectionAuthPayload('hello', peerId, ts, nonce);
  const sig = (await signer.signMessage(MSG_SIGNING_DOMAIN + payload)).slice(2).toLowerCase();
  return { peerId, ts, nonce, sig };
}

export async function buildSdpAuthEnvelope(
  signer: Signer,
  descriptionType: string,
  sdp: string,
  nowMs = Date.now(),
): Promise<ConnectionAuthEnvelope> {
  const peerId = await peerIdOf(signer);
  const nonce = randomNonceHex();
  const payload = buildSdpAuthPayload(peerId, nowMs, nonce, descriptionType, await sha256Hex(sdp));
  const sig = (await signer.signMessage(MSG_SIGNING_DOMAIN + payload)).slice(2).toLowerCase();
  return { peerId, ts: nowMs, nonce, sig };
}

export class SdpNonceReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = INTRO_AUTH_MAX_SKEW_MS * 2,
    private readonly maxEntries = 1_024,
  ) {}

  has(peerId: PeerId, nonce: string, nowMs = Date.now()): boolean {
    const expiresAt = this.seen.get(`${peerId}:${nonce}`);
    return expiresAt !== undefined && expiresAt > nowMs;
  }

  checkAndRemember(peerId: PeerId, nonce: string, nowMs = Date.now()): boolean {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= nowMs) this.seen.delete(key);
    }
    const key = `${peerId}:${nonce}`;
    const existingExpiry = this.seen.get(key);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      return false;
    }
    this.seen.set(key, nowMs + this.ttlMs);
    if (this.seen.size > this.maxEntries) {
      const overflow = this.seen.size - this.maxEntries;
      let removed = 0;
      for (const oldestKey of this.seen.keys()) {
        this.seen.delete(oldestKey);
        if (++removed >= overflow) break;
      }
    }
    return true;
  }
}

export interface VerifySdpAuthOptions {
  auth: ConnectionAuthEnvelope | null | undefined;
  expectedPeerId: PeerId | string;
  descriptionType: string;
  sdp: string;
  nowMs?: number;
  maxSkewMs?: number;
  replayGuard?: SdpNonceReplayGuard;
}

export interface VerifySdpAuthResult {
  ok: boolean;
  peerId?: PeerId;
  reason?: string;
}

export async function verifySdpAuthEnvelope(
  options: VerifySdpAuthOptions,
): Promise<VerifySdpAuthResult> {
  const auth = options.auth;
  if (!auth || typeof auth !== 'object') {
    return { ok: false, reason: 'missing sdp auth envelope' };
  }

  let expectedPeerId: PeerId;
  try {
    expectedPeerId = toPeerId(options.expectedPeerId.toLowerCase());
  } catch {
    return { ok: false, reason: 'invalid expectedPeerId' };
  }

  let peerId: PeerId;
  try {
    if (typeof auth.peerId !== 'string') throw new Error('invalid peerId');
    peerId = toPeerId(auth.peerId);
  } catch {
    return { ok: false, reason: 'invalid peerId' };
  }
  if (peerId !== expectedPeerId) {
    return { ok: false, reason: 'sdp auth peerId does not match expected seller' };
  }

  const nowMs = options.nowMs ?? Date.now();
  const maxSkewMs = options.maxSkewMs ?? INTRO_AUTH_MAX_SKEW_MS;
  if (typeof auth.ts !== 'number' || !Number.isInteger(auth.ts)) {
    return { ok: false, reason: 'invalid timestamp' };
  }
  if (Math.abs(nowMs - auth.ts) > maxSkewMs) {
    return { ok: false, reason: 'timestamp outside allowed skew' };
  }
  if (typeof auth.nonce !== 'string' || !NONCE_HEX_REGEX.test(auth.nonce)) {
    return { ok: false, reason: 'invalid nonce format' };
  }
  if (typeof auth.sig !== 'string' || !SIG_HEX_REGEX.test(auth.sig)) {
    return { ok: false, reason: 'invalid signature format' };
  }
  if (options.replayGuard?.has(peerId, auth.nonce, nowMs)) {
    return { ok: false, reason: 'replayed sdp auth nonce' };
  }

  const payload = buildSdpAuthPayload(
    peerId,
    auth.ts,
    auth.nonce,
    options.descriptionType,
    await sha256Hex(options.sdp),
  );
  if (!verifyUtf8(peerId, payload, auth.sig)) {
    return { ok: false, reason: 'sdp signature verification failed' };
  }
  // Record the nonce only after signature verification succeeds so forged frames cannot pollute the cache.
  if (options.replayGuard && !options.replayGuard.checkAndRemember(peerId, auth.nonce, nowMs)) {
    return { ok: false, reason: 'replayed sdp auth nonce' };
  }

  return { ok: true, peerId };
}
