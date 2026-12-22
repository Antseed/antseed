import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {writeClipboard} from './clipboard.ts';

type Area = {value: string; select(): void; remove(): void};
const g = globalThis as unknown as {navigator?: unknown; document?: unknown};
const saved = {navigator: g.navigator, document: g.document};
afterEach(() => {
  Object.defineProperty(globalThis, 'navigator', {value: saved.navigator, configurable: true, writable: true});
  g.document = saved.document;
});

/** A page whose Clipboard API refuses, and whose legacy copy command does `legacy`; `areas` lists the textareas still in the page. */
function page(legacy: 'missing' | 'throws' | boolean) {
  const areas: Area[] = [];
  Object.defineProperty(globalThis, 'navigator', {value: {clipboard: {writeText: async () => { throw new Error('denied'); }}}, configurable: true, writable: true});
  g.document = {
    createElement: (): Area => {
      const area: Area = {value: '', select() {}, remove() { areas.splice(areas.indexOf(area), 1); }};
      return area;
    },
    body: {append: (a: Area) => { areas.push(a); }},
    execCommand: legacy === 'missing' ? undefined
      : legacy === 'throws' ? () => { throw new Error('not supported'); }
      : () => legacy,
  };
  return areas;
}

test('the legacy copy command works where the Clipboard API is refused', async () => {
  const areas = page(true);
  assert.equal(await writeClipboard('x'), true);
  assert.equal(areas.length, 0);
});

test('when neither clipboard path works it says so and leaves no textarea behind', async () => {
  for (const legacy of ['missing', 'throws', false] as const) {
    const areas = page(legacy);
    assert.equal(await writeClipboard('x'), false, `legacy command ${legacy}`);
    assert.equal(areas.length, 0, `legacy command ${legacy}`);
  }
});
