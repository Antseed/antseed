import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { ensurePluginNativeModules, installPluginSpec, missingNativeBindings, normalizePluginInstallError, npmCommand, npmInvocation, pluginInstallArgs, repairPluginNativeModules } from './manager.js'
import { hostPeerInstallSpecs } from './bundled-versions.js'

test('normalizePluginInstallError explains when npm is unavailable', () => {
  const error = Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' })
  const normalized = normalizePluginInstallError('@antseed/provider-openai', error)

  assert.match(normalized.message, /npm was not found/)
  assert.match(normalized.message, /Install Node\.js 20 or newer/)
  assert.match(normalized.message, /@antseed\/provider-openai/)
})

test('normalizePluginInstallError preserves other install failures', () => {
  const error = new Error('registry unavailable')
  assert.equal(normalizePluginInstallError('@antseed/provider-openai', error), error)
})

test('on Windows npm runs as npm-cli.js on this Node, never through a shell', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe'
  const besideNode = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
  assert.deepEqual(npmInvocation('win32', node, (file) => file === besideNode, {}), { file: node, leadingArgs: [besideNode] })

  // Another Node (Electron's): the npm that npm.cmd on PATH belongs to.
  const electron = 'C:\\Program Files\\Antseed\\Antseed.exe'
  const onPath = 'D:\\tools\\node\\node_modules\\npm\\bin\\npm-cli.js'
  const files = new Set(['D:\\tools\\node\\npm.cmd', onPath])
  assert.deepEqual(npmInvocation('win32', electron, (file) => files.has(file), { Path: 'C:\\Windows;D:\\tools\\node' }), { file: electron, leadingArgs: [onPath] })

  // Or the user-wide npm.
  const appData = 'C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js'
  assert.deepEqual(npmInvocation('win32', electron, (file) => file === appData, { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }), { file: electron, leadingArgs: [appData] })

  // None found: setup stops with guidance instead of falling back to cmd.exe.
  assert.throws(() => npmInvocation('win32', electron, () => false, {}), (error: NodeJS.ErrnoException) => error.code === 'ENOENT' && /npm was not found/.test(error.message))
  assert.match(normalizePluginInstallError('x', (() => { try { npmInvocation('win32', electron, () => false, {}) } catch (e) { return e } })()).message, /Install Node\.js 20 or newer/)

  assert.deepEqual(npmInvocation('darwin', '/usr/local/bin/node', () => true), { file: 'npm', leadingArgs: [] })
})

test('a package spec reaches npm exactly as given', () => {
  const spec = 'https://example.com/%PATH%/pkg "quoted" & more.tgz'
  const npm = { file: 'C:\\node\\node.exe', leadingArgs: ['C:\\node\\node_modules\\npm\\bin\\npm-cli.js'] }
  assert.deepEqual(npmCommand(['install', '--ignore-scripts', spec], npm), {
    file: npm.file,
    args: [...npm.leadingArgs, 'install', '--ignore-scripts', spec],
  })
})

test('a plugin install names the CLI\'s own @antseed/node so npm cannot resolve the open peer range to the newest release', () => {
  assert.deepEqual(
    pluginInstallArgs('@antseed/router-local@latest', hostPeerInstallSpecs('0.2.124')),
    ['install', '--ignore-scripts', '@antseed/router-local@latest', '@antseed/node@0.2.124'],
  )
})

test('a plugin install falls back to npm peer resolution when the CLI\'s node version is unknown', () => {
  assert.deepEqual(hostPeerInstallSpecs(null), [])
  assert.deepEqual(pluginInstallArgs('@antseed/router-local@latest', hostPeerInstallSpecs(null)), ['install', '--ignore-scripts', '@antseed/router-local@latest'])
})

test('the CLI reads its own bundled @antseed/node version for plugin installs', () => {
  const [spec] = hostPeerInstallSpecs()
  assert.match(spec ?? '', /^@antseed\/node@\d+\.\d+\.\d+/)
})

const PLUGIN = '@antseed/provider-colony-pool'

/** A package as `npm install --ignore-scripts` leaves it. */
function fakePackage(pluginsDir: string, path: string, manifest: Record<string, unknown>): string {
  const dir = join(pluginsDir, path)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', ...manifest }))
  return dir
}

function writeBinding(dir: string): void {
  mkdirSync(join(dir, 'build', 'Release'), { recursive: true })
  writeFileSync(join(dir, 'build', 'Release', 'better_sqlite3.node'), '')
}

/** npm: an install with scripts enabled leaves the binding in `cwd`, unless told to fail. */
function fakeNpm(builds: { spec: string; cwd: string }[], fail = false) {
  return async (args: string[], { cwd }: { cwd: string }) => {
    if (!args.includes('--ignore-scripts=false')) return
    builds.push({ spec: args.at(-1)!, cwd })
    if (fail) throw new Error('gyp ERR!')
    writeBinding(join(cwd, 'node_modules', 'better-sqlite3'))
  }
}

async function inPluginsDir(body: (pluginsDir: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'antseed-plugins-'))
  try {
    await body(join(root, 'plugins'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function colonyPool(pluginsDir: string): string {
  fakePackage(pluginsDir, `node_modules/${PLUGIN}`, { name: PLUGIN, dependencies: { 'better-sqlite3': '^12.0.0' } })
  return fakePackage(pluginsDir, 'node_modules/better-sqlite3', { name: 'better-sqlite3' })
}

test('a plugin install builds the native modules --ignore-scripts left without a binding, and only those', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  const builds: { spec: string; cwd: string }[] = []
  await installPluginSpec(`${PLUGIN}@latest`, [], 1_000, { run: fakeNpm(builds), pluginsDir })
  assert.deepEqual(builds.map((build) => build.spec), ['better-sqlite3@1.0.0'])
  assert.deepEqual(missingNativeBindings(PLUGIN, pluginsDir), [])
}))

test('a native build runs outside the plugins dir, out of reach of its executables, and cleans up', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  const builds: { spec: string; cwd: string }[] = []
  await ensurePluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds))
  assert.equal(builds.length, 1)
  assert.ok(relative(pluginsDir, builds[0]!.cwd).startsWith('..'))
  assert.equal(existsSync(builds[0]!.cwd), false)
}))

test('a manifest version that is not an exact version is never given to npm', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  fakePackage(pluginsDir, 'node_modules/better-sqlite3', { name: 'better-sqlite3', version: 'https://example.com/other.tgz' })
  const builds: { spec: string; cwd: string }[] = []
  await ensurePluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds))
  assert.deepEqual(builds, [])
}))

test('a plugin never builds a native module only another plugin uses', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  fakePackage(pluginsDir, 'node_modules/@antseed/router-local', { name: '@antseed/router-local' })
  const builds: { spec: string; cwd: string }[] = []
  await repairPluginNativeModules('@antseed/router-local', pluginsDir, fakeNpm(builds, true), {})
  assert.deepEqual(builds, [])
}))

test('a failed native build does not reject, and is not retried by the same process', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  const builds: { spec: string; cwd: string }[] = []
  await installPluginSpec(`${PLUGIN}@latest`, [], 1_000, { run: fakeNpm(builds, true), pluginsDir })
  await repairPluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds, true), {})
  assert.equal(builds.length, 1)
}))

test('the plugin update opt-out skips the native build at load', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  const builds: { spec: string; cwd: string }[] = []
  await repairPluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds), { ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1' })
  assert.deepEqual(builds, [])
}))

test('the nested copy a plugin resolves is built even when the hoisted copy has its binding', () => inPluginsDir(async (pluginsDir) => {
  writeBinding(colonyPool(pluginsDir))
  const nested = fakePackage(pluginsDir, `node_modules/${PLUGIN}/node_modules/better-sqlite3`, { name: 'better-sqlite3', version: '2.0.0' })
  const builds: { spec: string; cwd: string }[] = []
  await ensurePluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds))
  assert.deepEqual(builds.map((build) => build.spec), ['better-sqlite3@2.0.0'])
  assert.ok(existsSync(join(nested, 'build', 'Release', 'better_sqlite3.node')))
}))
