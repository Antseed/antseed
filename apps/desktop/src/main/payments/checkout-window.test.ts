import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../scripts/checkout-popup-electron.mjs', import.meta.url));
const noDisplay = process.platform === 'linux' && !process.env['DISPLAY'] && !process.env['WAYLAND_DISPLAY'];

// Card checkouts and sign-ins answer through window.opener. Electron 45 cuts that link when the
// popup's sandbox differs from its opener's.
test('a checkout popup and the window that opened it can reach each other', { skip: noDisplay && 'needs a display' }, () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'antseed-checkout-popup-'));
  try {
    const electron = process.env['ANTSEED_TEST_ELECTRON'] ?? createRequire(import.meta.url)('electron') as unknown as string;
    const output = execFileSync(electron, [script, '--use-mock-keychain'], {
      env: { ...process.env, ANTSEED_TEST_USER_DATA: userData },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.deepEqual(JSON.parse(/^RESULT (.*)$/m.exec(output)?.[1] ?? 'null'), {
      opened: true,
      opener: true,
      received: 'paid',
      appBridge: 'object',
      // The payment page never gets the app's IPC bridge, and runs sandboxed.
      popupBridge: 'undefined',
      popupSandboxed: true,
    });
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
});
