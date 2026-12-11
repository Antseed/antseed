import { describe, it, expect } from 'vitest'
import type { AllowedUpstreamRoute, ClaimResult, UpstreamPolicyRequest } from '../antseed-node-types.js'
import type { Capability, VerifyRound } from '../capability.js'
import { deriveSellerRoutes, type SellerRoute, type SellerRoutes } from '../seller-routes.js'
import { UPSTREAM_POLICY_LIMITS, evaluateService, readUpstreamPolicyRequest } from '../upstream-policy.js'
import { UPSTREAM_POLICY_CAP_ID, makeUpstreamPolicyCapability, upstreamPolicyCapability } from './upstream-policy.js'
import { claimId } from '../shared.js'

/** The floor these tests pass to the capability, and a build time after it. */
const FLOOR = '2026-12-01T00:00:00Z'
const BUILT_AFTER_FLOOR = Date.parse('2026-12-02T00:00:00Z')
const cap = makeUpstreamPolicyCapability({ imagesBuiltAfter: FLOOR })

const SUMMARY = claimId(UPSTREAM_POLICY_CAP_ID)
const sub = (key: string) => `${SUMMARY}/${key}`
const POLICY_ID = 'ab'.repeat(32)
const CONFIG_DIGEST = 'c1'.repeat(32)
const INJECT_DIGEST = 'd2'.repeat(32)

const PRIMARY = 'https://upstream.example/v1'
const BACKUP = 'https://backup.example/api'
const INJECT = { vendor_parameters: { include_system_prompt: false } }
/** INJECT as canonical JSON, as the route derivation writes it. */
const INJECT_JSON = '{"vendor_parameters":{"include_system_prompt":false}}'

/** A derived route: provider p1's primary, sending vendor/kimi-k3 to the primary upstream. */
function route(over: Partial<SellerRoute> = {}): SellerRoute {
  return { provider: 'p1', plugin: 'openai', upstream: 'primary', baseUrl: PRIMARY, upstreamModel: 'vendor/kimi-k3', pathRewrite: {}, bodyInject: null, ...over }
}

function sellerRoutes(byService: Record<string, SellerRoute[]>, over: Partial<SellerRoutes> = {}): SellerRoutes {
  return { byService: new Map(Object.entries(byService)), ambiguous: new Set(), configDigest: CONFIG_DIGEST, injectDigest: null, ...over }
}

function policy(services: Record<string, AllowedUpstreamRoute[]>): UpstreamPolicyRequest {
  return { version: 1, id: POLICY_ID, services }
}

const KIMI_PRIMARY: AllowedUpstreamRoute = { baseUrl: PRIMARY, upstreamModel: 'vendor/kimi-k3' }
const KIMI_BACKUP: AllowedUpstreamRoute = { baseUrl: BACKUP, upstreamModel: 'kimi-k3:vendor_flag=false' }
/** A route as an untyped caller may pass it: version 1 routes have no `provider` and always a `baseUrl`. */
const untyped = (r: Record<string, unknown>): AllowedUpstreamRoute => r as unknown as AllowedUpstreamRoute

/**
 * Verify a policy against a seller node the round verified with these routes. `routes: null`
 * leaves the node out of the round; `imageBuiltAt: null` is an image approved only by a list.
 */
async function run(
  request: unknown,
  routes: SellerRoutes | null,
  opts: { imageBuiltAt?: number | null; capability?: Capability; evidence?: Uint8Array; derive?: () => SellerRoutes } = {},
): Promise<ClaimResult[]> {
  const builtAt = opts.imageBuiltAt === undefined ? BUILT_AFTER_FLOOR : opts.imageBuiltAt
  const round: VerifyRound = routes
    ? { sellerNode: { upstreams: [], routes: opts.derive ?? (() => routes), ...(builtAt !== null ? { imageBuiltAt: builtAt } : {}) } }
    : {}
  const out = await (opts.capability ?? cap).verify({
    nonce: new Uint8Array(32),
    peerId: 'f'.repeat(40),
    policy: request,
    round,
    ...(opts.evidence ? { evidence: opts.evidence } : {}),
  })
  return Array.isArray(out) ? out : [out]
}

const find = (claims: ClaimResult[], id: string) => claims.find((c) => c.claim === id)

/** A list holding one value and then a hole. */
function holey<T>(value: T): T[] {
  const list = [value]
  list.length = 2
  return list
}

describe('seller-node-upstream-policy', () => {
  it('emits no claim without a policy', async () => {
    const routes = sellerRoutes({ 'kimi-k3': [route()] })
    expect(await run(undefined, routes)).toEqual([])
    // Even when the seller returns evidence under the capability's id.
    expect(await run(undefined, routes, { evidence: new TextEncoder().encode('{"ok":true}') })).toEqual([])
    expect(await run(undefined, routes, { capability: upstreamPolicyCapability, evidence: new Uint8Array([1]) })).toEqual([])
  })

  it('fails every service with unsupported-image for an image built before the floor, or approved only by a listed digest', async () => {
    const routes = sellerRoutes({ 'kimi-k3': [route()], 'glm-5.3': [route({ upstreamModel: 'z-ai/glm-5.3' })] })
    const request = policy({ 'kimi-k3': [KIMI_PRIMARY], 'glm-5.3': [{ baseUrl: PRIMARY, upstreamModel: 'z-ai/glm-5.3' }] })
    // The same seller passes on an image built after the floor.
    expect(find(await run(request, routes), SUMMARY)?.ok).toBe(true)

    const cases: [string, ClaimResult[]][] = [
      ['built before the floor', await run(request, routes, { imageBuiltAt: Date.parse('2026-11-30T23:59:59Z') })],
      ['approved only by a listed digest', await run(request, routes, { imageBuiltAt: null })],
      // The registered capability ships without a floor: no image counts.
      ['the registered capability', await run(request, routes, { capability: upstreamPolicyCapability })],
    ]
    for (const [name, claims] of cases) {
      expect(claims, name).toHaveLength(3)
      expect(find(claims, SUMMARY), name).toEqual({ claim: SUMMARY, ok: false, detail: `v1 policy=${POLICY_ID} config=${CONFIG_DIGEST} inject=none pass=0 fail=2` })
      for (const key of ['kimi-k3', 'glm-5.3']) {
        expect(find(claims, sub(key)), name).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) })
      }
    }
  })

  it('passes a service whose every route is allowed', async () => {
    const routes = sellerRoutes({
      'kimi-k3': [route(), route({ upstream: 0, baseUrl: BACKUP, upstreamModel: 'kimi-k3:vendor_flag=false' })],
    })
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY, KIMI_BACKUP] }), routes)
    expect(claims).toEqual([
      { claim: SUMMARY, ok: true, detail: `v1 policy=${POLICY_ID} config=${CONFIG_DIGEST} inject=none pass=1 fail=0` },
      { claim: sub('kimi-k3'), ok: true, detail: 'pass routes=2' },
    ])
    // Policy base URLs are compared after normalization.
    const written = policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, baseUrl: 'HTTPS://Upstream.Example:443/v1/' }, KIMI_BACKUP] })
    expect(find(await run(written, routes), sub('kimi-k3'))).toEqual({ claim: sub('kimi-k3'), ok: true, detail: 'pass routes=2' })
  })

  it('fails a service with a fallback to a host the policy does not list', async () => {
    const routes = sellerRoutes({
      'kimi-k3': [route(), route({ upstream: 0, baseUrl: BACKUP, upstreamModel: 'vendor/kimi-k3' })],
    })
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), routes)
    expect(find(claims, SUMMARY)).toMatchObject({ ok: false, detail: `v1 policy=${POLICY_ID} config=${CONFIG_DIGEST} inject=none pass=0 fail=1` })
    expect(find(claims, sub('kimi-k3'))).toEqual({
      claim: sub('kimi-k3'),
      ok: false,
      detail: `fail route-not-allowed: provider "p1" fallback 0 sends "vendor/kimi-k3" to ${BACKUP}, which the policy does not list`,
    })
  })

  it('fails the same origin with a different base path', async () => {
    const routes = sellerRoutes({ 'glm-5.3': [route({ baseUrl: 'https://upstream.example/relay/b', upstreamModel: 'z-ai/glm-5.3' })] })
    const claims = await run(policy({ 'glm-5.3': [{ baseUrl: 'https://upstream.example/relay/a', upstreamModel: 'z-ai/glm-5.3' }] }), routes)
    expect(find(claims, SUMMARY)?.ok).toBe(false)
    expect(find(claims, sub('glm-5.3'))).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail route-not-allowed: .* to https:\/\/upstream\.example\/relay\/b, which the policy does not list$/) })
  })

  it('fails a remapped upstream model name (a -TEE variant) the policy does not list', async () => {
    const routes = sellerRoutes({ 'kimi-k3': [route({ upstreamModel: 'vendor/kimi-k3-TEE' })] })
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), routes)
    expect(find(claims, SUMMARY)?.ok).toBe(false)
    expect(find(claims, sub('kimi-k3'))).toEqual({
      claim: sub('kimi-k3'),
      ok: false,
      detail: `fail route-not-allowed: provider "p1" primary sends "vendor/kimi-k3-TEE" to ${PRIMARY}, which the policy does not list`,
    })
  })

  it('fails a fallback that sends a different model name from the primary', async () => {
    const routes = sellerRoutes({
      'kimi-k3': [route(), route({ upstream: 0, baseUrl: BACKUP, upstreamModel: 'kimi-k3' })],
    })
    // The policy lists both hosts, each with the primary's model name.
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY, { baseUrl: BACKUP, upstreamModel: 'vendor/kimi-k3' }] }), routes)
    expect(find(claims, sub('kimi-k3'))).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail route-not-allowed: provider "p1" fallback 0 sends "kimi-k3" to /) })
  })

  it('fails when OPENAI_BODY_INJECT_JSON is set and the route allows none; passes on an exact match', async () => {
    const routes = sellerRoutes({ 'kimi-k3': [route({ bodyInject: INJECT_JSON })] }, { injectDigest: INJECT_DIGEST })
    const none = await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), routes)
    expect(find(none, SUMMARY)).toMatchObject({ ok: false, detail: `v1 policy=${POLICY_ID} config=${CONFIG_DIGEST} inject=${INJECT_DIGEST} pass=0 fail=1` })
    expect(find(none, sub('kimi-k3'))).toEqual({
      claim: sub('kimi-k3'),
      ok: false,
      detail: `fail body-inject: provider "p1" primary sets OPENAI_BODY_INJECT_JSON (sha256 ${INJECT_DIGEST}), which the route does not allow`,
    })
    // Another inject listed is not enough: the whole object must equal one entry.
    const other = await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, allowBodyInject: [{ vendor_parameters: { include_system_prompt: true } }] }] }), routes)
    expect(find(other, sub('kimi-k3'))).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail body-inject: /) })

    const exact = await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, allowBodyInject: [{ other: 1 }, INJECT] }] }), routes)
    expect(find(exact, SUMMARY)?.ok).toBe(true)
    expect(find(exact, sub('kimi-k3'))).toEqual({ claim: sub('kimi-k3'), ok: true, detail: 'pass routes=1' })
  })

  it('never passes a body inject that overwrites model, even when the policy lists it', async () => {
    const inject = '{"model":"vendor/other-model"}'
    const routes = sellerRoutes({ 'kimi-k3': [route({ bodyInject: inject, problem: 'body-inject-model' })] }, { injectDigest: INJECT_DIGEST })
    const claims = await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, allowBodyInject: [{ model: 'vendor/other-model' }] }] }), routes)
    expect(find(claims, SUMMARY)?.ok).toBe(false)
    expect(find(claims, sub('kimi-k3'))).toEqual({
      claim: sub('kimi-k3'),
      ok: false,
      detail: 'fail body-inject-model: OPENAI_BODY_INJECT_JSON sets "model" or "service", which replaces the upstream model',
    })
  })

  it('fails a path rewrite the route does not list; passes on an exact map', async () => {
    const rewrite = { '/v1/chat/completions': '/v1/chat/send' }
    const routes = sellerRoutes({ 'kimi-k3': [route({ pathRewrite: rewrite })] })
    expect(find(await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), routes), sub('kimi-k3')))
      .toMatchObject({ ok: false, detail: 'fail path-rewrite: provider "p1" primary rewrites paths the policy does not list' })
    const more = { ...rewrite, '/v1/models': '/v1/list' }
    expect(find(await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, pathRewrite: more }] }), routes), sub('kimi-k3')))
      .toMatchObject({ ok: false, detail: expect.stringMatching(/^fail path-rewrite: /) })
    expect(find(await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, pathRewrite: { '/v1/chat/completions': '/v1/chat/other' } }] }), routes), sub('kimi-k3')))
      .toMatchObject({ ok: false, detail: expect.stringMatching(/^fail path-rewrite: /) })
    // A route without rewrites does not match a policy route that lists one.
    expect(find(await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, pathRewrite: rewrite }] }), sellerRoutes({ 'kimi-k3': [route()] })), sub('kimi-k3')))
      .toMatchObject({ ok: false, detail: expect.stringMatching(/^fail path-rewrite: /) })
    expect(find(await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, pathRewrite: { ...rewrite } }] }), routes), sub('kimi-k3')))
      .toEqual({ claim: sub('kimi-k3'), ok: true, detail: 'pass routes=1' })
  })

  it('reports not-served for a service the measured config does not have', async () => {
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY], 'glm-5.3': [{ baseUrl: PRIMARY, upstreamModel: 'z-ai/glm-5.3' }] }), sellerRoutes({ 'kimi-k3': [route()] }))
    expect(find(claims, SUMMARY)).toMatchObject({ ok: false, detail: expect.stringMatching(/ pass=1 fail=1$/) })
    expect(find(claims, sub('kimi-k3'))?.ok).toBe(true)
    expect(find(claims, sub('glm-5.3'))).toEqual({ claim: sub('glm-5.3'), ok: false, detail: 'fail not-served: the measured config has no enabled service "glm-5.3"' })
  })

  it('reports unsupported-config, ambiguous-service, unsupported-plugin and base-url, in that order', async () => {
    const request = policy({ 'kimi-k3': [KIMI_PRIMARY] })
    const detail = async (routes: SellerRoutes) => find(await run(request, routes), sub('kimi-k3'))?.detail
    const video = route({ provider: 'p2', plugin: 'venice-video', problem: 'unsupported-plugin' })
    const badBase = route({ baseUrl: 'https://upstream.example/v1?key=x', problem: 'base-url' })
    expect(await detail(sellerRoutes({ 'kimi-k3': [route()] }, { error: 'a service id contains a comma', ambiguous: new Set(['kimi-k3']) })))
      .toBe('fail unsupported-config: a service id contains a comma')
    expect(await detail(sellerRoutes({ 'kimi-k3': [video] }, { ambiguous: new Set(['kimi-k3']) }))).toMatch(/^fail ambiguous-service: /)
    // Any unsupported plugin fails the service before its other routes are checked.
    expect(await detail(sellerRoutes({ 'kimi-k3': [badBase, video] })))
      .toBe('fail unsupported-plugin: provider "p2" uses the "venice-video" plugin, which the upstream policy does not cover')
    expect(await detail(sellerRoutes({ 'kimi-k3': [route(), badBase] }))).toMatch(/^fail base-url: provider "p1" primary base URL /)
    expect(await detail(sellerRoutes({ 'kimi-k3': [route({ problem: 'body-inject-invalid' })] }))).toBe('fail body-inject-invalid: OPENAI_BODY_INJECT_JSON is not a JSON object, or has a "__proto__" key')
    expect(await detail(sellerRoutes({ 'kimi-k3': [route({ problem: 'path-rewrite' })] }))).toMatch(/^fail path-rewrite: /)
  })

  it('fails every service when the seller node claim did not pass', async () => {
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY], 'glm-5.3': [KIMI_PRIMARY] }), null)
    expect(claims).toEqual([{ claim: SUMMARY, ok: false, detail: `v1 policy=${POLICY_ID} error=node-not-verified: the seller node claim did not pass in this round` }])
  })

  it('a 245-service seller: evaluates only the 3 requested services and returns 1 summary and 3 sub-claims', async () => {
    const services: Record<string, SellerRoute[]> = {}
    for (let i = 0; i < 245; i++) services[`model-${i}`] = [route({ upstreamModel: `vendor/model-${i}` })]
    const routes = sellerRoutes(services)
    const requested = ['model-3', 'model-100', 'model-244']
    const claims = await run(policy(Object.fromEntries(requested.map((s) => [s, [{ baseUrl: PRIMARY, upstreamModel: `vendor/${s}` }]]))), routes)
    expect(claims.map((c) => c.claim)).toEqual([SUMMARY, ...requested.map(sub)])
    expect(claims.every((c) => c.ok)).toBe(true)
    expect(find(claims, SUMMARY)?.detail).toBe(`v1 policy=${POLICY_ID} config=${CONFIG_DIGEST} inject=none pass=3 fail=0`)
  })

  it('refuses more than 512 requested services with one failing summary claim', async () => {
    const services = Object.fromEntries(Array.from({ length: 513 }, (_, i) => [`model-${i}`, [KIMI_PRIMARY]]))
    const claims = await run(policy(services), sellerRoutes({ 'kimi-k3': [route()] }))
    expect(claims).toEqual([{ claim: SUMMARY, ok: false, detail: expect.stringMatching(new RegExp(`^v1 policy=${POLICY_ID} error=too-many-services: `)) }])
    // 512 is allowed.
    const at = await run(policy(Object.fromEntries(Object.entries(services).slice(0, 512))), sellerRoutes({ 'kimi-k3': [route()] }))
    expect(at).toHaveLength(513)
  })

  it('a malformed policy fails with invalid-policy and never throws', async () => {
    const ok = policy({ 'kimi-k3': [KIMI_PRIMARY] })
    const withRoute = (r: Record<string, unknown>) => ({ ...ok, services: { 'kimi-k3': [{ ...KIMI_PRIMARY, ...r }] } })
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic['self'] = cyclic
    const throwing = { ...ok }
    Object.defineProperty(throwing, 'services', { enumerable: true, get() { throw new Error('boom') } })
    const proxy = new Proxy({}, { ownKeys() { throw new Error('boom') } })
    const malformed: [unknown, boolean][] = [
      // [value, whether its id is valid]
      [null, false], ['policy', false], [42, false], [[], false], [{}, false], [proxy, false],
      [{ ...ok, version: 2 }, true],
      [{ ...ok, id: 'AB'.repeat(32) }, false], [{ ...ok, id: 'ab' }, false],
      [{ ...ok, extra: true }, true],
      [{ ...ok, services: {} }, true], [{ ...ok, services: [] }, true], [throwing, true],
      [{ ...ok, services: { 'kimi-k3': [] } }, true],
      [{ ...ok, services: { 'kimi-k3': Array.from({ length: 17 }, () => KIMI_PRIMARY) } }, true],
      [{ ...ok, services: { 'kimi-k3': [KIMI_PRIMARY], 'Kimi-K3 ': [KIMI_PRIMARY] } }, true],
      [{ ...ok, services: { ['m'.repeat(65)]: [KIMI_PRIMARY] } }, true],
      [{ ...ok, services: { '  ': [KIMI_PRIMARY] } }, true],
      [{ ...ok, services: { 'kimi-k3': ['route'] } }, true],
      [withRoute({ note: 'x' }), true],
      [withRoute({ baseUrl: 'http://upstream.example/v1' }), true],
      [withRoute({ baseUrl: 'https://upstream.example/v1?key=1' }), true],
      [withRoute({ baseUrl: 'https://upstream.example/v1#x' }), true],
      [withRoute({ baseUrl: 'https://user:pw@upstream.example/v1' }), true],
      [withRoute({ baseUrl: 'https://' }), true],
      [withRoute({ baseUrl: `https://upstream.example/${'p'.repeat(2048)}` }), true],
      [withRoute({ baseUrl: 42 }), true],
      [withRoute({ upstreamModel: '' }), true], [withRoute({ upstreamModel: '   ' }), true], [withRoute({ upstreamModel: 'm'.repeat(257) }), true],
      [withRoute({ allowBodyInject: Array.from({ length: 9 }, (_, i) => ({ i })) }), true],
      [withRoute({ allowBodyInject: [{}] }), true], [withRoute({ allowBodyInject: [[1]] }), true], [withRoute({ allowBodyInject: {} }), true],
      [withRoute({ allowBodyInject: [{ big: 'x'.repeat(4096) }] }), true],
      [withRoute({ allowBodyInject: [cyclic] }), true], [withRoute({ allowBodyInject: [{ n: 10n }] }), true],
      [withRoute({ allowBodyInject: [{ f: () => 1 }] }), true], [withRoute({ allowBodyInject: [{ n: Infinity }] }), true],
      [withRoute({ pathRewrite: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`/a${i}`, '/b'])) }), true],
      [withRoute({ pathRewrite: { '/a': '' } }), true], [withRoute({ pathRewrite: { '/a': 1 } }), true], [withRoute({ pathRewrite: [] }), true],
      [withRoute({ pathRewrite: { '/a': `/${'b'.repeat(512)}` } }), true],
      // pathRewrite keys have the same limits as the values.
      [withRoute({ pathRewrite: { '': '/b' } }), true], [withRoute({ pathRewrite: { [`/${'a'.repeat(512)}`]: '/b' } }), true],
      // A hole in a list is refused, not skipped.
      [{ ...ok, services: { 'kimi-k3': Array(1) } }, true], [{ ...ok, services: { 'kimi-k3': holey(KIMI_PRIMARY) } }, true],
      [withRoute({ allowBodyInject: Array(1) }), true], [withRoute({ allowBodyInject: holey({ a: 1 }) }), true],
      [withRoute({ allowBodyInject: [{ list: holey(1) }] }), true],
      // A service id is printable ASCII.
      [{ ...ok, services: { 'kimi\nk3': [KIMI_PRIMARY] } }, true], [{ ...ok, services: { 'kimi\u0000k3': [KIMI_PRIMARY] } }, true],
      [{ ...ok, services: { 'kimi-ké': [KIMI_PRIMARY] } }, true],
      // A model name that is not well-formed Unicode.
      [withRoute({ upstreamModel: 'vendor/kimi\ud800-k3' }), true], [withRoute({ upstreamModel: 'vendor/kimi-k3\udc00' }), true],
    ]
    for (const [i, [value, validId]] of malformed.entries()) {
      expect(() => readUpstreamPolicyRequest(value), `case ${i}`).not.toThrow()
      const claims = await run(value, sellerRoutes({ 'kimi-k3': [route()] }))
      expect(claims, `case ${i}`).toEqual([{
        claim: SUMMARY,
        ok: false,
        detail: expect.stringMatching(new RegExp(`^v1 policy=${validId ? POLICY_ID : 'invalid'} error=invalid-policy: \\S`)),
      }])
    }
    // The limits themselves are allowed.
    const atLimits = withRoute({
      upstreamModel: 'm'.repeat(256),
      allowBodyInject: Array.from({ length: 8 }, (_, i) => ({ i })),
      pathRewrite: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`/${String(i).padStart(2, '0')}${'a'.repeat(509)}`, `/${'b'.repeat(511)}`])),
    })
    expect(readUpstreamPolicyRequest(atLimits)).toHaveProperty('request')
    expect(readUpstreamPolicyRequest({ ...ok, services: { ['m'.repeat(64)]: Array.from({ length: 16 }, () => KIMI_PRIMARY) } })).toHaveProperty('request')
    // Every printable ASCII character may be in a service id, and a model name may hold a character outside the BMP.
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i)).join('')
    expect(readUpstreamPolicyRequest({ ...ok, services: { [printable.slice(0, 64)]: [KIMI_PRIMARY], [printable.slice(64)]: [KIMI_PRIMARY] } })).toHaveProperty('request')
    expect(readUpstreamPolicyRequest(withRoute({ upstreamModel: 'vendor/kimi-k3-\u{1f600}' }))).toHaveProperty('request')
  })

  it('refuses a policy over 256 KiB, counting every string it accepts and each inject', () => {
    const L = UPSTREAM_POLICY_LIMITS
    const longUrl = (length: number) => `https://upstream.example/${'p'.repeat(length - 'https://upstream.example/'.length)}`
    // 127 services of 2052 bytes each (a 3-character id, a 2048-character base URL, a 1-character model).
    const services: Record<string, AllowedUpstreamRoute[]> = {}
    for (let i = 0; i < 127; i++) services[String(i).padStart(3, '0')] = [{ baseUrl: longUrl(2048), upstreamModel: 'm' }]
    const used = POLICY_ID.length + 127 * 2052
    // One more service fills the budget to the byte.
    const last = (model: string) => ({ ...services, zzz: [{ baseUrl: longUrl(L.maxPolicyBytes - used - 3 - 1), upstreamModel: model }] })
    expect(readUpstreamPolicyRequest(policy(last('m')))).toHaveProperty('request')
    expect(readUpstreamPolicyRequest(policy(last('mm')))).toEqual({ error: { code: 'invalid-policy', id: POLICY_ID, text: 'the policy is over 262144 bytes' } })
    // Body injects and path rewrites count too: 16 services that each repeat 8 injects of 3 KiB.
    const inject = (i: number) => ({ i, pad: 'x'.repeat(3000) })
    const heavy = Object.fromEntries(Array.from({ length: 16 }, (_, s) => [`s${s}`, [{ ...KIMI_PRIMARY, allowBodyInject: Array.from({ length: 8 }, (_, i) => inject(i)) }]]))
    expect(readUpstreamPolicyRequest(policy(heavy))).toMatchObject({ error: { code: 'invalid-policy', text: 'the policy is over 262144 bytes' } })
    expect(readUpstreamPolicyRequest(policy(Object.fromEntries(Object.entries(heavy).slice(0, 8))))).toHaveProperty('request')
    const rewrites = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`/${String(i).padStart(2, '0')}${'a'.repeat(509)}`, `/${'b'.repeat(511)}`]))
    const rewriting = Object.fromEntries(Array.from({ length: 20 }, (_, s) => [`s${s}`, [{ ...KIMI_PRIMARY, pathRewrite: rewrites }]]))
    expect(readUpstreamPolicyRequest(policy(rewriting))).toMatchObject({ error: { text: 'the policy is over 262144 bytes' } })
  })

  it('stops reading a body inject that holds one object many times, quickly', () => {
    let shared: Record<string, unknown> = { ok: 1 }
    for (let i = 0; i < 30; i++) shared = { a: shared, b: shared }
    const start = performance.now()
    const read = readUpstreamPolicyRequest(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, allowBodyInject: [shared] }] }))
    expect(performance.now() - start).toBeLessThan(1000)
    expect(read).toEqual({ error: { code: 'invalid-policy', id: POLICY_ID, text: expect.stringMatching(/allowBodyInject\[0\] must be a JSON object .* 4096 bytes$/) } })
  })

  it('accepts a body inject of exactly 4096 bytes of compact JSON and refuses one of 4097', () => {
    const at = { a: 'x'.repeat(4088) }
    const over = { a: 'x'.repeat(4089) }
    expect(JSON.stringify(at)).toHaveLength(4096)
    expect(JSON.stringify(over)).toHaveLength(4097)
    expect(readUpstreamPolicyRequest(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, allowBodyInject: [at] }] }))).toHaveProperty('request')
    expect(readUpstreamPolicyRequest(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, allowBodyInject: [over] }] }))).toEqual({
      error: { code: 'invalid-policy', id: POLICY_ID, text: expect.stringMatching(/allowBodyInject\[0\] is over 4096 bytes$/) },
    })
  })

  it('stops reading a body inject at an oversized string, before writing it as JSON', () => {
    const huge = 'x'.repeat(10_000_000)
    const walkLimit = /allowBodyInject\[0\] must be a JSON object .* 4096 bytes$/
    // A last string value, and a last key: the walk refuses them itself, so the inject is never written as JSON.
    for (const inject of [{ a: huge }, { a: 1, b: huge }, { a: [1, huge] }, { [huge]: 1 }]) {
      const read = readUpstreamPolicyRequest(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, allowBodyInject: [inject] }] }))
      expect(read).toEqual({ error: { code: 'invalid-policy', id: POLICY_ID, text: expect.stringMatching(walkLimit) } })
    }
  })

  it('cuts an oversized unknown key before quoting it', () => {
    const key = 'k'.repeat(100_000)
    const read = readUpstreamPolicyRequest(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, [key]: 1 } as AllowedUpstreamRoute] }))
    expect(read).toEqual({ error: { code: 'invalid-policy', id: POLICY_ID, text: `service "kimi-k3" route 0 has an unknown key "${'k'.repeat(61)}..."` } })
  })

  it('a policy base URL with credentials, a query or a fragment never appears in the verdict', async () => {
    const marker = 'marker-value'
    const urls = [
      `https://user:${marker}@upstream.example/v1?k=${marker}`,
      `https://${marker}@upstream.example/v1`,
      `https://upstream.example/v1?k=${marker}`,
      `https://upstream.example/v1#${marker}`,
    ]
    for (const baseUrl of urls) {
      const request = policy({ 'kimi-k3': [{ baseUrl, upstreamModel: 'vendor/kimi-k3' }] })
      const read = readUpstreamPolicyRequest(request)
      expect(read, baseUrl).toMatchObject({ error: { code: 'invalid-policy', text: expect.stringMatching(/^service "kimi-k3" route 0: baseUrl (has credentials|has a query or fragment)$/) } })
      const claims = await run(request, sellerRoutes({ 'kimi-k3': [route()] }))
      expect(claims, baseUrl).toHaveLength(1)
      expect(JSON.stringify([read, claims]), baseUrl).not.toContain(marker)
    }
  })

  it('a seller base URL with a credential in its query, user info or fragment never appears in a route or a verdict', async () => {
    const secret = 'super-secret-token'
    const config = {
      seller: {
        providers: {
          p1: {
            plugin: 'openai',
            baseUrl: `https://upstream.example/v1?api_key=${secret}`,
            services: { 'kimi-k3': { upstreamModel: 'vendor/kimi-k3' } },
            fallbackUpstreams: [{ baseUrl: `https://user:${secret}@backup.example/api` }, { baseUrl: `https://backup.example/api#${secret}` }],
          },
        },
      },
    }
    const routes = deriveSellerRoutes(config, JSON.stringify(config), {})
    const derived = routes.byService.get('kimi-k3') ?? []
    expect(derived.map((r) => [r.upstream, r.baseUrl, r.problem])).toEqual([['primary', '', 'base-url'], [0, '', 'base-url'], [1, '', 'base-url']])
    expect(JSON.stringify(derived)).not.toContain(secret)
    // Even a policy that names the same text cannot match it, and the verdict never quotes it.
    const verdict = evaluateService(routes, 'kimi-k3', [KIMI_PRIMARY, KIMI_BACKUP])
    expect(verdict).toEqual({ ok: false, code: 'base-url', text: 'provider "p1" primary base URL is not a plain https base URL without credentials, query or fragment' })
    for (const capability of [cap, upstreamPolicyCapability]) {
      const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), routes, { capability })
      expect(claims).toHaveLength(2)
      expect(claims[1]?.ok).toBe(false)
      expect(JSON.stringify(claims)).not.toContain(secret)
    }
    expect(find(await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), routes), sub('kimi-k3'))?.detail).toMatch(/^fail base-url: /)
  })

  it('takes the policy runVerify already read without reading the raw policy again', async () => {
    const read = readUpstreamPolicyRequest(policy({ 'kimi-k3': [KIMI_PRIMARY] }))
    const round: VerifyRound = { sellerNode: { upstreams: [], routes: () => sellerRoutes({ 'kimi-k3': [route()] }), imageBuiltAt: BUILT_AFTER_FLOOR } }
    // A raw policy that would fail is ignored when the checked read is given.
    const out = await cap.verify({ nonce: new Uint8Array(32), peerId: 'f'.repeat(40), policy: { version: 2 }, upstreamPolicyRead: read, round })
    expect((Array.isArray(out) ? out : [out]).map((c) => [c.claim, c.ok])).toEqual([[SUMMARY, true], [sub('kimi-k3'), true]])
    // A refused read is answered with its one summary claim.
    const refused = await cap.verify({ nonce: new Uint8Array(32), peerId: 'f'.repeat(40), upstreamPolicyRead: readUpstreamPolicyRequest({ version: 2 }), round })
    expect(refused).toEqual([{ claim: SUMMARY, ok: false, detail: expect.stringMatching(/^v1 policy=invalid error=invalid-policy: /) }])
  })

  it('a build time that is not a number is not covered', async () => {
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), sellerRoutes({ 'kimi-k3': [route()] }), { imageBuiltAt: NaN })
    expect(find(claims, sub('kimi-k3'))).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) })
  })

  it('derives the routes only for a valid policy and a verified seller node', async () => {
    let calls = 0
    const derive = () => { calls++; return sellerRoutes({ 'kimi-k3': [route()] }) }
    const routes = sellerRoutes({})
    await run(undefined, routes, { derive })
    await run({ ...policy({ 'kimi-k3': [KIMI_PRIMARY] }), version: 2 }, routes, { derive })
    await run(policy({ 'kimi-k3': [{ ...KIMI_PRIMARY, baseUrl: 'http://upstream.example/v1' }] }), routes, { derive })
    expect(calls).toBe(0)
    const claims = await run(policy({ 'kimi-k3': [KIMI_PRIMARY], 'glm-5.3': [KIMI_PRIMARY] }), routes, { derive })
    expect(calls).toBe(1)
    expect(find(claims, sub('kimi-k3'))?.ok).toBe(true)
  })

  it('a route with a provider block is refused as invalid-policy', async () => {
    for (const provider of [{}, { gpu: true }, { measurements: [{ mrtd: '00'.repeat(48) }] }]) {
      const request = policy({ 'kimi-k3': [untyped({ ...KIMI_PRIMARY, provider })] })
      expect(readUpstreamPolicyRequest(request)).toEqual({ error: { code: 'invalid-policy', id: POLICY_ID, text: expect.stringMatching(/provider block is not supported yet/) } })
      expect(await run(request, sellerRoutes({ 'kimi-k3': [route()] }))).toEqual([
        { claim: SUMMARY, ok: false, detail: expect.stringMatching(new RegExp(`^v1 policy=${POLICY_ID} error=invalid-policy: .*provider block is not supported yet`)) },
      ])
    }
  })

  it('evaluateService matches nothing with a route without baseUrl or with a provider block, even when called directly', () => {
    const routes = sellerRoutes({ 'kimi-k3': [route()] })
    const notAllowed = { ok: false, code: 'route-not-allowed', text: `provider "p1" primary sends "vendor/kimi-k3" to ${PRIMARY}, which the policy does not list` }
    expect(evaluateService(routes, 'kimi-k3', [untyped({ upstreamModel: 'vendor/kimi-k3' })])).toEqual(notAllowed)
    expect(evaluateService(routes, 'kimi-k3', [untyped({ upstreamModel: 'vendor/kimi-k3', baseUrl: 42 })])).toEqual(notAllowed)
    expect(evaluateService(routes, 'kimi-k3', [untyped({ upstreamModel: 'vendor/kimi-k3', provider: {} })])).toEqual(notAllowed)
    expect(evaluateService(routes, 'kimi-k3', [untyped({ ...KIMI_PRIMARY, provider: {} })])).toEqual(notAllowed)
    expect(evaluateService(routes, 'kimi-k3', [untyped({ ...KIMI_PRIMARY, provider: { gpu: true } })])).toEqual(notAllowed)
    // The same route without the provider block matches.
    expect(evaluateService(routes, 'kimi-k3', [KIMI_PRIMARY])).toEqual({ ok: true, routes: 1 })
  })

  it('evaluateService matches nothing with a route whose upstreamModel is not a string, even when called directly', () => {
    const routes = sellerRoutes({ 'kimi-k3': [route()] })
    const notAllowed = { ok: false, code: 'route-not-allowed', text: `provider "p1" primary sends "vendor/kimi-k3" to ${PRIMARY}, which the policy does not list` }
    for (const upstreamModel of [undefined, null, 42, ['vendor/kimi-k3'], { toString: () => 'vendor/kimi-k3' }]) {
      const r = untyped({ baseUrl: KIMI_PRIMARY.baseUrl, upstreamModel })
      expect(() => evaluateService(routes, 'kimi-k3', [r]), String(upstreamModel)).not.toThrow()
      expect(evaluateService(routes, 'kimi-k3', [r]), String(upstreamModel)).toEqual(notAllowed)
    }
    // Beside a route that matches, the service still passes.
    expect(evaluateService(routes, 'kimi-k3', [untyped({ baseUrl: KIMI_PRIMARY.baseUrl, upstreamModel: 42 }), KIMI_PRIMARY])).toEqual({ ok: true, routes: 1 })
  })

  it('evaluateService matches nothing with a route that is not an object or has a malformed allowBodyInject or pathRewrite, even when called directly', () => {
    const routes = sellerRoutes({ 'kimi-k3': [route()] })
    const notAllowed = { ok: false, code: 'route-not-allowed', text: `provider "p1" primary sends "vendor/kimi-k3" to ${PRIMARY}, which the policy does not list` }
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const bad: unknown[] = [
      null, undefined, 'route', 42, [KIMI_PRIMARY],
      { ...KIMI_PRIMARY, allowBodyInject: 'x' }, { ...KIMI_PRIMARY, allowBodyInject: { a: 1 } }, { ...KIMI_PRIMARY, allowBodyInject: null },
      { ...KIMI_PRIMARY, pathRewrite: 'x' }, { ...KIMI_PRIMARY, pathRewrite: ['/a'] }, { ...KIMI_PRIMARY, pathRewrite: null },
      { ...KIMI_PRIMARY, allowBodyInject: [cyclic] }, { ...KIMI_PRIMARY, allowBodyInject: [{ n: 10n }] },
    ]
    for (const [i, r] of bad.entries()) {
      const label = `bad route ${i}`
      expect(() => evaluateService(routes, 'kimi-k3', [r as AllowedUpstreamRoute]), label).not.toThrow()
      expect(evaluateService(routes, 'kimi-k3', [r as AllowedUpstreamRoute]), label).toEqual(notAllowed)
      // Beside a route that matches, the service still passes.
      expect(evaluateService(routes, 'kimi-k3', [r as AllowedUpstreamRoute, KIMI_PRIMARY]), label).toEqual({ ok: true, routes: 1 })
    }
  })

  it('a route without baseUrl is refused as invalid-policy', async () => {
    for (const r of [{ upstreamModel: 'vendor/kimi-k3' }, { upstreamModel: 'vendor/kimi-k3', provider: { gpu: true } }]) {
      const request = policy({ 'kimi-k3': [untyped(r)] })
      expect(readUpstreamPolicyRequest(request)).toMatchObject({ error: { code: 'invalid-policy', id: POLICY_ID } })
      expect(await run(request, sellerRoutes({ 'kimi-k3': [route()] }))).toEqual([
        { claim: SUMMARY, ok: false, detail: expect.stringMatching(new RegExp(`^v1 policy=${POLICY_ID} error=invalid-policy: `)) },
      ])
    }
  })

  it('sub-claim ids use the lowercased service id, and every detail is at most 900 characters', async () => {
    const long = 'x'.repeat(5000)
    const routes = sellerRoutes({
      'kimi-k3': [route({ provider: long, upstreamModel: long })],
      'glm-5.3': [route({ upstreamModel: 'z-ai/glm-5.3' })],
    })
    const claims = await run(policy({ ' Kimi-K3': [KIMI_PRIMARY], 'GLM-5.3': [{ baseUrl: PRIMARY, upstreamModel: 'z-ai/glm-5.3' }] }), routes)
    expect(claims.map((c) => c.claim)).toEqual([SUMMARY, sub('kimi-k3'), sub('glm-5.3')])
    expect(find(claims, sub('glm-5.3'))?.ok).toBe(true)
    const config = await run(policy({ 'kimi-k3': [KIMI_PRIMARY] }), sellerRoutes({}, { error: long }))
    const invalid = await run({ ...policy({ 'kimi-k3': [KIMI_PRIMARY] }), services: { ['k'.repeat(64)]: [{ ...KIMI_PRIMARY, [long]: 1 }] } }, routes)
    for (const c of [...claims, ...config, ...invalid]) expect(c.detail!.length, c.claim).toBeLessThanOrEqual(900)
    expect(find(config, sub('kimi-k3'))?.detail).toMatch(/^fail unsupported-config: x+\.\.\.$/)
  })

  it('a seller string with a newline or non-ASCII text cannot change a detail\'s format', async () => {
    const forged = `p1\nv1 policy=${'00'.repeat(32)} config=${'00'.repeat(32)} inject=none pass=1 fail=0`
    const routes = sellerRoutes({
      'kimi-k3': [route({ provider: forged, upstreamModel: 'vendor/kimi-k3\u2028" ok "\u00e9\t\t  x' })],
      'glm-5.3': [route({ provider: 'p\u0000\r\n2', plugin: 'venice-video\npass routes=1', problem: 'unsupported-plugin' })],
      'qwen-4': [route({ baseUrl: 'https://upstream.example/v1?\n\u202eevil', problem: 'base-url' })],
    })
    const claims = await run(policy({
      'kimi-k3': [KIMI_PRIMARY],
      'glm-5.3': [KIMI_PRIMARY],
      'qwen-4': [KIMI_PRIMARY],
    }), routes)
    expect(claims).toHaveLength(4)
    for (const c of claims) {
      expect(c.detail, c.claim).toMatch(/^[\x20-\x7e]+$/)
      expect(c.detail, c.claim).not.toMatch(/ {2}/)
    }
    expect(find(claims, SUMMARY)?.detail).toBe(`v1 policy=${POLICY_ID} config=${CONFIG_DIGEST} inject=none pass=0 fail=3`)
    expect(find(claims, sub('kimi-k3'))?.detail).toMatch(/^fail route-not-allowed: provider "p1\?v1 policy=0+ config=0+ inject=none pass=1 fail=0" primary sends "vendor\/kimi-k3\?\\" ok \\"\?\?\? x" to /)
    expect(find(claims, sub('glm-5.3'))?.detail).toMatch(/^fail unsupported-plugin: provider "p\?\?\?2" uses the "venice-video\?pass routes=1" plugin/)
    // A rejected base URL is never quoted, whatever it holds.
    expect(find(claims, sub('qwen-4'))?.detail).toBe('fail base-url: provider "p1" primary base URL is not a plain https base URL without credentials, query or fragment')
  })
})
