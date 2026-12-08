import assert from 'node:assert/strict';
import {test} from 'node:test';
import {oneAtATime, shareLink} from './shareLink.ts';

const URL = 'https://example.com/get-started/';
const reject = (name: string) => async () => { throw Object.assign(new Error(name), {name}); };
const copies = (ok: boolean) => async () => ok;

test('the share sheet shares the link', async () => {
  assert.equal(await shareLink(URL, 'Title', async () => {}, copies(true)), 'shared');
});

test('without a share sheet the link is copied', async () => {
  assert.equal(await shareLink(URL, 'Title', undefined, copies(true)), 'copied');
});

test('when neither sharing nor the clipboard works, the link is shown to copy by hand', async () => {
  assert.equal(await shareLink(URL, 'Title', undefined, copies(false)), 'manual');
  assert.equal(await shareLink(URL, 'Title', reject('NotAllowedError'), copies(false)), 'manual');
  assert.equal(await shareLink(URL, 'Title', undefined, async () => { throw new Error('blocked'); }), 'manual');
});

test('a share that fails for another reason falls back to copying', async () => {
  assert.equal(await shareLink(URL, 'Title', reject('NotAllowedError'), copies(true)), 'copied');
});

test('a closed share sheet, or one with no targets, shows the link without writing the clipboard', async () => {
  let wrote = false;
  const outcome = await shareLink(URL, 'Title', reject('AbortError'), async () => { wrote = true; return true; });
  assert.equal(outcome, 'manual');
  assert.equal(wrote, false);
});

test('a second share while the first is still open is ignored, so the first one decides the outcome', async () => {
  const gate = oneAtATime();
  let close = () => {};
  const sheet = () => new Promise<void>((resolve) => { close = resolve; });
  let attempts = 0;
  const first = gate(() => { attempts++; return shareLink(URL, 'Title', sheet, copies(true)); });
  const second = await gate(() => { attempts++; return shareLink(URL, 'Title', reject('InvalidStateError'), copies(true)); });
  assert.equal(second, undefined);
  close();
  assert.equal(await first, 'shared');
  assert.equal(attempts, 1);
  // once it has settled, the next share runs
  assert.equal(await gate(() => shareLink(URL, 'Title', undefined, copies(true))), 'copied');
});
