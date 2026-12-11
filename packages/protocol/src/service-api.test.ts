import { describe, expect, it } from 'vitest';
import { NATIVE_VIDEO_PROTOCOLS, WELL_KNOWN_SERVICE_API_PROTOCOLS, isKnownServiceApiProtocol, isNativeVideoProtocol, matchesServiceRouteProtocol } from './service-api.js';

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

describe('matchesServiceRouteProtocol', () => {
  it('needs the route\'s own protocol listed, and keeps any other request off a service served on data alone', () => {
    expect(matchesServiceRouteProtocol(['http-402'], 'http-402')).toBe(true);
    expect(matchesServiceRouteProtocol(['openai-chat-completions'], 'http-402')).toBe(false);
    expect(matchesServiceRouteProtocol(undefined, 'http-402')).toBe(false);
    expect(matchesServiceRouteProtocol(['http-402'], undefined)).toBe(false);
    expect(matchesServiceRouteProtocol(['openai-chat-completions'], undefined)).toBe(true);
    // A service with no protocol list is served as before protocols were announced.
    expect(matchesServiceRouteProtocol(undefined, undefined)).toBe(true);
  });
});
