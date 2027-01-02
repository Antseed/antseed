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
function menu({ freeSellerIds = [], listMode = 'sealed', preview = {}, lastSellerId = null, model = {}, imageModel = false, funds = '0', mode = 'sealed', pin, onTeeGap }: { funds?: string; mode?: 'sealed' | 'private'; pin?: string; onTeeGap?: (gap: unknown) => void; freeSellerIds?: string[]; listMode?: 'sealed' | 'private'; preview?: Partial<ChatRoutePreview>; lastSellerId?: string | null; model?: Record<string, unknown> | null; imageModel?: boolean }): string {
  const state = createInitialUiState();
  state.creditsBalanceKnown = true;
  state.creditsTotalOwnedUsdc = funds;
  state.chatModels = (model ? [{ id: 'm', label: 'Example Model', type: 'text', free: freeSellerIds.length > 0, freeSellerId: freeSellerIds[0] ?? null, freeSellerIds, ...model }] : []) as never;
  state.chatModelsPrivacyMode = listMode;
  initStore(state);
  privacyResource.setData({ mode, editable: true, requiredAbove: false });
  const data: ChatRoutePreview = { model: 'm', modelAllowed: true, sort: null, candidates: [sealed, secret], ...preview };
  const settled = { then: (done: (result: unknown) => void) => { done({ ok: true, data }); return settled; }, catch: () => settled, finally: (done: () => void) => { done(); return settled; } };
  vi.stubGlobal('window', { antseedDesktop: { chatRoutePreview: () => settled } });
  return renderToStaticMarkup(<ChatSellerPicker modelId={pin ? `${pin}@m` : 'm'} {...(onTeeGap ? { onTeeGap } : {})} {...(imageModel ? { imageModel } : {})} lastSellerId={lastSellerId} disabled={false} onChange={() => {}} />);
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

/** The price on a seller's row: what follows its name there. */
const rowPrice = (html: string, name: string): string => {
  const rows = html.split('Pin a seller')[1]!.split('<button').filter((row) => row.includes(`>${name}<`));
  expect(rows).toHaveLength(1);
  return /itemPrice[^>]*>(.*?)<\/span><\/span>/.exec(`${rows[0]}</span>`)![1]!.replace(/<[^>]*>/g, '');
};
const imageMenu = (model: Record<string, unknown> | null, candidate: Partial<ChatRouteCandidate> = {}, extra: Partial<Parameters<typeof menu>[0]> = {}) => {
  const html = menu({ model: model && { type: 'image', ...model }, preview: { candidates: [seller('aa', 'Image Seller', candidate)] }, ...extra });
  return { price: rowPrice(html, 'Image Seller'), expected: expected(html), auto: html.split('Pin a seller')[0]!, html };
};

it('an image seller\'s row says Free only where the catalog counts it as free', () => {
  // $0 per image and $5 per million tokens: its token price, never Free.
  expect(imageMenu({ imageUsdBySeller: { aa: 0 } }, { inputUsdPerMillion: 5, outputUsdPerMillion: 5 }).price).toBe('$5.00 / $5.00 per M');
  // $0 tokens and no price per image, known to the list or not listed at all.
  const unpriced = imageMenu({ unpricedSellerIds: ['aa'] });
  expect(unpriced.price).toBe('');
  expect(unpriced.auto).toContain('routing policy picks the seller.');
  expect(unpriced.html).not.toContain('>Free<');
  expect(imageMenu(null, {}, { imageModel: true }).price).toBe('');

  const free = { imageUsdBySeller: { aa: 0 }, freeSellerIds: ['aa'] };
  expect(imageMenu(free).price).toBe('Free');
  expect(imageMenu(free).auto).toContain('>Free<');
  expect(imageMenu(free, {}, { listMode: 'private' }).price).toBe('');
  expect(imageMenu({ imageUsdBySeller: { aa: 0.04 } }).price).toBe('$0.04 per image');
  expect(imageMenu({ imageUsdBySeller: { aa: 0 }, stakersOnlyFreeSellerIds: ['aa'] }).price).toBe('Free for stakers');
});

it('shows no price the model list had under another mode, while the sellers are already the new mode\u2019s', () => {
  const old = { imageUsdBySeller: { aa: 0.04 }, unpricedSellerIds: ['bb'], stakersOnlyFreeSellerIds: ['aa'] };
  expect(imageMenu(old).price).toBe('$0.04 per image');
  const stale = imageMenu(old, {}, { listMode: 'private' });
  expect([stale.price, stale.html.includes('0.04')]).toEqual(['', false]);
  expect(imageMenu(old, { inputUsdPerMillion: 5, outputUsdPerMillion: 5 }, { listMode: 'private' }).price).toBe('$5.00 / $5.00 per M');

  // A text model's saving and its "for stakers" come from that list too.
  const text = (model: Record<string, unknown>, price: number, listMode: 'sealed' | 'private') =>
    rowPrice(menu({ model, listMode, preview: { candidates: [seller('aa', 'Text Seller', { inputUsdPerMillion: price, outputUsdPerMillion: price })] } }), 'Text Seller');
  const referencePrice = { inputUsdPerMillion: 2, outputUsdPerMillion: 2 };
  expect([text({ referencePrice }, 1, 'sealed'), text({ referencePrice }, 1, 'private')]).toEqual(['$1.00 / $1.00 per Msave 50%', '$1.00 / $1.00 per M']);
  expect([text({ stakersOnlyFreeSellerIds: ['aa'] }, 0, 'sealed'), text({ stakersOnlyFreeSellerIds: ['aa'] }, 0, 'private')]).toEqual(['Free for stakers', 'Free']);
});

it('image sellers that charge by the token show that price, in their rows and at Auto', () => {
  const candidates = [
    seller('aa', 'Cheap Seller', { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }),
    seller('bb', 'Dear Seller', { rank: 2, inputUsdPerMillion: 50, outputUsdPerMillion: 50 }),
    seller('cc', 'Unpriced Seller', { rank: 3 }),
  ];
  const html = menu({ model: { type: 'image', unpricedSellerIds: ['cc'] }, preview: { candidates }, funds: '5' });
  expect(rowPrice(html, 'Cheap Seller')).toBe('$1.00 / $1.00 per M');
  expect(rowPrice(html, 'Dear Seller')).toBe('$50.00 / $50.00 per M');
  expect(rowPrice(html, 'Unpriced Seller')).toBe('');
  expect(expected(html)).toBeNull();
  expect(html).toContain('now Cheap Seller');
  expect(html.split('Pin a seller')[0]).toContain('$1.00 / $1.00 per M');
  expect(html).not.toMatch(/>Free( for stakers)?</);
});

it('image sellers that charge by the token show that price beside ones that charge per image', () => {
  const candidates = [
    seller('aa', 'Image Seller', {}),
    seller('bb', 'Token Seller', { rank: 2, inputUsdPerMillion: 3, outputUsdPerMillion: 9 }),
    seller('cc', 'Unpriced Seller', { rank: 3 }),
  ];
  const html = menu({ model: { type: 'image', imageUsdBySeller: { aa: 0.04 }, unpricedSellerIds: ['cc'] }, preview: { candidates }, funds: '5' });
  expect(rowPrice(html, 'Image Seller')).toBe('$0.04 per image');
  expect(rowPrice(html, 'Token Seller')).toBe('$3.00 / $9.00 per M');
  expect(rowPrice(html, 'Unpriced Seller')).toBe('');
});

it('without funds Auto names no image seller while an unpriced one would answer first', () => {
  const candidates = [seller('aa', 'Unpriced Seller', { teeTier: 'sealed' }), seller('bb', 'Free Seller', { rank: 2, teeTier: 'sealed' })];
  const html = menu({ model: { type: 'image', imageUsdBySeller: { bb: 0 }, unpricedSellerIds: ['aa'] }, freeSellerIds: ['bb'], preview: { candidates } });
  expect(expected(html)).toBeNull();
  expect(html).toContain('routing policy picks the seller.');
  expect(rowPrice(html, 'Free Seller')).toBe('Free');
});

it('a pinned seller below the mode is warned about before sending, whatever the model\u2019s other sellers offer', () => {
  const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];
  const candidates = [
    seller(B, 'Private Seller', { teeTier: 'private', teeUpstreams: ['tee.example'] }),
    seller(A, 'Sealed Seller', { rank: null, eligible: false, teeOnly: true, teeTier: 'sealed', teeUpstreams: ['api.example.com'] }),
  ];
  const warned = (pin?: string) => {
    const gaps: unknown[] = [];
    const html = menu({ mode: 'private', listMode: 'private', funds: '5', preview: { candidates }, onTeeGap: (gap) => gaps.push(gap), ...(pin ? { pin } : {}) });
    // Both sellers are listed to pick from, whichever is pinned.
    expect(html).toContain('Private Seller');
    expect(html).toContain('Sealed Seller');
    return { gap: gaps.at(-1), shown: html.includes('role="note"') };
  };
  expect(warned(A)).toEqual({ gap: { level: 'private', available: 'sealed', upstreams: ['api.example.com'], pinned: { othersAnswer: true } }, shown: true });
  expect(warned(B)).toEqual({ gap: null, shown: false });
  expect(warned()).toEqual({ gap: null, shown: false });
});
