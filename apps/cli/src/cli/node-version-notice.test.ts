import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { nodeVersionNotice } from './node-version-notice.js'

const CLI = fileURLToPath(new URL('./index.js', import.meta.url))

/** Runs `antseed --version` with `process.versions` changed before the CLI loads. */
function runCli(versions: Record<string, string>, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const preload = `Object.defineProperty(process, 'versions', { value: { ...process.versions, ...${JSON.stringify(versions)} } })`
  const { ELECTRON_RUN_AS_NODE: _electron, ...inherited } = process.env
  return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, CLI, '--version', ...args], {
    encoding: 'utf8',
    env: { ...inherited, ...env },
  })
}

test('a Node.js older than 24 gets the notice, 24 and newer do not', () => {
  for (const node of ['20.20.2', '22.24.0', '23.11.1']) {
    const notice = nodeVersionNotice({ versions: { node }, argv: [], env: {} })
    assert.match(notice ?? '', new RegExp(`Node\\.js ${node.replaceAll('.', '\\.')}`))
    assert.match(notice ?? '', /Node\.js 24/)
    assert.match(notice ?? '', /new terminal.*node --version/s)
    assert.match(notice ?? '', /npm install -g @antseed\/cli@latest/)
    assert.match(notice ?? '', /background service: first make it start the new Node\.js and the new antseed\./)
    assert.match(notice ?? '', /systemctl daemon-reload before the restart/)
    assert.ok(notice?.split('\n').every((line) => line.length <= 100))
  }
  for (const node of ['24.0.0', '24.21.0', '26.1.0', '100.0.0']) {
    assert.equal(nodeVersionNotice({ versions: { node }, argv: [], env: {} }), null)
  }
})

test('the Node.js notice is silent with --json and inside the desktop app', () => {
  const node = '20.20.2'
  assert.equal(nodeVersionNotice({ versions: { node }, argv: ['node', 'antseed', 'seller', 'status', '--json'], env: {} }), null)
  assert.equal(nodeVersionNotice({ versions: { node, electron: '40.0.0' }, argv: [], env: {} }), null)
  assert.equal(nodeVersionNotice({ versions: { node }, argv: [], env: { ELECTRON_RUN_AS_NODE: '1' } }), null)
})

test('the CLI prints the Node.js notice on stderr only, and still runs the command', () => {
  const current = runCli({ node: '24.0.0' })
  assert.equal(current.status, 0)
  assert.equal(current.stderr, '')

  const old = runCli({ node: '20.20.2' })
  assert.match(old.stderr, /Node\.js 20\.20\.2/)
  assert.equal(old.stdout, current.stdout)
  assert.equal(old.status, 0)

  assert.equal(runCli({ node: '20.20.2' }, ['--json']).stderr.includes('Node.js 20.20.2'), false)
  assert.equal(runCli({ node: '20.20.2' }, [], { ELECTRON_RUN_AS_NODE: '1' }).stderr, '')
})
