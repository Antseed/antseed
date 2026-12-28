import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITY_QUANTIZATION_PATTERN, isServiceQuantization, type ServiceCapabilities } from '@antseed/node';
import {
  fillQuantizationCapability,
  normalizeQuantizationLabel,
  OPENAI_LISTING_PROTOCOLS,
  servicesAwaitingQuantization,
} from './index.js';
import { QUANTIZATION_LABEL_PATTERN } from './upstream-quantization.js';

describe('normalizeQuantizationLabel', () => {
  it('stays in sync with @antseed/node CAPABILITY_QUANTIZATION_PATTERN without value-importing new node exports', () => {
    expect(QUANTIZATION_LABEL_PATTERN.source).toBe(CAPABILITY_QUANTIZATION_PATTERN.source);
    expect(QUANTIZATION_LABEL_PATTERN.flags).toBe(CAPABILITY_QUANTIZATION_PATTERN.flags);
    for (const sample of ['bf16', 'fp8', 'q4_k_m', 'FP8', '', '-fp8', 'fp 8', 'a'.repeat(32), 'a'.repeat(33)]) {
      expect(QUANTIZATION_LABEL_PATTERN.test(sample)).toBe(isServiceQuantization(sample));
    }
  });

  it('lowercases and trims valid quantization labels', () => {
    expect(normalizeQuantizationLabel('FP8')).toBe('fp8');
    expect(normalizeQuantizationLabel(' Q4_K_M ')).toBe('q4_k_m');
    expect(normalizeQuantizationLabel('bf16')).toBe('bf16');
    expect(normalizeQuantizationLabel('mxfp4')).toBe('mxfp4');
  });

  it('ignores placeholders, non-strings, and invalid labels', () => {
    for (const raw of [null, undefined, 8, '', '   ', 'unknown', 'UNKNOWN', 'not-available', 'n/a', 'none', 'fp 8', '-fp8', 'fp8/int4', 'a'.repeat(33)]) {
      expect(normalizeQuantizationLabel(raw)).toBeNull();
    }
  });
});

describe('servicesAwaitingQuantization and fillQuantizationCapability', () => {
  it('selects services with at least one described protocol whose quantization is unset', () => {
    const protocols = {
      chat: ['openai-chat-completions' as const],
      configured: ['openai-chat-completions' as const],
      image: ['openai-images' as const],
      mixed: ['openai-chat-completions' as const, 'anthropic-messages' as const],
    };
    const capabilities: Record<string, ServiceCapabilities> = {
      configured: { quantization: 'bf16' },
      chat: { contextWindow: 64_000 },
    };
    expect(servicesAwaitingQuantization(['chat', 'configured', 'image', 'mixed'], protocols, capabilities, OPENAI_LISTING_PROTOCOLS))
      .toEqual(['chat', 'mixed']);
  });

  it('fills unset quantization without overwriting seller config or other fields', () => {
    const capabilities: Record<string, ServiceCapabilities> = {
      a: { contextWindow: 64_000 },
      b: { quantization: 'bf16' },
    };
    expect(fillQuantizationCapability(capabilities, 'a', 'FP8')).toBe(true);
    expect(capabilities.a).toEqual({ contextWindow: 64_000, quantization: 'fp8' });
    expect(fillQuantizationCapability(capabilities, 'b', 'int4')).toBe(false);
    expect(capabilities.b).toEqual({ quantization: 'bf16' });
    expect(fillQuantizationCapability(capabilities, 'c', 'unknown')).toBe(false);
    expect(capabilities.c).toBeUndefined();
  });

  it('defines a __proto__ service entry as an own property without mutating the prototype', () => {
    const capabilities: Record<string, ServiceCapabilities> = {};
    expect(fillQuantizationCapability(capabilities, '__proto__', 'FP8')).toBe(true);
    expect(Object.hasOwn(capabilities, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(capabilities, '__proto__')?.value).toEqual({ quantization: 'fp8' });
    expect(({} as Record<string, unknown>).quantization).toBeUndefined();
  });
});

describe('beside an @antseed/node that does not know quantization (an older CLI)', () => {
  afterEach(() => {
    vi.doUnmock('@antseed/node');
    vi.resetModules();
  });

  it('awaits no quantization or token limits, and still awaits reasoning efforts', async () => {
    vi.resetModules();
    vi.doMock('@antseed/node', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@antseed/node')>();
      return {
        ...actual,
        // Its validator reads only the fields it knows.
        validateServiceCapabilityFields: ({ quantization: _quantization, ...known }: ServiceCapabilities) => actual.validateServiceCapabilityFields(known),
      };
    });
    const older = await import('./index.js');
    const protocols = { chat: ['openai-chat-completions' as const] };
    expect(older.servicesAwaitingQuantization(['chat'], protocols, {}, OPENAI_LISTING_PROTOCOLS)).toEqual([]);
    // It knows token limits, but its CLI resets a whole entry, or refuses the start, when same-name upstreams state different ones.
    expect(older.servicesAwaitingTokenLimits(['chat'], protocols, {})).toEqual([]);
    expect(older.servicesAwaitingReasoning(['chat'], protocols, {}, OPENAI_LISTING_PROTOCOLS)).toEqual(['chat']);
  });
});
