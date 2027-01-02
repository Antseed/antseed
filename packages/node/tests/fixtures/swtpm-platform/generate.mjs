// Regenerates evidence.json. See README.md.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeCredential } from '../../../dist/colony-pool/platform-attestation.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const out = mkdtempSync(join(tmpdir(), 'swtpm-fixture-'));
const container = docker('run', '-d', '--rm', '--hostname', 'swtpm', 'debian:trixie-slim', 'sleep', '900');
try {
  docker('exec', container, 'sh', '-c', 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends '
    + 'swtpm swtpm-tools tpm2-tools libtss2-tcti-swtpm0t64 openssl xxd >/dev/null');
  docker('cp', join(here, 'tpm.sh'), `${container}:/tpm.sh`);
  const tpm = (...args) => docker('exec', container, 'bash', '/tpm.sh', ...args);
  const file = (name, encoding = 'base64') => {
    docker('cp', `${container}:/work/out/${name}`, join(out, name));
    return readFileSync(join(out, name)).toString(encoding);
  };

  tpm('setup');
  const challenge = makeCredential({ ekCertificate: file('ek.der'), akPublic: file('ak.pub') });
  tpm('answer', challenge.credential, challenge.nonce);

  const pcrs = Object.fromEntries(file('pcrs', 'utf8').trim().split('\n').map((line) => line.split(' ')));
  const imaLog = file('ima.log', 'utf8');
  const files = imaLog.trim().split('\n').map((line) => line.split(' ')).map(([pcr, , , digest, path]) => [path, digest, pcr === '12']);
  const fixture = {
    capturedAt: Math.floor(Date.now() / 1000),
    rootCertificate: file('root.pem', 'utf8'),
    challenge,
    evidence: {
      intermediateCertificate: file('intermediate.der'),
      secret: file('secret'),
      quote: file('quote'),
      signature: file('signature'),
      pcrs,
      imaLog,
      serviceKey: file('service.pub', 'hex'),
      signingKey: file('signing.pub', 'hex'),
    },
    reference: {
      bootPcrs: Object.fromEntries(['0', '2', '4', '7', '8', '9', '14'].map((i) => [i, pcrs[i]])),
      files: files.filter(([path]) => !path.startsWith('/var/')),
      dataPaths: ['/var/*'],
    },
  };
  writeFileSync(join(here, 'evidence.json'), `${JSON.stringify(fixture, null, 2)}\n`);
} finally {
  docker('rm', '-f', container);
  rmSync(out, { recursive: true, force: true });
}
