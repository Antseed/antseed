import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Provider, ServiceCapabilities } from '@antseed/node'
import { fillProviders, initializeProvider } from './provider-init.js'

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

describe('filling the providers\' capabilities', () => {
  it('never stops the start: a fill that throws becomes a warning line', async () => {
    const throwing = { ...makeProvider(), async fillCapabilities() { throw new Error('listing exploded') } }
    const [failed] = await fillProviders([{ provider: throwing, ready: true }])
    assert.match(failed!.fillFailure ?? '', /listing exploded.*announcing the configured ones/)
    const serviceCapabilities: Record<string, ServiceCapabilities> = {}
    const filled = { ...makeProvider(), serviceCapabilities, async fillCapabilities() { serviceCapabilities['test-model'] = { reasoningEfforts: ['low'] } } }
    assert.deepEqual(await fillProviders([{ provider: filled, ready: true }]), [{ provider: filled, before: {}, fillFailure: null }])
    assert.deepEqual(filled.serviceCapabilities, { 'test-model': { reasoningEfforts: ['low'] } })
  })

  it('puts back what a fill wrote before it threw', async () => {
    const serviceCapabilities: Record<string, ServiceCapabilities> = { 'test-model': { contextWindow: 64000 }, kept: { toolUse: true } }
    const provider = {
      ...makeProvider(),
      services: ['test-model', 'other', 'kept'],
      serviceCapabilities,
      async fillCapabilities() {
        serviceCapabilities['test-model'] = { contextWindow: 64000, reasoningEfforts: ['low'] }
        serviceCapabilities.other = { reasoningEfforts: ['high'] }
        throw new Error('second page failed')
      },
    }
    const [started] = await fillProviders([{ provider, ready: true }])
    assert.match(started!.fillFailure ?? '', /second page failed/)
    assert.equal(provider.serviceCapabilities, serviceCapabilities)
    assert.deepEqual(serviceCapabilities, { 'test-model': { contextWindow: 64000 }, kept: { toolUse: true } })
  })

  it('does not copy the capabilities of a provider without a fill', async () => {
    // A map that can't be copied (a Proxy), on a provider that fills nothing.
    const serviceCapabilities = new Proxy<Record<string, ServiceCapabilities>>({ 'test-model': { contextWindow: 64000 } }, {})
    const provider = { ...makeProvider(), serviceCapabilities }
    const [started] = await fillProviders([{ provider, ready: true }])
    assert.equal(started!.before, serviceCapabilities)
    assert.equal(started!.fillFailure, null)
  })

  it('does not fill a provider whose capabilities cannot be copied, and says it read nothing', async () => {
    let filled = false
    const serviceCapabilities = new Proxy<Record<string, ServiceCapabilities>>({ 'test-model': { contextWindow: 64000 } }, {})
    const provider = { ...makeProvider(), serviceCapabilities, async fillCapabilities() { filled = true } }
    const [started] = await fillProviders([{ provider, ready: true }])
    assert.equal(filled, false)
    assert.equal(started!.before, serviceCapabilities)
    assert.match(started!.fillFailure ?? '', /^did not read capabilities from the upstream: they could not be copied \(.+\); announcing the configured ones$/)
  })

  it('still resolves when putting back what a fill wrote throws', async () => {
    const serviceCapabilities: Record<string, ServiceCapabilities> = {}
    const provider = {
      ...makeProvider(),
      serviceCapabilities,
      async fillCapabilities() {
        serviceCapabilities['test-model'] = { reasoningEfforts: ['low'] }
        Object.freeze(serviceCapabilities)
        throw new Error('listing exploded')
      },
    }
    const [started] = await fillProviders([{ provider, ready: true }])
    assert.match(started!.fillFailure ?? '', /^could not read capabilities from the upstream \(listing exploded\); /)
  })

  it('puts back a service named after an Object.prototype key as its own entry', async () => {
    for (const service of ['constructor', '__proto__']) {
      const serviceCapabilities: Record<string, ServiceCapabilities> = {}
      const provider = {
        ...makeProvider(),
        services: [service],
        serviceCapabilities,
        async fillCapabilities() {
          Object.defineProperty(serviceCapabilities, service, { value: { reasoningEfforts: ['low'] }, writable: true, enumerable: true, configurable: true })
          throw new Error('listing exploded')
        },
      }
      const [started] = await fillProviders([{ provider, ready: true }])
      assert.match(started!.fillFailure ?? '', /listing exploded\); announcing the configured ones$/, service)
      assert.equal(Object.hasOwn(serviceCapabilities, service), false, service)
      assert.equal(Object.getPrototypeOf(serviceCapabilities), Object.prototype, service)
    }
  })

  it('does not fill a provider whose init failed', async () => {
    let filled = false
    const failed = { ...makeProvider(authFailure()), async fillCapabilities() { filled = true } }
    assert.equal(await initializeProvider(failed, true), false)
    await fillProviders([{ provider: failed, ready: false }])
    assert.equal(filled, false)
  })

  it('fills the providers at the same time', { timeout: 2000 }, async () => {
    // Each fill finishes only once both have started, so fills run one after another never finish.
    let started = 0
    let release!: () => void
    const bothStarted = new Promise<void>((resolve) => { release = resolve })
    const fill = async () => {
      started += 1
      if (started === 2) release()
      await bothStarted
    }
    const providers = [{ ...makeProvider(), fillCapabilities: fill }, { ...makeProvider(), fillCapabilities: fill }]
    const filled = await fillProviders(providers.map((provider) => ({ provider, ready: true })))
    assert.deepEqual(filled.map(({ provider }) => provider), providers)
    assert.equal(started, 2)
  })
})
