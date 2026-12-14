const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'expect', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade',
]);

// Antseed's own headers are for the node and its plugins (the billed service, the buyer's peer id,
// payment and routing data), never for the upstream.
const INTERNAL_HEADER_PREFIX = 'x-antseed-';

export interface StripRelayRequestHeadersOptions {
  stripHeaderPrefixes?: string[];
  stripHeaderNames?: string[];
}

export function stripRelayRequestHeaders(
  headers: Record<string, string>,
  options: StripRelayRequestHeadersOptions = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  const stripPrefixes = options.stripHeaderPrefixes ?? [];
  const stripNames = new Set((options.stripHeaderNames ?? []).map((name) => name.toLowerCase()));

  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower)
      || lower.startsWith(INTERNAL_HEADER_PREFIX)
      || lower === 'host'
      || lower === 'content-length'
      || lower === 'accept-encoding'
      || stripNames.has(lower)
      || stripPrefixes.some((prefix) => lower.startsWith(prefix))
    ) {
      continue;
    }
    out[key] = value;
  }

  return out;
}

export interface StripRelayResponseHeadersOptions {
  /** Keep `Content-Encoding`, for a body read as the upstream sent it, not decoded by `fetch`. */
  keepContentEncoding?: boolean;
}

export function stripRelayResponseHeaders(
  response: Response,
  options: StripRelayResponseHeadersOptions = {},
): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      !HOP_BY_HOP_HEADERS.has(lower)
      && (lower !== 'content-encoding' || options.keepContentEncoding === true)
      && lower !== 'content-length'
    ) {
      headers[lower] = value;
    }
  });
  return headers;
}

/**
 * An upstream's `Location` as a path relative to the API's base URL, or null. The value is
 * resolved against the URL the request was sent to (RFC 3986, so `orders/1` and `../x` work), and
 * kept only when it is on the base URL's origin and under its base path, which is then stripped:
 * with base `https://api.example.com/v2`, `/v2/orders/1` and `https://api.example.com/v2/orders/1`
 * are both `/orders/1`, while `/v1/x`, `/v2` itself and another origin are null. A fragment is not kept.
 */
export function baseRelativeLocation(location: string, requestUrl: string, baseUrl: string): string | null {
  let resolved: URL;
  let base: URL;
  try {
    resolved = new URL(location, requestUrl);
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (resolved.origin === 'null' || resolved.origin !== base.origin) return null;
  const basePath = base.pathname.replace(/\/+$/, '');
  const { pathname } = resolved;
  // The base path without its trailing slash (`/v2` under `/v2/`) has no relative form: `/` reads
  // back as `/v2/`, which an API may serve differently, so it is dropped.
  if (!pathname.startsWith(`${basePath}/`)) return null;
  return `${pathname.slice(basePath.length)}${resolved.search}`;
}
