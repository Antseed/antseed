import { LANE_REFUSAL_HEADER } from './seller-lanes.js';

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

// The relay's own lane refusal marker is dropped from an upstream's answer: an upstream (such as another seller's
// buyer proxy) must not make its own 429 look like this seller's lane refusal.
export function stripRelayResponseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      !HOP_BY_HOP_HEADERS.has(lower) && lower !== 'content-encoding' && lower !== 'content-length'
      && lower !== LANE_REFUSAL_HEADER
    ) {
      headers[lower] = value;
    }
  });
  return headers;
}
