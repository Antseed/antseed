/**
 * Data services: an HTTP API that already charges per request with HTTP 402, offered by a seller
 * as a service on the `http-402` protocol and reached under `/v1/data/<service>/`.
 *
 * Everything after the service is the API's own path and query, and the body is the API's own:
 * the API gets them as sent, its answer comes back with its own status and body, and the call is
 * billed per completed request. No path under the prefix is reserved, so the prefix works as the
 * API's base URL.
 *
 * The service is named in the prefix, not in the body, so the API's own path and body carry
 * nothing of Antseed's.
 */

import type { DataServiceProtocol, SerializedHttpRequest, SerializedHttpResponse } from './types.js';

export const DATA_SERVICE_PATH_PREFIX = '/v1/data/';

/**
 * Set by the seller node on every answer a data provider gave (any value the provider sent under
 * this name is replaced). A data API controls its own bodies, so a buyer reads Antseed control
 * answers (a payment step, model_not_found) only from responses without it.
 */
export const DATA_PROVIDER_RESPONSE_HEADER = 'x-antseed-data-response';

/** Whether a response is a data provider's own answer, as the seller node marked it. */
export function isDataProviderResponse(response: { headers: Record<string, string> }): boolean {
  return Object.entries(response.headers).some(([name, value]) =>
    name.toLowerCase() === DATA_PROVIDER_RESPONSE_HEADER && value === 'provider');
}

/**
 * The codes of the 502 a seller node writes itself when it cannot relay a data provider's answer:
 * too large for one frame, or a body that does not decode. It is never marked or billed, and it
 * says the seller answered: what failed is the API's answer, so it is no sign of an unhealthy seller.
 */
export const DATA_RELAY_REFUSAL_CODES = ['data_response_too_large', 'data_response_undecodable'] as const;
export type DataRelayRefusalCode = (typeof DATA_RELAY_REFUSAL_CODES)[number];

/** Whether a response is a seller node's own refusal to relay a data answer (`DATA_RELAY_REFUSAL_CODES`). */
export function isDataRelayRefusal(response: { statusCode: number; headers: Record<string, string>; body: Uint8Array }): boolean {
  if (response.statusCode !== 502 || isDataProviderResponse(response)) return false;
  try {
    const code = (JSON.parse(new TextDecoder().decode(response.body)) as { error?: { code?: unknown } } | null)?.error?.code;
    return (DATA_RELAY_REFUSAL_CODES as readonly unknown[]).includes(code);
  } catch {
    return false;
  }
}

/** `headers` marked as a data provider's own answer, replacing any value the provider sent. */
export function markDataProviderResponse(headers: Record<string, string>): Record<string, string> {
  const out = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== DATA_PROVIDER_RESPONSE_HEADER));
  return { ...out, [DATA_PROVIDER_RESPONSE_HEADER]: 'provider' };
}

export interface DataServiceRoute {
  protocol: DataServiceProtocol;
  service: string;
  /** The API's own path and query, as sent after the service. Starts with `/`. */
  operationPath: string;
  /**
   * Everything after the service exactly as sent: empty for a bare service, so a bare service, a
   * trailing slash and a query right after the service stay apart (`dataServicePath`).
   */
  remainder: string;
}

/**
 * A data path split into its service, decoded but not trimmed, and everything after it as sent
 * (path and query): null when the path is not a data path, and undefined when it is one whose
 * service segment is empty or does not decode. The raw remainder keeps a bare service, a trailing
 * slash and a query right after the service apart.
 */
export function splitDataServicePath(path: string): { service: string; remainder: string } | null | undefined {
  if (!path.toLowerCase().startsWith(DATA_SERVICE_PATH_PREFIX)) return null;
  const rest = path.slice(DATA_SERVICE_PATH_PREFIX.length);
  const end = rest.search(/[/?]/);
  const segment = end === -1 ? rest : rest.slice(0, end);
  let service: string;
  try {
    service = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  if (service.length === 0) return undefined;
  return { service, remainder: end === -1 ? '' : rest.slice(end) };
}

/** A data path's service, trimmed, and everything after it as sent, or null when it names none. */
function parseDataServicePath(path: string): { service: string; remainder: string } | null {
  const split = splitDataServicePath(path);
  if (!split) return null;
  const service = split.service.trim();
  return service.length === 0 ? null : { service, remainder: split.remainder };
}

/** Methods a data call may be sent again with, to another seller or the same API: they change nothing the API holds. */
const REPLAYABLE_DATA_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether a data call with `method` may be sent again without a write running twice. */
export function isReplayableDataMethod(method: string): boolean {
  return REPLAYABLE_DATA_METHODS.has(method.toUpperCase());
}

/** The data service a request addresses, or null when it is not a data request. */
export function dataServiceRoute(request: Pick<SerializedHttpRequest, 'path'>): DataServiceRoute | null {
  const parsed = parseDataServicePath(request.path);
  if (!parsed) return null;
  const operationPath = parsed.remainder.startsWith('/') ? parsed.remainder : `/${parsed.remainder}`;
  return { protocol: 'http-402', service: parsed.service, operationPath, remainder: parsed.remainder };
}

/** A parsed data route's path with `service` named in it, and the API's path and query as sent. */
export function dataServicePath(route: Pick<DataServiceRoute, 'remainder'>, service: string): string {
  return `${DATA_SERVICE_PATH_PREFIX}${encodeURIComponent(service)}${route.remainder}`;
}

/**
 * A request target fit for a log. A data call's API path and query are its caller's own (search
 * terms, record ids), so only its service shows, with how many characters were left out; any other
 * target is returned as it is.
 */
export function loggableRequestTarget(path: string): string {
  const route = dataServiceRoute({ path });
  if (route) return `${DATA_SERVICE_PATH_PREFIX}${encodeURIComponent(route.service)}/[${route.remainder.length} chars not logged]`;
  if (!path.toLowerCase().startsWith(DATA_SERVICE_PATH_PREFIX)) return path;
  return `${DATA_SERVICE_PATH_PREFIX}[${path.length - DATA_SERVICE_PATH_PREFIX.length} chars not logged]`;
}

/** The same request with another service named in its path; null when it is not a data request. */
export function withDataService<T extends Pick<SerializedHttpRequest, 'path'>>(request: T, service: string): T | null {
  const route = dataServiceRoute(request);
  return route ? { ...request, path: dataServicePath(route, service) } : null;
}

/**
 * Whether an operation's response delivered an answer, so its price may be charged: a 2xx
 * status with a body. A refusal, an error (the API's own 402 among them) or an empty answer is free,
 * and so are a `HEAD`'s answer and a `204` or `205`, which carry no body over HTTP whatever bytes
 * a provider handed over.
 */
export function dataServiceDelivered(response: Pick<SerializedHttpResponse, 'statusCode' | 'body'>, method: string): boolean {
  const { statusCode } = response;
  return statusCode >= 200 && statusCode < 300 && statusCode !== 204 && statusCode !== 205
    && method.toUpperCase() !== 'HEAD' && response.body.length > 0;
}
