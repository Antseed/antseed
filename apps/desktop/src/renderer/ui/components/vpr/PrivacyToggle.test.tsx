import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import { privacyResource } from '../../../modules/app/vpr-resources';
import { looserHistoryText, pendingHint, PrivacyDivider, PrivacyNote, PrivacyToggle, switchQuestion, usePrivacyControl, type PrivacyControl } from './PrivacyToggle';
import styles from './PrivacyToggle.module.scss';

const control = (overrides: Partial<PrivacyControl>): PrivacyControl => ({
  current: 'private',
  pending: null,
  disabled: false,
  floor: 'anonymous',
  error: null,
  hint: 'Private hint',
  select: () => {},
  ...overrides,
});

beforeEach(() => {
  initStore(createInitialUiState());
});

it('shows Private as pending, not in effect, while connected apps still get it', () => {
  const pending = control({ pending: 'private', hint: pendingHint('private') });
  const toggle = renderToStaticMarkup(<PrivacyToggle control={pending} />);
  expect(toggle).toContain(styles.pending);
  expect(toggle).not.toContain(styles.activePrivate);

  const note = renderToStaticMarkup(<PrivacyNote control={pending} />);
  expect(note).toContain('Turning on Private (TEE)');
  expect(note).not.toContain('<b>Private (TEE).</b>');
  expect(note).not.toContain(styles.notePrivate);
});

it('shows Private in effect once the gateway confirmed it', () => {
  const toggle = renderToStaticMarkup(<PrivacyToggle control={control({})} />);
  expect(toggle).toContain(styles.activePrivate);
  expect(toggle).not.toContain(styles.pending);
});

it('keeps a pending note up after "Got it", without the reminder that fades it out', () => {
  const store = new Map([['antseed:privacyNoteSeen', JSON.stringify({ anonymous: true, private: true })]]);
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } },
  };
  try {
    const note = renderToStaticMarkup(<PrivacyNote control={control({ current: 'anonymous', pending: 'private', hint: pendingHint('private') })} />);
    expect(note).toContain('Turning on Private (TEE)');
    expect(note).not.toContain(styles.noteReminder);
  } finally {
    (globalThis as { window?: unknown }).window = previousWindow;
  }
});

it('keeps an unconfirmed switch pending after an error, never shown as Private in effect', () => {
  // The write failed and so did the readback: connected apps may still be on Anonymous.
  const failed = control({ pending: 'private', error: 'gateway down', hint: 'gateway down' });
  const toggle = renderToStaticMarkup(<PrivacyToggle control={failed} />);
  expect(toggle).toContain(styles.pending);
  expect(toggle).not.toContain(styles.activePrivate);

  const note = renderToStaticMarkup(<PrivacyNote control={failed} />);
  expect(note).toContain('gateway down');
  expect(note).not.toContain('<b>Private (TEE).</b>');
  expect(note).not.toContain(styles.notePrivate);
});

it('offers Anonymous, Sealed (TEE) and Private (TEE)', () => {
  const toggle = renderToStaticMarkup(<PrivacyToggle control={control({ current: 'sealed' })} />);
  expect([...toggle.matchAll(/<\/span>([^<]+)<\/button>/g)].map((match) => match[1])).toEqual(['Anonymous', 'Sealed (TEE)', 'Private (TEE)']);
  expect(toggle).toContain(styles.activeSealed);
  expect(toggle).not.toContain(styles.activePrivate);
});

it('lets the user tighten above what the gateway requires, not loosen below it', () => {
  const options = (floor: PrivacyControl['floor'], current: PrivacyControl['current']) =>
    [...renderToStaticMarkup(<PrivacyToggle control={control({ floor, current })} />).matchAll(/<button[^>]*>/g)].map(([tag]) => !tag.includes('disabled'));
  expect(options('anonymous', 'anonymous')).toEqual([true, true, true]);
  expect(options('sealed', 'sealed')).toEqual([false, true, true]);
  expect(options('private', 'private')).toEqual([false, false, true]);
});

it('says what Sealed does not cover, and claims nothing nobody checked', () => {
  const titles = [...renderToStaticMarkup(<PrivacyToggle control={control({})} />).matchAll(/title="([^"]*)"/g)].map((match) => match[1] ?? '');
  expect(titles[1]).toMatch(/receives it in plain text, under its own terms/);
  expect(titles.join(' ')).not.toMatch(/genuine model|untouched|stateless|model swap/i);
});

it('asks before a switch that loosens what the open chat went out in', () => {
  const explained = ['anonymous', 'sealed', 'private'];
  expect(switchQuestion('anonymous', 'private', explained)).toEqual({ explain: false, history: 'private' });
  expect(switchQuestion('anonymous', 'sealed', explained)).toEqual({ explain: false, history: 'sealed' });
  expect(switchQuestion('sealed', 'private', explained)).toEqual({ explain: false, history: 'private' });
  // Tightening, or a chat that never left Anonymous, just switches.
  expect(switchQuestion('private', 'sealed', explained)).toBeNull();
  expect(switchQuestion('sealed', 'anonymous', explained)).toBeNull();
  // Each mode is explained once.
  expect(switchQuestion('sealed', 'anonymous', ['private'])).toEqual({ explain: true, history: null });
  expect(looserHistoryText('sealed')).toMatch(/in plain text/);
  expect(looserHistoryText('anonymous')).toMatch(/don’t run in a TEE/);
});

it('marks where a chat moved between the modes', () => {
  const line = (mode: PrivacyControl['current'], pending = false) => renderToStaticMarkup(<PrivacyDivider mode={mode} pending={pending} model="Example" />);
  expect(line('sealed')).toContain('Sealed (TEE) from here · only sellers on sealed hardware (TEE) answer; their model provider receives plain text');
  expect(line('private')).toContain('Private (TEE) from here');
  expect(line('anonymous', true)).toContain('Switched to Anonymous');
});

it('offers no switch while the messages on screen are not the open chat\'s', () => {
  privacyResource.setData({ mode: 'private', editable: true, requiredAbove: false });
  const chosen: string[] = [];
  const read = (state: Partial<ReturnType<typeof createInitialUiState>>): PrivacyControl => {
    initStore(Object.assign(createInitialUiState(), state));
    let seen!: PrivacyControl;
    const Probe = () => { seen = usePrivacyControl((mode) => { chosen.push(mode); }); return null; };
    renderToStaticMarkup(<Probe />);
    return seen;
  };
  for (const state of [
    { chatActiveConversation: 'b', chatOpeningConversationId: 'b', chatMessagesConversationId: 'a' },
    // Its read failed: the previous chat is still on screen.
    { chatActiveConversation: 'b', chatMessagesConversationId: 'a' },
  ]) {
    const blocked = read(state);
    expect(blocked.disabled).toBe(true);
    blocked.select('anonymous');
  }
  expect(chosen).toEqual([]);
  expect(read({ chatActiveConversation: 'b', chatMessagesConversationId: 'b' }).disabled).toBe(false);
  expect(read({}).disabled).toBe(false);
});
