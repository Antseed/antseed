import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { satisfiesRange, useCliNativeModules } from './native-modules.js'

const PLUGIN = '@antseed/provider-colony-pool'

function write(dir: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
}

/** A plugins dir as `npm install --ignore-scripts` leaves it, plus a binding another Node built. */
function pluginsDir(t: TestContext, range: string): string {
  const root = mkdtempSync(join(tmpdir(), 'antseed-native-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  write(join(root, 'node_modules', PLUGIN), {
    'package.json': JSON.stringify({ name: PLUGIN, type: 'module', dependencies: { 'better-sqlite3': range } }),
    'index.js': "import Database from 'better-sqlite3'\nexport const open = () => new Database(':memory:')\n",
  })
  write(join(root, 'node_modules', 'better-sqlite3'), {
    'package.json': JSON.stringify({ name: 'better-sqlite3', version: '12.6.2' }),
    'index.js': "module.exports = function () { throw new Error('NODE_MODULE_VERSION mismatch') }\n",
  })
  return root
}

const importPlugin = (root: string) => import(pathToFileURL(join(root, 'node_modules', PLUGIN, 'index.js')).href)

function warnings(t: TestContext): string[] {
  const lines: string[] = []
  t.mock.method(console, 'warn', (line: string) => { lines.push(line) })
  return lines
}

/** A plugin importing the polyfill entry, beside a node-datachannel copy with no binding. */
function webRtcPluginsDir(t: TestContext): string {
  const root = pluginsDir(t, '^12.6.2')
  write(join(root, 'node_modules', PLUGIN), {
    'package.json': JSON.stringify({ name: PLUGIN, type: 'module', dependencies: { 'node-datachannel': '^0.7.0' } }),
    'index.js': "export { RTCPeerConnection } from 'node-datachannel/polyfill'\n",
  })
  write(join(root, 'node_modules', 'node-datachannel'), {
    'package.json': JSON.stringify({ name: 'node-datachannel', version: '0.7.0', type: 'module', exports: { './polyfill': './polyfill.js' } }),
    'polyfill.js': "export const RTCPeerConnection = null\nthrow new Error('Cannot find module node_datachannel.node')\n",
  })
  return root
}

const webRtcLoaded = () => (process.report.getReport() as unknown as { sharedObjects: string[] })
  .sharedObjects.some((file) => file.endsWith('node_datachannel.node'))

// First in the file: nothing may have loaded the binding in this process yet.
test("choosing the CLI's node-datachannel does not load it, so the child-process probe still runs first", (t) => {
  useCliNativeModules(PLUGIN, webRtcPluginsDir(t))
  assert.equal(webRtcLoaded(), false)
})

test("a plugin importing node-datachannel/polyfill gets the CLI's copy", async (t) => {
  const root = webRtcPluginsDir(t)
  useCliNativeModules(PLUGIN, root)
  assert.equal(typeof (await importPlugin(root)).RTCPeerConnection, 'function')
})

test("a plugin opens a database through the CLI's better-sqlite3 when its own copy does not load", async (t) => {
  const lines = warnings(t)
  const root = pluginsDir(t, '^12.6.2')
  useCliNativeModules(PLUGIN, root)
  const db = (await importPlugin(root)).open()
  assert.deepEqual(db.prepare('SELECT 1 AS one').get(), { one: 1 })
  db.close()
  assert.deepEqual(lines, [])
})

test("a range the CLI's copy does not satisfy keeps the plugin's copy and warns once with the command", async (t) => {
  const lines = warnings(t)
  const root = pluginsDir(t, '^99.0.0')
  useCliNativeModules(PLUGIN, root)
  useCliNativeModules(PLUGIN, root)
  const plugin = await importPlugin(root)
  assert.throws(() => plugin.open(), /NODE_MODULE_VERSION/)
  assert.equal(lines.length, 1)
  assert.ok(lines[0]!.endsWith(`Run: cd "${root}" && npm rebuild better-sqlite3`))
})

test('a Node without module hooks warns when the plugin copy does not load', (t) => {
  const lines = warnings(t)
  const root = pluginsDir(t, '^12.6.2')
  useCliNativeModules(PLUGIN, root, { registerHooks: null })
  assert.equal(lines.length, 1)
})

test("import, import(), require and their subpaths all get the CLI's copies, in ES modules and CommonJS", async (t) => {
  const root = pluginsDir(t, '^12.6.2')
  const stub = "throw new Error('the plugins dir copy')\n"
  write(join(root, 'node_modules', 'node-datachannel'), {
    'package.json': JSON.stringify({ name: 'node-datachannel', version: '0.7.0' }), 'index.js': stub,
  })
  write(join(root, 'node_modules', PLUGIN), {
    'package.json': JSON.stringify({ name: PLUGIN, type: 'module', dependencies: { 'better-sqlite3': '^12.6.2', 'node-datachannel': '^0.7.0' } }),
    'index.js': [
      "import { createRequire } from 'node:module'",
      "import Static from 'better-sqlite3'",
      "import { PeerConnection } from 'node-datachannel'",
      'const require = createRequire(import.meta.url)',
      'export const loaded = async () => [',
      "  Static, (await import('better-sqlite3')).default, require('better-sqlite3'), (await import('./dep.cjs')).default,",
      "  PeerConnection, require('node-datachannel').PeerConnection,",
      "  (await import('node-datachannel/polyfill')).RTCPeerConnection, require('node-datachannel/polyfill').RTCPeerConnection,",
      ']',
    ].join('\n'),
    'dep.cjs': "module.exports = require('better-sqlite3')\n",
  })
  useCliNativeModules(PLUGIN, root)
  const loaded = await (await importPlugin(root)).loaded()
  assert.deepEqual(loaded.map((value: unknown) => typeof value), loaded.map(() => 'function'))
  new loaded[2](':memory:').close()
  new loaded[3](':memory:').close()
})

test("nothing from the plugins dir runs before the plugin asks for it", (t) => {
  warnings(t)
  const root = pluginsDir(t, '^99.0.0')
  write(join(root, 'node_modules', 'better-sqlite3'), { 'index.js': 'globalThis.pluginCopyRan = true\n' })
  useCliNativeModules(PLUGIN, root)
  useCliNativeModules(PLUGIN, root, { registerHooks: null })
  assert.equal((globalThis as { pluginCopyRan?: boolean }).pluginCopyRan, undefined)
})

/** A CLI install whose node-datachannel is `source`, in `hostNodeModules`. */
function hostCopy(t: TestContext, source: string): string {
  const host = mkdtempSync(join(tmpdir(), 'antseed-host-'))
  t.after(() => rmSync(host, { recursive: true, force: true }))
  write(join(host, 'node_modules', 'node-datachannel'), {
    'package.json': JSON.stringify({ name: 'node-datachannel', version: '0.7.0', exports: { '.': './index.js', './polyfill': './polyfill.js' } }),
    'index.js': source,
    'polyfill.js': "exports.RTCPeerConnection = 'host'\n",
  })
  return host
}

const workingBinding = 'exports.PeerConnection = class { createDataChannel() { return { close() {} } } close() {} }\n'

test("a CLI node-datachannel that crashes on load is never given to a plugin, and does not take the process down", async (t) => {
  const root = webRtcPluginsDir(t)
  useCliNativeModules(PLUGIN, root, { from: hostCopy(t, 'process.abort()\n') })
  await assert.rejects(importPlugin(root), /Cannot find module node_datachannel/)
})

test("the desktop's copies on NODE_PATH, away from the CLI bundle, are found", async (t) => {
  const root = webRtcPluginsDir(t)
  const bundle = mkdtempSync(join(tmpdir(), 'antseed-bundle-'))
  const before = process.env['NODE_PATH']
  t.after(() => {
    rmSync(bundle, { recursive: true, force: true })
    if (before === undefined) delete process.env['NODE_PATH']
    else process.env['NODE_PATH'] = before
  })
  process.env['NODE_PATH'] = join(hostCopy(t, workingBinding), 'node_modules')
  useCliNativeModules(PLUGIN, root, { from: bundle })
  assert.equal((await importPlugin(root)).RTCPeerConnection, 'host')
})

test('a plugin linked from a checkout outside the plugins dir gets the CLI copy, or the warning', async (t) => {
  const lines = warnings(t)
  for (const [range, hooks] of [['^12.6.2', undefined], ['^99.0.0', undefined]] as const) {
    const checkout = pluginsDir(t, range)
    const root = mkdtempSync(join(tmpdir(), 'antseed-linked-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'node_modules', '@antseed'), { recursive: true })
    symlinkSync(join(checkout, 'node_modules', PLUGIN), join(root, 'node_modules', PLUGIN), 'junction')
    useCliNativeModules(PLUGIN, root, { registerHooks: hooks })
    const plugin = await importPlugin(root)
    if (range === '^12.6.2') plugin.open().close()
    else assert.ok(lines[0]!.includes(`cd "${realpathSync(join(checkout, 'node_modules', PLUGIN))}" && npm rebuild`))
  }
  assert.equal(lines.length, 1)
})

test('a binding left from another Node still gets the command', (t) => {
  const lines = warnings(t)
  const root = pluginsDir(t, '^12.6.2')
  write(join(root, 'node_modules', 'better-sqlite3'), { 'build/Release/better_sqlite3.node': '\0node_register_module_v1\0' })
  useCliNativeModules(PLUGIN, root, { registerHooks: null })
  assert.equal(lines.length, 1)
})

test("a subpath the CLI's copy does not export stays with the plugin's own copy", async (t) => {
  const root = webRtcPluginsDir(t)
  write(join(root, 'node_modules', 'node-datachannel'), {
    'package.json': JSON.stringify({ name: 'node-datachannel', version: '0.7.0', exports: { './extra': './extra.cjs' } }),
    'extra.cjs': "module.exports = 'own'\n",
  })
  write(join(root, 'node_modules', PLUGIN), {
    'index.js': [
      "import { createRequire } from 'node:module'",
      "export const loaded = async () => [(await import('node-datachannel/extra')).default, createRequire(import.meta.url)('node-datachannel/extra')]",
    ].join('\n'),
  })
  useCliNativeModules(PLUGIN, root)
  assert.deepEqual(await (await importPlugin(root)).loaded(), ['own', 'own'])
})

test('a binding that cannot be read warns without stopping the plugin', (t) => {
  const lines = warnings(t)
  const root = pluginsDir(t, '^12.6.2')
  mkdirSync(join(root, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'), { recursive: true })
  useCliNativeModules(PLUGIN, root, { registerHooks: null })
  assert.equal(lines.length, 1)
})

test('a caret range allows only what npm would', () => {
  assert.ok(satisfiesRange('12.9.0', '^12.6.2'))
  assert.ok(satisfiesRange('0.7.4', '^0.7.0'))
  assert.ok(!satisfiesRange('12.6.1', '^12.6.2'))
  assert.ok(!satisfiesRange('13.0.0', '^12.6.2'))
  assert.ok(!satisfiesRange('0.8.0', '^0.7.0'))
  assert.ok(!satisfiesRange('12.6.2', '>=12'))
})
