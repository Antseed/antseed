import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkPublishInvariants,
  parseTrustedVerifierPins,
  readTrustedVerifierPins,
} from './npm-publish-plan.mjs';

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function samplePackages({ cliVersion = '0.1.284', verifierVersion = '0.1.15' } = {}) {
  return [
    { dir: 'packages/antseed-verifier', name: '@antseed/antseed-verifier', version: verifierVersion, dependencies: {} },
    { dir: 'packages/node', name: '@antseed/node', version: '0.2.206', dependencies: {} },
    { dir: 'apps/cli', name: '@antseed/cli', version: cliVersion, dependencies: { '@antseed/node': 'workspace:*' } },
  ];
}

test('reads and parses TRUSTED_VERIFIER_PLUGINS from apps/cli/src/plugins/registry.ts', () => {
  const pins = readTrustedVerifierPins();
  const verifier = pins.find((entry) => entry.package === '@antseed/antseed-verifier');
  assert.ok(verifier, 'expected @antseed/antseed-verifier entry in TRUSTED_VERIFIER_PLUGINS');
  assert.match(verifier.version, SEMVER_RE);
});

test('parseTrustedVerifierPins fails closed on missing array, missing/non-semver versions, or dynamic values', () => {
  assert.throws(() => parseTrustedVerifierPins('export const OTHER = []'), /Could not find TRUSTED_VERIFIER_PLUGINS/);
  assert.throws(() => parseTrustedVerifierPins('export const TRUSTED_VERIFIER_PLUGINS = []'), /has no entries/);
  assert.throws(
    () => parseTrustedVerifierPins("export const TRUSTED_VERIFIER_PLUGINS = [{ name: 'v', package: '@antseed/antseed-verifier' }]"),
    /exact semver 'version' pin/,
  );
  assert.throws(
    () => parseTrustedVerifierPins("export const TRUSTED_VERIFIER_PLUGINS = [{ package: '@antseed/antseed-verifier', version: '^0.1.14' }]"),
    /exact semver 'version' pin/,
  );
  assert.throws(
    () => parseTrustedVerifierPins("export const TRUSTED_VERIFIER_PLUGINS = [{ package: '@antseed/antseed-verifier', version: VER }]"),
    /static string literal/,
  );
  assert.throws(
    () => parseTrustedVerifierPins("export const TRUSTED_VERIFIER_PLUGINS = [...other]"),
    /Expected object literal/,
  );
  assert.throws(
    () => parseTrustedVerifierPins(
      "export const TRUSTED_VERIFIER_PLUGINS = [{ package: '@antseed/antseed-verifier', version: '0.1.14' }, { package: '@antseed/antseed-verifier', version: '0.1.15' }]",
    ),
    /Duplicate TRUSTED_VERIFIER_PLUGINS entry/,
  );
  // Ignores strings/comments containing fake field names or brackets
  const parsed = parseTrustedVerifierPins(`
    export const TRUSTED_VERIFIER_PLUGINS: TrustedPlugin[] = [
      // comment mentioning version: '9.9.9' and ]
      {
        name: 'antseed-verifier',
        description: "TEE [TDX] plugin (version: '0.0.0')",
        package: '@antseed/antseed-verifier',
        version: '0.1.15',
      },
    ]
  `);
  assert.deepEqual(parsed, [{ package: '@antseed/antseed-verifier', version: '0.1.15' }]);
});

test('fails when publishing @antseed/cli while @antseed/antseed-verifier has unreleased changes', () => {
  const problems = checkPublishInvariants({
    packages: samplePackages({ cliVersion: '0.1.284', verifierVersion: '0.1.14' }),
    toPublish: new Set(['@antseed/cli']),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.14' }],
    getUnreleasedChanges: (dir) => (dir === 'packages/antseed-verifier' ? ['packages/antseed-verifier/src/verifier.ts'] : []),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /@antseed\/cli is being published and pins @antseed\/antseed-verifier/);
  assert.match(problems[0], /Bump @antseed\/antseed-verifier and update its pin in apps\/cli\/src\/plugins\/registry\.ts/);
});

test('fails when publishing @antseed/antseed-verifier without bumping @antseed/cli or updating registry.ts pin', () => {
  const missingCliAndPin = checkPublishInvariants({
    packages: samplePackages({ cliVersion: '0.1.283', verifierVersion: '0.1.15' }),
    toPublish: new Set(['@antseed/antseed-verifier']),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.13' }],
    getUnreleasedChanges: () => [],
  });
  assert.equal(missingCliAndPin.length, 2);
  assert.ok(missingCliAndPin.some((p) => /@antseed\/antseed-verifier is being published.*@antseed\/cli pins it at runtime/.test(p)));
  assert.ok(missingCliAndPin.some((p) => /registry\.ts pins @antseed\/antseed-verifier at 0\.1\.13, but workspace version is 0\.1\.15/.test(p)));

  const missingPinOnly = checkPublishInvariants({
    packages: samplePackages({ cliVersion: '0.1.284', verifierVersion: '0.1.15' }),
    toPublish: new Set(['@antseed/cli', '@antseed/antseed-verifier']),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.13' }],
    getUnreleasedChanges: () => [],
  });
  assert.equal(missingPinOnly.length, 1);
  assert.match(missingPinOnly[0], /pins @antseed\/antseed-verifier at 0\.1\.13, but workspace version is 0\.1\.15/);
});

test('fails when publishing @antseed/cli while registry.ts pin differs from workspace verifier version', () => {
  const problems = checkPublishInvariants({
    packages: samplePackages({ cliVersion: '0.1.284', verifierVersion: '0.1.14' }),
    toPublish: new Set(['@antseed/cli']),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.13' }],
    getUnreleasedChanges: () => [],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /pins @antseed\/antseed-verifier at 0\.1\.13, but workspace version is 0\.1\.14/);
});

test('passes when publishing @antseed/cli and @antseed/antseed-verifier together with matching registry.ts pin', () => {
  const problems = checkPublishInvariants({
    packages: samplePackages({ cliVersion: '0.1.284', verifierVersion: '0.1.15' }),
    toPublish: new Set(['@antseed/cli', '@antseed/antseed-verifier']),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.15' }],
    getUnreleasedChanges: (dir) => (dir === 'packages/antseed-verifier' ? ['packages/antseed-verifier/src/verifier.ts'] : []),
  });
  assert.deepEqual(problems, []);
});

test('passes when publishing @antseed/cli alone if verifier pin matches and verifier has no unreleased changes', () => {
  const problems = checkPublishInvariants({
    packages: samplePackages({ cliVersion: '0.1.284', verifierVersion: '0.1.14' }),
    toPublish: new Set(['@antseed/cli']),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.14' }],
    getUnreleasedChanges: () => [],
  });
  assert.deepEqual(problems, []);
});

test('passes cleanly when toPublish is empty (feature PR state)', () => {
  const problems = checkPublishInvariants({
    packages: samplePackages({ cliVersion: '0.1.283', verifierVersion: '0.1.14' }),
    toPublish: new Set(),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.13' }],
    getUnreleasedChanges: () => ['packages/antseed-verifier/src/verifier.ts'],
  });
  assert.deepEqual(problems, []);
});

test('reports shallow clone when history is unavailable', () => {
  const problems = checkPublishInvariants({
    packages: samplePackages(),
    toPublish: new Set(['@antseed/cli']),
    trustedVerifierPins: [{ package: '@antseed/antseed-verifier', version: '0.1.15' }],
    isShallow: true,
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /git checkout is shallow/);
});
