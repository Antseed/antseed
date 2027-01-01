import { describe, it, expect } from 'vitest';
import {
  nativeVideoRoute,
  nativeVideoAcceptance,
  nativeVideoFacts,
  referenceVideoPriceProblem,
  requestService,
  detectRequestServiceApiProtocol,
  selectTargetProtocolForRequest,
  inferProviderDefaultServiceApiProtocols,
  detectNativeVideoProtocol,
  isNativeVideoProtocol,
  NATIVE_VIDEO_PROTOCOLS,
 videoDurationSeconds } from '../src/index.js';

describe('native video API contracts', () => {
  const request = (path: string, body: object = {}, method = 'POST') => ({
    requestId: 'request',
    method,
    path,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  });

  it('routes Venice image-to-video as a video create', () => {
    const req = request('/api/v1/video/queue', { model: 'video', image_url: 'https://media.example/image.png', duration: '8s' });
    expect(nativeVideoRoute(req)).toEqual({ protocol: 'venice-video', action: 'create' });
    expect(detectRequestServiceApiProtocol(req)).toBe('venice-video');
    expect(nativeVideoFacts(req)).toEqual({ protocol: 'venice-video', action: 'create', duration: 8, referenceVideo: false });
  });

  it('recognizes native paths without translating them into chat', () => {
    expect(nativeVideoRoute(request('/api/v1/video/queue'))).toEqual({ protocol: 'venice-video', action: 'create' });
    expect(nativeVideoRoute(request('/api/v1/video/retrieve', { queue_id: 'task-123' }))).toEqual({ protocol: 'venice-video', action: 'retrieve', resourceId: 'task-123' });
    expect(nativeVideoRoute(request('/api/v1/video/complete', { queue_id: 'task-123' }))).toBeNull();
    expect(nativeVideoRoute(request('/v1beta/models/veo-3.1:predictLongRunning'))).toBeNull();
    expect(detectNativeVideoProtocol('/api/v1/video/retrieve?download=1')).toBe('venice-video');
    expect(detectNativeVideoProtocol('/API/V1/VIDEO/QUEUE')).toBeNull();
    expect(selectTargetProtocolForRequest('venice-video', ['openai-chat-completions'])).toBeNull();
  });

  it('rejects malformed and unsupported video routes', () => {
    expect(nativeVideoRoute(request('/api/v1/video/retrieve'))).toEqual({ protocol: 'venice-video', action: 'retrieve' });
    expect(nativeVideoRoute(request('/api/v1/video/retrieve/../account'))).toBeNull();
    expect(nativeVideoRoute(request('/api/v1/video/quote'))).toBeNull();
    expect(nativeVideoRoute(request('/api/v1/video/queue', {}, 'GET'))).toBeNull();
    expect(nativeVideoRoute(request('/api/v1/video/retrieve', { queue_id: '../account' }))?.resourceId).toBeUndefined();
  });

  it('extracts Venice models and routed services', () => {
    expect(requestService(request('/api/v1/video/queue', { model: 'wan-2.5', service: 'extension' }))).toBe('wan-2.5');
    expect(requestService(request('/v1/chat/completions', { model: 'wan-2.5', service: ' extension ' }))).toBe('extension');
    const followUp = request('/api/v1/video/retrieve', { model: 'other', queue_id: 'task' });
    followUp.headers = { ...followUp.headers, 'x-antseed-service': 'wan-2.5' };
    expect(requestService(followUp)).toBe('wan-2.5');
  });

  it('requires an accepted response with a valid queue id', () => {
    const response = (body: object, statusCode = 200) => ({ requestId: 'request', statusCode, headers: {}, body: new TextEncoder().encode(JSON.stringify(body)) });
    expect(nativeVideoAcceptance('venice-video', response({ queue_id: 'task' }, 202))).toBe('task');
    expect(nativeVideoAcceptance('venice-video', response({ queue_id: 'task', error: {} }))).toBeNull();
    expect(nativeVideoAcceptance('venice-video', response({ queue_id: 'task' }, 503))).toBeNull();
    expect(nativeVideoAcceptance('venice-video', response({ queue_id: '../account' }))).toBeNull();
  });

  it('parses Venice durations and does not invent a duration', () => {
    expect(nativeVideoFacts(request('/api/v1/video/queue', { model: 'video', duration: '8s' }))?.duration).toBe(8);
    expect(nativeVideoFacts(request('/api/v1/video/queue', { model: 'video', duration: 'auto' }))?.duration).toBeUndefined();
    expect(() => nativeVideoFacts(request('/api/v1/video/queue', { model: 'video', duration: 'soon' }))).toThrow(/duration/);
  });

  it('refuses priced video options it would read as absent', () => {
    for (const [path, fields] of [
      ['/api/v1/video/queue', { audio: 'true' }],
      ['/fal/v1/video/queue', { generate_audio: 1 }],
      ['/api/v1/video/queue', { resolution: ['1080p'] }],
      ['/fal/v1/video/queue', { aspect_ratio: { width: 16 } }],
    ] as const) {
      expect(() => nativeVideoFacts(request(path, { model: 'video', ...fields }))).toThrow(/must be/);
    }
    expect(nativeVideoFacts(request('/api/v1/video/queue', { model: 'video', audio: true, resolution: '1080p', aspect_ratio: '16:9' }))).toMatchObject({ audio: true, resolution: '1080p', aspectRatio: '16:9' });
    expect(nativeVideoFacts(request('/fal/v1/video/queue', { model: 'video', generate_audio: null }))).not.toHaveProperty('audio');
  });

  it('routes fal video with the endpoint ID as the service', () => {
    const model = 'fal-ai/kling-video/v2.1/standard/text-to-video';
    const create = request('/fal/v1/video/queue', { model, prompt: 'cat', duration: '5' });
    expect(nativeVideoRoute(create)).toEqual({ protocol: 'fal-video', action: 'create' });
    expect(detectRequestServiceApiProtocol(create)).toBe('fal-video');
    expect(requestService(create)).toBe(model);
    expect(nativeVideoFacts(create)).toEqual({ protocol: 'fal-video', action: 'create', duration: 5, referenceVideo: false });
    expect(nativeVideoFacts(request('/fal/v1/video/queue', { model, duration: 8 }))?.duration).toBe(8);
    expect(nativeVideoFacts(request('/fal/v1/video/queue', { model, duration: '6s' }))?.duration).toBe(6);
    expect(() => nativeVideoFacts(request('/fal/v1/video/queue', { model, duration: 'auto' }))).toThrow(/duration/);
    expect(nativeVideoRoute(request('/fal/v1/video/retrieve', { request_id: '764cabcf-b745-4b3e-ae38-1200304cf45b' })))
      .toEqual({ protocol: 'fal-video', action: 'retrieve', resourceId: '764cabcf-b745-4b3e-ae38-1200304cf45b' });
    expect(nativeVideoRoute(request('/fal/v1/video/retrieve', { request_id: '../x' }))?.resourceId).toBeUndefined();
    expect(nativeVideoRoute(request('/fal/v1/video/retrieve', { queue_id: 'venice-id' }))?.resourceId).toBeUndefined();
    const response = (body: object) => ({ requestId: 'request', statusCode: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(body)) });
    expect(nativeVideoAcceptance('fal-video', response({ request_id: 'abc-123' }))).toBe('abc-123');
    expect(nativeVideoAcceptance('fal-video', response({ queue_id: 'abc-123' }))).toBeNull();
    expect(nativeVideoAcceptance('venice-video', response({ request_id: 'abc-123' }))).toBeNull();
  });

  it('shares the Venice and fal native video protocols', () => {
    expect(NATIVE_VIDEO_PROTOCOLS).toEqual(['venice-video', 'fal-video']);
    expect(isNativeVideoProtocol('fal-video')).toBe(true);
    expect(isNativeVideoProtocol('venice-video')).toBe(true);
    expect(isNativeVideoProtocol('seedance-video')).toBe(false);
    expect(inferProviderDefaultServiceApiProtocols('venice')).toEqual([]);
  });

});

describe('reference videos in a video create', () => {
  const create = (path: string, body: object) => ({
    requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify(body)),
  });
  it('marks a create that sends reference videos', () => {
    expect(nativeVideoFacts(create('/api/v1/video/queue', { model: 'm', duration: '5s', reference_video_urls: ['v'] }))?.referenceVideo).toBe(true);
    expect(nativeVideoFacts(create('/api/v1/video/queue', { model: 'm', duration: '5s', reference_video_urls: [] }))?.referenceVideo).toBe(false);
    expect(nativeVideoFacts(create('/fal/v1/video/queue', { model: 'm', duration: '5', video_urls: ['v'] }))?.referenceVideo).toBe(true);
    expect(nativeVideoFacts(create('/api/v1/video/queue', { model: 'm', duration: '5s', video_urls: ['v'] }))?.referenceVideo).toBe(false);
  });

  it('refuses reference videos unless a reference_video component matches the whole create', () => {
    const venice = (body: object) => create('/api/v1/video/queue', { model: 'm', duration: '5s', ...body });
    const surcharge720 = [
      { match: { resolution: '480p' } },
      { match: { resolution: '720p' } },
      {},
      { match: { resolution: '720p', reference_video: 'true' } },
    ];
    const refused = 'This service does not take reference videos at these options';
    expect(referenceVideoPriceProblem(venice({ resolution: '720p', reference_video_urls: ['v'] }), 'm', surcharge720)).toBeNull();
    // A 720p surcharge does not cover a 480p create.
    expect(referenceVideoPriceProblem(venice({ resolution: '480p', reference_video_urls: ['v'] }), 'm', surcharge720)).toBe(refused);
    expect(referenceVideoPriceProblem(venice({ resolution: '480p', reference_video_urls: ['v'] }), 'm', undefined)).toBe(refused);
    expect(referenceVideoPriceProblem(venice({ resolution: '480p' }), 'm', [{}])).toBeNull();
    // Venice creates are matched with the announced defaults the buyer prices them by.
    const byAspect = [{ match: { aspect_ratio: '16:9', reference_video: 'true' } }];
    expect(referenceVideoPriceProblem(venice({ reference_video_urls: ['v'] }), 'm', byAspect, { aspectRatios: ['16:9'] })).toBeNull();
    expect(referenceVideoPriceProblem(venice({ reference_video_urls: ['v'] }), 'm', byAspect, { aspectRatios: ['21:9'] })).toBe(refused);
    expect(referenceVideoPriceProblem(create('/fal/v1/video/queue', { model: 'm', duration: '5', image_urls: ['i'] }), 'm', [{}])).toBeNull();
  });
});

describe('videoDurationSeconds', () => {
  it('reads a fal duration as a number, "5" or "5s"', () => {
    expect(videoDurationSeconds(5)).toBe(5);
    expect(videoDurationSeconds('5')).toBe(5);
    expect(videoDurationSeconds(' 10s ')).toBe(10);
  });

  it('is undefined when absent and null when not a positive whole number', () => {
    expect(videoDurationSeconds(undefined)).toBeUndefined();
    for (const value of [0, -1, 2.5, '2.5', '6.0', 'auto', '', null]) expect(videoDurationSeconds(value)).toBeNull();
  });
});
