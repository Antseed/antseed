import { describe, expect, it } from 'vitest';
import { unitPriceFacts, unitRequestUsd } from '../src/index.js';

const request = (path: string, body: unknown) => ({
  requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json' },
  body: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)),
});

describe('unit price of a request', () => {
  it('reads speech and video requests, and nothing else', () => {
    expect(unitPriceFacts(request('/v1/audio/speech', { model: 'm', input: 'Hé👋' }))).toEqual({ characters: 3 });
    expect(unitPriceFacts(request('/fal/v1/video/queue', { model: 'm', duration: '5s' }))).toMatchObject({ video: { action: 'create', duration: 5 } });
    for (const [path, body] of [['/v1/audio/speech', { model: 'm' }], ['/v1/audio/speech', 'no json'], ['/fal/v1/video/queue', { duration: 0 }], ['/v1/chat/completions', { messages: [] }]] as const) {
      expect(unitPriceFacts(request(path, body))).toBeNull();
    }
  });

  it('adds up what applies, without rounding, and is null when a priced unit has no match', () => {
    const speech = { characters: 2 };
    expect(unitRequestUsd(speech, 'm', [{ unit: 'input_characters', priceUsd: 1e-8 }])).toBe(2e-8);
    expect(unitRequestUsd(speech, 'm', [])).toBe(0);
    expect(unitRequestUsd(speech, 'm', [{ unit: 'input_characters', priceUsd: 1, match: { model: 'other' } }])).toBeNull();
    expect(unitRequestUsd(speech, 'm', [{ unit: 'video_seconds', priceUsd: 1 }])).toBeNull();
    expect(unitRequestUsd(speech, 'm', [{ unit: 'input_characters', priceUsd: Number.NaN }])).toBeNull();
    expect(unitRequestUsd({ video: { protocol: 'fal-video', action: 'retrieve' } }, 'm', [{ unit: 'video_seconds', priceUsd: 1 }])).toBe(0);
  });
});
