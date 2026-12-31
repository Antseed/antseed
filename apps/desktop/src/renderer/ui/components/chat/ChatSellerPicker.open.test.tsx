import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import { privacyResource } from '../../../modules/app/vpr-resources';
import type { ChatRouteCandidate, ChatRoutePreview } from '../../../types/bridge';
import { ChatSellerPicker } from './ChatSellerPicker';

// A static render runs no effects and takes no clicks: here effects run while rendering, once per change
// of their dependencies, and what starts as false (the menu being open) starts as true.
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useState: (initial: unknown) => react.useState(initial === false ? true : initial),
    useEffect: (effect: () => unknown, deps?: unknown[]) => {
      const last = react.useRef<unknown[] | null>(null);
      if (last.current && deps?.every((dep, index) => Object.is(dep, last.current![index]))) return;
      last.current = deps ?? [];
      effect();
    },
  };
});

const seller = (peerId: string, name: string, extra: Partial<ChatRouteCandidate>): ChatRouteCandidate => ({
  peerId, name, rank: 1, eligible: true, reasons: [], inputUsdPerMillion: 0, outputUsdPerMillion: 0,
  cachedInputUsdPerMillion: null, trustScore: null, successRate: null, firstTokenMs: null, tokensPerSecond: null, failing: false, ...extra,
});
const sealed = seller('aa', 'Sealed Seller', { rank: 1, teeTier: 'sealed', teeUpstreams: ['api.example.com'] });
const secret = seller('bb', 'Private Seller', { rank: 2, teeTier: 'private', teeUpstreams: ['tee.example'] });

/** The open menu on Auto for a user without funds. */
function menu({ freeSellerIds, listMode, preview = {}, lastSellerId = null }: { freeSellerIds: string[]; listMode: 'sealed' | 'private'; preview?: Partial<ChatRoutePreview>; lastSellerId?: string | null }): string {
  const state = createInitialUiState();
  state.creditsBalanceKnown = true;
  state.creditsTotalOwnedUsdc = '0';
  state.chatModels = [{ id: 'm', label: 'Example Model', type: 'text', free: true, freeSellerId: freeSellerIds[0], freeSellerIds }] as never;
  state.chatModelsPrivacyMode = listMode;
  initStore(state);
  privacyResource.setData({ mode: 'sealed', editable: true, requiredAbove: false });
  const data: ChatRoutePreview = { model: 'm', modelAllowed: true, sort: null, candidates: [sealed, secret], ...preview };
  const settled = { then: (done: (result: unknown) => void) => { done({ ok: true, data }); return settled; }, catch: () => settled, finally: (done: () => void) => { done(); return settled; } };
  vi.stubGlobal('window', { antseedDesktop: { chatRoutePreview: () => settled } });
  return renderToStaticMarkup(<ChatSellerPicker modelId="m" lastSellerId={lastSellerId} disabled={false} onChange={() => {}} />);
}
const expected = (html: string): string | null => /Auto\u2019s expected seller, not pinned: ([^·<]*?) ·/.exec(html)?.[1] ?? null;

beforeEach(() => {
  vi.stubGlobal('document', { addEventListener: () => undefined, removeEventListener: () => undefined });
});

it('without funds the card and the line under Auto name the first free seller, once the list is the mode\'s own', () => {
  // Private's list knew only the Private seller; Sealed's preview puts a Sealed one first.
  const stale = menu({ freeSellerIds: ['bb'], listMode: 'private' });
  expect(expected(stale)).toBeNull();
  expect(stale).toContain('routing policy picks the seller.');

  const fresh = menu({ freeSellerIds: ['aa', 'bb'], listMode: 'sealed' });
  expect(expected(fresh)).toBe('Sealed Seller');
  expect(fresh).toContain('now Sealed Seller');
});

it('the seller that answered last is expected first, but not where the policy routes the model itself', () => {
  const free = { freeSellerIds: ['aa', 'bb'], listMode: 'sealed' as const, lastSellerId: 'bb' };
  const last = menu(free);
  expect(expected(last)).toBe('Private Seller');
  expect(last).toContain('Stays with Private Seller');

  // Its route's seller is offline, so no seller here has a place on it.
  const routed = menu({ ...free, preview: { modelRoute: true } });
  expect(expected(routed)).toBe('Sealed Seller');
  expect(routed).toContain('now Sealed Seller');
});
