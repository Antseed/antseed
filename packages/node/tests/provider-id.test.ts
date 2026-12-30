import { describe, expect, it } from 'vitest';
import { announcedProviderId, serviceProtocolsOf, withDefaultServiceApiProtocols } from '../src/discovery/provider-id.js';

describe('announcedProviderId', () => {
  const key = new Uint8Array(32).fill(1);

  it('is 12 lowercase hex characters, stable for a seller and a name, whatever its case', () => {
    const id = announcedProviderId(key, 'fal-video');
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(announcedProviderId(key, ' FAL-video ')).toBe(id);
    expect(announcedProviderId(key, 'openai')).not.toBe(id);
  });

  it('differs between sellers, so the plugin name cannot be looked up from it', () => {
    expect(announcedProviderId(new Uint8Array(32).fill(2), 'fal-video')).not.toBe(announcedProviderId(key, 'fal-video'));
  });
});

const IMAGE_BILLING = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.04 }] };

describe('serviceProtocolsOf', () => {
  it('takes declared protocols first, then unit billing protocols, then the provider name', () => {
    const provider = {
      name: 'openai',
      serviceApiProtocols: { chat: ['anthropic-messages' as const] },
      serviceUnitBillingModels: { chat: { 'openai-images': IMAGE_BILLING }, image: { 'openai-images': IMAGE_BILLING } },
    };
    expect(serviceProtocolsOf(provider, 'chat')).toEqual(['anthropic-messages']);
    expect(serviceProtocolsOf(provider, 'image')).toEqual(['openai-images']);
    expect(serviceProtocolsOf(provider, 'other')).toEqual(['openai-chat-completions']);
    expect(serviceProtocolsOf({ name: 'fal-video' }, 'v')).toEqual([]);
  });
});

describe('withDefaultServiceApiProtocols', () => {
  it('fills the protocols buyers inferred from the provider name for services announcing none', () => {
    expect(withDefaultServiceApiProtocols({ name: 'anthropic', services: ['a', 'b'], serviceApiProtocols: { b: ['openai-chat-completions'] } })).toEqual({
      a: ['anthropic-messages'], b: ['openai-chat-completions'],
    });
    expect(withDefaultServiceApiProtocols({ name: 'openai', services: ['a'] })).toEqual({ a: ['openai-chat-completions'] });
  });

  it('announces a service priced only in unit billing as the protocols it is priced in, not the name default', () => {
    expect(withDefaultServiceApiProtocols({ name: 'openai', services: ['chat', 'image'], serviceUnitBillingModels: { image: { 'openai-images': IMAGE_BILLING } } })).toEqual({
      chat: ['openai-chat-completions'], image: ['openai-images'],
    });
  });

  it('leaves providers whose name implies no protocol unchanged', () => {
    const announced = { v: ['fal-video' as const] };
    expect(withDefaultServiceApiProtocols({ name: 'fal-video', services: ['v', 'w'], serviceApiProtocols: announced })).toBe(announced);
    expect(withDefaultServiceApiProtocols({ name: 'fal-video', services: ['v'] })).toBeUndefined();
  });
});
