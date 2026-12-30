/**
 * Where to go after signing in. A link opened without a session goes to the sign-in page with its path in `returnTo`,
 * or, while single sign-on leaves the console, in this tab's storage.
 */
import { BASE_PATH, parseLocation, pathOf, type Location } from './router'

const RETURN_PARAM = 'returnTo'
const RETURN_KEY = 'antseed-console-return-to'
/** Pages that sign someone in: returning to one would loop. */
const SIGN_IN_PAGES = new Set(['login', 'setup', 'invite', 'recover'])
const ORIGIN = 'https://console.invalid'

/** `value` as a console path for `navigate`, or null: never another origin, a path outside the console or a sign-in page. */
export function returnPath(value: string | null): string | null {
  if (!value?.startsWith('/')) return null
  let url: URL
  try {
    url = new URL(`${BASE_PATH}${value}`, ORIGIN)
  } catch {
    return null
  }
  // Checked as the browser parses it, so after `..` is resolved. `//host` names another origin.
  if (url.origin !== ORIGIN || !url.pathname.startsWith(`${BASE_PATH}/`) || url.pathname.startsWith(`${BASE_PATH}//`)) return null
  const { page } = parseLocation(url.pathname)
  if (!page || SIGN_IN_PAGES.has(page)) return null
  return `${url.pathname.slice(BASE_PATH.length)}${url.search}`
}

/** The sign-in page's path, carrying the way back to `location`. Without its fragment: a query reaches the server. */
export function loginPath(location: Location): string {
  const back = returnPath(`/${pathOf({ ...location, hash: '' })}`)
  return back ? `login?${new URLSearchParams({ [RETURN_PARAM]: back }).toString()}` : 'login'
}

/** Where a sign-in page goes back to: its `returnTo` or, after single sign-on failed, what this tab remembered. */
export function returnPathFor(query: URLSearchParams): string | null {
  return returnPath(query.get(RETURN_PARAM)) ?? rememberedReturnPath()
}

/** The page to open once signed in. A key holder has only one. */
export function signedInPath(kind: 'member' | 'key' | 'seller', back: string | null): string {
  return kind === 'key' ? 'key' : back ?? 'overview'
}

/** Keeps the path while single sign-on leaves the console, which it re-enters on its start page; null forgets it. */
export function rememberReturnPath(path: string | null): void {
  try {
    if (path) sessionStorage.setItem(RETURN_KEY, path)
    else sessionStorage.removeItem(RETURN_KEY)
  } catch { /* storage unavailable */ }
}

export function rememberedReturnPath(): string | null {
  try { return returnPath(sessionStorage.getItem(RETURN_KEY)) } catch { return null }
}
