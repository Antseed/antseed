import { afterEach, describe, expect, it, vi } from 'vitest'
import { loginPath, rememberedReturnPath, rememberReturnPath, returnPath, returnPathFor, signedInPath } from './return-path'
import { parseLocation } from './router'

/** The query of the sign-in page that `loginPath` opens. */
const loginQuery = (path: string) => new URLSearchParams(path.split('?')[1])

describe('signing in from a link', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('opens the alert link that asked for it', () => {
    const login = loginPath(parseLocation('/console/alerts', '?workspace=ws_default'))
    expect(parseLocation(`/console/${login.split('?')[0]}`).page).toBe('login')
    expect(signedInPath('member', returnPathFor(loginQuery(login)))).toBe('/alerts?workspace=ws_default')
    expect(signedInPath('key', returnPathFor(loginQuery(login)))).toBe('key')
  })

  it('carries panels but no fragment, and nothing from the start page', () => {
    expect(returnPathFor(loginQuery(loginPath(parseLocation('/console/providers/a%2Fb', '?tab=x%20y', '#secret'))))).toBe('/providers/a%2Fb?tab=x+y')
    expect(loginPath(parseLocation('/console'))).toBe('login')
    expect(signedInPath('member', returnPathFor(new URLSearchParams()))).toBe('overview')
  })

  it('falls back to the overview for anything but a path of the console', () => {
    for (const value of [
      null, '', 'alerts', 'https://evil.example/alerts', '//evil.example', '/\\evil.example', '\\\\evil.example', 'javascript:alert(1)',
      '/../evil', '/..//evil.example', '/%2e%2e/evil', '/alerts/../../evil', '/\t/../../evil', '/\t/evil.example', '/', '/?workspace=x',
      '/login', '/login?returnTo=/alerts', '/setup', '/x/../invite', '/recover',
    ]) expect(signedInPath('member', returnPath(value)), String(value)).toBe('overview')
    expect(returnPath('/alerts/../keys?x=1#frag')).toBe('/keys?x=1')
  })

  it('survives single sign-on, which leaves the console, and is checked again when read', () => {
    const items = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value) },
      removeItem: (key: string) => { items.delete(key) },
    })
    rememberReturnPath('/alerts?workspace=ws_default')
    expect(rememberedReturnPath()).toBe('/alerts?workspace=ws_default')
    // A failed attempt comes back to the sign-in page without `returnTo`.
    expect(returnPathFor(new URLSearchParams('error=oidc_failed'))).toBe('/alerts?workspace=ws_default')
    for (const key of items.keys()) items.set(key, '//evil.example')
    expect(rememberedReturnPath()).toBeNull()
    rememberReturnPath(null)
    expect(items.size).toBe(0)
  })
})
