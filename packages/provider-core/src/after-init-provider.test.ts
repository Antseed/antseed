import { describe, expect, it } from 'vitest';
import { AfterInitProvider } from './after-init-provider.js';

function config(getToken: () => Promise<string>) {
  return {
    name: 'example',
    services: ['m'],
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    relay: {
      baseUrl: 'https://upstream.example',
      authHeaderName: 'authorization',
      authHeaderValue: '',
      tokenProvider: { getToken } as never,
      maxConcurrency: 1,
      allowedServices: ['m'],
    },
  };
}

describe('AfterInitProvider', () => {
  it('runs the hook after the token is ready', async () => {
    const order: string[] = [];
    const provider = new AfterInitProvider(
      config(async () => {
        order.push('token');
        return 'key';
      }),
      async () => {
        order.push('hook');
      },
    );
    await provider.init();
    expect(order).toEqual(['token', 'hook']);
  });

  it('runs no hook when none is given, and a failed token skips the hook', async () => {
    await expect(new AfterInitProvider(config(async () => 'key')).init()).resolves.toBeUndefined();
    let ran = false;
    const failing = new AfterInitProvider(config(async () => { throw new Error('token failed'); }), async () => { ran = true; });
    await expect(failing.init()).rejects.toThrow('token failed');
    expect(ran).toBe(false);
  });
});
