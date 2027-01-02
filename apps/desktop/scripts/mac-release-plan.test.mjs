import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { macBuilderArguments, macReleasePlan } from './mac-release-plan.mjs';

const require = createRequire(import.meta.url);
const { configureBuildCommand, createYargs, normalizeOptions } = require('electron-builder/out/builder.js');
const { getConfig, validateConfiguration } = require('app-builder-lib/out/util/config/config.js');
const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiKey = { APPLE_API_KEY: '/tmp/AuthKey.p8', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'issuer' };

test('the plan stops a build without the credentials it needs', () => {
  const plan = (env, publish) => macReleasePlan(env, { publish });
  assert.deepEqual(plan(apiKey, true), { mustSign: true, notarized: true });
  assert.deepEqual(plan({}, false), { mustSign: false, notarized: true });
  assert.deepEqual(plan({ ...apiKey, CSC_LINK: 'x' }, false), { mustSign: true, notarized: true });
  assert.deepEqual(plan({ CSC_LINK: 'x', ANTSEED_SKIP_NOTARIZE: '1' }, false), { mustSign: true, notarized: false });
  assert.throws(() => plan({}, true), /No notarization credentials/);
  assert.throws(() => plan({ CSC_LINK: '' }, false), /No notarization credentials/, 'a missing CI secret');
  assert.throws(() => plan({ ...apiKey, ANTSEED_SKIP_NOTARIZE: '1' }, true), /use it with --no-publish/);
  for (const publish of [true, false]) assert.throws(() => plan({ ...apiKey, APPLE_APP_SPECIFIC_PASSWORD: 'x' }, publish), /Refusing APPLE_APP_SPECIFIC_PASSWORD/);
});

/** The options and configuration electron-builder gets from these arguments, by its own parser and electron-builder.yml. */
async function parsed(args) {
  const options = normalizeOptions(configureBuildCommand(createYargs()).parse(args));
  const config = await getConfig(desktopDir, null, options.config);
  await validateConfiguration(config, { isEnabled: false });
  return { options, config };
}

test('both builds skip notarization when the plan does, and only then', async () => {
  const bridge = { executableName: 'Example Old', output: 'release-bridge' };
  for (const notarized of [true, false]) {
    const main = await parsed(macBuilderArguments({ notarized }));
    const old = await parsed(macBuilderArguments({ notarized, bridge }));
    for (const { options, config } of [main, old]) {
      // electron-builder skips notarization only for the boolean.
      assert.equal(config.mac.notarize, notarized);
      assert.ok(config.mac.identity, 'the app is still signed');
      assert.equal(options.publish, 'never');
    }
    assert.equal(main.config.executableName, 'Antseed Desktop');
    assert.equal(old.config.executableName, 'Example Old');
    assert.equal(old.config.directories.output, 'release-bridge');
    assert.match(old.config.mac.artifactName, /^Antseed-Desktop-Bridge-/);
    const targets = ({ options }) => [...options.targets.values()].map((arches) => [...arches].map(([arch, names]) => [arch, names]));
    assert.deepEqual(targets(main), [[[1, []], [3, []]]]);
    assert.deepEqual(targets(old), [[[1, ['zip']], [3, ['zip']]]]);
  }
});
