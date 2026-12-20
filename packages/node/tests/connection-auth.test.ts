import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { toPeerId } from '../src/types/peer.js';
import { bytesToHex } from '../src/utils/hex.js';
import {
  NonceReplayGuard,
  buildConnectionAuthEnvelope,
  buildSdpAuthEnvelope,
  verifyConnectionAuthEnvelope,
  verifySdpAuthEnvelope,
} from '../src/p2p/connection-auth.js';
import type { Identity } from '../src/p2p/identity.js';

function createIdentity(): Identity {
  const privateKey = randomBytes(32);
  const wallet = new Wallet('0x' + bytesToHex(privateKey));
  const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
  return { peerId, privateKey, wallet };
}

describe('connection-auth', () => {
  it('accepts valid signed intro auth', () => {
    const { peerId, wallet } = createIdentity();
    const nowMs = 1_700_000_000_000;
    const auth = buildConnectionAuthEnvelope('intro', peerId, wallet, nowMs);

    const result = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth,
      nowMs,
    });

    expect(result.ok).toBe(true);
    expect(result.peerId).toBe(peerId);
  });

  it('rejects payload type mismatch', () => {
    const { peerId, wallet } = createIdentity();
    const nowMs = 1_700_000_000_000;
    const auth = buildConnectionAuthEnvelope('intro', peerId, wallet, nowMs);

    const result = verifyConnectionAuthEnvelope({
      type: 'hello',
      auth,
      nowMs,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('signature');
  });

  it('rejects stale auth timestamps', () => {
    const { peerId, wallet } = createIdentity();
    const auth = buildConnectionAuthEnvelope('hello', peerId, wallet, 1_000);

    const result = verifyConnectionAuthEnvelope({
      type: 'hello',
      auth,
      nowMs: 100_000,
      maxSkewMs: 30_000,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('timestamp');
  });

  it('rejects replayed nonces when replay guard is enabled', () => {
    const { peerId, wallet } = createIdentity();
    const guard = new NonceReplayGuard();
    const nowMs = 1_700_000_000_000;
    const auth = buildConnectionAuthEnvelope('intro', peerId, wallet, nowMs);

    const first = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth,
      nowMs,
      replayGuard: guard,
    });
    const second = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth,
      nowMs,
      replayGuard: guard,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(second.reason).toContain('replayed');
  });

  it('does not evict accepted intro nonces when flooded with invalid intro signatures', () => {
    const { peerId, wallet } = createIdentity();
    const attacker = createIdentity();
    const maxEntries = 16;
    const guard = new NonceReplayGuard(60_000, maxEntries);
    const nowMs = 1_700_000_000_000;

    const validAuth = buildConnectionAuthEnvelope('intro', peerId, wallet, nowMs);
    const accepted = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth: validAuth,
      nowMs,
      replayGuard: guard,
    });
    expect(accepted.ok).toBe(true);

    for (let i = 0; i < maxEntries + 50; i++) {
      const forgedNonce = (i + 1).toString(16).padStart(32, '0');
      const forged = verifyConnectionAuthEnvelope({
        type: 'intro',
        auth: {
          peerId: attacker.peerId,
          ts: nowMs,
          nonce: forgedNonce,
          sig: validAuth.sig,
        },
        nowMs,
        replayGuard: guard,
      });
      expect(forged.ok).toBe(false);
      expect(forged.reason).toBe('signature verification failed');
      expect(guard.has(attacker.peerId, forgedNonce, nowMs)).toBe(false);
    }

    const replayed = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth: validAuth,
      nowMs,
      replayGuard: guard,
    });
    expect(replayed.ok).toBe(false);
    expect(replayed.reason).toBe('replayed intro auth nonce');
  });

  it('does not evict accepted sdp nonces when flooded with invalid sdp signatures', () => {
    const { peerId, wallet } = createIdentity();
    const maxEntries = 16;
    const guard = new NonceReplayGuard(60_000, maxEntries);
    const nowMs = 1_700_000_000_000;
    const sdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC\r\n';

    const validAuth = buildSdpAuthEnvelope(peerId, wallet, 'offer', sdp, nowMs);
    const accepted = verifySdpAuthEnvelope({
      auth: validAuth,
      expectedPeerId: peerId,
      descriptionType: 'offer',
      sdp,
      nowMs,
      replayGuard: guard,
    });
    expect(accepted.ok).toBe(true);

    for (let i = 0; i < maxEntries + 50; i++) {
      const forgedNonce = (i + 1).toString(16).padStart(32, '0');
      const forged = verifySdpAuthEnvelope({
        auth: {
          peerId,
          ts: nowMs,
          nonce: forgedNonce,
          sig: validAuth.sig,
        },
        expectedPeerId: peerId,
        descriptionType: 'offer',
        sdp,
        nowMs,
        replayGuard: guard,
      });
      expect(forged.ok).toBe(false);
      expect(forged.reason).toBe('sdp signature verification failed');
      expect(guard.has(peerId, forgedNonce, nowMs)).toBe(false);
    }

    const replayed = verifySdpAuthEnvelope({
      auth: validAuth,
      expectedPeerId: peerId,
      descriptionType: 'offer',
      sdp,
      nowMs,
      replayGuard: guard,
    });
    expect(replayed.ok).toBe(false);
    expect(replayed.reason).toBe('replayed sdp auth nonce');
  });

  it('does not record nonces from forged intro or sdp envelopes before legitimate delivery', () => {
    const { peerId, wallet } = createIdentity();
    const guard = new NonceReplayGuard();
    const nowMs = 1_700_000_000_000;
    const sdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC\r\n';

    const validIntro = buildConnectionAuthEnvelope('intro', peerId, wallet, nowMs);
    const badIntroSig = `${validIntro.sig.startsWith('0') ? '1' : '0'}${validIntro.sig.slice(1)}`;

    const forgedIntro = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth: { ...validIntro, sig: badIntroSig },
      nowMs,
      replayGuard: guard,
    });
    expect(forgedIntro.ok).toBe(false);
    expect(forgedIntro.reason).toBe('signature verification failed');
    expect(guard.has(peerId, validIntro.nonce, nowMs)).toBe(false);

    const acceptedIntro = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth: validIntro,
      nowMs,
      replayGuard: guard,
    });
    expect(acceptedIntro.ok).toBe(true);

    const replayedIntro = verifyConnectionAuthEnvelope({
      type: 'intro',
      auth: validIntro,
      nowMs,
      replayGuard: guard,
    });
    expect(replayedIntro.ok).toBe(false);
    expect(replayedIntro.reason).toBe('replayed intro auth nonce');

    const validSdp = buildSdpAuthEnvelope(peerId, wallet, 'answer', sdp, nowMs);
    const badSdpSig = `${validSdp.sig.startsWith('0') ? '1' : '0'}${validSdp.sig.slice(1)}`;

    const forgedSdp = verifySdpAuthEnvelope({
      auth: { ...validSdp, sig: badSdpSig },
      expectedPeerId: peerId,
      descriptionType: 'answer',
      sdp,
      nowMs,
      replayGuard: guard,
    });
    expect(forgedSdp.ok).toBe(false);
    expect(forgedSdp.reason).toBe('sdp signature verification failed');
    expect(guard.has(peerId, validSdp.nonce, nowMs)).toBe(false);

    const acceptedSdp = verifySdpAuthEnvelope({
      auth: validSdp,
      expectedPeerId: peerId,
      descriptionType: 'answer',
      sdp,
      nowMs,
      replayGuard: guard,
    });
    expect(acceptedSdp.ok).toBe(true);

    const replayedSdp = verifySdpAuthEnvelope({
      auth: validSdp,
      expectedPeerId: peerId,
      descriptionType: 'answer',
      sdp,
      nowMs,
      replayGuard: guard,
    });
    expect(replayedSdp.ok).toBe(false);
    expect(replayedSdp.reason).toBe('replayed sdp auth nonce');
  });

  it('supports read-only has checks, expiry, and backward-compatible checkAndRemember', () => {
    const { peerId } = createIdentity();
    const guard = new NonceReplayGuard(1_000, 2);
    const n1 = '00000000000000000000000000000001';
    const n2 = '00000000000000000000000000000002';
    const n3 = '00000000000000000000000000000003';

    expect(guard.has(peerId, n1, 100)).toBe(false);
    expect(guard.checkAndRemember(peerId, n1, 100)).toBe(true);
    expect(guard.has(peerId, n1, 100)).toBe(true);
    expect(guard.checkAndRemember(peerId, n1, 100)).toBe(false);

    // Expired nonce is no longer considered active and can be re-recorded.
    expect(guard.has(peerId, n1, 1_100)).toBe(false);
    expect(guard.checkAndRemember(peerId, n1, 1_100)).toBe(true);

    // Valid nonces still honor maxEntries FIFO eviction.
    guard.remember(peerId, n2, 1_100);
    guard.remember(peerId, n3, 1_100);
    expect(guard.has(peerId, n1, 1_100)).toBe(false);
    expect(guard.has(peerId, n2, 1_100)).toBe(true);
    expect(guard.has(peerId, n3, 1_100)).toBe(true);
  });
});
