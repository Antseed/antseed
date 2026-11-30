import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { TRUSTED_PLUGINS, TRUSTED_PROVIDER_PLUGINS, TRUSTED_ROUTER_PLUGINS, TRUSTED_VERIFIER_PLUGINS, requiredUnitBillingProtocol, resolvePluginPackage } from './registry.js'

test('trusted plugin registry keeps typed lists and verifier invariants', () => {
  assert.deepEqual(TRUSTED_PLUGINS, [
    ...TRUSTED_PROVIDER_PLUGINS,
    ...TRUSTED_ROUTER_PLUGINS,
    ...TRUSTED_VERIFIER_PLUGINS,
  ])
  assert.ok(TRUSTED_PROVIDER_PLUGINS.every((p) => p.type === 'provider'))
  assert.ok(TRUSTED_ROUTER_PLUGINS.every((p) => p.type === 'router'))
  assert.ok(TRUSTED_VERIFIER_PLUGINS.every((p) => p.type === 'verifier'))
  const verifiers = TRUSTED_PLUGINS.filter((p) => p.type === 'verifier')
  assert.ok(verifiers.length > 0, 'expected a curated verifier')
  for (const v of verifiers) {
    assert.match(v.version ?? '', /^\d+\.\d+\.\d+/, `verifier ${v.name} must pin a locked binary version`)
  }
  assert.ok(TRUSTED_PLUGINS.filter((p) => p.type === 'provider').every((p) => !p.version))
  assert.equal(TRUSTED_PLUGINS.some((p) => p.name === 'antseed/noop' || p.package === '@antseed/verifier-noop'), false)
  assert.equal(resolvePluginPackage('antseed-verifier'), '@antseed/antseed-verifier')
})

test('requiredUnitBillingProtocol names the pricing a unit-priced provider needs, by alias or package', () => {
  assert.equal(requiredUnitBillingProtocol('runware-video'), 'fal-video')
  assert.equal(requiredUnitBillingProtocol('@antseed/provider-runware-video'), 'fal-video')
  assert.equal(requiredUnitBillingProtocol('fal-image'), 'openai-images')
  assert.equal(requiredUnitBillingProtocol('runware-image'), 'openai-images')
  assert.equal(requiredUnitBillingProtocol('openai'), undefined)
  assert.equal(requiredUnitBillingProtocol('@someone/other-plugin'), undefined)
})

test('the registry asks for the unit-pricing protocol each plugin requires, for every plugin that requires one', () => {
  // The plugins are not CLI dependencies, so read what each passes to parseRequiredUnitPricing from its source.
  // A call this can't read fails the test rather than being skipped.
  const pluginsDir = fileURLToPath(new URL('../../../../plugins/', import.meta.url))
  const required = new Map<string, string>()
  for (const dir of readdirSync(pluginsDir)) {
    const srcDir = join(pluginsDir, dir, 'src')
    if (!existsSync(srcDir)) continue
    const source = readdirSync(srcDir)
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .map((file) => readFileSync(join(srcDir, file), 'utf8'))
      .join('\n')
      // Comments name the function too; `//` after a colon is part of a URL.
      .replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1')
    const calls = source.split('parseRequiredUnitPricing(').length - 1
    if (calls === 0) continue
    const protocols = [...source.matchAll(/parseRequiredUnitPricing\(([^()]*)\)/g)].map(([, args]) => {
      const last = args!.split(',').at(-1)!.trim()
      const literal = /^'([a-z0-9-]+)'$/.exec(last)?.[1]
      const constant = /^[A-Za-z_]\w*$/.test(last) ? new RegExp(`const ${last}\\s*(?::[^=]+)?=\\s*'([a-z0-9-]+)'`).exec(source)?.[1] : undefined
      return literal ?? constant
    })
    assert.equal(protocols.length, calls, `${dir}: every parseRequiredUnitPricing call is readable`)
    assert.ok(protocols.every((protocol) => protocol !== undefined && protocol === protocols[0]), `${dir}: one protocol, resolved from each call`)
    required.set(`@antseed/${dir}`, protocols[0]!)
  }
  assert.ok(required.size >= 5)
  const registered = new Map(TRUSTED_PROVIDER_PLUGINS.filter((plugin) => plugin.unitBillingProtocol).map((plugin) => [plugin.package, plugin.unitBillingProtocol]))
  assert.deepEqual(registered, required)
})
