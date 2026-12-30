import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ChatRouteCandidate } from '../../../types/bridge';
import type { PrivacyControl } from '../vpr/PrivacyToggle';
import { TeeCard, TeeTag, teeUpstreamText } from './TeeTag';
import { switchToSealed, TeeGuidance } from './TeeGuidance';

const seller = (extra: Partial<ChatRouteCandidate>): ChatRouteCandidate => ({
  peerId: '<peerId>', name: 'Example Seller', rank: 1, eligible: true, reasons: [], inputUsdPerMillion: 1, outputUsdPerMillion: 1,
  cachedInputUsdPerMillion: null, trustScore: null, successRate: null, firstTokenMs: null, tokensPerSecond: null, failing: false, ...extra,
});
const card = (extra: Partial<ChatRouteCandidate>) => renderToStaticMarkup(<TeeCard seller={seller(extra)} name="Example Seller" />);

it('tags a seller by the level its attestation earned, and nothing else', () => {
  expect(renderToStaticMarkup(<TeeTag tier="private" />)).toContain('Private (TEE)');
  expect(renderToStaticMarkup(<TeeTag tier="sealed" />)).toContain('Sealed (TEE)');
  expect(renderToStaticMarkup(<><TeeTag tier="none" /><TeeTag tier={undefined} /></>)).toBe('');
});

it('shows where prompts go for an approved upstream, never as a plus for an unapproved one', () => {
  expect(teeUpstreamText(seller({ teeTier: 'sealed', teeUpstreams: ['api.anthropic.com'] }))).toBe('Direct to api.anthropic.com');
  expect(teeUpstreamText(seller({ teeTier: 'none', teeUpstreams: ['relay.example'] }))).toBeNull();
  expect(card({ teeTier: 'none', teeUpstreams: ['relay.example'] })).toBe('');
});

it('explains a sealed seller in three lines, with the proof folded away', () => {
  const html = card({ teeTier: 'sealed', teeUpstreams: ['api.anthropic.com'], teeDisclosures: ['upstream_receives_plaintext'], teePlatform: 'dstack' });
  expect(html.match(/<li>/g)).toHaveLength(3);
  expect(html).toContain('Direct to api.anthropic.com');
  expect(html).toContain('receives plaintext');
  expect(html).toMatch(/<details class="[^"]*">/);
  expect(html).not.toMatch(/<details[^>]* open/);
  for (const part of ['View technical proof', 'dstack', 'Not attested as confidential hardware', '&lt;peerId&gt;']) expect(html).toContain(part);
  expect(html).not.toMatch(/genuine model|untouched|stateless|model swap/i);
});

it('offers Switch to Sealed and Browse as buttons, and switches only through the toggle', () => {
  const gap = { level: 'private', available: 'sealed', upstreams: ['api.example.com'] } as const;
  const both = renderToStaticMarkup(<TeeGuidance gap={{ ...gap, upstreams: [...gap.upstreams] }} model="Example" onSwitchToSealed={() => {}} onBrowse={() => {}} />);
  expect(both).toContain('>Switch to Sealed (TEE)</button>');
  expect(both).toContain('>Browse Private (TEE) models</button>');
  const none = renderToStaticMarkup(<TeeGuidance gap={{ level: 'private', available: 'none', upstreams: [] }} model="Example" onSwitchToSealed={() => {}} onBrowse={() => {}} />);
  expect(none).not.toContain('Switch to Sealed');

  const select = vi.fn();
  const control: PrivacyControl = { current: 'private', pending: null, disabled: false, floor: 'anonymous', error: null, hint: undefined, select };
  const press = switchToSealed(control)!;
  expect(select).not.toHaveBeenCalled();
  press();
  expect(select).toHaveBeenCalledWith('sealed');
  // The gateway's owner requires Private: there is no looser mode to offer.
  expect(switchToSealed({ ...control, floor: 'private' })).toBeUndefined();
});

it('says a card under Auto is the expected seller, not a pinned one', () => {
  const sealed = seller({ teeTier: 'sealed', teeUpstreams: ['api.example.com'] });
  expect(renderToStaticMarkup(<TeeCard seller={sealed} name="Example Seller" expected />)).toContain('expected seller, not pinned: Example Seller');
  expect(renderToStaticMarkup(<TeeCard seller={sealed} name="Example Seller" />)).not.toContain('expected seller');
});
