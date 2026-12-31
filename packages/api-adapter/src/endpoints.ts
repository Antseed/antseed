import { IRP_MODELS_PATH, IRP_RANK_PATH } from '@antseed/protocol/irp';
import type { ServiceApiProtocol } from './types.js';
import { NATIVE_VIDEO_PATHS, type NativeVideoProtocol } from './native-video.js';

interface ServiceApiEndpoint {
  method: string;
  /** The exact path, without a query string. */
  path: string;
}

const post = (path: string): ServiceApiEndpoint => ({ method: 'POST', path });

/** A native video protocol's create and retrieve, from the table the video router reads. */
const videoEndpoints = (protocol: NativeVideoProtocol): [ServiceApiEndpoint, ServiceApiEndpoint] =>
  [post(NATIVE_VIDEO_PATHS[protocol].create), post(NATIVE_VIDEO_PATHS[protocol].retrieve)];

/**
 * The Responses compaction Codex sends: inference on the request's own input,
 * like `/v1/responses`. Its output is an encrypted item no estimate can read,
 * so a seller bills it only by the usage its answer reports.
 */
const RESPONSES_COMPACT_PATH = '/v1/responses/compact';

/**
 * The endpoints each protocol is served through: the requests a buyer sends for
 * it, after any translation. A seller forwards nothing else, so a buyer cannot
 * reach the rest of an upstream account's API (files, batches, fine-tuning,
 * stored objects) with the seller's credentials. A new protocol must list at
 * least one endpoint here before it typechecks.
 *
 * The other Responses sub-paths (retrieve, delete, cancel, input items) read or
 * change responses stored on the upstream account, so they stay out.
 */
const SERVICE_API_ENDPOINTS: Readonly<Record<ServiceApiProtocol, readonly [ServiceApiEndpoint, ...ServiceApiEndpoint[]]>> = {
  'anthropic-messages': [post('/v1/messages')],
  'openai-chat-completions': [post('/v1/chat/completions')],
  'openai-completions': [post('/v1/completions')],
  'openai-responses': [post('/v1/responses'), post(RESPONSES_COMPACT_PATH)],
  'openai-images': [post('/v1/images/generations'), post('/v1/images/edits')],
  'typesafe-systemone': [post('/v1/systemone')],
  'venice-video': videoEndpoints('venice-video'),
  'fal-video': videoEndpoints('fal-video'),
  'irp-suggest': [{ method: 'GET', path: IRP_MODELS_PATH }, post(IRP_RANK_PATH)],
  'openai-audio-speech': [post('/v1/audio/speech')],
};

const ENDPOINT_PROTOCOLS = new Map<string, ServiceApiProtocol>(
  (Object.entries(SERVICE_API_ENDPOINTS) as Array<[ServiceApiProtocol, readonly ServiceApiEndpoint[]]>)
    .flatMap(([protocol, endpoints]) => endpoints.map((endpoint) => [`${endpoint.method} ${endpoint.path.toLowerCase()}`, protocol] as const)),
);

/**
 * The protocol whose endpoint `method` and `path` are, or null when they are no
 * endpoint of any. The query string is ignored and the path matched whole, in
 * any letter case (a plugin may read it in any); the method must be as listed.
 */
export function serviceApiEndpointProtocol(method: string, path: string): ServiceApiProtocol | null {
  return ENDPOINT_PROTOCOLS.get(`${method} ${endpointPathname(path)}`) ?? null;
}

/** The path a request of `protocol` is sent to unless it needs another of its endpoints: a video create, not its retrieve. */
export function defaultServiceApiEndpointPath(protocol: ServiceApiProtocol): string {
  const endpoints = SERVICE_API_ENDPOINTS[protocol];
  return (endpoints.find((endpoint) => endpoint.method === 'POST') ?? endpoints[0]).path;
}

/** Whether `path` is the Responses compaction, matched as `serviceApiEndpointProtocol` matches it. */
export function isResponsesCompactPath(path: string): boolean {
  return endpointPathname(path) === RESPONSES_COMPACT_PATH;
}

function endpointPathname(path: string): string {
  return path.split('?', 1)[0]!.toLowerCase();
}
