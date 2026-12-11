import { isUnambiguousDataRequestPath } from '../proxy/request-path.js';

/**
 * Which response headers leave a seller. Whatever a provider plugin relays,
 * a buyer only ever sees Antseed's own `x-antseed-*` headers and the generic
 * ones clients act on. The rest of what an upstream API sends (the account's
 * plan and usage limits, request and session ids, cookies, CDN and security
 * headers) describes the seller's own setup and is never passed on.
 */
const EXPOSED_RESPONSE_HEADERS = new Set([
  'content-type', 'content-disposition', 'content-language', 'cache-control', 'retry-after',
]);

export function isExposedResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('x-antseed-') || EXPOSED_RESPONSE_HEADERS.has(lower);
}

/** `headers` without the ones a seller must not expose. */
export function exposedResponseHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => isExposedResponseHeader(name)));
}

/**
 * A data service's answer also keeps how its bytes are encoded and which range
 * of the resource they are: it is the API's own representation, relayed as is.
 */
const EXPOSED_DATA_RESPONSE_HEADERS = new Set(['content-encoding', 'content-range']);

export function isExposedDataResponseHeader(name: string): boolean {
  return isExposedResponseHeader(name) || EXPOSED_DATA_RESPONSE_HEADERS.has(name.toLowerCase());
}

/**
 * Whether a data answer's `Location` is relayed: only as the path a data provider gives it in,
 * relative to the API's base URL and starting with `/` (`HttpRelay` makes it so), that passes the
 * same check as a data request's path (`isUnambiguousDataRequestPath`): no scheme or authority, no
 * dot segment, no encoded slash or semicolon. Any other value is dropped, never passed on as received.
 */
export function isRelayedDataLocation(value: string): boolean {
  // Checked as the path a buyer's next call makes of it, behind the service's segment: `/` alone
  // (the base URL itself) is then the trailing slash it is.
  return value.startsWith('/') && isUnambiguousDataRequestPath(`/service${value}`);
}
