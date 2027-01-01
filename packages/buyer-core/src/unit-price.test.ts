import { referenceVideoPriceProblem, unitPriceFacts, unitRequestUsd } from '@antseed/api-adapter';
import type { UnitBillingComponentV1 } from '@antseed/protocol';
import { describe, expect, it } from 'vitest';
import { captureUnitBillingContext, estimateUnitRequestCost } from './unit-billing.js';

const video = (priceUsd: number, match?: UnitBillingComponentV1['match']): UnitBillingComponentV1 => ({ unit: 'video_seconds', priceUsd, ...(match ? { match } : {}) });

/** What billing charges for a request, or null when it refuses to send it or the seller refuses its reference videos. */
function billed(args: Omit<Parameters<typeof captureUnitBillingContext>[0], 'sellerPeerId' | 'provider' | 'service'>, components: UnitBillingComponentV1[]): number | null {
  if (referenceVideoPriceProblem(args.request, 'm', components, args.videoOptions)) return null;
  try {
    const { context, requestUsage } = captureUnitBillingContext({ sellerPeerId: 'seller', provider: 'p', service: 'm', ...args });
    return Number(estimateUnitRequestCost({ version: 1, components }, context, requestUsage)) / 1_000_000;
  } catch {
    return null;
  }
}

describe('unitRequestUsd', () => {
  it('prices a speech or video request, and refuses one, as billing and the seller do', () => {
    const models: UnitBillingComponentV1[][] = [
      [], [video(0.5)], [video(0)], [video(0.5, { resolution: '1080p' })], [video(0.5), video(0.25, { resolution: '1080p' })],
      [video(0.5, { aspect_ratio: '16:9' })], [video(0.5, { audio: 'true' })], [video(0.5, { reference_video: 'false' })], [video(0.5, { model: 'm' })], [video(0.5, { model: 'x' })],
      [video(0.5), video(0.25, { reference_video: 'true' })], [video(0.5), video(0.25, { reference_video: 'true', resolution: '1080p' })],
      [{ unit: 'video_generations', priceUsd: 2 }], [{ unit: 'video_generations', priceUsd: 2 }, video(0.5)], [{ unit: 'video_generations', priceUsd: 2 }, video(0.5, { resolution: '1080p' })],
      [{ unit: 'input_characters', priceUsd: 0.001 }], [{ unit: 'input_characters', priceUsd: 0.001, match: { model: 'x' } }],
    ];
    const videos = [{}, { duration: 5 }, { duration: 5, resolution: '1080p' }, { duration: 5, aspect_ratio: '16:9' }, { duration: 5, audio: true }, { duration: 5, reference_video_urls: ['a'] }, { duration: 5, resolution: '1080p', reference_video_urls: ['a'] }];
    const requests = [
      ...videos.flatMap((body) => [['fal-video', '/fal/v1/video/queue', body], ['venice-video', '/api/v1/video/queue', body]] as const),
      ['openai-audio-speech', '/v1/audio/speech', { input: 'Hello' }] as const,
    ];
    let priced = 0;
    for (const [serviceApiProtocol, path, body] of requests) {
      const request = { requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'm', ...body })) };
      for (const videoOptions of [undefined, { aspectRatios: ['16:9'], audio: true }]) {
        for (const components of models) {
          const expected = billed({ serviceApiProtocol, request, ...(videoOptions ? { videoOptions } : {}) }, components);
          expect(unitRequestUsd(unitPriceFacts(request)!, 'm', components, videoOptions), JSON.stringify([path, body, videoOptions, components])).toEqual(expected);
          if (expected !== null) priced += 1;
        }
      }
    }
    expect(priced).toBeGreaterThan(50);
  });
});
