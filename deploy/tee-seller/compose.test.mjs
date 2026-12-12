import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, before, after } from 'node:test'

const SCRIPT = new URL('./compose.mjs', import.meta.url).pathname
const IMAGE = `ghcr.io/antseed/tee-seller@sha256:${'a'.repeat(64)}`
const PEER = 'b'.repeat(40)

function seller(displayName) {
  return {
    identity: { displayName },
    seller: { providers: { inference: { plugin: 'openai', baseUrl: 'https://upstream.example', apiKeyEnv: 'OPENAI_API_KEY', services: { m: { upstreamModel: 'm' } } } } },
  }
}

describe('compose.mjs', () => {
  let dir
  before(() => { dir = mkdtempSync(join(tmpdir(), 'tee-compose-')) })
  after(() => rmSync(dir, { recursive: true, force: true }))

  function runCompose(config, ...args) {
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify(config))
    return spawnSync(process.execPath, [SCRIPT, '--image', IMAGE, '--peer', PEER, '--config', file, ...args], { encoding: 'utf8' })
  }

  function compose(config, ...args) {
    const { status, stdout, stderr } = runCompose(config, ...args)
    assert.equal(status, 0, stderr)
    return JSON.parse(stdout)
  }

  it('names the inline config after its content and mounts it', () => {
    const out = compose(seller('A'))
    const [name] = Object.keys(out.configs)
    const content = out.configs[name].content
    assert.equal(name, `seller-config-${createHash('sha256').update(content).digest('hex')}`)
    assert.deepEqual(out.services.seller.configs, [{ source: name, target: '/etc/antseed/config.json' }])
  })

  it('changes the service definition when only the config changes, so compose recreates the seller', () => {
    const a = compose(seller('A'))
    const b = compose(seller('B'))
    assert.notDeepEqual(a.services.seller, b.services.seller)
    assert.deepEqual(compose(seller('A')), a)
  })

  it('declares the fallback RPC list as a secret only when opted in', () => {
    const config = seller('A')
    assert.equal(compose(config).services.seller.environment.ANTSEED_BASE_FALLBACK_RPC_URLS, undefined)
    const { environment } = compose(config, '--fallback-rpc-urls-secret').services.seller
    assert.equal(environment.ANTSEED_BASE_FALLBACK_RPC_URLS, '${ANTSEED_BASE_FALLBACK_RPC_URLS}')
  })

  it('rejects literal overrides of declared secrets before writing compose JSON', () => {
    for (const name of ['ANTSEED_BASE_RPC_URL', 'ANTSEED_BASE_FALLBACK_RPC_URLS', 'OPENAI_API_KEY']) {
      const { status, stdout, stderr } = runCompose(seller('A'), '--rpc-url-secret', '--fallback-rpc-urls-secret', '--env', `${name}=example-value`)
      assert.equal(status, 1)
      assert.equal(stdout, '')
      assert.equal(stderr.trim(), `--env cannot override encrypted variable ${name}`)
    }
  })
})
