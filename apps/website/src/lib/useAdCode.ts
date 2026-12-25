import {useSyncExternalStore} from 'react';
import {sessionAdCode} from './adCode';

let code: string | null | undefined;

/** The ad code of this page load. The first call reads the landing URL, so Root makes it before any in-site navigation; it is kept
 *  here too, which covers moving between pages where sessionStorage is blocked. */
export function currentAdCode(): string | null {
  if (code === undefined) code = sessionAdCode(window.location.search, () => window.sessionStorage);
  return code;
}

const subscribe = () => () => {};

/** The visit's ad code (adCode.ts), or null. Null in the built HTML and while hydrating, so the markup matches. */
export function useAdCode(): string | null {
  return useSyncExternalStore(subscribe, currentAdCode, () => null);
}
