import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ConfigField, Provider } from '@antseed/node'
import { WORKER_E2E_CAPABILITY } from '@antseed/node/worker-e2e'
import { resolveEffectiveSellerConfig } from '../../../config/effective.js'
import { configOverridesPath, loadSellerConfig } from '../../../config/overrides.js'
import { SellerPriceReload, type PriceReloadProvider } from './price-reload.js'
import { buildSellerPluginRuntimeEnv, mergeSellerRuntimeEnv } from './start.js'

type Pricing = Provider['pricing']
type Services = Record<string, { pricing?: Pricing['defaults']; enabled?: boolean }>

const FIELDS: ConfigField[] = [
  { key: 'ANTSEED_INPUT_USD_PER_MILLION', label: 'in', type: 'number', default: 10 },
  { key: 'ANTSEED_OUTPUT_USD_PER_MILLION', label: 'out', type: 'number', default: 10 },
]
const rates = (input: number, output = input) => ({ inputUsdPerMillion: input, outputUsdPerMillion: output })
const openai = (defaults: Pricing['defaults'] | undefined, services: Services = { m: {} }) => ({ plugin: 'openai', ...(defaults ? { defaults } : {}), services })

function makeProvider(pricing: Pricing, extra: Partial<Provider> = {}): Provider {
  return {
    name: 'openai', services: ['m'], maxConcurrency: 1, pricing,
    handleRequest: async () => { throw new Error('unused') },
    getCapacity: () => ({ current: 0, max: 1 }),
    ...extra,
  }
}

interface SetupOptions {
  overrides?: unknown
  flags?: { inputUsdPerMillion?: number }
  env?: Record<string, string>
}

async function setup(t: TestContext, config: Record<string, ReturnType<typeof openai>>, providers: Record<string, Provider>, options: SetupOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-price-reload-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'config.json')
  const write = (path: string, value: unknown) => {
    writeFileSync(`${path}.tmp`, typeof value === 'string' ? value : JSON.stringify(value))
    renameSync(`${path}.tmp`, path)
  }
  const save = (next: Record<string, ReturnType<typeof openai>>) => write(configPath, { seller: { providers: next } })
  save(config)
  if (options.overrides) write(configOverridesPath(dir), options.overrides)
  const flags = options.flags ?? {}
  const applied: Pricing[][] = []
  const warnings: string[] = []
  const reload = new SellerPriceReload({
    configPath, dataDir: dir,
    started: resolveEffectiveSellerConfig({ config: (await loadSellerConfig(configPath, dir)).config, sellerOverrides: flags }),
    runtimeOverrides: flags,
    pluginConfig: (seller, { name, basePluginConfig }) => mergeSellerRuntimeEnv(basePluginConfig, buildSellerPluginRuntimeEnv(seller, name), { forcePricingOverride: flags.inputUsdPerMillion !== undefined }),
    providers: Object.entries(providers).map(([name, provider]): PriceReloadProvider => ({ name, provider, configFields: FIELDS, basePluginConfig: options.env ?? {} })),
    apply: (updates) => {
      for (const [provider, pricing] of updates) provider.pricing = pricing
      applied.push([...updates.values()])
    },
    log: () => {}, warn: (message) => warnings.push(message),
  })
  return { reload, applied, warnings, save, write, configPath, overridesPath: configOverridesPath(dir) }
}

test('a saved price edit is applied once, and an edit of another setting is not', async (t) => {
  const provider = makeProvider({ defaults: rates(1) })
  const h = await setup(t, { a: openai(rates(1)) }, { a: provider })
  await h.reload.check()
  assert.equal(h.applied.length, 0, 'the prices it started with are no edit')
  h.save({ a: openai({ ...rates(2, 3), cachedInputUsdPerMillion: 0.5 }, { m: { pricing: rates(5, 6) } }) })
  await h.reload.check()
  await h.reload.check()
  assert.deepEqual(h.applied, [[{ defaults: { ...rates(2, 3), cachedInputUsdPerMillion: 0.5 }, services: { m: rates(5, 6) } }]])
  h.write(h.configPath, { seller: { maxConcurrentBuyers: 3, providers: { a: openai({ ...rates(2, 3), cachedInputUsdPerMillion: 0.5 }, { m: { pricing: rates(5, 6) } }) } } })
  await h.reload.check()
  assert.equal(h.applied.length, 1)
  assert.deepEqual(h.warnings, [])
})

test('prices saved from the dashboard over a read-only config count, at start and while running', async (t) => {
  const patch = (input: number) => ({ seller: { providers: { a: { defaults: { inputUsdPerMillion: input } } } } })
  const provider = makeProvider({ defaults: rates(4, 1) })
  const h = await setup(t, { a: openai(rates(1)) }, { a: provider }, { overrides: patch(4) })
  await h.reload.check()
  assert.equal(h.applied.length, 0, 'the config file alone must not replace the dashboard price')
  h.write(h.overridesPath, patch(6))
  await h.reload.check()
  assert.deepEqual(provider.pricing.defaults, rates(6, 1))
})

test('an edit that cannot be applied keeps every current price and says so once', async (t) => {
  const a = makeProvider({ defaults: rates(1) })
  const b = makeProvider({ defaults: rates(1) })
  const h = await setup(t, { a: openai(rates(1)), b: openai(rates(1)) }, { a, b })
  h.save({ a: openai(rates(9)), b: openai(rates(-1, 9)) })
  await h.reload.check()
  await h.reload.check()
  assert.equal(h.warnings.length, 1)
  h.write(h.configPath, '{ not json')
  await h.reload.check()
  assert.equal(h.warnings.length, 2)
  assert.equal(h.applied.length, 0)
  assert.deepEqual(a.pricing.defaults, rates(1))
})

test('flags and environment prices keep winning, as at start', async (t) => {
  const flag = makeProvider({ defaults: rates(42, 1) })
  const h = await setup(t, { a: openai(rates(1)) }, { a: flag }, { flags: { inputUsdPerMillion: 42 } })
  h.save({ a: openai(rates(7, 8)) })
  await h.reload.check()
  assert.deepEqual(flag.pricing.defaults, rates(42, 8))

  const env = makeProvider({ defaults: rates(3, 1) })
  const withEnv = await setup(t, { a: openai(rates(1)) }, { a: env }, { env: { ANTSEED_INPUT_USD_PER_MILLION: '3' } })
  withEnv.save({ a: openai(rates(7, 8)) })
  await withEnv.reload.check()
  assert.deepEqual(env.pricing.defaults, rates(3, 8))
})

test('a price that turns a service free, or a free one paid, waits for a restart', async (t) => {
  const provider = makeProvider({ defaults: rates(1), services: { free: rates(0) } }, { services: ['m', 'free'] })
  const h = await setup(t, { a: openai(rates(1), { m: {}, free: { pricing: rates(0) } }) }, { a: provider })
  h.save({ a: openai(rates(1), { m: { pricing: rates(0) }, free: { pricing: rates(0) } }) })
  await h.reload.check()
  h.save({ a: openai(rates(1), { m: {}, free: { pricing: rates(2) } }) })
  await h.reload.check()
  assert.equal(h.applied.length, 0)
  assert.equal(h.warnings.length, 2)
  assert.match(h.warnings[0]!, /"m" changes between free and paid/)
  assert.match(h.warnings[1]!, /"free" changes between free and paid/)
})

test('a service taken out of the config, still served until the restart, keeps its price', async (t) => {
  const provider = makeProvider({ defaults: rates(1), services: { gone: rates(50) } }, { services: ['m', 'gone', 'plain'] })
  const h = await setup(t, { a: openai(rates(1), { m: {}, gone: { pricing: rates(50) }, plain: {} }) }, { a: provider })
  h.save({ a: openai(rates(1), { m: {}, added: { pricing: rates(9) } }) })
  await h.reload.check()
  assert.equal(h.applied.length, 0)
  h.save({ a: openai(rates(2), { m: {} }) })
  await h.reload.check()
  assert.deepEqual(provider.pricing, { defaults: rates(2), services: { gone: rates(50), plain: rates(1) } })
})

test('a colony pool, and a plugin with prices of its own, keep the prices they started with', async (t) => {
  const pool = makeProvider({ defaults: rates(1) }, { peerCapabilities: [WORKER_E2E_CAPABILITY] })
  const own = makeProvider({ defaults: rates(77) })
  const h = await setup(t, { pool: openai(rates(1)), own: openai(rates(1)) }, { pool, own })
  await h.reload.check()
  assert.deepEqual(h.warnings, [])
  h.save({ pool: openai(rates(2)), own: openai(rates(1)) })
  await h.reload.check()
  h.save({ pool: openai(rates(1)), own: openai(rates(2)) })
  await h.reload.check()
  assert.equal(h.applied.length, 0)
  assert.match(h.warnings[0]!, /"pool" takes new prices only when the seller restarts/)
  assert.match(h.warnings[1]!, /"own" takes new prices only when the seller restarts/)
})
