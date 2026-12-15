import { expect, it } from 'vitest';
import { ANTSEED_MODEL_CONTEXT_WINDOW, NATIVE_VIDEO_PROTOCOLS, WELL_KNOWN_SERVICE_API_PROTOCOLS, isKnownServiceApiProtocol, isNativeVideoProtocol } from './service-api.js';

it('supports Venice and fal as native video protocols', () => {
  expect(NATIVE_VIDEO_PROTOCOLS).toEqual(['venice-video', 'fal-video']);
  for (const protocol of NATIVE_VIDEO_PROTOCOLS) {
    expect(WELL_KNOWN_SERVICE_API_PROTOCOLS).toContain(protocol);
    expect(isNativeVideoProtocol(protocol)).toBe(true);
  }
  for (const protocol of ['seedance-video', 'runway-video', 'minimax-video', 'wan-video']) {
    expect(isNativeVideoProtocol(protocol)).toBe(false);
    expect(isKnownServiceApiProtocol(protocol)).toBe(false);
  }
});

it('assumes a 200k context window for a model that announces none', () => {
  expect(ANTSEED_MODEL_CONTEXT_WINDOW).toBe(200_000);
  // Codex compacts at 95% of the window: that must stay well below a 272k standard-tier limit,
  // with more room than one tool output (10,000 tokens).
  const standardTierCeiling = 272_000;
  const codexToolOutputLimit = 10_000;
  expect(standardTierCeiling - Math.floor(ANTSEED_MODEL_CONTEXT_WINDOW * 0.95)).toBeGreaterThan(codexToolOutputLimit);
});
