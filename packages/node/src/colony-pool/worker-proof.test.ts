import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTestSealedSpark, TEST_PLATFORM_FILES } from './platform-attestation-testing.js';
import {
  beginWorkerProof,
  APPROVED_SPARK_BOOTS,
  WORKER_PROOF_MAX_AGE_S,
  WORKER_PROOF_REPLY_S,
  type WorkerProofTrust,
} from './worker-proof.js';

const spark = createTestSealedSpark();
const other = createTestSealedSpark();
const trust: WorkerProofTrust = { sealedSparks: [spark.reference], tpmRootCertificate: spark.rootPem };
const key = () => {
  const { x, y } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
};

describe('the worker proof gate', () => {
  const sealedKey = key();
  const hex = sealedKey.toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const subject = (k = hex) => ({ worker: `0x${'11'.repeat(20)}`, key: k, pool: `0x${'aa'.repeat(20)}`, expires: now + 3600, certificate: '0x' });
  const begin = () => beginWorkerProof(spark.claim, subject(), trust, now);

  it('accepts a sealed Spark proving the certified key, for a limited time', () => {
    const pending = begin();
    expect(pending.verify(spark.prove(pending.challenge, { serviceKey: sealedKey }), now))
      .toEqual({ validUntil: now + WORKER_PROOF_MAX_AGE_S, receiptKey: spark.signingKey });
  });

  it('ships no reference, so without one of the checker\'s own every worker is refused', () => {
    expect(APPROVED_SPARK_BOOTS).toEqual([]);
    expect(() => beginWorkerProof(spark.claim, subject(), {}, now)).toThrow(/no reference/);
  });

  it('refuses no claim, a self-reported one, and an unknown type', () => {
    for (const claim of [undefined, null, {}, { sip: true, hardenedRuntime: true }]) {
      expect(() => beginWorkerProof(claim, subject(), trust, now)).toThrow(/claims no proof/);
    }
    for (const type of ['mac-self-report', 'toString']) {
      expect(() => beginWorkerProof({ type, identity: {} }, subject(), trust, now)).toThrow(/unknown proof type/);
    }
  });

  it('refuses a genuine TPM whose chip no reference names', () => {
    // Its quote would be just as good as a Spark's: the chip is what says it is one.
    expect(() => beginWorkerProof(other.claim, subject(), trust, now)).toThrow(/not one a reference names/);
    const unpinned = { ...trust, sealedSparks: [{ ...spark.reference, chips: [] }] };
    expect(() => beginWorkerProof(spark.claim, subject(), unpinned, now)).toThrow(/not one a reference names/);
    const absent = { ...trust, sealedSparks: [{ ...spark.reference, chips: undefined as unknown as string[] }] };
    expect(() => beginWorkerProof(spark.claim, subject(), absent, now)).toThrow(/not one a reference names/);
  });

  it('refuses evidence for another key than the one the worker certified', () => {
    const pending = begin();
    expect(() => pending.verify(spark.prove(pending.challenge, { serviceKey: key() }), now)).toThrow(/another key/);
  });

  it('refuses the certified key when the machine recorded another at boot', () => {
    const pending = begin();
    const evidence = { ...spark.prove(pending.challenge, { serviceKey: key() }), serviceKey: hex };
    expect(() => pending.verify(evidence, now)).toThrow(/PCR 15/);
  });

  it('refuses a replayed answer, a late one, and a second answer', () => {
    const first = begin();
    const evidence = spark.prove(first.challenge, { serviceKey: sealedKey });
    expect(() => begin().verify(evidence, now)).toThrow(/inside the certified TPM|another nonce/);
    expect(() => first.verify(evidence, now + WORKER_PROOF_REPLY_S + 1)).toThrow(/stale challenge/);
    expect(() => first.verify(evidence, now)).toThrow(/already answered/);
  });

  it('refuses a machine that ran what the reference does not allow, and missing evidence', () => {
    const pending = begin();
    const evidence = spark.prove(pending.challenge, { serviceKey: sealedKey, files: [...TEST_PLATFORM_FILES, { path: '/usr/bin/example-spy', executed: true }] });
    expect(() => pending.verify(evidence, now)).toThrow(/unexpected programs/);
    expect(() => begin().verify(undefined, now)).toThrow(/no evidence/);
  });
});
