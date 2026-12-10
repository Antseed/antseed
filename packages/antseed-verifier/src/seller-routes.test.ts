import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  canonicalJson,
  deriveSellerRoutes,
  MAX_SELLER_ROUTES,
  MAX_UPSTREAM_REWRITE_TEXT,
  MAX_UPSTREAM_REWRITES,
  normalizeBaseUrl,
  serviceKey,
  type SellerRoutes,
} from './seller-routes.js'

const UPSTREAM = 'https://upstream.example/v1'
const BACKUP = 'https://backup.example/api'
const VENICE = 'https://api.venice.ai/api'

const sellerConfig = (providers: unknown): unknown => ({ seller: { providers } })
const derive = (config: unknown, env: Record<string, string> = {}): SellerRoutes => deriveSellerRoutes(config, JSON.stringify(config), env)
/** For keys an object literal cannot hold as data (`__proto__`): the config as JSON.parse reads it. */
const deriveText = (text: string): SellerRoutes => deriveSellerRoutes(JSON.parse(text), text, {})
const openai = (extra: Record<string, unknown>): Record<string, unknown> => ({ plugin: 'openai', baseUrl: UPSTREAM, ...extra })
const routesOf = (routes: SellerRoutes, key: string) => routes.byService.get(key) ?? []
const where = (routes: SellerRoutes, key: string) => routesOf(routes, key).map((r) => [r.upstream, r.baseUrl, r.upstreamModel])
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
/** A rewrite map of `n` entries. */
const rewrites = (n: number): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`/v1/p${i}`, `/v4/p${i}`]))

/** How many URLs `run` parses: every `new URL` while it runs, through the global the module reads at call time. */
function urlParses<T>(run: () => T): { parses: number; result: T } {
  const Original = globalThis.URL
  let parses = 0
  globalThis.URL = class extends Original {
    constructor(...args: ConstructorParameters<typeof URL>) {
      super(...args)
      parses++
    }
  }
  try {
    const result = run()
    return { parses, result }
  } finally {
    globalThis.URL = Original
  }
}

/** The fastest of several runs, so one pause on a busy machine does not count, and the last result. */
function fastest(run: () => SellerRoutes, runs = 5): { ms: number; routes: SellerRoutes } {
  let ms = Infinity
  let routes = run()
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    routes = run()
    ms = Math.min(ms, performance.now() - started)
  }
  return { ms, routes }
}

describe('normalizeBaseUrl', () => {
  it('normalizeBaseUrl: lowercases scheme and host, drops the default port, strips trailing slashes', () => {
    expect(normalizeBaseUrl('HTTPS://Upstream.Example:443/v1/')).toEqual({ url: 'https://upstream.example/v1' })
    expect(normalizeBaseUrl('https://upstream.example')).toEqual({ url: 'https://upstream.example' })
    expect(normalizeBaseUrl('https://upstream.example/')).toEqual({ url: 'https://upstream.example' })
    expect(normalizeBaseUrl('https://upstream.example/v1///')).toEqual({ url: 'https://upstream.example/v1' })
    expect(normalizeBaseUrl('https://upstream.example:8443/v1')).toEqual({ url: 'https://upstream.example:8443/v1' })
  })

  it('normalizeBaseUrl: keeps the path, so two base paths on one origin differ', () => {
    expect(normalizeBaseUrl('https://upstream.example/relay/a')).toEqual({ url: 'https://upstream.example/relay/a' })
    expect(normalizeBaseUrl('https://upstream.example/relay/b')).toEqual({ url: 'https://upstream.example/relay/b' })
    expect(normalizeBaseUrl('https://upstream.example/V1')).toEqual({ url: 'https://upstream.example/V1' })
    // Dot segments resolve the way fetch resolves them.
    expect(normalizeBaseUrl('https://upstream.example/v2/../v1')).toEqual({ url: 'https://upstream.example/v1' })
  })

  it('normalizeBaseUrl: rejects http, credentials, a query and a fragment', () => {
    for (const raw of [
      'http://upstream.example/v1',
      'https://user:secret@upstream.example/v1',
      'https://user@upstream.example/v1',
      'https://upstream.example/v1?key=1',
      'https://upstream.example/v1?',
      'https://upstream.example/v1#part',
      'https://upstream.example/v1#',
      'upstream.example/v1',
      '',
    ]) {
      expect(normalizeBaseUrl(raw), raw).toHaveProperty('error')
    }
  })

  it('normalizeBaseUrl: an error gives the reason, never the URL text', () => {
    const cases: Array<[string, string]> = [
      ['https://marker-value:marker-value@upstream.example/v1', 'has credentials'],
      ['https://upstream.example/v1?k=marker-value', 'has a query or fragment'],
      ['https://upstream.example/v1#marker-value', 'has a query or fragment'],
      ['http://marker-value@upstream.example/v1?k=marker-value', 'is not an https URL'],
      ['marker-value', 'is not a URL'],
      ['https://upstream.example/marker-value/\\', 'reads differently once a path is appended'],
    ]
    for (const [raw, reason] of cases) {
      const result = normalizeBaseUrl(raw)
      expect(result, raw).toEqual({ error: reason })
      expect(JSON.stringify(result), raw).not.toContain('marker-value')
    }
  })

  it('normalizeBaseUrl: rejects a base the relay reads differently once it appends a path', () => {
    // The relay strips trailing "/" from the text, then the parser turns "\" into "/" and drops
    // tabs and newlines, so a slash survives that parsing first would have stripped.
    expect(normalizeBaseUrl('https://upstream.example/v1/\\')).toHaveProperty('error')
    expect(normalizeBaseUrl('https://upstream.example/v1/\t\\')).toHaveProperty('error')
    expect(normalizeBaseUrl('https://upstream.example/v1/\n/\n')).toHaveProperty('error')
    // Both readings agree here: the backslash is mid-path.
    expect(normalizeBaseUrl('https://upstream.example\\v1')).toEqual({ url: 'https://upstream.example/v1' })
  })
})

describe('canonicalJson', () => {
  it('sorts object keys at every level and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}')
    expect(canonicalJson(JSON.parse('{"__proto__":{"model":"kimi-k3"},"a":1}'))).toBe('{"__proto__":{"model":"kimi-k3"},"a":1}')
  })
})

describe('serviceKey', () => {
  it('trims and lowercases', () => {
    expect(serviceKey('  Kimi-K3 ')).toBe('kimi-k3')
  })
})

describe('deriveSellerRoutes', () => {
  it('derives one route per service from the provider base URL and its upstreamModel', () => {
    const routes = derive(sellerConfig({
      main: openai({ services: { 'kimi-k3': { upstreamModel: ' vendor/kimi-k3 ' }, 'glm-5.3': { upstreamModel: 'vendor/glm-5.3' } } }),
    }))
    expect(routes.error).toBeUndefined()
    expect(routesOf(routes, 'kimi-k3')).toEqual([{
      provider: 'main',
      plugin: 'openai',
      upstream: 'primary',
      baseUrl: UPSTREAM,
      upstreamModel: 'vendor/kimi-k3',
      pathRewrite: {},
      bodyInject: null,
    }])
    expect(where(routes, 'glm-5.3')).toEqual([['primary', UPSTREAM, 'vendor/glm-5.3']])
    expect([...routes.byService.keys()]).toEqual(['kimi-k3', 'glm-5.3'])
    expect(routes.ambiguous.size).toBe(0)
  })

  it('uses the plugin default URL when the provider sets no baseUrl', () => {
    const routes = derive(sellerConfig({
      a: { plugin: 'openai', services: { 'kimi-k3': {} } },
      b: { plugin: '@antseed/provider-anthropic', services: { 'glm-5.3': {} } },
      c: { plugin: 'typesafe', services: { 'qwen3-coder': {} } },
      // The loader drops a blank baseUrl, so the plugin default applies.
      d: { plugin: 'openai', baseUrl: '  ', services: { 'kimi-k3-mini': {} } },
    }))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', 'https://api.openai.com', 'kimi-k3']])
    expect(routesOf(routes, 'glm-5.3')[0]).toMatchObject({ plugin: 'anthropic', baseUrl: 'https://api.anthropic.com' })
    expect(where(routes, 'qwen3-coder')).toEqual([['primary', 'https://api.typesafe.ai', 'qwen3-coder']])
    expect(where(routes, 'kimi-k3-mini')).toEqual([['primary', 'https://api.openai.com', 'kimi-k3-mini']])
  })

  it('reads the base URL as the loader does: trimmed, then normalized', () => {
    const routes = derive(sellerConfig({ main: openai({ baseUrl: '  HTTPS://Upstream.Example/v1/  ', services: { 'kimi-k3': {} } }) }))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'kimi-k3']])
  })

  it('ignores a baseUrl on a plugin that hard-codes its upstream', () => {
    const routes = derive(sellerConfig({ main: { plugin: 'anthropic', baseUrl: UPSTREAM, services: { 'glm-5.3': {} } } }))
    expect(where(routes, 'glm-5.3')).toEqual([['primary', 'https://api.anthropic.com', 'glm-5.3']])
  })

  it('sends the service id when the service has no upstreamModel', () => {
    const routes = derive(sellerConfig({
      main: openai({ services: { ' Kimi-K3 ': {}, 'glm-5.3': { upstreamModel: '   ' }, 'qwen3-coder': { upstreamModel: 7 } } }),
    }))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'Kimi-K3']])
    expect(where(routes, 'glm-5.3')).toEqual([['primary', UPSTREAM, 'glm-5.3']])
    expect(where(routes, 'qwen3-coder')).toEqual([['primary', UPSTREAM, 'qwen3-coder']])
  })

  it('adds a route for each fallback that serves the service, and none for a fallback whose services omit it', () => {
    const routes = derive(sellerConfig({
      main: openai({
        services: { 'kimi-k3': {}, 'glm-5.3': {} },
        fallbackUpstreams: [
          { baseUrl: BACKUP },
          { baseUrl: 'https://other.example', services: { 'GLM-5.3': {} } },
        ],
      }),
    }))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'kimi-k3'], [0, BACKUP, 'kimi-k3']])
    expect(where(routes, 'glm-5.3')).toEqual([['primary', UPSTREAM, 'glm-5.3'], [0, BACKUP, 'glm-5.3'], [1, 'https://other.example', 'glm-5.3']])
  })

  it('a fallback sends its own upstreamModel, else the provider\'s alias, else the service id', () => {
    const routes = derive(sellerConfig({
      main: openai({
        services: { 'kimi-k3': { upstreamModel: 'vendor/kimi-k3' }, 'glm-5.3': {}, 'qwen3-coder': { upstreamModel: 'vendor/qwen3-coder' } },
        fallbackUpstreams: [{
          baseUrl: BACKUP,
          // An upstreamModel equal to the id is kept on a fallback, though the primary sends the alias.
          services: { 'kimi-k3': { upstreamModel: ' backup/kimi-k3 ' }, 'glm-5.3': {}, 'qwen3-coder': { upstreamModel: 'qwen3-coder' } },
        }],
      }),
    }))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'vendor/kimi-k3'], [0, BACKUP, 'backup/kimi-k3']])
    expect(where(routes, 'glm-5.3')).toEqual([['primary', UPSTREAM, 'glm-5.3'], [0, BACKUP, 'glm-5.3']])
    expect(where(routes, 'qwen3-coder')).toEqual([['primary', UPSTREAM, 'vendor/qwen3-coder'], [0, BACKUP, 'qwen3-coder']])
  })

  it('a fallback upstreamModel that trims to empty falls back to the provider\'s alias', () => {
    const routes = derive(sellerConfig({
      main: openai({
        services: { 'kimi-k3': { upstreamModel: 'vendor/kimi-k3' } },
        fallbackUpstreams: [{ baseUrl: BACKUP, services: { 'kimi-k3': { upstreamModel: '  ' } } }],
      }),
    }))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'vendor/kimi-k3'], [0, BACKUP, 'vendor/kimi-k3']])
  })

  it('a fallback without pathRewrite inherits the provider\'s', () => {
    const routes = derive(sellerConfig({
      main: openai({
        pathRewrite: { '/v1/chat/completions': '/v4/chat/completions' },
        services: { 'kimi-k3': {} },
        fallbackUpstreams: [{ baseUrl: BACKUP }, { baseUrl: BACKUP, pathRewrite: { '/v1/chat/completions': ' /v2/chat ' } }],
      }),
    }))
    expect(routesOf(routes, 'kimi-k3').map((r) => [r.upstream, r.pathRewrite, r.problem])).toEqual([
      ['primary', { '/v1/chat/completions': '/v4/chat/completions' }, undefined],
      [0, { '/v1/chat/completions': '/v4/chat/completions' }, undefined],
      // A fallback's own values are trimmed.
      [1, { '/v1/chat/completions': '/v2/chat' }, undefined],
    ])
  })

  it('an empty pathRewrite on a fallback inherits the provider\'s map', () => {
    const rewrite = { '/v1/chat/completions': '/v4/chat/completions' }
    const routes = derive(sellerConfig({
      main: openai({
        pathRewrite: rewrite,
        services: { 'kimi-k3': {} },
        // The loader drops a map with no string value, so both read as no map.
        fallbackUpstreams: [{ baseUrl: BACKUP, pathRewrite: {} }, { baseUrl: BACKUP, pathRewrite: { '/v1/models': 5 } }],
      }),
    }))
    expect(routesOf(routes, 'kimi-k3').map((r) => r.pathRewrite)).toEqual([rewrite, rewrite])
  })

  it('unions the routes of every provider that offers the same service id', () => {
    const routes = derive(sellerConfig({
      first: openai({ services: { 'kimi-k3': {} } }),
      second: openai({ baseUrl: BACKUP, services: { 'kimi-k3': { upstreamModel: 'backup/kimi-k3' } } }),
      third: { plugin: 'anthropic', services: { 'kimi-k3': { upstreamModel: 'vendor/kimi-k3' } } },
    }))
    expect(routesOf(routes, 'kimi-k3').map((r) => [r.provider, r.baseUrl, r.upstreamModel])).toEqual([
      ['first', UPSTREAM, 'kimi-k3'],
      ['second', BACKUP, 'backup/kimi-k3'],
      ['third', 'https://api.anthropic.com', 'vendor/kimi-k3'],
    ])
    expect(routes.ambiguous.size).toBe(0)
  })

  it('reads an id padded with spaces in one provider as the same service as the plain id in another, as the plugins trim the list', () => {
    const routes = derive(sellerConfig({
      first: openai({ services: { 'glm-5.3': {} } }),
      second: openai({ baseUrl: BACKUP, services: { ' glm-5.3 ': {} } }),
    }))
    expect(where(routes, 'glm-5.3')).toEqual([['primary', UPSTREAM, 'glm-5.3'], ['primary', BACKUP, 'glm-5.3']])
    expect(routes.ambiguous.size).toBe(0)
  })

  it('marks a service key ambiguous when two providers announce it under ids that differ by case', () => {
    // The node matches a request to the providers announcing its exact id: kimi-k3 and KIMI-K3 are two services.
    const routes = derive(sellerConfig({
      first: openai({ services: { 'kimi-k3': {}, 'glm-5.3': {} } }),
      second: { plugin: 'anthropic', services: { 'KIMI-K3': {}, 'glm-5.3': {} } },
      third: openai({ baseUrl: BACKUP, services: { ' Glm-5.3': {}, 'qwen3-coder': {} } }),
    }))
    expect(routes.error).toBeUndefined()
    expect(routes.ambiguous).toEqual(new Set(['kimi-k3', 'glm-5.3']))
    // A disabled id is not announced, and a provider left with none is not started.
    const disabled = derive(sellerConfig({
      first: openai({ services: { 'kimi-k3': {}, 'glm-5.3': {} } }),
      second: openai({ baseUrl: BACKUP, services: { 'KIMI-K3': { enabled: false }, 'glm-5.3': {} } }),
      third: openai({ baseUrl: BACKUP, services: { 'GLM-5.3': { enabled: false } } }),
    }))
    expect(disabled.ambiguous.size).toBe(0)
    // A video provider announces its ids too.
    const video = derive(sellerConfig({ main: openai({ services: { 'wan-3': {} } }), video: { plugin: 'venice-video', services: { 'Wan-3': {} } } }))
    expect(video.ambiguous).toEqual(new Set(['wan-3']))
  })

  it('keeps one of two routes that send the same model to the same place', () => {
    const routes = derive(sellerConfig({
      first: openai({ services: { 'kimi-k3': {} } }),
      second: openai({ baseUrl: `${UPSTREAM}/`, services: { 'kimi-k3': {} } }),
    }))
    expect(routesOf(routes, 'kimi-k3').map((r) => r.provider)).toEqual(['first'])
  })

  it('matches service ids case-blind and marks ids that differ only by case as ambiguous', () => {
    const routes = derive(sellerConfig({
      main: openai({ services: { 'Kimi-K3': { upstreamModel: 'vendor/a' }, 'kimi-k3': { upstreamModel: 'vendor/b' }, 'glm-5.3': {}, ' glm-5.3': {} } }),
    }))
    expect(routes.ambiguous).toEqual(new Set(['kimi-k3', 'glm-5.3']))
    expect(routesOf(routes, 'kimi-k3').map((r) => r.upstreamModel)).toEqual(['vendor/a', 'vendor/b'])
  })

  it('skips services with enabled: false and providers left with none', () => {
    const routes = derive(sellerConfig({
      main: openai({ services: { 'kimi-k3': {}, 'glm-5.3': { enabled: false }, 'qwen3-coder': { enabled: 'false' } } }),
      off: openai({ baseUrl: BACKUP, services: { 'kimi-k3': { enabled: false } } }),
    }))
    expect([...routes.byService.keys()]).toEqual(['kimi-k3', 'qwen3-coder'])
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'kimi-k3']])
  })

  it('reads services as the loader does: an object of objects', () => {
    const routes = derive(sellerConfig({
      list: openai({ services: [{ 'kimi-k3': {} }] }),
      values: openai({ baseUrl: BACKUP, services: { 'glm-5.3': true, 'qwen3-coder': null, 'kimi-k3': {} } }),
      empty: openai({ services: {} }),
    }))
    expect([...routes.byService.keys()]).toEqual(['kimi-k3'])
    expect(where(routes, 'kimi-k3')).toEqual([['primary', BACKUP, 'kimi-k3']])
  })

  it('fails the whole derivation when a service id contains a comma', () => {
    const routes = derive(sellerConfig({ main: openai({ services: { 'kimi-k3,glm-5.3': {}, 'qwen3-coder': {} } }) }))
    expect(routes.error).toMatch(/comma/)
    expect(routes.byService.size).toBe(0)
    // A disabled id never reaches the plugin's list.
    expect(derive(sellerConfig({ main: openai({ services: { 'kimi-k3,glm-5.3': { enabled: false }, 'qwen3-coder': {} } }) })).error).toBeUndefined()
  })

  it('attaches OPENAI_BODY_INJECT_JSON to every openai-plugin route and to no other plugin\'s', () => {
    const inject = '{ "temperature": 0.2, "reasoning": { "effort": "high", "budget": 1 } }'
    const routes = derive(sellerConfig({
      a: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: BACKUP }] }),
      b: openai({ baseUrl: BACKUP, services: { 'glm-5.3': {} } }),
      c: { plugin: 'anthropic', services: { 'qwen3-coder': {} } },
    }), { OPENAI_BODY_INJECT_JSON: inject })
    const canonical = '{"reasoning":{"budget":1,"effort":"high"},"temperature":0.2}'
    expect(routesOf(routes, 'kimi-k3').map((r) => r.bodyInject)).toEqual([canonical, canonical])
    expect(routesOf(routes, 'glm-5.3').map((r) => r.bodyInject)).toEqual([canonical])
    expect(routesOf(routes, 'qwen3-coder').map((r) => r.bodyInject)).toEqual([null])
    expect(routes.injectDigest).toBe(sha256(inject))
  })

  it('marks an inject that sets model or service, and one that is not a JSON object', () => {
    const config = sellerConfig({ a: openai({ services: { 'kimi-k3': {} } }), b: { plugin: 'typesafe', services: { 'glm-5.3': {} } } })
    const problems = (raw: string) => {
      const routes = derive(config, { OPENAI_BODY_INJECT_JSON: raw })
      return [routesOf(routes, 'kimi-k3')[0]?.problem, routesOf(routes, 'glm-5.3')[0]?.problem]
    }
    expect(problems('{"model":"glm-5.3"}')).toEqual(['body-inject-model', undefined])
    expect(problems('{"service":"glm-5.3"}')).toEqual(['body-inject-model', undefined])
    for (const raw of ['[]', 'null', '"text"', '1', ' ', '{not json']) {
      expect(problems(raw), raw).toEqual(['body-inject-invalid', undefined])
    }
    expect(derive(config, { OPENAI_BODY_INJECT_JSON: '{"model":"glm-5.3"}' }).byService.get('kimi-k3')?.[0]?.bodyInject).toBe('{"model":"glm-5.3"}')
  })

  it('marks an inject with a "__proto__" key, which the relay merge does not send as written', () => {
    const config = sellerConfig({ a: openai({ services: { 'kimi-k3': {} } }) })
    for (const raw of [
      '{"__proto__":{"model":"glm-5.3"},"temperature":0.1}',
      '{"__proto__":1}',
      '{"reasoning":{"__proto__":{"effort":"high"}}}',
      '{"tools":[{"__proto__":{}}]}',
    ]) {
      const route = routesOf(derive(config, { OPENAI_BODY_INJECT_JSON: raw }), 'kimi-k3')[0]
      expect([route?.bodyInject, route?.problem], raw).toEqual([null, 'body-inject-invalid'])
    }
  })

  it('treats an empty inject object as no inject', () => {
    const config = sellerConfig({ a: openai({ services: { 'kimi-k3': {} } }) })
    for (const raw of ['{}', ' {} ', '']) {
      const route = routesOf(derive(config, { OPENAI_BODY_INJECT_JSON: raw }), 'kimi-k3')[0]
      expect(route?.bodyInject, raw).toBeNull()
      expect(route?.problem, raw).toBeUndefined()
    }
    expect(derive(config, { OPENAI_BODY_INJECT_JSON: '' }).injectDigest).toBeNull()
    expect(derive(config).injectDigest).toBeNull()
  })

  it('adds the imageEditModel as a second upstream model on every route of a Venice-flavored openai provider', () => {
    const routes = derive(sellerConfig({
      venice: {
        plugin: 'openai',
        baseUrl: VENICE,
        services: { 'qwen-image': { upstreamModel: 'qwen-image-2', imageEditModel: ' qwen-image-edit ' } },
        fallbackUpstreams: [{ baseUrl: BACKUP }],
      },
    }))
    expect(where(routes, 'qwen-image')).toEqual([
      ['primary', VENICE, 'qwen-image-2'],
      [0, BACKUP, 'qwen-image-2'],
      ['primary', VENICE, 'qwen-image-edit'],
      [0, BACKUP, 'qwen-image-edit'],
    ])
  })

  it('takes the Venice flavor from the configured host as the openai plugin does', () => {
    const editModels = (baseUrl: string) => routesOf(derive(sellerConfig({
      main: { plugin: 'openai', baseUrl, services: { 'qwen-image': { imageEditModel: 'qwen-image-edit' } } },
    })), 'qwen-image').map((r) => r.upstreamModel)
    expect(editModels('https://API.Venice.AI/api')).toEqual(['qwen-image', 'qwen-image-edit'])
    expect(editModels('https://venice.ai/api')).toEqual(['qwen-image', 'qwen-image-edit'])
    // Not Venice: another domain, a trailing dot, or a host the plugin reads as OpenRouter first.
    expect(editModels('https://venice.ai.upstream.example/api')).toEqual(['qwen-image'])
    expect(editModels('https://api.venice.ai./api')).toEqual(['qwen-image'])
    expect(editModels('https://openrouter.ai.venice.ai/api')).toEqual(['qwen-image'])
    expect(routesOf(derive(sellerConfig({
      main: { plugin: 'typesafe', baseUrl: VENICE, services: { 'qwen-image': { imageEditModel: 'qwen-image-edit' } } },
    })), 'qwen-image').map((r) => r.upstreamModel)).toEqual(['qwen-image'])
  })

  it('marks a pathRewrite value the URL parser would change: dot segments, encoded dots, backslashes', () => {
    const problemOf = (to: string) => routesOf(derive(sellerConfig({
      main: openai({ pathRewrite: { '/v1/chat/completions': to }, services: { 'kimi-k3': {} } }),
    })), 'kimi-k3')[0]?.problem
    for (const to of ['/../other', '/%2e%2e/other', '/%2E%2E/other', '/./chat', '/\\..\\..\\other', '/chat#x', '/chat?', 'chat', '//other.example/v1', '/chat ', '/a\tb', '']) {
      expect(problemOf(to), JSON.stringify(to)).toBe('path-rewrite')
    }
    for (const to of ['/v4/chat/completions', '/chat?api-version=1', '/a%20b']) {
      expect(problemOf(to), to).toBeUndefined()
    }
  })

  it('checks a rewrite against the relay\'s own reading of the configured base', () => {
    // The normalized base is "https://upstream.example/v2"; the relay appends to the text.
    const routes = derive(sellerConfig({
      main: openai({ baseUrl: 'https://upstream.example/v1/../v2', pathRewrite: { '/v1/chat/completions': '/chat' }, services: { 'kimi-k3': {} } }),
    }))
    expect(routesOf(routes, 'kimi-k3').map((r) => [r.baseUrl, r.problem])).toEqual([['https://upstream.example/v2', undefined]])
  })

  it('a fallback whose services hold two keys that differ only by case is ambiguous', () => {
    const routes = derive(sellerConfig({
      main: openai({
        services: { 'kimi-k3': {}, 'glm-5.3': {} },
        fallbackUpstreams: [{ baseUrl: BACKUP, services: { 'kimi-k3': { upstreamModel: 'a' }, 'Kimi-K3': { upstreamModel: 'b' }, 'glm-5.3': {} } }],
      }),
    }))
    expect(routes.ambiguous).toEqual(new Set(['kimi-k3']))
  })

  it('a disabled service that differs only by case from an enabled one makes the key ambiguous', () => {
    const routes = derive(sellerConfig({
      main: openai({ services: { 'kimi-k3': {}, 'KIMI-K3': { upstreamModel: 'vendor/kimi-k3', enabled: false } } }),
    }))
    expect(routes.ambiguous).toEqual(new Set(['kimi-k3']))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'kimi-k3']])
    // A provider that does not start makes nothing ambiguous.
    const off = derive(sellerConfig({
      main: openai({ services: { 'kimi-k3': {} } }),
      off: openai({ baseUrl: BACKUP, services: { 'kimi-k3': { enabled: false }, 'KIMI-K3': { enabled: false } } }),
    }))
    expect(off.ambiguous.size).toBe(0)
  })

  it('a pathRewrite on a provider of another plugin than openai is ignored', () => {
    const routes = derive(sellerConfig({
      main: { plugin: 'typesafe', baseUrl: UPSTREAM, pathRewrite: { '/v1/decide': '/../other' }, services: { 'qwen3-coder': {} } },
    }))
    expect(routesOf(routes, 'qwen3-coder').map((r) => [r.pathRewrite, r.problem])).toEqual([[{}, undefined]])
  })

  it('ignores fallbackUpstreams on a plugin that does not read them', () => {
    const routes = derive(sellerConfig({
      main: { plugin: 'typesafe', baseUrl: UPSTREAM, fallbackUpstreams: [{ baseUrl: BACKUP }], services: { 'qwen3-coder': {} } },
    }))
    expect(where(routes, 'qwen3-coder')).toEqual([['primary', UPSTREAM, 'qwen3-coder']])
  })

  it('a service of a video plugin is reported as unsupported', () => {
    const routes = derive(sellerConfig({
      video: { plugin: '@antseed/provider-venice-video', services: { 'wan-3-video': { upstreamModel: 'wan-3' } } },
      alibaba: { plugin: 'alibaba-video', baseUrl: 'http://upstream.example', services: { 'wan-3-video': {} } },
    }), { OPENAI_BODY_INJECT_JSON: '{"model":"x"}' })
    expect(routes.error).toBeUndefined()
    expect(routesOf(routes, 'wan-3-video')).toEqual([
      { provider: 'video', plugin: 'venice-video', upstream: 'primary', baseUrl: 'https://api.venice.ai', upstreamModel: 'wan-3', pathRewrite: {}, bodyInject: null, problem: 'unsupported-plugin' },
      // An http base URL does not normalize, so its text is not copied.
      { provider: 'alibaba', plugin: 'alibaba-video', upstream: 'primary', baseUrl: '', upstreamModel: 'wan-3-video', pathRewrite: {}, bodyInject: null, problem: 'unsupported-plugin' },
    ])
  })

  it('fails the derivation for a plugin a TEE seller cannot use', () => {
    for (const plugin of ['fal-video', 'local-llm', 'constructor', 'toString', 'OpenAI']) {
      expect(derive(sellerConfig({ main: { plugin, services: { 'kimi-k3': {} } } })).error, plugin).toMatch(/cannot use/)
    }
    // The loader trims the plugin name and drops a provider with none.
    expect(where(derive(sellerConfig({ main: { plugin: ' openai ', baseUrl: UPSTREAM, services: { 'kimi-k3': {} } } })), 'kimi-k3')).toEqual([['primary', UPSTREAM, 'kimi-k3']])
    expect(derive(sellerConfig({ main: { plugin: ' ', services: { 'kimi-k3': {} } } })).byService.size).toBe(0)
  })

  it('marks a base URL the relay cannot use, and never copies its text', () => {
    const routes = derive(sellerConfig({
      main: openai({
        baseUrl: 'https://upstream.example/v1?key=1',
        services: { 'kimi-k3': {} },
        fallbackUpstreams: [{ baseUrl: 'https://upstream.example/v1/\\' }, {}, { baseUrl: BACKUP }],
      }),
    }))
    // The text may hold a password or a token; each upstream is still listed once.
    expect(routesOf(routes, 'kimi-k3').map((r) => [r.upstream, r.baseUrl, r.problem])).toEqual([
      ['primary', '', 'base-url'],
      [0, '', 'base-url'],
      [1, '', 'base-url'],
      [2, BACKUP, undefined],
    ])
  })

  it('a fallback whose services is an object serves only its keys, and one whose services is not serves every service', () => {
    const routes = derive(sellerConfig({
      main: openai({
        services: { 'kimi-k3': {} },
        fallbackUpstreams: [{ baseUrl: 'https://a.example', services: {} }, { baseUrl: 'https://b.example', services: ['glm-5.3'] }, 'not an object', { baseUrl: 'https://c.example' }],
      }),
    }))
    expect(where(routes, 'kimi-k3')).toEqual([['primary', UPSTREAM, 'kimi-k3'], [1, 'https://b.example', 'kimi-k3'], [3, 'https://c.example', 'kimi-k3']])
  })

  it('primary rewrite values are used as written, a fallback\'s are trimmed', () => {
    const routes = derive(sellerConfig({
      main: openai({
        pathRewrite: { '/v1/chat/completions': '/v4/chat ' },
        services: { 'kimi-k3': {} },
        fallbackUpstreams: [{ baseUrl: BACKUP }, { baseUrl: BACKUP, pathRewrite: { '/v1/chat/completions': '/v4/chat ' } }],
      }),
    }))
    expect(routesOf(routes, 'kimi-k3').map((r) => [r.upstream, r.problem])).toEqual([['primary', 'path-rewrite'], [0, 'path-rewrite'], [1, undefined]])
  })

  it('fails the derivation on a key named "__proto__", which the loader would not keep as a key', () => {
    const cases = [
      '{"seller":{"providers":{"__proto__":{"plugin":"openai","services":{"kimi-k3":{}}}}}}',
      '{"seller":{"providers":{"main":{"plugin":"openai","services":{"__proto__":{},"kimi-k3":{}}}}}}',
      '{"seller":{"providers":{"main":{"plugin":"openai","services":{" __PROTO__ ":{},"kimi-k3":{}}}}}}',
      '{"seller":{"providers":{"main":{"plugin":"openai","pathRewrite":{"__proto__":"/x"},"services":{"kimi-k3":{}}}}}}',
      '{"seller":{"providers":{"main":{"plugin":"openai","services":{"kimi-k3":{}},"fallbackUpstreams":[{"baseUrl":"https://backup.example","services":{"__proto__":{}}}]}}}}',
      '{"seller":{"providers":{"main":{"plugin":"openai","services":{"kimi-k3":{}},"fallbackUpstreams":[{"baseUrl":"https://backup.example","pathRewrite":{"__proto__":"/x"}}]}}}}',
    ]
    for (const text of cases) expect(deriveText(text).error, text).toMatch(/__proto__/)
  })

  it('checks "__proto__" keys before the rewrite budget, and on a provider with no enabled service', () => {
    const big = rewrites(20_000)
    // A computed key is an own "__proto__" key, which JSON.stringify writes and JSON.parse keeps.
    const proto = (value: unknown): Record<string, unknown> => ({ ['__proto__']: value })
    const text = (providers: Record<string, unknown>) => JSON.stringify(sellerConfig(providers))
    const cases = [
      // Over the budget, a "__proto__" key later in the same provider still names itself.
      text({ main: openai({ pathRewrite: { ...big, ...proto('/x') }, services: { 'kimi-k3': {} } }) }),
      text({ main: openai({ pathRewrite: big, services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: BACKUP }, { baseUrl: BACKUP, services: proto({}) }] }) }),
      text({ main: openai({ pathRewrite: big, services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: BACKUP, pathRewrite: { '/a': '/b', ...proto('/x') } }] }) }),
      // A provider whose services are all disabled is not started, but its keys are read first.
      text({ main: openai({ services: { 'kimi-k3': { enabled: false } }, fallbackUpstreams: [{ baseUrl: BACKUP, services: proto({}) }] }) }),
      text({ main: openai({ pathRewrite: proto('/x'), services: { 'kimi-k3': { enabled: false } } }) }),
    ]
    for (const config of cases) {
      expect(config).toContain('"__proto__"')
      expect(deriveText(config).error, config.slice(-200)).toMatch(/__proto__/)
    }
    // A disabled provider's rewrites cost nothing.
    expect(deriveText(text({ off: openai({ pathRewrite: big, services: { 'kimi-k3': { enabled: false } } }), main: openai({ services: { 'kimi-k3': {} } }) })).error).toBeUndefined()
    // A comma in an id is reported before the budget, as before.
    expect(deriveText(text({ main: openai({ pathRewrite: big, services: { 'kimi-k3,glm-5.3': {} } }) })).error).toMatch(/comma/)
  })

  it('reports too many rewrite entries before too much rewrite text, when a config has both', () => {
    const base = `https://upstream.example/${'a'.repeat(1024 * 1024 - 'https://upstream.example/'.length)}`
    // 9 entries on a 1 MiB base URL go over the text budget; 16,385 entries on the fallbacks go over the entry budget.
    const config = sellerConfig({
      main: openai({
        baseUrl: base,
        pathRewrite: rewrites(9),
        services: { 'kimi-k3': {} },
        fallbackUpstreams: [{ baseUrl: BACKUP, pathRewrite: rewrites(MAX_UPSTREAM_REWRITES) }],
      }),
    })
    expect(derive(config).error).toMatch(/more than 16384 path rewrites/)
    // Only the text over: the text error.
    expect(derive(sellerConfig({ main: openai({ baseUrl: base, pathRewrite: rewrites(9), services: { 'kimi-k3': {} } }) })).error).toMatch(/characters of path rewrites/)
  })

  it('marks a service key that plain-object lookups read through the prototype as ambiguous', () => {
    // A lookup of "constructor" in the relay's alias map or the Venice edit map finds a function.
    const routes = derive(sellerConfig({ main: openai({ baseUrl: VENICE, services: { Constructor: {}, 'kimi-k3': {} } }) }))
    expect(routes.ambiguous).toEqual(new Set(['constructor']))
    const fallback = derive(sellerConfig({
      main: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: BACKUP, services: { 'kimi-k3': {}, constructor: {} } }] }),
    }))
    expect(fallback.ambiguous).toEqual(new Set(['constructor']))
    // Other names of Object.prototype are not lowercase, so no service key reaches them.
    expect(derive(sellerConfig({ main: openai({ services: { toString: {}, hasOwnProperty: {} } }) })).ambiguous.size).toBe(0)
  })

  it('fails the derivation when the environment sets a plugin setting that changes routes', () => {
    const config = sellerConfig({ main: openai({ services: { 'kimi-k3': {} } }) })
    for (const key of ['ANTSEED_SERVICE_ALIAS_MAP_JSON', 'OPENAI_BASE_URL', 'OPENAI_PROVIDER_FLAVOR', 'OPENAI_UPSTREAM_PROVIDER', 'OPENAI_PATH_REWRITE_JSON', 'ANTSEED_FALLBACK_UPSTREAMS_JSON', 'TYPESAFE_BASE_URL']) {
      expect(derive(config, { [key]: '' }).error, key).toMatch(key)
    }
    expect(derive(config, { ANTSEED_TEE_PEER_ID: 'x' }).error).toBeUndefined()
  })

  it('returns the digests of the config text and the inject text', () => {
    const config = sellerConfig({ main: openai({ services: { 'kimi-k3': {} } }) })
    const text = `${JSON.stringify(config, null, 2)}\n`
    const routes = deriveSellerRoutes(config, text, { OPENAI_BODY_INJECT_JSON: '{"temperature":1}' })
    expect(routes.configDigest).toBe(sha256(text))
    expect(routes.injectDigest).toBe(sha256('{"temperature":1}'))
    expect(deriveSellerRoutes(null, text, {}).configDigest).toBe(sha256(text))
  })

  it('never throws, whatever JSON value the config is', () => {
    const values: unknown[] = [
      null, 0, 'text', [], {}, { seller: null }, { seller: [] }, { seller: { providers: [] } }, { seller: { providers: 'x' } },
      sellerConfig({ main: null }), sellerConfig({ main: [] }), sellerConfig({ main: { plugin: 1 } }),
      sellerConfig({ main: { plugin: 'openai', services: { 'kimi-k3': { upstreamModel: {}, imageEditModel: [], enabled: null } }, baseUrl: 5, pathRewrite: [1], fallbackUpstreams: { 0: {} } } }),
      sellerConfig({ main: { plugin: 'openai', services: { 'kimi-k3': {} }, fallbackUpstreams: [null, 1, [], { baseUrl: 1, services: { a: null }, pathRewrite: 'x' }] } }),
    ]
    for (const value of values) {
      const routes = deriveSellerRoutes(value, JSON.stringify(value) ?? '', {})
      expect(routes.byService).toBeInstanceOf(Map)
      for (const list of routes.byService.values()) expect(list.length).toBeGreaterThan(0)
    }
    expect(() => deriveSellerRoutes(sellerConfig({}), '{}', null as unknown as Record<string, string>)).not.toThrow()
    expect(deriveSellerRoutes(sellerConfig({}), '{}', { OPENAI_BODY_INJECT_JSON: 1 } as unknown as Record<string, string>).error).toMatch(/not a string/)
    expect(derive({ seller: {} }).error).toMatch(/no providers/)
    expect(derive(sellerConfig({})).byService.size).toBe(0)
  })

  it('derives the same routes for 245 services in under 250 ms and keeps them keyed by service', () => {
    const services: Record<string, unknown> = {}
    const fallbackServices: Record<string, unknown> = {}
    for (let i = 0; i < 245; i++) {
      services[`Model-${i}`] = { upstreamModel: `vendor/model-${i}` }
      if (i % 2 === 0) fallbackServices[`Model-${i}`] = { upstreamModel: `backup/model-${i}` }
    }
    const config = sellerConfig({
      main: openai({
        pathRewrite: { '/v1/chat/completions': '/v4/chat/completions' },
        services,
        fallbackUpstreams: [{ baseUrl: BACKUP, services: fallbackServices }, { baseUrl: 'https://other.example' }],
      }),
    })
    const text = JSON.stringify(config)
    const env = { OPENAI_BODY_INJECT_JSON: '{"temperature":0}' }
    const { ms, routes } = fastest(() => deriveSellerRoutes(config, text, env))
    expect(ms).toBeLessThan(250)
    expect(routes.byService.size).toBe(245)
    expect(where(routes, 'model-0')).toEqual([['primary', UPSTREAM, 'vendor/model-0'], [0, BACKUP, 'backup/model-0'], [1, 'https://other.example', 'vendor/model-0']])
    expect(where(routes, 'model-1')).toEqual([['primary', UPSTREAM, 'vendor/model-1'], [1, 'https://other.example', 'vendor/model-1']])
  })

  it('fails the derivation when a model sent is not well-formed Unicode', () => {
    const lone = 'kimi-\ud800-k3'
    const cases: Array<[string, unknown]> = [
      ['alias', { main: openai({ services: { 'kimi-k3': { upstreamModel: lone } } }) }],
      ['service id with no alias', { main: openai({ services: { [lone]: {} } }) }],
      ['fallback model', { main: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: BACKUP, services: { 'kimi-k3': { upstreamModel: lone } } }] }) }],
      ['Venice edit model', { main: { plugin: 'openai', baseUrl: VENICE, services: { 'kimi-k3': { imageEditModel: lone } } } }],
    ]
    for (const [label, providers] of cases) {
      const routes = derive(sellerConfig(providers))
      expect(routes.error, label).toMatch(/not well-formed Unicode/)
      expect(routes.byService.size, label).toBe(0)
    }
  })

  it('derives a model with a character outside the BMP, and ignores a malformed model no route sends', () => {
    const astral = 'qwen3-coder-\u{1F331}'
    const routes = derive(sellerConfig({
      main: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen3-coder': { upstreamModel: astral, imageEditModel: `${astral}-edit` } } },
      other: openai({
        services: { 'glm-5.3': {}, 'kimi-k3': { enabled: false, upstreamModel: 'kimi-\udc00' } },
        // A fallback model for a disabled service is never sent.
        fallbackUpstreams: [{ baseUrl: BACKUP, services: { 'glm-5.3': {}, 'kimi-k3': { upstreamModel: 'kimi-\ud800' } } }],
      }),
    }))
    expect(routes.error).toBeUndefined()
    expect(routesOf(routes, 'qwen3-coder').map((r) => r.upstreamModel)).toEqual([astral, `${astral}-edit`])
    expect(where(routes, 'glm-5.3')).toEqual([['primary', UPSTREAM, 'glm-5.3'], [0, BACKUP, 'glm-5.3']])
    expect(routes.byService.has('kimi-k3')).toBe(false)
  })

  it('keeps the upstream order when fallbacks that serve every service and fallbacks that name it are mixed', () => {
    const routes = derive(sellerConfig({
      main: openai({
        services: { 'kimi-k3': {}, 'glm-5.3': {} },
        fallbackUpstreams: [
          { baseUrl: 'https://f0.example', services: { 'kimi-k3': {} } },
          { baseUrl: 'https://f1.example' },
          { baseUrl: 'https://f2.example', services: { 'glm-5.3': {}, 'kimi-k3': {} } },
          { baseUrl: 'https://f3.example' },
        ],
      }),
    }))
    expect(routesOf(routes, 'kimi-k3').map((r) => r.upstream)).toEqual(['primary', 0, 1, 2, 3])
    expect(routesOf(routes, 'glm-5.3').map((r) => r.upstream)).toEqual(['primary', 1, 2, 3])
  })

  /** One openai provider: `services` services, each served by the primary and `fallbacks` fallbacks on distinct hosts. */
  const wide = (services: number, fallbacks: number, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const ids: Record<string, unknown> = {}
    for (let i = 0; i < services; i++) ids[`model-${i}`] = { ...extra }
    const fallbackUpstreams = Array.from({ length: fallbacks }, (_, i) => ({ baseUrl: `https://f${i}.example/v1` }))
    return openai({ services: ids, fallbackUpstreams })
  }

  it(`builds a config of exactly MAX_SELLER_ROUTES (${MAX_SELLER_ROUTES}) routes and fails one route over it`, () => {
    // 128 services x (the primary and 127 fallbacks) = 16,384.
    const at = derive(sellerConfig({ main: wide(128, 127) }))
    expect(at.error).toBeUndefined()
    expect([...at.byService.values()].reduce((n, list) => n + list.length, 0)).toBe(MAX_SELLER_ROUTES)
    const over = derive(sellerConfig({ main: wide(128, 127), other: openai({ services: { 'glm-5.3': {} } }) }))
    expect(over.error).toMatch(/more than 16384 routes/)
    expect(over.byService.size).toBe(0)
  })

  it('counts the Venice edit copies toward MAX_SELLER_ROUTES', () => {
    const venice = (edit: boolean) => ({ ...wide(65, 127, edit ? { imageEditModel: 'flux-edit' } : {}), baseUrl: VENICE })
    // 65 x 128 = 8,320 routes, twice that with an edit model.
    expect(derive(sellerConfig({ main: venice(false) })).error).toBeUndefined()
    expect(derive(sellerConfig({ main: venice(true) })).error).toMatch(/more than 16384 routes/)
  })

  it('fails a config over MAX_SELLER_ROUTES quickly, without building its routes', () => {
    // 3,000 services x 3,001 upstreams is nine million routes.
    const config = sellerConfig({ main: wide(3000, 3000) })
    const text = JSON.stringify(config)
    const { ms, routes } = fastest(() => deriveSellerRoutes(config, text, {}), 3)
    expect(routes.error).toMatch(/more than 16384 routes/)
    expect(ms).toBeLessThan(500)
  })

  it('fails a config over MAX_SELLER_ROUTES before resolving any upstream', () => {
    // Counting the routes needs no base URL: 3,001 upstreams would be 6,002 URL parses.
    const over = urlParses(() => derive(sellerConfig({ main: wide(3000, 3000) })))
    expect(over.result.error).toMatch(/more than 16384 routes/)
    expect(over.parses).toBe(0)
    // A later provider over the limit stops the earlier providers' upstreams from being resolved too.
    const later = urlParses(() => derive(sellerConfig({ first: wide(1, 10), second: wide(3000, 3000) })))
    expect(later.result.error).toMatch(/more than 16384 routes/)
    expect(later.parses).toBe(0)
    // Within the limit, the same shape resolves every upstream.
    const within = urlParses(() => derive(sellerConfig({ main: wide(2, 3) })))
    expect(within.result.error).toBeUndefined()
    expect(within.parses).toBeGreaterThan(0)
  })

  it('keeps a malformed model ahead of the route limit within a provider, and behind it for a later provider', () => {
    const malformed = openai({ services: { 'kimi-\ud800': {} } })
    const big = wide(3000, 3000)
    expect(derive(sellerConfig({ main: { ...big, services: { ...(big.services as object), 'kimi-\ud800': {} } } })).error).toMatch(/not well-formed Unicode/)
    expect(derive(sellerConfig({ main: wide(3000, 3000), other: malformed })).error).toMatch(/more than 16384 routes/)
    expect(derive(sellerConfig({ other: malformed, main: wide(3000, 3000) })).error).toMatch(/not well-formed Unicode/)
  })

  /** One openai provider whose `fallbacks` fallbacks all inherit its rewrite map of `entries` entries. */
  const inheriting = (entries: number, fallbacks: number): Record<string, unknown> =>
    openai({
      pathRewrite: rewrites(entries),
      services: { 'kimi-k3': {} },
      fallbackUpstreams: Array.from({ length: fallbacks }, (_, i) => ({ baseUrl: `https://f${i}.example/v1` })),
    })

  it(`counts inherited path rewrites per upstream, up to MAX_UPSTREAM_REWRITES (${MAX_UPSTREAM_REWRITES})`, () => {
    // 1,024 entries on the primary and on each of 15 fallbacks that inherit them: 16,384.
    const at = derive(sellerConfig({ main: inheriting(1024, 15) }))
    expect(at.error).toBeUndefined()
    expect(routesOf(at, 'kimi-k3')).toHaveLength(16)
    expect(Object.keys(routesOf(at, 'kimi-k3')[15]!.pathRewrite)).toHaveLength(1024)
    expect(derive(sellerConfig({ main: inheriting(1024, 16) })).error).toMatch(/more than 16384 path rewrites/)
    // Summed over providers.
    expect(derive(sellerConfig({ main: inheriting(1024, 15), other: inheriting(1, 0) })).error).toMatch(/more than 16384 path rewrites/)
  })

  it('fails thousands of fallbacks inheriting a large rewrite map quickly, before resolving any upstream', () => {
    // 9,000 fallbacks x 25,000 inherited entries would be 225 million URL parses.
    const config = sellerConfig({ main: inheriting(25_000, 9_000) })
    const text = JSON.stringify(config)
    const { ms, routes } = fastest(() => deriveSellerRoutes(config, text, {}), 3)
    expect(routes.error).toMatch(/more than 16384 path rewrites/)
    expect(ms).toBeLessThan(500)
  })

  it(`charges each rewrite entry the length of its upstream's base URL, up to MAX_UPSTREAM_REWRITE_TEXT (${MAX_UPSTREAM_REWRITE_TEXT})`, () => {
    // A base URL of 1 MiB: 7 entries stay under 8 MiB, 8 go over.
    const base = `https://upstream.example/${'a'.repeat(1024 * 1024 - 'https://upstream.example/'.length)}`
    const provider = (n: number) => openai({ baseUrl: base, pathRewrite: rewrites(n), services: { 'kimi-k3': {} } })
    expect(derive(sellerConfig({ main: provider(7) })).error).toBeUndefined()
    expect(derive(sellerConfig({ main: provider(8) })).error).toMatch(/more than 8388608 characters of path rewrites/)
  })

  it('strips trailing slashes in linear time, also from a long run of slashes inside a base URL', () => {
    const inside = `https://upstream.example/${'/'.repeat(200_000)}v1`
    const trailing = `https://upstream.example/v1${'/'.repeat(200_000)}`
    const started = performance.now()
    expect(normalizeBaseUrl(inside)).toHaveProperty('url')
    expect(normalizeBaseUrl(trailing)).toEqual({ url: UPSTREAM })
    expect(where(derive(sellerConfig({ main: openai({ baseUrl: inside, pathRewrite: { '/a': '/b' }, services: { 'kimi-k3': {} } }) })), 'kimi-k3')).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('counts fallbacks that name their services without a pass per service and fallback', () => {
    // 5,000 services, each named by one of 5,000 fallbacks: 10,000 routes.
    const services: Record<string, unknown> = {}
    const fallbackUpstreams: unknown[] = []
    for (let i = 0; i < 5000; i++) {
      services[`model-${i}`] = {}
      fallbackUpstreams.push({ baseUrl: `https://f${i}.example`, services: { [`model-${i}`]: {} } })
    }
    const config = sellerConfig({ main: openai({ services, fallbackUpstreams }) })
    const text = JSON.stringify(config)
    const { ms, routes } = fastest(() => deriveSellerRoutes(config, text, {}), 3)
    expect(routes.error).toBeUndefined()
    expect(where(routes, 'model-4999')).toEqual([['primary', UPSTREAM, 'model-4999'], [4999, 'https://f4999.example', 'model-4999']])
    expect(ms).toBeLessThan(500)
  })
})
