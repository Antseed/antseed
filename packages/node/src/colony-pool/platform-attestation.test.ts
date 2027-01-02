import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  TEST_PLATFORM_FILES,
  createTestPlatform,
  testImaLog,
  testReferenceEntry,
  type TestLogFile,
  type TestQuoteOptions,
} from './platform-attestation-testing.js';
import {
  MAX_PLATFORM_LOG_BYTES,
  MAX_PLATFORM_LOG_ENTRIES,
  NUVOTON_TPM_ROOT_CA,
  PLATFORM_BOOT_PCRS,
  PLATFORM_QUOTE_PCRS,
  makeCredential,
  verifyPlatformEvidence,
  type PlatformEvidence,
  type PlatformVerifyOptions,
} from './platform-attestation.js';

const otherKey = () => {
  const { x, y } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('hex');
};

describe('sealed platform attestation', () => {
  const machine = createTestPlatform();

  const session = (quote: Partial<TestQuoteOptions> = {}, on = machine) => {
    const challenge = makeCredential(on.identity);
    const evidence = on.evidence({ nonce: challenge.nonce, secret: on.activate(challenge.credential), ...quote });
    return { evidence, options: { challenge, reference: on.reference, rootCertificate: on.rootPem } as PlatformVerifyOptions };
  };
  const reason = (evidence: PlatformEvidence, options: PlatformVerifyOptions) => {
    const result = verifyPlatformEvidence(evidence, options);
    return result.valid ? 'valid' : result.reason;
  };
  const rejects = (pattern: RegExp, change: (evidence: PlatformEvidence) => Partial<PlatformEvidence>, quote?: Partial<TestQuoteOptions>) => {
    const { evidence, options } = session(quote);
    expect(reason({ ...evidence, ...change(evidence) }, options)).toMatch(pattern);
  };
  const withFiles = (files: TestLogFile[]) => {
    const { evidence, options } = session({ files: [...TEST_PLATFORM_FILES, ...files] });
    return reason(evidence, options);
  };

  it('embeds Nuvoton\'s TPM root CA', () => {
    const root = new X509Certificate(NUVOTON_TPM_ROOT_CA);
    expect(root.subject).toContain('NPCTxxx ECC521 RootCA');
    expect(root.fingerprint256).toBe('08:3E:7B:D1:3E:8F:E0:BB:9B:0C:64:DB:9E:0C:83:56:68:1D:F6:57:14:D2:D5:C4:92:5E:B9:8A:E1:36:9D:40');
  });

  it('accepts a sealed machine and reports its service key', () => {
    const { evidence, options } = session();
    expect(verifyPlatformEvidence(evidence, options)).toMatchObject({
      valid: true,
      report: { quotedServiceKey: machine.serviceKey, verifiedLogEntries: TEST_PLATFORM_FILES.length },
    });
  });

  it('does not count entries after the quote, and refuses unknown ones', () => {
    const later = { path: '/usr/bin/example-later', executed: true };
    const { evidence, options } = session();
    const reference = { ...machine.reference, files: [...machine.reference.files, testReferenceEntry(later)] };
    const imaLog = testImaLog([...TEST_PLATFORM_FILES, later]).log;
    expect(verifyPlatformEvidence({ ...evidence, imaLog }, { ...options, reference }))
      .toMatchObject({ valid: true, report: { verifiedLogEntries: TEST_PLATFORM_FILES.length } });
    expect(reason({ ...evidence, imaLog }, options)).toMatch(/unexpected programs or files.*example-later/);
  });

  it('rejects another root, including the pinned one by default', () => {
    const { evidence, options } = session();
    expect(reason(evidence, { ...options, rootCertificate: createTestPlatform().rootPem })).toMatch(/not from the chip maker/);
    expect(reason(evidence, { ...options, rootCertificate: undefined })).toMatch(/not from the chip maker/);
  });

  it('rejects an expired certificate', () => {
    const old = createTestPlatform({ created: new Date(Date.now() - 400 * 24 * 3600_000) });
    const { evidence, options } = session({}, old);
    expect(reason(evidence, options)).toMatch(/not valid now/);
  });

  it('rejects an attestation key that is not restricted, or can decrypt', () => {
    for (const akAttributes of [0x00040072, 0x00070072]) {
      const bad = createTestPlatform({ akAttributes });
      expect(() => makeCredential(bad.identity)).toThrow(/restricted signing key/);
      const { evidence, options } = session();
      const challenge = { ...options.challenge, akPublic: bad.identity.akPublic };
      expect(reason(evidence, { ...options, challenge })).toMatch(/restricted signing key/);
    }
  });

  it('issues no challenge for an endorsement key that is not RSA-2048', () => {
    const { identity } = createTestPlatform({ ekModulusLength: 3072 });
    expect(() => makeCredential(identity)).toThrow(/not RSA-2048/);
  });

  it('rejects a wrong activation secret', () => {
    rejects(/not inside the certified TPM/, () => ({ secret: Buffer.alloc(32, 1).toString('base64') }));
  });

  it('rejects a quote over an earlier nonce', () => {
    const earlier = session();
    const { evidence, options } = session();
    expect(reason({ ...earlier.evidence, secret: evidence.secret }, options)).toMatch(/another nonce/);
  });

  it('rejects a bad quote signature', () => {
    const other = session({}, createTestPlatform()).evidence;
    rejects(/bad TPM signature/, () => ({ signature: other.signature }));
  });

  it('rejects an altered PCR value or another PCR selection', () => {
    for (const index of PLATFORM_QUOTE_PCRS) {
      rejects(/do not match the signed quote/, (e) => ({ pcrs: { ...e.pcrs, [index]: 'ab'.repeat(32) } }));
    }
    const selection = PLATFORM_QUOTE_PCRS.filter((i) => i !== 14);
    rejects(/PCR selection/, () => ({}), { selection });
  });

  it('rejects a genuinely quoted boot PCR that differs from the reference', () => {
    for (const index of PLATFORM_BOOT_PCRS) {
      const { evidence, options } = session({ pcrs: { [index]: 'ab'.repeat(32) } });
      expect(reason(evidence, options)).toMatch(new RegExp(`differ \\(PCR ${index}\\)`));
    }
  });

  it('rejects an edited or truncated log', () => {
    rejects(/log entry edited/, (e) => ({ imaLog: e.imaLog.replace('/etc/example.conf', '/var/example.conf') }));
    rejects(/does not match the TPM/, (e) => ({ imaLog: e.imaLog.split('\n').slice(0, 2).join('\n') }));
    rejects(/does not match the TPM/, () => ({ imaLog: '' }));
    rejects(/malformed log entry/, (e) => ({ imaLog: e.imaLog.slice(0, -100) }));
  });

  it('refuses a log over the size or entry limit before replaying it', () => {
    rejects(/missing or too large/, () => ({ imaLog: 'x'.repeat(MAX_PLATFORM_LOG_BYTES + 1) }));
    rejects(/too many entries/, () => ({ imaLog: 'x\n'.repeat(MAX_PLATFORM_LOG_ENTRIES + 1) }));
  });

  it('refuses oversized evidence fields and identities', () => {
    const huge = 'A'.repeat(100_000);
    for (const field of ['intermediateCertificate', 'secret', 'quote', 'signature', 'serviceKey'] as const) {
      rejects(new RegExp(`${field} is missing or too large`), () => ({ [field]: huge }));
    }
    expect(() => makeCredential({ ...machine.identity, akPublic: huge })).toThrow(/akPublic is missing or too large/);
    expect(() => makeCredential({ ...machine.identity, ekCertificate: huge })).toThrow(/ekCertificate is missing or too large/);
  });

  it('matches `*` and `?` in data patterns, over the whole path', () => {
    const { evidence, options } = session({ files: [...TEST_PLATFORM_FILES, { path: '/tmp/run-1/a/b.log' }] });
    const withPattern = (pattern: string) => reason(evidence, { ...options, reference: { ...machine.reference, dataPaths: ['/var/*', pattern] } });
    for (const pattern of ['/tmp/run-?/*.log', '/tmp/*/b.log', '*b.log*']) expect(withPattern(pattern)).toBe('valid');
    for (const pattern of ['/tmp/run-?.log', '/tmp/*.txt', 'tmp/*', '/tmp/run-1/a/b.lo']) expect(withPattern(pattern)).toMatch(/unexpected/);
  });

  it('bounds the work of matching worker paths against data patterns', () => {
    const files = Array.from({ length: 80 }, (_, i) => ({ path: `/tmp/${i}/${'a'.repeat(4000)}` }));
    const { evidence, options } = session({ files: [...TEST_PLATFORM_FILES, ...files] });
    const reference = { ...machine.reference, dataPaths: ['/var/*', `*${'a'.repeat(200)}b`] };
    expect(reason(evidence, { ...options, reference })).toMatch(/takes too long/);
  });

  it('rejects an unknown or changed file, and excuses data paths only when read', () => {
    expect(withFiles([{ path: '/usr/bin/example-unknown', executed: true }])).toMatch(/unexpected programs or files/);
    expect(withFiles([{ path: '/etc/example.conf', content: 'changed' }])).toMatch(/unexpected programs or files/);
    expect(withFiles([{ path: '/var/lib/example/cache' }])).toBe('valid');
    expect(withFiles([{ path: '/var/lib/example/tool', executed: true }])).toMatch(/unexpected programs or files/);
  });

  it('accepts a listed file only as the reference records it, executed or read', () => {
    const readOnly = { path: '/etc/example-script' };
    const program = { path: '/usr/bin/example-helper', executed: true };
    const reference = { ...machine.reference, files: [...machine.reference.files, testReferenceEntry(readOnly), testReferenceEntry(program)] };
    const logged = (file: TestLogFile) => {
      const { evidence, options } = session({ files: [...TEST_PLATFORM_FILES, file] });
      return reason(evidence, { ...options, reference });
    };
    expect(logged(readOnly)).toBe('valid');
    expect(logged(program)).toBe('valid');
    expect(logged({ ...readOnly, executed: true })).toMatch(/unexpected programs or files.*example-script/);
    expect(logged({ ...program, executed: false })).toMatch(/unexpected programs or files.*example-helper/);
  });

  it('refuses a two-element reference entry and says to record the reference again', () => {
    const { evidence, options } = session();
    for (const files of [
      machine.reference.files.map(([path, digest]) => [path, digest]),
      [...machine.reference.files, ['/etc/example-old', 'sha256:00']],
    ]) {
      const reference = { ...machine.reference, files } as unknown as PlatformVerifyOptions['reference'];
      expect(reason(evidence, { ...options, reference })).toMatch(/has no executed flag: record the reference again/);
    }
  });

  it('never excuses a read of the sealed service\'s code by a data pattern', () => {
    const file = { path: '/run/sealed-code/server.py' };
    const { evidence, options } = session({ files: [...TEST_PLATFORM_FILES, file] });
    const open = { ...machine.reference, dataPaths: ['*'] };
    expect(reason(evidence, { ...options, reference: open })).toMatch(/unexpected programs or files.*sealed-code/);
    const listed = { ...open, files: [...open.files, testReferenceEntry(file)] };
    expect(reason(evidence, { ...options, reference: listed })).toBe('valid');
  });

  it('rejects every measurement violation, whatever the reference says', () => {
    for (const file of [
      { path: '/usr/bin/example-server', executed: true, violation: true },
      { path: '/var/log/example', violation: true },
    ]) {
      const { evidence, options } = session({ files: [...TEST_PLATFORM_FILES, file] });
      const reference = { ...machine.reference, files: [...machine.reference.files, testReferenceEntry(file)], dataPaths: ['*'] };
      expect(reason(evidence, { ...options, reference })).toMatch(/measurement violation/);
    }
  });

  it('requires the reference to hold a measured initrd (PCR 9)', () => {
    const { evidence, options } = session();
    const { 9: _initrd, ...without } = machine.reference.bootPcrs;
    expect(reason(evidence, { ...options, reference: { ...machine.reference, bootPcrs: without } })).toMatch(/no value for PCR 9/);
    const unmeasured = session({ pcrs: { 9: '00'.repeat(32) } });
    const reference = { ...machine.reference, bootPcrs: { ...machine.reference.bootPcrs, 9: '00'.repeat(32) } };
    expect(reason(unmeasured.evidence, { ...unmeasured.options, reference })).toMatch(/measured no initrd/);
  });

  it('rejects a log that records no execution', () => {
    const files = TEST_PLATFORM_FILES.map((file) => ({ ...file, executed: false }));
    const { evidence, options } = session({ files });
    expect(reason(evidence, options)).toMatch(/no executed program/);
  });

  it('rejects a PCR 15 that records something else, and a swapped service key', () => {
    const { evidence, options } = session({ pcrs: { 15: 'ab'.repeat(32) } });
    expect(reason(evidence, options)).toMatch(/PCR 15 does not record exactly these service and signing keys/);
    rejects(/PCR 15 does not record exactly these service and signing keys/, () => ({ serviceKey: otherKey() }));
    // The key receipts are signed with is measured with it: a relay can't put its own beside a genuine quote.
    rejects(/PCR 15 does not record exactly these service and signing keys/, () => ({ signingKey: otherKey() }));
  });
});
