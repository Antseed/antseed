import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { TRUSTED_PLUGINS, TRUSTED_PROVIDER_PLUGINS, TRUSTED_ROUTER_PLUGINS, TRUSTED_VERIFIER_PLUGINS, knownUpstreamModels, lacksServiceTokenPrices, requiredUnitBillingProtocol, requiresHttpsBaseUrl, resolvePluginPackage, videoProviderName } from './registry.js'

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

test('the CLI pins the antseed-verifier version of this repository, which the desktop bundles', () => {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../packages/antseed-verifier/package.json', import.meta.url)), 'utf8')) as { version: string }
  const pin = TRUSTED_VERIFIER_PLUGINS.find((p) => p.package === '@antseed/antseed-verifier')?.version
  assert.equal(pin, manifest.version, 'a verifier bump must move its pin in registry.ts, or the desktop installs a verifier its own CLI refuses')
})

test('requiredUnitBillingProtocol names the pricing a unit-priced provider needs, by alias or package', () => {
  assert.equal(requiredUnitBillingProtocol('runware-video'), 'fal-video')
  assert.equal(requiredUnitBillingProtocol('@antseed/provider-runware-video'), 'fal-video')
  assert.equal(requiredUnitBillingProtocol('fal-image'), 'openai-images')
  assert.equal(requiredUnitBillingProtocol('runware-image'), 'openai-images')
  assert.equal(requiredUnitBillingProtocol('openai'), undefined)
  assert.ok(knownUpstreamModels('runware-video')?.includes('bytedance:seedance@2.5'))
  assert.equal(knownUpstreamModels('@antseed/provider-runware-video'), knownUpstreamModels('runware-video'))
  assert.equal(knownUpstreamModels('fal-video'), undefined)
  assert.equal(requiresHttpsBaseUrl('runware-video'), true)
  assert.equal(requiresHttpsBaseUrl('runware-image'), true)
  assert.equal(requiresHttpsBaseUrl('fal-video'), false)
  assert.equal(requiredUnitBillingProtocol('@someone/other-plugin'), undefined)
})

/**
 * The last argument of each `callee(...)` call in `source`, read through nested brackets and string literals, with a
 * trailing comma allowed.
 */
function lastCallArguments(source: string, callee: string): string[] {
  const found: string[] = []
  for (let start = source.indexOf(`${callee}(`); start !== -1; start = source.indexOf(`${callee}(`, start + 1)) {
    const args: string[] = []
    let current = ''
    let depth = 0
    let quote = ''
    for (let i = start + callee.length; i < source.length; i += 1) {
      const ch = source[i]!
      if (quote) {
        current += ch
        if (ch === '\\') current += source[++i] ?? ''
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch
      if ('([{'.includes(ch) && ++depth === 1) continue
      if (')]}'.includes(ch) && --depth === 0) break
      if (ch === ',' && depth === 1) {
        args.push(current.trim())
        current = ''
        continue
      }
      current += ch
    }
    if (current.trim()) args.push(current.trim())
    found.push(args.at(-1) ?? '')
  }
  return found
}

test('lastCallArguments reads nested calls, strings and trailing commas', () => {
  assert.deepEqual(lastCallArguments("f(a(1, 2), 'x,y', PROTOCOL,\n)", 'f'), ['PROTOCOL'])
  assert.deepEqual(lastCallArguments("f(config['K'], list.map((s) => s.trim()), 'fal-video')", 'f'), ["'fal-video'"])
})

test('the registry asks for the unit-pricing protocol each plugin requires, for every plugin that requires one', () => {
  // The plugins are not CLI dependencies, so read what each passes to parseRequiredUnitPricing from its source.
  // A call whose protocol this can't resolve fails the test rather than being skipped.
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
    const protocols = lastCallArguments(source, 'parseRequiredUnitPricing').map((last) => {
      const literal = /^'([a-z0-9-]+)'$/.exec(last)?.[1]
      const constant = /^[A-Za-z_]\w*$/.test(last) ? new RegExp(`const ${last}\\s*(?::[^=]+)?=\\s*'([a-z0-9-]+)'`).exec(source)?.[1] : undefined
      return literal ?? constant
    })
    if (protocols.length === 0) continue
    assert.ok(protocols.every((protocol) => protocol !== undefined && protocol === protocols[0]), `${dir}: one protocol, resolved from each parseRequiredUnitPricing call`)
    required.set(`@antseed/${dir}`, protocols[0]!)
  }
  assert.ok(required.size >= 5)
  const registered = new Map(TRUSTED_PROVIDER_PLUGINS.filter((plugin) => plugin.unitBillingProtocol).map((plugin) => [plugin.package, plugin.unitBillingProtocol]))
  assert.deepEqual(registered, required)
})

test('the registry lists the upstream models of every plugin that serves only known models', () => {
  // The lists themselves are compared in each plugin's own tests (it can't be imported here: the plugins are not CLI
  // dependencies); this checks that a plugin exporting one is marked here.
  const pluginsDir = fileURLToPath(new URL('../../../../plugins/', import.meta.url))
  const exporting = readdirSync(pluginsDir)
    .filter((dir) => existsSync(join(pluginsDir, dir, 'src', 'index.ts')))
    .filter((dir) => /export const KNOWN_UPSTREAM_MODELS\b/.test(readFileSync(join(pluginsDir, dir, 'src', 'index.ts'), 'utf8')))
    .map((dir) => `@antseed/${dir}`)
  assert.ok(exporting.length >= 1)
  assert.deepEqual(exporting.sort(), TRUSTED_PROVIDER_PLUGINS.filter((plugin) => plugin.knownModels).map((plugin) => plugin.package).sort())
})

test('the registry knows which plugins have no token prices per service, from the config schema of each', () => {
  const pluginsDir = fileURLToPath(new URL('../../../../plugins/', import.meta.url))
  for (const { package: pkg, name } of TRUSTED_PROVIDER_PLUGINS) {
    const source = readFileSync(join(pluginsDir, pkg.replace('@antseed/', ''), 'src', 'index.ts'), 'utf8')
    const schema = /\bconfigSchema(?:: ConfigField\[\] = |: )\[\n([\s\S]*?)\n {0,2}\],?;?\n/.exec(source)?.[1]
    assert.ok(schema && schema.includes("{ key: 'ANTSEED_"), `${pkg}: its config schema is read from its source`)
    const lacks = !schema.includes("key: 'ANTSEED_SERVICE_PRICING_JSON'")
    assert.deepEqual([lacksServiceTokenPrices(name), lacksServiceTokenPrices(pkg)], [lacks, lacks], pkg)
  }
  assert.equal(lacksServiceTokenPrices('@someone/other-plugin'), false)
})

test('a video plugin\'s providers run under its registry name, which the seller keys its video offers by', () => {
  assert.equal(videoProviderName('@antseed/provider-runware-video'), 'runware-video')
  assert.equal(videoProviderName('fal-image'), undefined)
  assert.equal(videoProviderName('openai'), undefined)
  const pluginsDir = fileURLToPath(new URL('../../../../plugins/', import.meta.url))
  const video = TRUSTED_PROVIDER_PLUGINS.filter((plugin) => videoProviderName(plugin.name))
  assert.ok(video.length >= 4)
  for (const plugin of video) {
    const source = readFileSync(join(pluginsDir, plugin.package.replace('@antseed/', ''), 'src', 'index.ts'), 'utf8')
    const names = [...source.matchAll(/^\s+name: '([^']+)',$/gm)].map((match) => match[1])
    assert.deepEqual(names, [plugin.name, plugin.name], `${plugin.package}: the plugin and its provider are named ${plugin.name}`)
  }
})
