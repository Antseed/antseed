import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const PINNED = '1.2.3'
let dir

/** Write a file of the installed tree, by its path under node_modules. */
function put(path, content) {
  const file = join(dir, 'node_modules', path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function putVerifier(under, version) {
  const at = join(under, '@antseed/antseed-verifier')
  put(join(at, 'package.json'), JSON.stringify({ type: 'module', version }))
  put(join(at, 'dist/shared.js'), "export const CHANNEL_BINDING_HEADER = 'x'\n")
  put(join(at, 'dist/confidential-space.js'), 'export function parseStateLocation() {}\n')
  for (const file of ['dstack-app-compose', 'seller-config-rules', 'collect/unix-http', 'image-provenance']) put(join(at, `dist/${file}.js`), '')
}

/** Run the check in the tree, as the Dockerfile does. */
function check() {
  return new Promise((resolve) => {
    execFile(process.execPath, ['check-lock.mjs'], { cwd: dir }, (err, _stdout, stderr) => resolve({ code: err ? err.code : 0, stderr: stderr.trim() }))
  })
}

describe('check-lock', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'check-lock-'))
    copyFileSync(fileURLToPath(new URL('./check-lock.mjs', import.meta.url)), join(dir, 'check-lock.mjs'))
    put('@antseed/cli/package.json', '{"type":"module"}')
    put('@antseed/cli/dist/plugins/registry.js', `export const TRUSTED_VERIFIER_PLUGINS = [{ name: 'antseed-verifier', version: '${PINNED}' }]\n`)
    put('@antseed/provider-core/dist/http-relay.js', "redirect: this._config.redirect ?? 'error'")
    put('@antseed/buyer-core/dist/debug.js', 'ANTSEED_CONTENT_FREE_LOGS')
    putVerifier('.', PINNED)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('passes with the pinned verifier, alone or nested in a plugin too', async () => {
    assert.deepEqual(await check(), { code: 0, stderr: '' })
    putVerifier('@antseed/provider-chutes-e2ee/node_modules', PINNED)
    assert.deepEqual(await check(), { code: 0, stderr: '' })
  })

  it('refuses another verifier at the top level', async () => {
    putVerifier('.', '1.2.4')
    const { code, stderr } = await check()
    assert.equal(code, 1)
    assert.equal(stderr, `${join('node_modules/@antseed/antseed-verifier')} is version 1.2.4, CLI pins ${PINNED}`)
  })

  it('refuses another verifier nested in a plugin, however deep', async () => {
    for (const under of ['@antseed/provider-chutes-e2ee/node_modules', 'some-dependency/node_modules/other/node_modules']) {
      putVerifier(under, '1.2.2')
      const { code, stderr } = await check()
      assert.equal(code, 1, under)
      assert.equal(stderr, `${join('node_modules', under, '@antseed/antseed-verifier')} is version 1.2.2, CLI pins ${PINNED}`)
      putVerifier(under, PINNED)
    }
  })

  it('refuses a tree without the verifier the CLI pins', async () => {
    put('@antseed/cli/dist/plugins/registry.js', 'export const TRUSTED_VERIFIER_PLUGINS = []\n')
    assert.equal((await check()).code, 1)
  })
})
