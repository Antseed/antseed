/**
 * Connection auth envelope: the signed `intro`/`hello` line that opens every
 * transport connection. Signatures are EIP-191 personal-sign over
 * MSG_SIGNING_DOMAIN + buildConnectionAuthPayload(...). Verification lives in
 * @antseed/node and @antseed/web-sdk; this module provides the wire format and
 * shared NonceReplayGuard.
 */

export type InitialWireType = 'intro' | 'hello';

export interface ConnectionAuthEnvelope {
  peerId: string;
  ts: number;
  nonce: string;
  sig: string;
  /**
   * Payload version. v2 signatures also cover the wire capabilities and enc
   * public key (buildConnectionAuthPayloadV2), so stripping or tampering with
   * either — or with this marker — breaks the signature. Absent = legacy v1.
   */
  v?: 2;
}

export interface HelloMessage {
  type: 'hello';
  auth: ConnectionAuthEnvelope;
  capabilities?: string[];
}

export type RtcSignal<DescriptionType extends string = string> =
  | {
      type: 'sdp';
      sdp: string;
      descriptionType: DescriptionType;
      /** transport.signed-sdp.v1 envelope; absent on legacy peers. */
      auth?: ConnectionAuthEnvelope;
    }
  | {
      type: 'candidate';
      candidate: string;
      mid: string;
    };

/** Domain prefix for EIP-191 message signing (see signUtf8 in @antseed/node). */
export const MSG_SIGNING_DOMAIN = 'antseed-msg-v1:';

export const INTRO_AUTH_MAX_SKEW_MS = 30_000;
const MAX_REFUSAL_REASON_LEN = 256;

/** Parse a `{ type: 'refused', reason? }` signaling message, truncating long reasons. */
export function parseSignalingRefusal(message: unknown): { reason: string | undefined } | null {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const { type, reason } = message as { type?: unknown; reason?: unknown };
  if (type !== 'refused') return null;
  return { reason: typeof reason === 'string' ? reason.slice(0, MAX_REFUSAL_REASON_LEN) : undefined };
}

/** Bounded TTL cache tracking recently seen auth nonces per peer. */
export class NonceReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = INTRO_AUTH_MAX_SKEW_MS * 2,
    private readonly maxEntries = 20_000,
  ) {}

  has(peerId: string, nonce: string, nowMs = Date.now()): boolean {
    const expiresAt = this.seen.get(`${peerId}:${nonce}`);
    return expiresAt !== undefined && expiresAt > nowMs;
  }

  remember(peerId: string, nonce: string, nowMs = Date.now()): void {
    this.evictExpired(nowMs);
    const key = `${peerId}:${nonce}`;
    this.seen.delete(key);
    this.seen.set(key, nowMs + this.ttlMs);
    if (this.seen.size > this.maxEntries) {
      const overflow = this.seen.size - this.maxEntries;
      let removed = 0;
      for (const oldestKey of this.seen.keys()) {
        this.seen.delete(oldestKey);
        if (++removed >= overflow) break;
      }
    }
  }

  checkAndRemember(peerId: string, nonce: string, nowMs = Date.now()): boolean {
    if (this.has(peerId, nonce, nowMs)) {
      return false;
    }
    this.remember(peerId, nonce, nowMs);
    return true;
  }

  private evictExpired(nowMs: number): void {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= nowMs) this.seen.delete(key);
    }
  }
}

export function buildConnectionAuthPayload(
  type: InitialWireType,
  peerId: string,
  ts: number,
  nonce: string,
): string {
  return `${type}|${peerId}|${ts}|${nonce}`;
}

/**
 * v2 payload: binds the advertised capabilities and enc public key ('-' when
 * absent). Capabilities are JSON-encoded — an unambiguous canonical form, so
 * no two distinct arrays (or array/merged-string confusions) share a payload.
 */
export function buildConnectionAuthPayloadV2(
  type: InitialWireType,
  peerId: string,
  ts: number,
  nonce: string,
  capabilities: string[],
  encPub: string | null,
): string {
  return `${type}|${peerId}|${ts}|${nonce}|caps=${JSON.stringify(capabilities)}|enc=${encPub ?? '-'}`;
}

/**
 * Signed-SDP payload (transport.signed-sdp.v1). Signing the SDP hash binds
 * the DTLS fingerprint it contains to the peer's wallet identity.
 */
export function buildSdpAuthPayload(
  peerId: string,
  ts: number,
  nonce: string,
  descriptionType: string,
  sdpSha256Hex: string,
): string {
  return `sdp|${peerId}|${ts}|${nonce}|${descriptionType}|${sdpSha256Hex}`;
}

/**
 * TCP encryption handshake (transport.tcp-enc.v1): the `intro` line carries a
 * signed ephemeral X25519 key bound to the intro's ts/nonce; the responder's
 * `enc-ack` signature also covers the initiator's nonce for freshness and
 * mutual authentication.
 */
export interface TcpEncOffer {
  /** Ephemeral X25519 public key, 32 bytes hex. */
  pub: string;
  /** Wallet signature over buildTcpEncInitPayload(...). */
  sig: string;
}

export interface TcpEncAckMessage {
  type: 'enc-ack';
  peerId: string;
  ts: number;
  nonce: string;
  /** Responder's ephemeral X25519 public key, 32 bytes hex. */
  pub: string;
  /** Wallet signature over buildTcpEncAckPayload(...). */
  sig: string;
}

export function buildTcpEncInitPayload(
  peerId: string,
  ts: number,
  nonce: string,
  pubHex: string,
): string {
  return `enc-init|${peerId}|${ts}|${nonce}|${pubHex}`;
}

export function buildTcpEncAckPayload(
  peerId: string,
  ts: number,
  nonce: string,
  pubHex: string,
  initiatorNonce: string,
): string {
  return `enc-ack|${peerId}|${ts}|${nonce}|${pubHex}|${initiatorNonce}`;
}
