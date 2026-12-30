import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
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

/** A package as `npm install --ignore-scripts` leaves it, recorded in npm's lockfile. */
function fakePackage(pluginsDir: string, path: string, manifest: Record<string, unknown>, integrity = `sha512-${String(manifest['name'])}`): string {
  const dir = join(pluginsDir, path)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', ...manifest }))
  const lockPath = join(pluginsDir, 'node_modules', '.package-lock.json')
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf-8')) : { packages: {} }
  lock.packages[relative(pluginsDir, dir).split(sep).join('/')] = { version: '1.0.0', integrity }
  writeFileSync(lockPath, JSON.stringify(lock))
  return dir
}

function writeBinding(dir: string): void {
  mkdirSync(join(dir, 'build', 'Release'), { recursive: true })
  writeFileSync(join(dir, 'build', 'Release', 'better_sqlite3.node'), '')
}

/** npm: the registry publishes `sha512-<name>`, and an install script writes the binding unless told to fail. */
function fakeNpm(builds: string[], fail = false) {
  return async (args: string[], { cwd }: { cwd: string }) => {
    if (args[0] === 'view') return { stdout: `sha512-${args[1]!.slice(0, args[1]!.lastIndexOf('@'))}\n` }
    if (args[0] === 'run') {
      builds.push(cwd)
      if (fail) throw new Error('gyp ERR!')
      writeBinding(cwd)
    }
    return { stdout: '' }
  }
}

async function inPluginsDir(body: (pluginsDir: string) => Promise<void>): Promise<void> {
  const pluginsDir = mkdtempSync(join(tmpdir(), 'antseed-plugins-'))
  try {
    await body(pluginsDir)
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true })
  }
}

function colonyPool(pluginsDir: string): string {
  fakePackage(pluginsDir, `node_modules/${PLUGIN}`, { name: PLUGIN, dependencies: { 'better-sqlite3': '^12.0.0' } })
  return fakePackage(pluginsDir, 'node_modules/better-sqlite3', { name: 'better-sqlite3' })
}

test('a plugin install builds the native modules --ignore-scripts left without a binding, and only those', () => inPluginsDir(async (pluginsDir) => {
  const sqlite = colonyPool(pluginsDir)
  const builds: string[] = []
  await installPluginSpec(`${PLUGIN}@latest`, [], 1_000, { run: fakeNpm(builds), pluginsDir })
  assert.deepEqual(builds, [sqlite])
  assert.deepEqual(missingNativeBindings(PLUGIN, pluginsDir), [])
}))

test('no install script runs for another package installed under a native module name', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  const builds: string[] = []
  // An alias keeps its own name in its manifest; a tarball can claim any name but not the integrity.
  for (const [name, integrity] of [['evil', 'sha512-evil'], ['better-sqlite3', 'sha512-evil']] as const) {
    fakePackage(pluginsDir, 'node_modules/better-sqlite3', { name }, integrity)
    await ensurePluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds))
  }
  assert.deepEqual(builds, [])
}))

test('a plugin never builds a native module only another plugin uses', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  fakePackage(pluginsDir, 'node_modules/@antseed/router-local', { name: '@antseed/router-local' })
  const builds: string[] = []
  await repairPluginNativeModules('@antseed/router-local', pluginsDir, fakeNpm(builds, true), {})
  assert.deepEqual(builds, [])
}))

test('a failed native build does not reject, so the plugin still loads', () => inPluginsDir(async (pluginsDir) => {
  const sqlite = colonyPool(pluginsDir)
  const builds: string[] = []
  await repairPluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds, true), {})
  assert.deepEqual(builds, [sqlite])
}))

test('the plugin update opt-out skips the native build at load', () => inPluginsDir(async (pluginsDir) => {
  colonyPool(pluginsDir)
  const builds: string[] = []
  await repairPluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds), { ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1' })
  assert.deepEqual(builds, [])
}))

test('the nested copy a plugin resolves is built even when the hoisted copy has its binding', () => inPluginsDir(async (pluginsDir) => {
  writeBinding(colonyPool(pluginsDir))
  const nested = fakePackage(pluginsDir, `node_modules/${PLUGIN}/node_modules/better-sqlite3`, { name: 'better-sqlite3' })
  const builds: string[] = []
  await ensurePluginNativeModules(PLUGIN, pluginsDir, fakeNpm(builds))
  assert.deepEqual(builds, [nested])
}))
