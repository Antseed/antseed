import { useEffect, useState } from 'react'
import { NAV_ITEMS } from './nav'

const BASE_PATH = '/console'
const RETURN_PATH_KEY = 'antseed-console-return-path'

export interface Location {
  /** Path below the console base, without leading slash: '', 'keys', 'setup'. */
  page: string
  /** The remaining path segments, URI-decoded. */
  rest: string[]
  query: URLSearchParams
  hash: string
}

/** A malformed `%` sequence stays as typed rather than throwing out of render. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export function parseLocation(pathname: string, search = '', hash = ''): Location {
  const below = pathname.startsWith(BASE_PATH) ? pathname.slice(BASE_PATH.length) : pathname
  const segments = below.split('/').filter(Boolean).map(decodeSegment)
  return { page: segments[0] ?? '', rest: segments.slice(1), query: new URLSearchParams(search), hash: hash.replace(/^#/, '') }
}

function current(): Location {
  return parseLocation(window.location.pathname, window.location.search, window.location.hash)
}

const listeners = new Set<() => void>()

export function navigate(path: string, options: { replace?: boolean } = {}): void {
  const url = path.startsWith('/') ? `${BASE_PATH}${path}` : `${BASE_PATH}/${path}`
  if (options.replace) window.history.replaceState(null, '', url)
  else window.history.pushState(null, '', url)
  listeners.forEach((listener) => listener())
}

/** Calls `listener` after every console navigation, including back and forward. */
export function subscribeLocation(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener('popstate', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('popstate', listener)
  }
}

export function useLocation(): Location {
  const [location, setLocation] = useState(current)
  useEffect(() => subscribeLocation(() => setLocation(current())), [])
  return location
}

export function href(path: string): string {
  return `${BASE_PATH}/${path.replace(/^\//, '')}`
}

/** Click handler for in-app links: plain clicks navigate client-side, modified clicks open normally. */
export function linkHandler(path: string) {
  return (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(path)
  }
}

/** Serializes a parsed console location back into a relative path for `navigate`. */
export function formatConsolePath(location: Pick<Location, 'page' | 'rest' | 'query'> & { hash?: string }): string {
  const path = [location.page, ...location.rest.map(encodeURIComponent)].filter(Boolean).join('/')
  const qs = location.query.toString()
  const hash = location.hash ? `#${location.hash}` : ''
  return `${path}${qs ? `?${qs}` : ''}${hash}`
}

/**
 * Validates and normalizes an internal console return path (such as `alerts?workspace=ws_default`)
 * so deep links can survive sign-in without allowing open redirects or auth-page loops.
 */
export function safeReturnPath(raw: string | null | undefined): string | null {
  if (!raw) return null
  const value = raw.trim()
  if (!value || value.startsWith('//') || /[\\\r\n\0]/.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null
  const stripped = value.startsWith('/') ? value.slice(1) : value
  if (!stripped || stripped.startsWith('/')) return null
  const [pathname, search = ''] = stripped.split('#')[0]!.split('?', 2)
  if (!pathname) return null
  const rawSegments = pathname.split('/').filter(Boolean)
  if (rawSegments.some((segment) => segment === '.' || segment === '..')) return null
  const parsed = parseLocation(`${BASE_PATH}/${pathname}`, search ? `?${search}` : '')
  if (!NAV_ITEMS.some((item) => item.id === parsed.page)) return null
  if ([parsed.page, ...parsed.rest].some((segment) => segment === '.' || segment === '..' || /[\\\r\n\0]/.test(segment))) return null
  return formatConsolePath({ page: parsed.page, rest: parsed.rest, query: parsed.query })
}

/** Builds a safe relative return path from the current console location, or null for bare/auth pages. */
export function returnPathFromLocation(location: Pick<Location, 'page' | 'rest' | 'query'>): string | null {
  if (!location.page) return null
  return safeReturnPath(formatConsolePath({ page: location.page, rest: location.rest, query: location.query }))
}

/** Builds the login URL, carrying a safe return destination when present. */
export function loginPathFor(location: Pick<Location, 'page' | 'rest' | 'query'>): string {
  const next = returnPathFromLocation(location)
  return next ? `login?next=${encodeURIComponent(next)}` : 'login'
}

export function rememberReturnPath(path: string | null): void {
  const safe = safeReturnPath(path)
  try {
    if (safe) sessionStorage.setItem(RETURN_PATH_KEY, safe)
    else sessionStorage.removeItem(RETURN_PATH_KEY)
  } catch { /* storage unavailable */ }
}

export function takeReturnPath(): string | null {
  try {
    const raw = sessionStorage.getItem(RETURN_PATH_KEY)
    sessionStorage.removeItem(RETURN_PATH_KEY)
    return safeReturnPath(raw)
  } catch {
    return null
  }
}
