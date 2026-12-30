import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
    'polyfill.js': "throw new Error('Cannot find module node_datachannel.node')\n",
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
  useCliNativeModules(PLUGIN, root, null)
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
