import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (file) => parse(readFileSync(path.join(root, file), 'utf8'));

test('the packaged, the tested and the declared Electron are the same version', () => {
  const pinned = read('pnpm-workspace.yaml').overrides.electron;
  assert.equal(read('apps/desktop/electron-builder.yml').electronVersion, pinned);
  assert.equal(read('apps/desktop/package.json').devDependencies.electron, `^${pinned}`);
});

test('only the desktop app uses better-sqlite3 13, which crashes Node 20', () => {
  const range = (dir) => read(`${dir}/package.json`).dependencies['better-sqlite3'];
  assert.match(range('apps/desktop'), /^\^13\./);
  for (const dir of ['apps/cli', 'packages/node', 'plugins/provider-colony-pool']) assert.match(range(dir), /^\^12\./);
});

test('the app packs the better-sqlite3 build of its own platform, and the shared plugins none', () => {
  const require = createRequire(import.meta.url);
  const { FileMatcher } = require('app-builder-lib/out/fileMatcher.js');
  const { expandMacro } = require('app-builder-lib/out/util/macroExpander.js');
  const config = read('apps/desktop/electron-builder.yml');
  const plugins = config.extraResources.find((resource) => resource.to === 'bundled-plugins/').filter;
  const prebuilds = 'node_modules/better-sqlite3/prebuilds';
  const builds = readdirSync(path.join(root, 'apps/desktop', prebuilds)).map((build) => `${prebuilds}/${build}`);
  const packed = (arch, patterns, files) => {
    const matcher = new FileMatcher('/app', '/out', (pattern) => expandMacro(pattern, arch, {}), patterns);
    matcher.prependPattern('**/*');
    const filter = matcher.createFilter();
    return files.filter((file) => filter(path.join('/app', file), { isDirectory: () => false }));
  };
  // ${platform} is the machine that builds: each release runner builds for its own platform.
  const { platform } = process;
  try {
    for (const [os, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['linux', 'x64'], ['linux', 'arm64']]) {
      Object.defineProperty(process, 'platform', { value: os });
      assert.deepEqual(packed(arch, config.files, builds), [`${prebuilds}/${os}-${arch}.node`]);
      const shared = ['better-sqlite3/package.json', 'better-sqlite3/build/Release/better_sqlite3.node'];
      assert.deepEqual(packed(arch, plugins, shared), ['better-sqlite3/package.json']);
    }
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});
