import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Provider, ServiceCapabilities } from '@antseed/node'
import { fillProviders, initializeProvider } from './provider-init.js'
import { inferredTokenLimits, restoreDivergedCapabilities } from './same-name-capabilities.js'

// The node's own start check, which refuses same-name providers that disagree on a shared service.
// It is internal to @antseed/node, so the test loads it from the workspace build.
const { assertSameNameUpstreamsAgree } = await import(
  new URL('../../../../../../packages/node/dist/seller-request-handler.js', import.meta.url).href
) as { assertSameNameUpstreamsAgree: (providers: readonly Provider[]) => void }

/** A provider whose `fillCapabilities()` fills capabilities in place, as a plugin does from its upstream. */
function makeProvider(
  name: string,
  configured: Record<string, ServiceCapabilities> | undefined,
  fill: (capabilities: Record<string, ServiceCapabilities>) => void,
): Provider {
  const serviceCapabilities = configured ?? {}
  return {
    name,
    services: ['m', 'other'],
    maxConcurrency: 1,
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    serviceCapabilities,
    async fillCapabilities() {
      fill(serviceCapabilities)
    },
    getCapacity: () => ({ current: 0, max: 1 }),
    async handleRequest(request) {
      return { requestId: request.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }
    },
  }
}

/** As `antseed seller start` starts them: `init()` one by one, then every fill, then the same-name step. */
async function startProviders(providers: Provider[]): Promise<{ warnings: string[] }> {
  const started = []
  for (const provider of providers) started.push({ provider, ready: await initializeProvider(provider, true) })
  return { warnings: restoreDivergedCapabilities(await fillProviders(started)) }
}

const filled: ServiceCapabilities = { reasoning: true, reasoningEfforts: ['low', 'high'] }

describe('same-name providers whose upstreams fill capabilities differently', () => {
  it('announces the configured capabilities on both, so the start is not refused', async () => {
    const configured = { m: { contextWindow: 64000 }, other: { contextWindow: 32000 } }
    // One upstream publishes levels for `m`; the other fails, so its provider fills nothing.
    const a = makeProvider('openai', structuredClone(configured), (caps) => {
      caps.m = { ...caps.m, ...filled }
    })
    const b = makeProvider('openai', structuredClone(configured), () => {})

    const entries = await fillProviders([a, b].map((provider) => ({ provider, ready: true })))
    // Without the restore, the node refuses this start.
    assert.throws(() => assertSameNameUpstreamsAgree([a, b]), /sharing the name "openai" offer "m"/)

    const warnings = restoreDivergedCapabilities(entries)
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
    assert.deepEqual(a.serviceCapabilities, configured)
    assert.deepEqual(b.serviceCapabilities, configured)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /^Providers named "openai" read different capabilities from their upstreams for m;/)
  })

  it('removes a filled entry the seller never configured', async () => {
    const a = makeProvider('OpenAI', undefined, (caps) => {
      caps.m = { ...filled }
    })
    const b = makeProvider('openai', undefined, () => {})
    const { warnings } = await startProviders([a, b])
    assert.deepEqual(a.serviceCapabilities, {})
    assert.deepEqual(b.serviceCapabilities, {})
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
    assert.equal(warnings.length, 1)
  })

  it('keeps fills that agree, a lone provider\'s fill and different names', async () => {
    const same = [
      makeProvider('openai', undefined, (caps) => { caps.m = { ...filled } }),
      makeProvider('openai', undefined, (caps) => { caps.m = { ...filled } }),
    ]
    const lone = makeProvider('local-llm', undefined, (caps) => { caps.m = { ...filled } })
    const { warnings } = await startProviders([...same, lone])
    assert.deepEqual(warnings, [])
    for (const provider of [...same, lone]) assert.deepEqual(provider.serviceCapabilities, { m: filled })
  })

  it('keeps lists that differ only in order, since buyers read them as the same set', async () => {
    const a = makeProvider('openai', undefined, (caps) => { caps.m = { reasoning: true, reasoningEfforts: ['low', 'high'] } })
    const b = makeProvider('openai', undefined, (caps) => { caps.m = { reasoning: true, reasoningEfforts: ['high', 'low'] } })
    const { warnings } = await startProviders([a, b])
    assert.deepEqual(warnings, [])
    assert.deepEqual(a.serviceCapabilities?.m?.reasoningEfforts, ['low', 'high'])
    assert.deepEqual(b.serviceCapabilities?.m?.reasoningEfforts, ['high', 'low'])
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
  })

  it('restores only what the fill changed: a disagreement init() made still reaches the node', async () => {
    // Each upstream sets something of its own at init (as Venice does with speech voices), then one fills a list.
    const make = (contextWindow: number, fill: (caps: Record<string, ServiceCapabilities>) => void): Provider => {
      const provider = makeProvider('openai', { m: { toolUse: true } }, fill)
      provider.init = async () => { provider.serviceCapabilities!.m = { ...provider.serviceCapabilities!.m, contextWindow } }
      return provider
    }
    const a = make(64000, (caps) => { caps.m = { ...caps.m, ...filled } })
    const b = make(32000, () => {})
    assert.deepEqual((await startProviders([a, b])).warnings, [])
    assert.deepEqual(a.serviceCapabilities?.m, { toolUse: true, contextWindow: 64000, ...filled })
    assert.throws(() => assertSameNameUpstreamsAgree([a, b]), /sharing the name "openai" offer "m"/)
  })

  it('leaves capabilities that already disagreed before init for the node to refuse', async () => {
    const a = makeProvider('openai', { m: { contextWindow: 64000 } }, (caps) => { caps.m = { ...caps.m, ...filled } })
    const b = makeProvider('openai', { m: { contextWindow: 32000 } }, () => {})
    const { warnings } = await startProviders([a, b])
    assert.deepEqual(warnings, [])
    assert.deepEqual(a.serviceCapabilities, { m: { contextWindow: 64000, ...filled } })
    assert.throws(() => assertSameNameUpstreamsAgree([a, b]))
  })

  it('does not write to a provider whose capabilities the fill left alone', async () => {
    // A provider without a fill, whose map is frozen, beside a same-name one whose upstream fills `m`.
    const configured = { m: { contextWindow: 64000 } }
    const plain: Provider = { ...makeProvider('openai', undefined, () => {}), serviceCapabilities: Object.freeze(structuredClone(configured)) }
    delete plain.fillCapabilities
    const filling = makeProvider('openai', structuredClone(configured), (caps) => { caps.m = { ...caps.m, ...filled } })
    const { warnings } = await startProviders([plain, filling])
    assert.equal(warnings.length, 1)
    assert.deepEqual(filling.serviceCapabilities, configured)
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([plain, filling]))
  })

  it('never throws when a filled map cannot be put back, and leaves the disagreement for the node to refuse', async () => {
    const configured = { m: { contextWindow: 64000 } }
    // A third-party fill that freezes its map after filling `m`, beside a same-name provider that fills nothing.
    const frozen = makeProvider('openai', structuredClone(configured), (caps) => {
      caps.m = { ...caps.m, ...filled }
      Object.freeze(caps)
    })
    const plain = makeProvider('openai', structuredClone(configured), () => {})
    let warnings: string[] = []
    await assert.doesNotReject(async () => { ({ warnings } = await startProviders([frozen, plain])) })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /could not put back the configured values for m/)
    assert.deepEqual(plain.serviceCapabilities, configured)
    assert.throws(() => assertSameNameUpstreamsAgree([frozen, plain]), /sharing the name "openai" offer "m"/)
  })

  it('reconciles token limits filled differently, keeping limits that agree and the configured caps', async () => {
    // A seller's tier cap on `m`; `other` is left for the upstreams to fill.
    const configured = { m: { contextWindow: 272000 } }
    // Both upstreams report the same output cap for `m`; for `other` one reports a 1M window, the other a 128k one.
    const a = makeProvider('openai', structuredClone(configured), (caps) => {
      caps.m = { ...caps.m, maxOutputTokens: 128000 }
      caps.other = { contextWindow: 1_000_000, maxOutputTokens: 128000 }
    })
    const b = makeProvider('openai', structuredClone(configured), (caps) => {
      caps.m = { ...caps.m, maxOutputTokens: 128000 }
      caps.other = { contextWindow: 128000, maxOutputTokens: 128000 }
    })
    const { warnings } = await startProviders([a, b])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /^Providers named "openai" read different capabilities from their upstreams for other;/)
    for (const provider of [a, b]) {
      assert.deepEqual(provider.serviceCapabilities, { m: { contextWindow: 272000, maxOutputTokens: 128000 } })
    }
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
  })

  it('treats a field a fill left undefined as absent, so same-name providers still agree', async () => {
    // Beside an entry both configure: the explicit undefined announces nothing, so nothing is rolled back.
    const configured = { m: { toolUse: true } }
    const a = makeProvider('openai', structuredClone(configured), (caps) => { caps.m = { ...caps.m, contextWindow: undefined } })
    const b = makeProvider('openai', structuredClone(configured), () => {})
    const first = await startProviders([a, b])
    assert.deepEqual(first.warnings, [])
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
    // Where neither configures one: the fill's entry holds only the undefined field, and goes.
    const c = makeProvider('openai', {}, (caps) => { caps.m = { contextWindow: undefined } })
    const d = makeProvider('openai', {}, () => {})
    const second = await startProviders([c, d])
    assert.equal(second.warnings.length, 1)
    assert.match(second.warnings[0]!, /; announcing the configured values where they differ$/)
    assert.equal(Object.hasOwn(c.serviceCapabilities ?? {}, 'm'), false)
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([c, d]))
  })

  it('keeps reasoning efforts both upstreams agree on when only their token limits differ', async () => {
    const efforts = { reasoning: true, reasoningEfforts: ['low', 'high'] }
    // Only one upstream states a window; both list the same efforts (in another order).
    const a = makeProvider('openai', {}, (caps) => { caps.m = { ...efforts, contextWindow: 200000 } })
    const b = makeProvider('openai', {}, (caps) => { caps.m = { reasoning: true, reasoningEfforts: ['high', 'low'] } })
    const { warnings } = await startProviders([a, b])
    assert.equal(warnings.length, 1)
    assert.deepEqual(a.serviceCapabilities, { m: efforts })
    assert.deepEqual(b.serviceCapabilities, { m: { reasoning: true, reasoningEfforts: ['high', 'low'] } })
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
  })

  it('keeps token limits both upstreams agree on when only their reasoning efforts differ', async () => {
    const configured = { m: { toolUse: true } }
    const limits = { contextWindow: 131072, maxOutputTokens: 32768 }
    const a = makeProvider('openai', structuredClone(configured), (caps) => { caps.m = { ...caps.m, ...limits, reasoning: true, reasoningEfforts: ['low'] } })
    const b = makeProvider('openai', structuredClone(configured), (caps) => { caps.m = { ...caps.m, ...limits } })
    const { warnings } = await startProviders([a, b])
    assert.equal(warnings.length, 1)
    for (const provider of [a, b]) assert.deepEqual(provider.serviceCapabilities, { m: { toolUse: true, ...limits } })
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
  })

  it('puts back the whole entry when a field outside the filled groups differs', async () => {
    const configured = { m: { reasoning: false } }
    const a = makeProvider('openai', structuredClone(configured), (caps) => { caps.m = { ...caps.m, contextWindow: 8192, toolUse: true } })
    const b = makeProvider('openai', structuredClone(configured), (caps) => { caps.m = { ...caps.m, contextWindow: 8192 } })
    const { warnings } = await startProviders([a, b])
    assert.equal(warnings.length, 1)
    for (const provider of [a, b]) assert.deepEqual(provider.serviceCapabilities, configured)
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
  })

  it('puts back a configured window when only one upstream fills the output cap', async () => {
    const configured = { m: { contextWindow: 64000 } }
    const a = makeProvider('local-llm', structuredClone(configured), (caps) => { caps.m = { ...caps.m, maxOutputTokens: 8000 } })
    const b = makeProvider('local-llm', structuredClone(configured), () => {})
    const { warnings } = await startProviders([a, b])
    assert.equal(warnings.length, 1)
    assert.deepEqual(a.serviceCapabilities, configured)
    assert.deepEqual(b.serviceCapabilities, configured)
    assert.doesNotThrow(() => assertSameNameUpstreamsAgree([a, b]))
  })
})

describe('token limits read from upstreams', () => {
  /** As `antseed seller start` reads them: every fill, the same-name step, then what each provider inferred. */
  async function inferredAfterStart(providers: Provider[]) {
    const started = []
    for (const provider of providers) started.push({ provider, ready: await initializeProvider(provider, true) })
    const filled = await fillProviders(started)
    restoreDivergedCapabilities(filled)
    return filled.map(inferredTokenLimits)
  }

  it('names only the limits the fill added, never a configured one or a reasoning field', async () => {
    const provider = makeProvider('openai', { m: { contextWindow: 272000 } }, (caps) => {
      caps.m = { ...caps.m, maxOutputTokens: 128000, reasoning: true }
      caps.other = { contextWindow: 1_000_000, maxOutputTokens: 128000 }
    })
    assert.deepEqual(await inferredAfterStart([provider]), [{ m: ['maxOutputTokens'], other: ['contextWindow', 'maxOutputTokens'] }])
  })

  it('names nothing for a provider that does not fill, nor for limits put back to the configured values', async () => {
    const plain: Provider = { ...makeProvider('plain', { m: { contextWindow: 8192 } }, () => {}), fillCapabilities: undefined }
    // Same-name upstreams that read different windows for `other`: both go back to none.
    const a = makeProvider('openai', undefined, (caps) => { caps.other = { contextWindow: 1_000_000 } })
    const b = makeProvider('openai', undefined, (caps) => { caps.other = { contextWindow: 128000 } })
    assert.deepEqual(await inferredAfterStart([plain, a, b]), [undefined, undefined, undefined])
  })

  it('names a service called __proto__ as an own entry', async () => {
    const provider = makeProvider('openai', undefined, (caps) => {
      Object.defineProperty(caps, '__proto__', { value: { contextWindow: 32768 }, writable: true, enumerable: true, configurable: true })
    })
    const [inferred] = await inferredAfterStart([provider])
    assert.ok(inferred && Object.hasOwn(inferred, '__proto__'))
    assert.deepEqual(inferred['__proto__'], ['contextWindow'])
  })
})
