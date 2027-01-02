import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  makeCredential,
  verifyPlatformEvidence,
  type PlatformChallenge,
  type PlatformEvidence,
  type PlatformReference,
} from '../src/colony-pool/platform-attestation.js';

/** Produced by a software TPM and tpm2-tools: see fixtures/swtpm-platform/README.md. */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/swtpm-platform/evidence.json', import.meta.url), 'utf8')) as {
  capturedAt: number;
  rootCertificate: string;
  challenge: PlatformChallenge;
  evidence: PlatformEvidence;
  reference: PlatformReference;
};

describe('sealed platform attestation against a software TPM', () => {
  const { challenge, evidence, reference, rootCertificate, capturedAt: now } = fixture;

  it('accepts its activation, quote, certificates and log', () => {
    expect(verifyPlatformEvidence(evidence, { challenge, reference, rootCertificate, now })).toEqual({
      valid: true,
      report: { quotedServiceKey: evidence.serviceKey, quotedSigningKey: evidence.signingKey, pcrs: evidence.pcrs, verifiedLogEntries: 5 },
    });
  });

  it('issues a challenge for its identity', () => {
    expect(makeCredential(challenge).credential).toHaveLength(challenge.credential.length);
  });
});
