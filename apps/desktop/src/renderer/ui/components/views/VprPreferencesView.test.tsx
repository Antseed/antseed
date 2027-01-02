import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgetKeyDialog, VprPreferencesView } from './VprPreferencesView';

// The view is called as a function here: its state is kept from one call to the next, and effects don't run.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], next: 0 }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: () => undefined,
  useState: (initial: unknown) => {
    const slot = hooks.next++;
    if (!(slot in hooks.values)) hooks.values[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [hooks.values[slot], (next: unknown) => { hooks.values[slot] = typeof next === 'function' ? (next as (value: unknown) => unknown)(hooks.values[slot]) : next; }];
  },
}));
vi.mock('../../../modules/app/cached-resource', () => ({ useCachedResource: () => ({ data: { status: { mode: 'local', reachable: true } } }) }));
vi.mock('../../../modules/app/vpr-resources', () => ({ appsResource: { refresh: () => undefined }, gatewayResource: {}, reloadPrivacyForNewGateway: () => undefined }));
vi.mock('../../lib/theme', () => ({ activeThemeMode: () => 'light', applyThemeMode: () => undefined }));

type Found = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const elements = (node: ReactNode): Found[] => (Array.isArray(node) ? node.flatMap(elements)
  : isValidElement<{ children?: ReactNode }>(node) ? [node as Found, ...elements(node.props.children)] : []);
const named = (name: string) => ({ type }: Found) => typeof type === 'function' && type.name === name;
const draw = (view: (props: object) => ReactNode) => { hooks.next = 0; return elements(view({})); };

afterEach(() => { vi.unstubAllGlobals(); });

describe('ForgetKeyDialog', () => {
  it('names the saved key and the revoked one, and warns that the old key may still work', () => {
    const unreadable = { scope: 'app', id: 'key_1', label: 'Desktop · App', gatewayLabel: 'Desktop · Other', hint: 'antseed_abcd…wxyz' };
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const { props } = ForgetKeyDialog({ unreadable, onConfirm, onClose });
    expect(props.isOpen).toBe(true);
    expect(props.title).toContain('“Desktop · App” key you revoked?');
    for (const part of ['“Desktop · Other” (antseed_abcd…wxyz)', 'may still be active', 'without the old one’s limits and policy']) expect(props.body).toContain(part);
    expect([props.onConfirm, props.onClose]).toEqual([onConfirm, onClose]);
    expect(ForgetKeyDialog({ unreadable: undefined, onConfirm, onClose }).props.isOpen).toBe(false);
  });

  it('shows no empty hint for a key the gateway gives none for', () => {
    const unreadable = { scope: 'app', id: 'key_1', label: 'Desktop · App', gatewayLabel: 'key_1', hint: '' };
    expect(ForgetKeyDialog({ unreadable, onConfirm: vi.fn(), onClose: vi.fn() }).props.body).toContain('lists for it is “key_1”. If you revoked');
  });
});

describe('Replace keys', () => {
  const unread = 'The app key could not be changed and may still work. Try again. (It can\'t be read on this computer.)';
  const expired = 'The other key could not be changed and may still work. Try again. (It has expired. Give it a later expiry date.)';
  const unreadable = { scope: 'app', id: 'key_1', label: 'Desktop · App', gatewayLabel: 'Desktop · App', hint: 'antseed_abcd…wxyz' };

  /** Settings after Replace keys failed for an app's unreadable key and for another app's expired one. */
  async function replaced(forgotten: { ok: boolean; error?: string } = { ok: true }) {
    hooks.values = [];
    vi.stubGlobal('window', { antseedDesktop: {
      gatewayRotateKeys: async () => ({ ok: false, error: expired.replace('The other', 'The app, other'), failures: [{ scope: 'app', error: unread }, { scope: 'other', error: expired }], unreadableRevoked: [unreadable] }),
      gatewayForgetKey: async () => forgotten,
    } });
    const section = draw(VprPreferencesView as never).find(named('GatewaySection'))!.type as (props: object) => ReactNode;
    hooks.values = [];
    const act = async (dialog: (element: Found) => boolean, action: 'onConfirm' | 'onClose') => {
      (draw(section).find(dialog)!.props[action] as () => void)();
      await new Promise((resolve) => { setTimeout(resolve); });
    };
    await act(({ props }) => String(props['title']).startsWith('Replace the desktop'), 'onConfirm');
    return {
      answer: (action: 'onConfirm' | 'onClose') => act(named('ForgetKeyDialog'), action),
      asked: () => draw(section).find(named('ForgetKeyDialog'))!.props['unreadable'],
      shown: () => draw(section).filter(({ props }) => props['role'] === 'status').map(({ props }) => props.children),
    };
  }

  it('keeps what went wrong with another key on screen once an unreadable one is let go', async () => {
    const settings = await replaced();
    expect(settings.asked()).toEqual(unreadable);
    expect(settings.shown()).toEqual([unread, expired]);
    await settings.answer('onConfirm');
    expect(settings.asked()).toBeUndefined();
    expect(settings.shown()).toEqual(['“Desktop · App” gets a new key.', expired]);
  });

  it('keeps both when the user says no, and says why when letting go fails', async () => {
    const kept = await replaced();
    await kept.answer('onClose');
    expect(kept.shown()).toEqual([unread, expired]);
    const failed = await replaced({ ok: false, error: 'This key has changed since. Choose Replace keys again.' });
    await failed.answer('onConfirm');
    expect(failed.shown()).toEqual([expired, 'This key has changed since. Choose Replace keys again.']);
  });
});
