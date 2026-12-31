import { describe, it, expect } from 'vitest';
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node';
import plugin from './index.js';
import type { LocalRouter } from './router.js';

const request: SerializedHttpRequest = {
  requestId: 'req-1',
  method: 'POST',
  path: '/v1/messages',
  headers: { 'content-type': 'application/json' },
  body: new TextEncoder().encode(JSON.stringify({ model: 'model-x', messages: [] })),
};

function seller(cachedInputUsdPerMillion: number): PeerInfo {
  return {
    peerId: 'a'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['anthropic'],
    providerPricing: { anthropic: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5, cachedInputUsdPerMillion } } },
  };
}

describe('ANTSEED_MAX_PRICING_JSON', () => {
  const loose = { inputUsdPerMillion: 10, outputUsdPerMillion: 20 };
  const capped = { ...loose, cachedInputUsdPerMillion: 2 };
  const createRouter = async (maxPricing: unknown) =>
    await plugin.createRouter({ ANTSEED_MAX_PRICING_JSON: JSON.stringify(maxPricing) }) as LocalRouter;

  it.each([
    ['defaults', { defaults: capped }],
    ['provider defaults', { defaults: loose, providers: { anthropic: { defaults: capped } } }],
    ['service', { defaults: loose, providers: { anthropic: { services: { 'model-x': capped } } } }],
  ])('applies the cached input cap set in the %s', async (_level, maxPricing) => {
    const router = await createRouter(maxPricing);
    expect(router.explainPolicyRejection(request, seller(3))).toBe('cached input price $3 over buyer cap $2');
    expect(router.explainPolicyRejection(request, seller(1))).toBeNull();
  });

  it.each([
    ['defaults', (level: unknown) => ({ defaults: level })],
    ['providers.anthropic.defaults', (level: unknown) => ({ defaults: loose, providers: { anthropic: { defaults: level } } })],
    ['providers.anthropic.services.model-x', (level: unknown) => ({ defaults: loose, providers: { anthropic: { services: { 'model-x': level } } } })],
  ])('names what is wrong in %s', async (path, maxPricing) => {
    const problem = (level: unknown) => createRouter(maxPricing(level)).then(() => null, (error: Error) => error.message);
    const prefix = `ANTSEED_MAX_PRICING_JSON.${path}`;
    for (const level of [null, [], 5]) expect(await problem(level)).toBe(`${prefix} must be an object`);
    for (const level of [{}, { inputUsdPerMillion: 1 }, { inputUsdPerMillion: -1, outputUsdPerMillion: 1 }]) {
      expect(await problem(level)).toBe(`${prefix} must include non-negative inputUsdPerMillion/outputUsdPerMillion`);
    }
    expect(await problem({ ...loose, cachedInputUsdPerMillion: -1 })).toBe(`${prefix}.cachedInputUsdPerMillion must be a non-negative number`);
    expect(await problem({ ...loose, cachedInputUsdPerMillion: null })).toBeNull();
  });
});
