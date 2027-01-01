import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deviceAttestationChallenge, deviceAttestationNonce } from './apple-attestation.js';
import { createTestAppleCa, type TestDeviceAttestationOptions } from './apple-attestation-testing.js';
import { workerAttestationMessage, type WorkerAttestation } from './worker-attestation.js';
import { APPLE_MAC_PROOF, beginWorkerProof } from './worker-proof.js';

const ca = createTestAppleCa();
const point = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, hex: `04${Buffer.from(x!, 'base64url').toString('hex')}${Buffer.from(y!, 'base64url').toString('hex')}` };
};
const UDID = '00000000-0000-1000-8000-0123456789AB';
const SERIAL = 'C02TEST0MD6T';

describe('the Mac proof: Apple\'s device attestation and the app\'s hardening, both', () => {
  const now = Math.floor(Date.now() / 1000);
  const attestationKey = point();
  const subject = {
    worker: `0x${'22'.repeat(20)}`, key: point().hex, attestationKey: attestationKey.hex,
    pool: `0x${'aa'.repeat(20)}`, expires: now + 3600, certificate: '0x',
  };
  const trust = { deviceAttestationRoots: [ca.rootPem] };
  const claim = { type: APPLE_MAC_PROOF, identity: { attestationKey: attestationKey.hex } };

  const attestation = (nonce: string, report: Partial<WorkerAttestation> = {}, signer = attestationKey): WorkerAttestation => {
    const statement = {
      v: 1 as const, teamId: 'H3M5BXXQR2', signingId: 'com.antseed.colony', cdhash: 'ab'.repeat(20), sip: true, hardenedRuntime: true,
      debuggerDenied: true, keyAppBound: true, os: 'macOS 26.2', serial: SERIAL, udid: UDID, issued: now, nonce, ...report,
    };
    const signature = sign('sha256', Buffer.from(workerAttestationMessage(subject.worker, subject.key, statement)), { key: signer.privateKey, dsaEncoding: 'der' });
    return { ...statement, signature: signature.toString('base64') };
  };
  const device = (opts: Partial<TestDeviceAttestationOptions> = {}, of = subject) => {
    const challenge = deviceAttestationChallenge(of, UDID);
    return { challenge, chain: ca.issue({ serialNumber: SERIAL, udid: UDID, nonce: deviceAttestationNonce(of, challenge), ...opts }) };
  };
  const answer = (evidence: (nonce: string) => unknown, at = now) => {
    const pending = beginWorkerProof(claim, subject, trust, now);
    return pending.verify(evidence(pending.challenge['nonce']!), at);
  };

  it('accepts a hardened Mac Apple attests, bound to the worker\'s keys', () => {
    expect(answer((nonce) => ({ attestation: attestation(nonce), device: device() })).validUntil).toBeGreaterThan(now);
  });

  it('never accepts the app\'s own report alone', () => {
    expect(() => answer((nonce) => ({ attestation: attestation(nonce) }))).toThrow(/Apple does not attest/);
  });

  it('never accepts Apple\'s attestation alone', () => {
    expect(() => answer(() => ({ device: device() }))).toThrow(/no attestation from the app/);
  });

  it.each([
    ['SIP off', { sip: false }], ['no hardened runtime', { hardenedRuntime: false }], ['an unprotected engine or debugger', { debuggerDenied: false }],
    ['a key not bound to the app', { keyAppBound: false }], ['an unsigned build', { teamId: null }],
  ])('refuses a Mac reporting %s', (_name, report) => {
    expect(() => answer((nonce) => ({ attestation: attestation(nonce, report), device: device() }))).toThrow(/not hardened/);
  });

  it.each<[string, Partial<TestDeviceAttestationOptions>, RegExp]>([
    ['SIP off', { sip: false }, /SIP/],
    ['reduced Secure Boot', { secureBoot: 'Reduced Security' }, /Secure Boot/],
    ['third-party kernel extensions', { thirdPartyKexts: true }, /kernel extension/],
    ['another Mac', { serialNumber: 'SOMEONEELSE1' }, /another Mac/],
  ])('refuses when Apple attests %s', (_name, opts, reason) => {
    expect(() => answer((nonce) => ({ attestation: attestation(nonce), device: device(opts) }))).toThrow(reason);
  });

  it('refuses Apple\'s answer for another key than the one to encrypt to', () => {
    const other = { ...subject, key: point().hex };
    expect(() => answer((nonce) => ({ attestation: attestation(nonce), device: device({}, other) }))).toThrow(/another challenge/);
  });

  it('refuses a report for another challenge, by another key, and an Apple root it does not trust', () => {
    expect(() => answer(() => ({ attestation: attestation('00'.repeat(32)), device: device() }))).toThrow(/another challenge/);
    expect(() => answer((nonce) => ({ attestation: attestation(nonce, {}, point()), device: device() }))).toThrow(/signature/);
    const pending = beginWorkerProof(claim, subject, {}, now);
    expect(() => pending.verify({ attestation: attestation(pending.challenge['nonce']!), device: device() }, now)).toThrow(/chain to Apple/);
  });

  it('refuses a claim naming another attestation key than the certified one', () => {
    expect(() => beginWorkerProof({ type: APPLE_MAC_PROOF, identity: { attestationKey: point().hex } }, subject, trust, now))
      .toThrow(/no attestation key/);
    expect(() => beginWorkerProof(claim, { ...subject, attestationKey: undefined }, trust, now)).toThrow(/no attestation key/);
  });
});
