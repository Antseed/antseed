import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The plugins dir is derived from the home directory when the module loads,
// and the bundle from Electron's resourcesPath. Point both at temp dirs
// before importing it. node --test runs each file in its own process.
const tempRoot = mkdtempSync(path.join(tmpdir(), 'antseed-desktop-plugins-'));
const homeDir = path.join(tempRoot, 'home');
const resourcesDir = path.join(tempRoot, 'resources');
process.env['HOME'] = homeDir;
process.env['USERPROFILE'] = homeDir;
Object.defineProperty(process, 'resourcesPath', { value: resourcesDir, configurable: true });

const { installPluginFromBundle, resolveNpmInvocation, windowsNpmInvocation } = await import('./plugins.js');

const pluginsDir = path.join(homeDir, '.antseed', 'plugins');
const bundleRoot = path.join(resourcesDir, 'bundled-plugins');
mkdirSync(pluginsDir, { recursive: true });

after(() => rmSync(tempRoot, { recursive: true, force: true }));

function writePackage(dir: string, name: string, version: string, extraFiles: string[] = []): void {
  mkdirSync(path.join(dir, 'dist'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(path.join(dir, 'dist', 'index.js'), 'export default {};\n');
  for (const file of extraFiles) writeFileSync(path.join(dir, file), '');
}

function installedVersion(packageName: string): string | undefined {
  const manifest = path.join(pluginsDir, 'node_modules', ...packageName.split('/'), 'package.json');
  if (!existsSync(manifest)) return undefined;
  return (JSON.parse(readFileSync(manifest, 'utf-8')) as { version?: string }).version;
}

test('installing the bundled router keeps plugins the bundle does not ship', async () => {
  // The CLI installs its plugins into the same shared directory.
  writeFileSync(
    path.join(pluginsDir, 'package.json'),
    JSON.stringify({ name: 'antseed-plugins', version: '1.0.0', private: true, dependencies: { '@antseed/provider-openai': '^1.0.0' } }),
  );
  writePackage(path.join(pluginsDir, 'node_modules', '@antseed', 'provider-openai'), '@antseed/provider-openai', '1.4.0');
  writePackage(path.join(pluginsDir, 'node_modules', 'openai'), 'openai', '4.0.0');
  // An older router copied by a previous desktop version, with a file the new one no longer has.
  writePackage(path.join(pluginsDir, 'node_modules', '@antseed', 'router-local'), '@antseed/router-local', '1.0.0', ['stale.js']);
  writeFileSync(path.join(pluginsDir, 'package-lock.json'), '{}');
  writeFileSync(path.join(pluginsDir, 'node_modules', '.package-lock.json'), '{}');

  writePackage(path.join(bundleRoot, '@antseed', 'router-local'), '@antseed/router-local', '2.0.0');

  assert.equal(await installPluginFromBundle('@antseed/router-local'), true);

  // Packages the bundle ships are replaced whole, so no stale files survive.
  assert.equal(installedVersion('@antseed/router-local'), '2.0.0');
  assert.equal(existsSync(path.join(pluginsDir, 'node_modules', '@antseed', 'router-local', 'stale.js')), false);
  // Lockfiles that describe the old tree are dropped.
  assert.equal(existsSync(path.join(pluginsDir, 'package-lock.json')), false);
  assert.equal(existsSync(path.join(pluginsDir, 'node_modules', '.package-lock.json')), false);
  // Packages the CLI installed are kept.
  assert.equal(installedVersion('@antseed/provider-openai'), '1.4.0');
  assert.equal(installedVersion('openai'), '4.0.0');
});

const nodejs = 'C:\\Program Files\\nodejs';
const cli = `${nodejs}\\node_modules\\npm\\bin\\npm-cli.js`;

test('a Windows npm.cmd runs as its node.exe and npm-cli.js, never the .cmd itself', () => {
  const files = new Set([`${nodejs}\\npm.cmd`, `${nodejs}\\node.exe`, cli]);
  assert.deepEqual(windowsNpmInvocation(`${nodejs}\\npm.cmd`, (file) => files.has(file)), { bin: `${nodejs}\\node.exe`, leadingArgs: [cli] });
});

test('an npm.cmd without node.exe beside it runs npm-cli.js on this runtime; without npm-cli.js, through a shell', () => {
  const global = 'C:\\Users\\a\\AppData\\Roaming\\npm';
  const globalCli = `${global}\\node_modules\\npm\\bin\\npm-cli.js`;
  const viaRuntime = windowsNpmInvocation(`${global}\\npm.cmd`, (file) => file === globalCli);
  assert.equal(viaRuntime.bin, process.execPath);
  assert.deepEqual(viaRuntime.leadingArgs, [globalCli]);
  assert.deepEqual(windowsNpmInvocation(`${global}\\npm.cmd`, () => false), { bin: `${global}\\npm.cmd`, leadingArgs: [], shell: true });
});

/** Runs `fn` with `npm_execpath` set to `value`, as a package manager sets it for the scripts it starts. */
function withNpmExecPath<T>(value: string, fn: () => T): T {
  const saved = process.env['npm_execpath'];
  process.env['npm_execpath'] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env['npm_execpath'];
    else process.env['npm_execpath'] = saved;
  }
}

test('a package manager executable in npm_execpath is not run as npm', () => {
  // pnpm 12 sets npm_execpath to its own native executable for the commands it runs, such as `pnpm exec electron`.
  const pnpm = path.join(tempRoot, 'pnpm-home', 'pnpm');
  mkdirSync(path.dirname(pnpm), { recursive: true });
  writeFileSync(pnpm, '');
  const npm = withNpmExecPath(pnpm, () => resolveNpmInvocation());
  assert.ok(npm.bin !== pnpm && !npm.leadingArgs.includes(pnpm), `runs ${npm.bin} ${npm.leadingArgs.join(' ')}`);
});

test('npm_execpath that names npm-cli.js runs on this runtime', () => {
  const npmCli = path.join(tempRoot, 'npm-home', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(path.dirname(npmCli), { recursive: true });
  writeFileSync(npmCli, '');
  const npm = withNpmExecPath(npmCli, () => resolveNpmInvocation());
  assert.equal(npm.bin, process.execPath);
  assert.deepEqual(npm.leadingArgs, [npmCli]);
});
