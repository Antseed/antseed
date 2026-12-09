import { describe, expect, it } from 'vitest';
import { mergeProviderAnnouncements, speechVoiceProblem, validateServiceCapabilityFields, type ProviderAnnouncement } from './peer-metadata.js';
import { AUDIO_SPEECH_PROTOCOLS, isAudioSpeechProtocol, isKnownServiceApiProtocol } from './service-api.js';

describe('speech capabilities', () => {
  it('accepts listed voices, formats and the custom voice flag', () => {
    expect(validateServiceCapabilityFields({
      inputs: ['text'],
      outputs: ['audio'],
      speech: { voices: ['af_sky', 'Uncle_Fu', 'Charlotte'], formats: ['mp3', 'wav'], customVoices: true },
    })).toEqual([]);
  });

  it('rejects empty, duplicate, malformed and unknown speech options', () => {
    expect(validateServiceCapabilityFields({ speech: {} })).toContain('speech must announce at least one option');
    expect(validateServiceCapabilityFields({ speech: { voices: [] } })).toContain('speech.voices must contain 1-128 values');
    expect(validateServiceCapabilityFields({ speech: { voices: ['a', 'a'] } })).toContain('Duplicate speech.voices value "a"');
    expect(validateServiceCapabilityFields({ speech: { voices: ['<script>'] } })).toContain('Invalid speech.voices value "<script>"');
    expect(validateServiceCapabilityFields({ speech: { formats: ['MP3'] } })).toContain('Invalid speech.formats value "MP3"');
    expect(validateServiceCapabilityFields({ speech: { voices: ['a'], pitch: 1 } as never })).toContain('Unsupported speech option pitch');
  });

  it('refuses a voice the service does not list instead of substituting one', () => {
    const speech = { voices: ['af_sky', 'am_adam'] };
    expect(speechVoiceProblem(speech, 'af_sky')).toBeNull();
    expect(speechVoiceProblem(speech, undefined)).toBeNull();
    expect(speechVoiceProblem(speech, 'alloy')).toBe('Voice "alloy" is not offered by this service. Available voices: af_sky, am_adam');
    expect(speechVoiceProblem(speech, '')).toBe('voice must be a non-empty string');
    // Unknown lists and custom voice IDs are left to the upstream.
    expect(speechVoiceProblem(undefined, 'alloy')).toBeNull();
    expect(speechVoiceProblem({ ...speech, customVoices: true }, 'my-cloned-voice')).toBeNull();
  });

  it('knows the speech protocol', () => {
    expect(AUDIO_SPEECH_PROTOCOLS).toEqual(['openai-audio-speech']);
    expect(isAudioSpeechProtocol('openai-audio-speech')).toBe(true);
    expect(isAudioSpeechProtocol('openai-images')).toBe(false);
    expect(isKnownServiceApiProtocol('openai-audio-speech')).toBe(true);
  });
});

describe('mergeProviderAnnouncements token pricing', () => {
  const announcement = (overrides: Partial<ProviderAnnouncement>): ProviderAnnouncement => ({
    provider: 'example',
    services: ['m1', 'm2'],
    defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
    maxConcurrency: 1,
    currentLoad: 0,
    ...overrides,
  });

  it('passes a service pricing whole, cache-write price and context tiers included', () => {
    const extended = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.3,
      cacheWriteUsdPerMillion: 3.75,
      contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5, cachedInputUsdPerMillion: 0.6 }],
    };
    const { providerPricing } = mergeProviderAnnouncements([announcement({ servicePricing: { m2: extended } })]);
    expect(providerPricing.example!.services!.m2).toEqual(extended);
  });

  it('keeps defaults, and a service falling back to them, at three fields', () => {
    const defaults = {
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.5,
      cacheWriteUsdPerMillion: 9,
      contextTiers: [{ aboveInputTokens: 10, inputUsdPerMillion: 4, outputUsdPerMillion: 5 }],
    };
    const { providerPricing } = mergeProviderAnnouncements([announcement({ defaultPricing: defaults })]);
    const flat = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 };
    expect(providerPricing.example!.defaults).toEqual(flat);
    expect(providerPricing.example!.services!.m1).toEqual(flat);
  });
});
