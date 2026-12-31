import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import { privacyResource, requestPrivacyMode } from '../../../modules/app/vpr-resources';
import type { ChatRouteCandidate, ChatRoutePreview } from '../../../types/bridge';
import { clearRoutePreviewCache, fetchRoutePreview } from '../../../../main/gateway/route-preview';
import { ChatSellerPicker } from './ChatSellerPicker';

// There is no DOM here, and a static render forgets its state: the picker's own hooks keep theirs in
// `slots` from one render to the next, and its effects run after each, as in the app.
const hooks = vi.hoisted(() => ({ slots: [] as any[], at: 0, dirty: false, effects: [] as Array<() => void> }));
vi.mock('react', async (original) => {
  const slot = (make: () => unknown) => {
    const index = hooks.at++;
    if (!(index in hooks.slots)) hooks.slots[index] = make();
    return hooks.slots[index];
  };
  const same = (left: unknown[] | undefined, right: unknown[] | undefined) => Boolean(left && right && left.every((dep, index) => Object.is(dep, right[index])));
  const useMemo = (make: () => unknown, deps: unknown[]) => {
    const memo = slot(() => ({}));
    if (!same(memo.deps, deps)) Object.assign(memo, { deps, value: make() });
    return memo.value;
  };
  return {
    ...await original<typeof import('react')>(),
    useMemo,
    useCallback: (callback: unknown, deps: unknown[]) => useMemo(() => callback, deps),
    useRef: (current: unknown) => slot(() => ({ current })),
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
    useState: (initial: unknown) => {
      const state = slot(() => ({ value: initial }));
      return [state.value, (next: unknown) => {
        const value = typeof next === 'function' ? next(state.value) : next;
        if (!Object.is(value, state.value)) hooks.dirty = true;
        state.value = value;
      }];
    },
    useEffect: (effect: () => void, deps: unknown[]) => {
      const last = slot(() => ({}));
      if (same(last.deps, deps)) return;
      last.deps = deps;
      hooks.effects.push(effect);
    },
  };
});

const seller = (peerId: string, name: string, extra: Partial<ChatRouteCandidate>): ChatRouteCandidate => ({
  peerId, name, rank: 1, eligible: true, reasons: [], inputUsdPerMillion: 1, outputUsdPerMillion: 1,
  cachedInputUsdPerMillion: null, trustScore: null, successRate: null, firstTokenMs: null, tokensPerSecond: null, failing: false, ...extra,
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => { vi.unstubAllGlobals(); });

const privacy = (mode: 'sealed' | 'private') => ({ mode, editable: true, requiredAbove: false });
const OLD = [seller('aa', 'Old Seller', { teeTier: 'sealed', teeUpstreams: ['api.example.com'] })];
const NEW = [seller('bb', 'New Seller', { teeTier: 'private', teeUpstreams: ['tee.example'] })];

/** The picker in a chat on Sealed, reading its sellers through `chatRoutePreview`. */
function openPicker(chatRoutePreview: (model: string, options?: { force?: boolean }) => Promise<{ ok: true; data: ChatRoutePreview }>) {
  Object.assign(hooks, { slots: [], at: 0, dirty: false, effects: [] });
  const state = createInitialUiState();
  state.creditsBalanceKnown = true;
  state.creditsTotalOwnedUsdc = '5';
  initStore(state);
  privacyResource.setData(privacy('sealed'));
  let applied!: (result: unknown) => void;
  vi.stubGlobal('document', { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('window', {
    setInterval: () => 0, clearInterval: () => undefined, setTimeout: () => 0,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    antseedDesktop: {
      gatewayGetPrivacy: () => new Promise(() => undefined),
      gatewaySetPrivacy: () => new Promise((resolve) => { applied = resolve; }),
      chatRoutePreview,
    },
  });
  const onChange = vi.fn();
  let tree!: ReactElement<{ children: ReactElement<{ onClick: () => void }>[] }>;
  const shown = async () => {
    await flush();
    do {
      hooks.at = 0;
      hooks.dirty = false;
      tree = ChatSellerPicker({ modelId: 'm', disabled: false, onChange }) as typeof tree;
      for (const effect of hooks.effects.splice(0)) effect();
    } while (hooks.dirty);
    return renderToStaticMarkup(tree);
  };
  return { shown, click: () => tree.props.children[0]!.props.onClick(), finishSwitch: () => applied({ ok: true, privacy: privacy('private') }) };
}

it('a privacy switch shows no seller of the old policy until the sellers of the new one are in', async () => {
  const reads: Array<{ force: boolean | undefined; answer: (candidates: ChatRouteCandidate[]) => void }> = [];
  const { shown, click, finishSwitch } = openPicker((_model, options) => new Promise((resolve) => {
    reads.push({ force: options?.force, answer: (candidates) => resolve({ ok: true, data: { model: 'm', modelAllowed: true, sort: null, candidates } }) });
  }));

  await shown();
  reads[0]!.answer(OLD);
  await shown();
  click();
  const before = await shown();
  expect(before).toContain('Old Seller');
  expect(before).toContain('Pin a seller');
  // Opening the menu reads it again: that answer is still on its way as the switch starts.
  const opening = reads.at(-1)!;

  void requestPrivacyMode('private');
  const nothingOld = (html: string) => {
    expect(html).not.toContain('Old Seller');
    expect(html).not.toContain('Pin a seller');
    expect(html).not.toContain('expected seller');
    expect(html).toContain('Loading sellers');
  };
  nothingOld(await shown());
  opening.answer(OLD);
  for (const read of reads) read.answer(OLD);
  nothingOld(await shown());

  const midSwitch = reads.length;
  finishSwitch();
  nothingOld(await shown());
  expect(reads.slice(midSwitch).map((read) => read.force)).toEqual([true]);
  nothingOld(await shown());

  reads.at(-1)!.answer(NEW);
  const after = await shown();
  expect(after).toContain('New Seller');
  expect(after).toContain('Pin a seller');
  expect(after).not.toContain('Old Seller');
});

it('a preview of the old policy that comes in after a privacy switch is not what the menu opens with', async () => {
  // The app's own reader and cache, over a gateway that answers each preview when told to.
  const reads: Array<(candidates: ChatRouteCandidate[]) => void> = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/auth/api-key')) return new Response('{}', { headers: { 'set-cookie': 'session=1' } });
    return new Promise<Response>((resolve) => {
      reads.push((candidates) => resolve(Response.json({ model: 'm', candidates: candidates.map(({ name, ...candidate }) => ({ ...candidate, displayName: name })) })));
    });
  });
  clearRoutePreviewCache();
  const { shown, click, finishSwitch } = openPicker(async (model, options) => ({
    ok: true, data: await fetchRoutePreview({ mode: 'local', origin: 'http://gateway.example', apiKey: 'key' }, model, options),
  }));

  await shown();
  await shown();
  click();
  await shown();
  expect(reads).toHaveLength(2);
  reads[1]!(OLD);
  expect(await shown()).toContain('Old Seller');

  void requestPrivacyMode('private');
  await shown();
  clearRoutePreviewCache(); // As the app does once the new policy is saved.
  finishSwitch();
  await shown();
  await shown();
  expect(reads).toHaveLength(3);
  reads[2]!(NEW);
  expect(await shown()).toContain('New Seller');

  reads[0]!(OLD);
  expect(await shown()).toContain('New Seller');
  click();
  expect(await shown()).not.toContain('Pin a seller');
  click();
  await shown();
  const reopened = await shown();
  expect(reopened).toContain('New Seller');
  expect(reopened).toContain('Pin a seller');
  expect(reopened).not.toContain('Old Seller');
  expect(reads).toHaveLength(3);
  clearRoutePreviewCache();
});
