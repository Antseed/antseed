import { describe, expect, it } from 'vitest';
import { serviceApiEndpointProtocol, SERVICE_API_ENDPOINTS, WELL_KNOWN_SERVICE_API_PROTOCOLS } from '../src/index.js';

describe('serviceApiEndpointProtocol', () => {
  it('lists endpoints for every protocol', () => {
    for (const protocol of WELL_KNOWN_SERVICE_API_PROTOCOLS) expect(SERVICE_API_ENDPOINTS[protocol].length).toBeGreaterThan(0);
  });

  it.each([
    ['POST', '/v1/messages?beta=true', 'anthropic-messages'],
    ['POST', '/v1/complete', 'anthropic-messages'],
    ['POST', '/v1/chat/completions', 'openai-chat-completions'],
    ['POST', '/v1/responses', 'openai-responses'],
    ['POST', '/v1/responses/compact', 'openai-responses'],
    ['POST', '/v1/IMAGES/EDITS', 'openai-images'],
    ['POST', '/fal/v1/video/retrieve', 'fal-video'],
    ['POST', '/api/v1/video/queue', 'venice-video'],
    ['POST', '/v1/routing/rank', 'irp-suggest'],
    ['POST', '/v1/audio/speech', 'openai-audio-speech'],
  ])('finds %s %s as an endpoint of %s', (method, path, protocol) => {
    expect(serviceApiEndpointProtocol(method, path)).toBe(protocol);
  });

  it.each([
    ['POST', '/v1/files'],
    ['POST', '/v1/batches'],
    ['POST', '/v1/messages/batches'],
    ['POST', '/v1/messages/count_tokens'],
    ['GET', '/v1/responses/resp_1'],
    ['DELETE', '/v1/responses/resp_1'],
    ['POST', '/v1/responses/resp_1/cancel'],
    ['GET', '/v1/responses/resp_1/input_items'],
    ['GET', '/v1/responses/compact'],
    ['DELETE', '/v1/chat/completions'],
    ['GET', '/v1/chat/completions'],
    ['post', '/v1/chat/completions'],
    ['POST', '/v1/chat/completions/'],
    ['POST', '/v1/audio/transcriptions'],
  ])('finds no protocol for %s %s', (method, path) => {
    expect(serviceApiEndpointProtocol(method, path)).toBeNull();
  });
});
