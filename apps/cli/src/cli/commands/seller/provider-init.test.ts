import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Provider } from '@antseed/node'
import { initializeProvider, startProvider } from './provider-init.js'

function makeProvider(error?: Error): Provider {
  return {
    name: 'test',
    services: ['test-model'],
    maxConcurrency: 1,
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    async init() {
      if (error) throw error
    },
    getCapacity: () => ({ current: 0, max: 1 }),
    async handleRequest(request) {
      return { requestId: request.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }
    },
  }
}

function authFailure(): Error {
  return Object.assign(new Error('OAuth refresh failed (401)'), { code: 'ANTSEED_OAUTH_REFRESH_FAILED' })
}

describe('provider initialization isolation', () => {
  it('retains an unavailable provider without preventing another provider from initializing', async () => {
    const failed = makeProvider(authFailure())
    const healthy = makeProvider()
    assert.equal(await initializeProvider(failed, true), false)
    assert.equal(failed.healthCheckAvailable, false)
    assert.deepEqual(failed.services, ['test-model'])
    assert.equal(await initializeProvider(healthy, true), true)
    assert.notEqual(healthy.healthCheckAvailable, false)
  })

  it('does not suppress configuration or programming errors', async () => {
    await assert.rejects(initializeProvider(makeProvider(new Error('bad config')), true), /bad config/)
  })

  it('fails explicitly if recovery health checks have been disabled', async () => {
    await assert.rejects(initializeProvider(makeProvider(authFailure()), false), /OAuth refresh failed/)
  })
})

describe('starting a provider and filling its capabilities', () => {
  it('never stops the start: a fill that throws becomes a warning line', async () => {
    const throwing = { ...makeProvider(), async fillCapabilities() { throw new Error('listing exploded') } }
    const started = await startProvider(throwing, true)
    assert.equal(started.ready, true)
    assert.match(started.fillFailure ?? '', /listing exploded.*announcing the configured ones/)
    const filled = { ...makeProvider(), serviceCapabilities: {}, async fillCapabilities() { this.serviceCapabilities = { 'test-model': { reasoningEfforts: ['low'] } } } }
    assert.deepEqual(await startProvider(filled, true), { ready: true, before: {}, fillFailure: null })
    assert.deepEqual(filled.serviceCapabilities, { 'test-model': { reasoningEfforts: ['low'] } })
  })

  it('does not fill a provider whose init failed', async () => {
    let filled = false
    const failed = { ...makeProvider(authFailure()), async fillCapabilities() { filled = true } }
    assert.equal((await startProvider(failed, true)).ready, false)
    assert.equal(filled, false)
  })
})
