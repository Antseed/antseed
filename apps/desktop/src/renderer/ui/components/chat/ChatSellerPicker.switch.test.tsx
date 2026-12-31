import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import { privacyResource, requestPrivacyMode } from '../../../modules/app/vpr-resources';
import type { ChatRouteCandidate } from '../../../types/bridge';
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

it('a privacy switch shows no seller of the old policy until the sellers of the new one are in', async () => {
  const state = createInitialUiState();
  state.creditsBalanceKnown = true;
  state.creditsTotalOwnedUsdc = '5';
  initStore(state);
  const privacy = (mode: 'sealed' | 'private') => ({ mode, editable: true, requiredAbove: false });
  privacyResource.setData(privacy('sealed'));
  const reads: Array<{ force: boolean | undefined; answer: (candidates: ChatRouteCandidate[]) => void }> = [];
  let applied!: (result: unknown) => void;
  vi.stubGlobal('document', { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('window', {
    setInterval: () => 0, clearInterval: () => undefined, setTimeout: () => 0,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    antseedDesktop: {
      gatewayGetPrivacy: () => new Promise(() => undefined),
      gatewaySetPrivacy: () => new Promise((resolve) => { applied = resolve; }),
      chatRoutePreview: (_model: string, options?: { force?: boolean }) => new Promise((resolve) => {
        reads.push({ force: options?.force, answer: (candidates) => resolve({ ok: true, data: { model: 'm', modelAllowed: true, sort: null, candidates } }) });
      }),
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
  const old = [seller('aa', 'Old Seller', { teeTier: 'sealed', teeUpstreams: ['api.example.com'] })];

  await shown();
  reads[0]!.answer(old);
  await shown();
  tree.props.children[0]!.props.onClick();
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
  opening.answer(old);
  for (const read of reads) read.answer(old);
  nothingOld(await shown());

  const midSwitch = reads.length;
  applied({ ok: true, privacy: privacy('private') });
  nothingOld(await shown());
  expect(reads.slice(midSwitch).map((read) => read.force)).toEqual([true]);
  nothingOld(await shown());

  reads.at(-1)!.answer([seller('bb', 'New Seller', { teeTier: 'private', teeUpstreams: ['tee.example'] })]);
  const after = await shown();
  expect(after).toContain('New Seller');
  expect(after).toContain('Pin a seller');
  expect(after).not.toContain('Old Seller');
});
