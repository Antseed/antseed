import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import afterPack from './after-pack.js';
import notarizing, { notarizeCredentials } from './notarize.mjs';

const apiKey = { APPLE_API_KEY: '/tmp/AuthKey.p8', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'issuer' };
const context = (identity) => ({
  electronPlatformName: 'darwin', appOutDir: '/out',
  packager: { appInfo: { productFilename: 'Example' }, platformSpecificBuildOptions: { identity } },
});

test('notarization takes an API key or a keychain profile', () => {
  assert.deepEqual(notarizeCredentials(apiKey), { appleApiKey: '/tmp/AuthKey.p8', appleApiKeyId: 'id', appleApiIssuer: 'issuer' });
  assert.deepEqual(notarizeCredentials({ APPLE_KEYCHAIN_PROFILE: 'p' }), { keychainProfile: 'p' });
  assert.deepEqual(notarizeCredentials({ APPLE_KEYCHAIN_PROFILE: 'p', APPLE_KEYCHAIN: 'k' }), { keychainProfile: 'p', keychain: 'k' });
});

test('notarization refuses an Apple ID password, whatever else is set', () => {
  for (const name of ['APPLE_ID', 'APPLE_APP_PASSWORD', 'APPLE_APP_SPECIFIC_PASSWORD']) {
    assert.throws(() => notarizeCredentials({ ...apiKey, ANTSEED_SKIP_NOTARIZE: '1', [name]: 'value-of-it' }), (error) => (
      error.message.includes(`Refusing ${name}:`) && error.message.includes('APPLE_KEYCHAIN_PROFILE') && !error.message.includes('value-of-it')
    ));
  }
});

test('the notarize hook fails on missing credentials and skips only when told to', async () => {
  await assert.rejects(notarizing(context('x'), {}), /No notarization credentials/);
  await assert.rejects(notarizing(context('x'), { APPLE_API_KEY: 'k', APPLE_KEYCHAIN_PROFILE: 'p' }), /API key is incomplete/);
  await assert.rejects(notarizing(context('x'), { ANTSEED_SKIP_NOTARIZE: 'true' }), /No notarization credentials/);
  await notarizing(context('x'), { ANTSEED_SKIP_NOTARIZE: '1' });
  await notarizing(context(null), { ANTSEED_DEV_ADHOC: '1' });
  await assert.rejects(notarizing(context(null), { ANTSEED_DEV_ADHOC: '1', APPLE_ID: 'x' }), /Refusing APPLE_ID/);
  await notarizing({ electronPlatformName: 'linux' }, {});
});

test('after-pack signs ad hoc only with ANTSEED_DEV_ADHOC=1', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'antseed-after-pack-'));
  const { PATH, ANTSEED_DEV_ADHOC } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    if (ANTSEED_DEV_ADHOC === undefined) delete process.env.ANTSEED_DEV_ADHOC;
    else process.env.ANTSEED_DEV_ADHOC = ANTSEED_DEV_ADHOC;
    rmSync(directory, { recursive: true, force: true });
  });
  // A codesign that only records its arguments.
  const log = path.join(directory, 'log');
  writeFileSync(path.join(directory, 'codesign'), `#!/bin/sh\necho "$@" >> '${log}'\n`);
  chmodSync(path.join(directory, 'codesign'), 0o755);
  writeFileSync(log, '');
  process.env.PATH = `${directory}${path.delimiter}${PATH}`;

  delete process.env.ANTSEED_DEV_ADHOC;
  await assert.rejects(afterPack(context(null)), /No signing identity.*ANTSEED_DEV_ADHOC=1/);
  await afterPack(context('Example (EXAMPLE123)'));
  assert.equal(readFileSync(log, 'utf8'), '');
  process.env.ANTSEED_DEV_ADHOC = '1';
  await afterPack(context(null));
  assert.equal(readFileSync(log, 'utf8'), `--deep --force --sign - ${path.join('/out', 'Example.app')}\n`);
});
