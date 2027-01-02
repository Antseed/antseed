import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url))
const DRAIN_ENV = 'ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS'

/** Stands in for the CLI: streams an answer until it stops, which takes its drain time (60 s unless told otherwise). */
const SELLER = `
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
const arg = (name) => process.argv[process.argv.indexOf(name) + 1]
const drainMs = Number(process.env.${DRAIN_ENV} ?? 60_000)
const Database = createRequire(import.meta.url)('better-sqlite3')
mkdirSync(join(arg('--data-dir'), 'payments'), { recursive: true })
const db = new Database(join(arg('--data-dir'), 'payments/sessions.db'))
db.exec('CREATE TABLE IF NOT EXISTS payment_channels (session_id TEXT)')
setInterval(() => console.log('chunk'), 20)
process.on('SIGTERM', () => setTimeout(() => { db.close(); console.log('stopped'); process.exit(0) }, drainMs))
`

/** Cloud Storage and the token exchange, for one launcher. */
async function fakeGoogle() {
  const objects = new Map()
  let generation = 0
  const put = (name, data) => { objects.set(name, { data, generation: String(++generation) }); return String(generation) }
  const server = createServer(async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    const url = new URL(req.url, 'http://google')
    const json = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (url.pathname === '/v1/token') return json(200, { access_token: 'token', expires_in: 3600 })
    const name = url.searchParams.get('name') ?? decodeURIComponent(url.pathname.split('/o/')[1] ?? '')
    if (!name) return json(200, {})
    const found = objects.get(name)
    const expected = url.searchParams.get('ifGenerationMatch')
    if (expected !== null && expected !== (found?.generation ?? '0')) return json(412, {})
    if (req.method === 'POST') return json(200, { generation: put(name, Buffer.concat(body)) })
    if (!found) return json(404, {})
    if (req.method === 'DELETE') { objects.delete(name); return json(200, {}) }
    res.writeHead(200, { 'x-goog-generation': found.generation }).end(found.data)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { objects, put, server, origin: `http://127.0.0.1:${server.address().port}` }
}

/** The launcher as the image runs it on Confidential Space, with its fixed paths and Google moved to this machine. */
async function launch(dir, env, renewMs, args = []) {
  const google = await fakeGoogle()
  const socket = join(dir, 'cs.sock')
  const launcherTokens = createServer((_req, res) => res.end('attestation'))
  await new Promise((resolve) => launcherTokens.listen(socket, resolve))

  const plugins = join(dir, 'node_modules')
  mkdirSync(join(plugins, '@antseed/cli/dist/cli'), { recursive: true })
  writeFileSync(join(plugins, '@antseed/cli/package.json'), '{"type":"module"}')
  writeFileSync(join(plugins, '@antseed/cli/dist/cli/index.js'), SELLER)
  mkdirSync(join(plugins, '@antseed/node'))
  symlinkSync(repo('packages/antseed-verifier'), join(plugins, '@antseed/antseed-verifier'))
  symlinkSync(dirname(createRequire(repo('packages/node/package.json')).resolve('better-sqlite3/package.json')), join(plugins, 'better-sqlite3'))

  const install = (file, replacements) => {
    let source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const [from, to] of replacements) {
      assert.ok(source.includes(from), `${file} no longer has ${from}`)
      source = source.replace(from, to)
    }
    writeFileSync(join(dir, file), source)
  }
  install('launch.mjs', [
    ["'/home/nonroot/.antseed/plugins/node_modules'", JSON.stringify(plugins)],
    ["'/var/lib/antseed'", JSON.stringify(join(dir, 'data'))],
    ["'/run/container_launcher/teeserver.sock'", JSON.stringify(socket)],
  ])
  install('state.mjs', [['renewMs = 20_000', `renewMs = ${renewMs}`]])
  writeFileSync(join(dir, 'google.mjs'), `const real = fetch
globalThis.fetch = (url, init) => real(String(url).replace(/^https:\\/\\/[^/]+/, ${JSON.stringify(google.origin)}), init)\n`)

  const child = spawn(process.execPath, ['--import', join(dir, 'google.mjs'), join(dir, 'launch.mjs'), 'seller', 'start', '--no-dashboard', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env,
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      ANTSEED_IDENTITY_HEX: '11'.repeat(32),
      ANTSEED_GCP_STATE: 'gs://seller-state/tee',
      ANTSEED_GCP_SECRETS: JSON.stringify({ audience: 'workload-identity', secrets: {} }),
      ANTSEED_SELLER_CONFIG_JSON: JSON.stringify({ seller: { providers: { inference: { plugin: 'openai', baseUrl: 'https://upstream.example.com' } } } }),
    },
  })
  let output = ''
  const exited = new Promise((resolve) => child.on('close', resolve))
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  /** Waits up to 8 s, well under the 30 s after which the launcher kills a fenced seller. */
  const until = async (what, done) => {
    for (const deadline = Date.now() + 8_000; !done(); await new Promise((resolve) => setTimeout(resolve, 20))) {
      if (Date.now() > deadline) assert.fail(`${what} did not happen in 8 s:\n${output.replaceAll('chunk\n', '').trim()}\n(${output.split('chunk').length - 1} chunks streamed)`)
    }
  }
  return {
    ...google, child, exited, until,
    output: () => output,
    close() {
      // The seller too: its launcher can't pass on a SIGKILL.
      child.kill('SIGTERM')
      google.server.close()
      launcherTokens.close()
    },
  }
}

describe('the TEE seller launcher, while a stream is running', () => {
  let dir
  before(() => { dir = mkdtempSync(join(tmpdir(), 'tee-')) })
  after(() => rmSync(dir, { recursive: true, force: true }))

  const start = async (t, name, env = {}, renewMs = 20_000) => {
    mkdirSync(join(dir, name))
    const launcher = await launch(join(dir, name), env, renewMs)
    t.after(() => launcher.close())
    await launcher.until('the stream', () => launcher.output().includes('chunk'))
    return launcher
  }

  it('cuts the stream off and saves nothing when another instance takes the lease, whatever drain time the operator set', async (t) => {
    const { put, objects, until, output, child, exited } = await start(t, 'lost', { [DRAIN_ENV]: '60000' }, 100)
    put('tee/lease', Buffer.from(JSON.stringify({ holder: 'another instance', expiresAt: Date.now() + 120_000 })))
    await until('the stop', () => child.exitCode !== null)
    assert.equal(await exited, 1)
    assert.match(output(), /lost the state lease.*stopping this seller[^]*stopped/)
    assert.equal(objects.has('tee/payments/sessions.db'), false)
    assert.match(objects.get('tee/lease').data.toString(), /another instance/)
  })

  it('stops at once on SIGTERM, so there is time to save the state and release the lease', async (t) => {
    const { objects, until, child, exited } = await start(t, 'stop')
    child.kill('SIGTERM')
    await until('the stop', () => child.exitCode !== null)
    assert.equal(await exited, 0)
    assert.equal(objects.has('tee/payments/sessions.db'), true)
    assert.equal(objects.has('tee/lease'), false)
  })

  for (const args of [['--shutdown-drain-timeout-ms', '60000'], ['--shutdown-drain-timeout-ms=60000']]) {
    it(`starts no seller with a drain time of its own (${args.join(' ')})`, async (t) => {
      const name = `flag-${args.length}`
      mkdirSync(join(dir, name))
      const { objects, until, output, child, exited, close } = await launch(join(dir, name), {}, 20_000, args)
      t.after(close)
      await until('the refusal', () => child.exitCode !== null)
      assert.equal(await exited, 1)
      assert.match(output(), /--shutdown-drain-timeout-ms can't be set/)
      assert.equal(output().includes('chunk'), false)
      assert.equal(objects.has('tee/lease'), false)
    })
  }

  it('sets a variable the CLI reads', () => {
    assert.ok(readFileSync(repo('apps/cli/src/cli/commands/seller/start.ts'), 'utf8').includes(`process.env['${DRAIN_ENV}']`))
  })
})
