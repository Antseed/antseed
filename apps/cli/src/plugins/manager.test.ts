import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installPluginSpec, missingNativeBindings, normalizePluginInstallError, npmCommand, npmInvocation, pluginInstallArgs, pluginsPackageJson } from './manager.js'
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

function fakeModule(pluginsDir: string, name: string, binding?: string): void {
  const dir = join(pluginsDir, 'node_modules', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  if (binding) {
    mkdirSync(join(dir, 'build', 'Release'), { recursive: true })
    writeFileSync(join(dir, 'build', 'Release', binding), '')
  }
}

test('a plugin install builds the native modules --ignore-scripts left without a binding, and only those', async () => {
  const pluginsDir = mkdtempSync(join(tmpdir(), 'antseed-plugins-'))
  try {
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'install') { // what npm leaves behind: the package files, no compiled binding
        fakeModule(pluginsDir, 'better-sqlite3')
        fakeModule(pluginsDir, 'node-datachannel', 'node_datachannel.node')
      }
      if (args[0] === 'rebuild') fakeModule(pluginsDir, 'better-sqlite3', 'better_sqlite3.node')
    }
    await installPluginSpec('@antseed/provider-colony-pool@latest', [], 1_000, { run, pluginsDir })
    assert.deepEqual(calls, [
      ['install', '--ignore-scripts', '@antseed/provider-colony-pool@latest'],
      ['rebuild', 'better-sqlite3'],
    ])
    assert.deepEqual(missingNativeBindings(pluginsDir), [])
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

test('a plugin with no native modules installs with no rebuild', async () => {
  const pluginsDir = mkdtempSync(join(tmpdir(), 'antseed-plugins-'))
  try {
    const calls: string[][] = []
    await installPluginSpec('@antseed/router-local@latest', [], 1_000, { run: async (args) => { calls.push(args) }, pluginsDir })
    assert.deepEqual(calls, [['install', '--ignore-scripts', '@antseed/router-local@latest']])
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

test('a rebuild that leaves a binding missing fails with the command to retry', async () => {
  const pluginsDir = mkdtempSync(join(tmpdir(), 'antseed-plugins-'))
  try {
    const run = async (args: string[]) => { if (args[0] === 'install') fakeModule(pluginsDir, 'better-sqlite3') }
    await assert.rejects(
      installPluginSpec('@antseed/provider-colony-pool@latest', [], 1_000, { run, pluginsDir }),
      /Could not build better-sqlite3.*npm rebuild better-sqlite3/,
    )
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

test('the plugins package.json allows only the native modules\' scripts and keeps what npm wrote', () => {
  assert.deepEqual(pluginsPackageJson(null)['allowScripts'], { 'better-sqlite3': true, 'node-datachannel': true })
  const kept = pluginsPackageJson({ name: 'antseed-plugins', dependencies: { '@antseed/provider-openai': '^1.0.0' }, allowScripts: { 'better-sqlite3': false } })
  assert.deepEqual(kept['dependencies'], { '@antseed/provider-openai': '^1.0.0' })
  assert.deepEqual(kept['allowScripts'], { 'better-sqlite3': false, 'node-datachannel': true }) // a denial the user wrote stays
})
