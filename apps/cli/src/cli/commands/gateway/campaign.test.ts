import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, afterEach, beforeEach, describe } from 'node:test'
import { Command } from 'commander'
import { verifyUtf8 } from '@antseed/node'
import { CAMPAIGN_FILE, claimMessage, readCampaign } from '../../../campaign/claim.js'
import { registerGatewayCommands } from './index.js'
import { gatewayCliRuntime } from './shared.js'

const KEY = '11'.repeat(32)
const ADDRESS = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a'

let dataDir: string
let server: Server
let requests: Array<Record<string, string>>
let answer: { status: number; body: unknown }
const savedUrl = process.env['ANTSEED_CAMPAIGN_CLAIM_URL']

async function run(...args: string[]): Promise<string> {
  const program = new Command()
  program.exitOverride().option('--data-dir <path>').option('--config <path>')
  registerGatewayCommands(program)
  const lines: string[] = []
  const original = console.log
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')) }
  try {
    await program.parseAsync(['node', 'antseed', '--data-dir', dataDir, '--config', join(dataDir, 'config.json'), 'gateway', 'campaign', ...args])
  } finally {
    console.log = original
  }
  return lines.join('\n')
}

function save(contents: string): void {
  writeFileSync(join(dataDir, CAMPAIGN_FILE), contents)
}

describe('antseed gateway campaign', () => {
  beforeEach(async () => {
    // Never ask a buyer that may be running on this machine.
    gatewayCliRuntime.buyerAddresses = async () => null
    dataDir = mkdtempSync(join(tmpdir(), 'antseed-campaign-'))
    writeFileSync(join(dataDir, 'identity.key'), KEY, { mode: 0o600 })
    requests = []
    answer = { status: 200, body: { status: 'recorded' } }
    server = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => { raw += chunk })
      request.on('end', () => {
        requests.push(JSON.parse(raw))
        response.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    process.env['ANTSEED_CAMPAIGN_CLAIM_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/claim`
  })
  afterEach(async () => {
    await new Promise((resolve) => { server.close(resolve) })
    rmSync(dataDir, { recursive: true, force: true })
  })
  after(() => {
    if (savedUrl === undefined) delete process.env['ANTSEED_CAMPAIGN_CLAIM_URL']
    else process.env['ANTSEED_CAMPAIGN_CLAIM_URL'] = savedUrl
  })

  test('without a code there is nothing to send, even with --confirm', async () => {
    assert.match(await run('--confirm'), /no campaign code/)
    for (const bad of ['{', 'null', '{"code":"NOT OK"}', '{"code":7}']) {
      save(bad)
      assert.equal(readCampaign(dataDir), null)
      assert.match(await run('--confirm'), /no campaign code/)
    }
    assert.equal(requests.length, 0)
  })

  test('shows exactly what it would send, and sends nothing', async () => {
    save('{"code":"kr-01"}')
    const shown = JSON.parse(await run('--json'))
    assert.deepEqual(Object.keys(shown.sends).sort(), ['cliVersion', 'code', 'wallet'])
    assert.equal(shown.sends.wallet, ADDRESS)
    const text = await run()
    assert.match(text, /Google Analytics/)
    assert.match(text, /kr-01/)
    assert.match(text, new RegExp(ADDRESS))
    assert.equal(requests.length, 0)
    assert.equal(readCampaign(dataDir)?.status, 'pending')
  })

  test('--confirm sends one claim signed by the wallet, once', async () => {
    save('{"code":"kr-01"}')
    const shown = JSON.parse(await run('--json')).sends
    assert.match(await run('--confirm'), /is credited/)
    assert.equal(requests.length, 1)
    const { signature, ...sent } = requests[0]!
    assert.deepEqual(sent, shown)
    assert.equal(claimMessage('kr-01', ADDRESS), `antseed-campaign-claim-v1|kr-01|${ADDRESS}`)
    assert.ok(verifyUtf8(ADDRESS.slice(2), claimMessage('kr-01', ADDRESS), signature!))
    assert.match(await run('--confirm'), /already credited/)
    assert.match(await run('--decline'), /already credited/)
    assert.equal(requests.length, 1)
  })

  test('--decline sends nothing and is remembered, and can be changed', async () => {
    save('{"code":"kr-01"}')
    assert.match(await run('--decline'), /Nothing was sent/)
    assert.match(await run(), /chose not to/)
    assert.equal(requests.length, 0)
    assert.match(await run('--confirm'), /is credited/)
    await assert.rejects(run('--confirm', '--decline'), /not both/)
  })

  test('a refused or failed claim says so and can be sent again', async () => {
    save('{"code":"kr-01"}')
    answer = { status: 401, body: { error: 'bad_signature' } }
    await assert.rejects(run('--confirm'), /signature was refused.*gateway is not affected/)
    answer = { status: 503, body: { error: 'unavailable' } }
    await assert.rejects(run('--confirm'), /answered 503/)
    // A page that is not the claim route must not count as credited.
    answer = { status: 200, body: {} }
    await assert.rejects(run('--confirm'), /answered 200/)
    assert.equal(readCampaign(dataDir)?.status, 'pending')
    answer = { status: 200, body: { status: 'recorded' } }
    assert.match(await run('--confirm'), /is credited/)
  })

  test('signs nothing when the running buyer pays from another wallet, or there is no wallet', async () => {
    save('{"code":"kr-01"}')
    gatewayCliRuntime.buyerAddresses = async () => new Map([['default', `0x${'33'.repeat(20)}`]])
    await assert.rejects(run('--confirm'), /Nothing was signed/)
    gatewayCliRuntime.buyerAddresses = async () => null
    rmSync(join(dataDir, 'identity.key'))
    await assert.rejects(run('--confirm'), /no wallet yet/)
    assert.equal(existsSync(join(dataDir, 'identity.key')), false)
    assert.equal(requests.length, 0)
    assert.equal(JSON.parse(readFileSync(join(dataDir, CAMPAIGN_FILE), 'utf8')).code, 'kr-01')
  })
})
