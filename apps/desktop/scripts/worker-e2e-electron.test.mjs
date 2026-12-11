import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The Electron binary this workspace installed, or null when its download was skipped. */
function electronBinary() {
  try {
    const binary = createRequire(import.meta.url)('electron');
    return typeof binary === 'string' && existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

// The packaged desktop runs the buyer with Electron's executable (ELECTRON_RUN_AS_NODE), whose
// BoringSSL lacks ciphers standalone Node has (chacha20-poly1305): a Node-only test cannot catch
// a Colony pool request that fails to encrypt there.
test('a buyer under the desktop runtime encrypts for a Colony pool worker and opens its answer', (t) => {
  const binary = process.env.ANTSEED_TEST_ELECTRON ?? electronBinary();
  if (!binary) {
    // CI installs Electron unless it was told to skip the download (ELECTRON_SKIP_BINARY_DOWNLOAD), as
    // a runner without the binary is: only a CI install that should have it fails here.
    const downloadSkipped = Boolean(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) && process.env.ELECTRON_SKIP_BINARY_DOWNLOAD !== '0';
    assert.ok(!process.env.CI || downloadSkipped, 'CI installs Electron: its binary is missing');
    return t.skip(downloadSkipped ? 'Electron download skipped (ELECTRON_SKIP_BINARY_DOWNLOAD)' : 'Electron is not installed here');
  }
  const output = execFileSync(binary, [path.join(here, 'worker-e2e-roundtrip.mjs')], {
    cwd: path.join(here, '..'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.match(output, /^ok electron=\d+\./);
});
