import { describe, expect, it } from 'vitest';
import { FreeRouteLimiter } from '../src/free-route-limiter.js';

const WINDOW_MS = 60_000;

function limiter(opts: { maxTracked?: number } = {}) {
  let now = 1_000_000;
  const routes = new FreeRouteLimiter({ maxPerPeer: 30, ...opts, now: () => now });
  return { routes, at: (ms: number) => { now = 1_000_000 + ms; } };
}

describe('FreeRouteLimiter', () => {
  it('limits each buyer per window and lets it back in once the window ends', () => {
    const { routes, at } = limiter();
    for (let i = 0; i < 30; i++) expect(routes.allow('buyer', '198.51.100.1')).toBe(true);
    expect(routes.allow('buyer', '198.51.100.1')).toBe(false);
    // The same peer from another address is still the same buyer.
    expect(routes.allow('BUYER', '198.51.100.2')).toBe(false);
    at(WINDOW_MS);
    expect(routes.allow('buyer', '198.51.100.1')).toBe(true);
  });

  it('limits throwaway peers by the address they come from', () => {
    const { routes } = limiter();
    let served = 0;
    for (let i = 0; i < 2000; i++) if (routes.allow(`sybil-${i}`, '203.0.113.7')) served++;
    expect(served).toBe(300);
    // An IPv6 host is one address across its /64.
    for (let i = 0; i < 300; i++) routes.allow(`v6-${i}`, `2001:db8::${i.toString(16)}`);
    expect(routes.allow('v6-next', '2001:db8::ffff')).toBe(false);
    expect(routes.allow('honest', '198.51.100.1')).toBe(true);
  });

  it('keeps serving new and existing buyers once throwaway peers fill every tracked slot', () => {
    const { routes, at } = limiter({ maxTracked: 1024 });
    expect(routes.allow('honest-existing', '198.51.100.1')).toBe(true);
    // 1023 peers from four addresses fill the peer table.
    for (let i = 0; i < 1023; i++) expect(routes.allow(`sybil-${i}`, `203.0.113.${i % 4}`)).toBe(true);
    // A new buyer is served on its own address, and the existing one keeps going.
    expect(routes.allow('honest-new', '198.51.100.2')).toBe(true);
    expect(routes.allow('honest-existing', '198.51.100.1')).toBe(true);
    at(WINDOW_MS - 1);
    expect(routes.allow('honest-new', '198.51.100.2')).toBe(true);

    // The window rolls over and the attacker refills the table first.
    at(WINDOW_MS);
    for (let i = 0; i < 1024; i++) routes.allow(`sybil2-${i}`, `203.0.113.${i % 4}`);
    expect(routes.allow('honest-new', '198.51.100.2')).toBe(true);
    expect(routes.allow('honest-existing', '198.51.100.1')).toBe(true);
  });

  it('shares one budget among callers with no room on either key, without refusing tracked buyers', () => {
    const { routes } = limiter({ maxTracked: 4 });
    for (let i = 0; i < 4; i++) expect(routes.allow(`peer-${i}`, `198.51.100.${i}`)).toBe(true);
    // Both tables are full: newcomers share one address's worth (300) of requests.
    let served = 0;
    for (let i = 0; i < 400; i++) if (routes.allow(`sybil-${i}`, `203.0.113.${i % 250}`)) served++;
    expect(served).toBe(300);
    expect(routes.allow('late', '192.0.2.1')).toBe(false);
    // Buyers already tracked keep their own limits.
    for (let i = 0; i < 4; i++) expect(routes.allow(`peer-${i}`, `198.51.100.${i}`)).toBe(true);
  });

  it('opens no window for a refused request', () => {
    const { routes } = limiter({ maxTracked: 400 });
    // The address's 300 requests open 300 peer windows; the refused rest open none.
    for (let i = 0; i < 1000; i++) routes.allow(`sybil-${i}`, '203.0.113.7');
    // So a buyer still gets a window of its own (a full table would put it on the shared budget).
    for (let i = 0; i < 30; i++) expect(routes.allow('honest', null)).toBe(true);
    expect(routes.allow('honest', null)).toBe(false);
  });
});
