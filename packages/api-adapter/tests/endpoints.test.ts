import { describe, expect, it } from 'vitest';
import { defaultServiceApiEndpointPath, serviceApiEndpointProtocol } from '../src/index.js';

describe('serviceApiEndpointProtocol', () => {
  it.each([
    ['POST', '/v1/messages?beta=true', 'anthropic-messages'],
    ['POST', '/v1/chat/completions', 'openai-chat-completions'],
    ['POST', '/v1/responses', 'openai-responses'],
    ['POST', '/v1/responses/compact', 'openai-responses'],
    ['POST', '/v1/completions', 'openai-completions'],
    ['POST', '/v1/images/generations', 'openai-images'],
    ['POST', '/v1/IMAGES/EDITS', 'openai-images'],
    ['POST', '/v1/systemone', 'typesafe-systemone'],
    // Every native video path the buyer sends (fal-video also carries the Runware and Alibaba plugins).
    ['POST', '/fal/v1/video/queue', 'fal-video'],
    ['POST', '/fal/v1/video/retrieve', 'fal-video'],
    ['POST', '/api/v1/video/queue', 'venice-video'],
    ['POST', '/api/v1/video/retrieve', 'venice-video'],
    ['GET', '/v1/routing/models?service=router', 'irp-suggest'],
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
    ['POST', '/v1/complete'],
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
    ['POST', '/api/v1/video/complete'],
    ['GET', '/api/v1/video/retrieve'],
  ])('finds no protocol for %s %s', (method, path) => {
    expect(serviceApiEndpointProtocol(method, path)).toBeNull();
  });
});

describe('defaultServiceApiEndpointPath', () => {
  it.each([
    ['openai-images', '/v1/images/generations'],
    ['fal-video', '/fal/v1/video/queue'],
    ['venice-video', '/api/v1/video/queue'],
    ['openai-responses', '/v1/responses'],
    // Its first endpoint is a GET.
    ['irp-suggest', '/v1/routing/rank'],
  ] as const)('sends a request of %s to %s', (protocol, path) => {
    expect(defaultServiceApiEndpointPath(protocol)).toBe(path);
  });
});
