import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AD_CODE as COUNTED_CODE} from '../../../skill-opens/src/adCode.ts';
import {AD_CODE, adCodeFor, adCodeFromSearch, sessionAdCode} from './adCode.ts';

const landing = (content: string, medium = 'cpc') => `?${new URLSearchParams({utm_source: 'example', utm_medium: medium, utm_content: content})}`;
const memory = (start: Record<string, string> = {}) => {
  const items = new Map(Object.entries(start));
  return {items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); }};
};

// Codes are already in prompts people copied and in the counts: a change here splits every ad's history in two.
test('the codes of published ads never change', () => {
  assert.deepEqual(['example-1', 'example-2', 'a1'].map(adCodeFor), ['rheed', 'qbwrv', 'zqtcq']);
});

test('one ad has one code, however its name is cased, in the shape the counter accepts', () => {
  assert.equal(adCodeFor('Example-1'), adCodeFor('example-1'));
  assert.notEqual(adCodeFor('example-1'), adCodeFor('example-2'));
  assert.match(adCodeFor('example-1')!, AD_CODE);
  assert.equal(COUNTED_CODE.source, AD_CODE.source);
});

test('only a paid landing has a code', () => {
  for (const medium of ['cpc', 'paid_social', 'paid_video', 'CPC']) assert.equal(adCodeFromSearch(landing('example-1', medium)), adCodeFor('example-1'));
  for (const medium of ['organic', 'social', 'email', 'referral', '']) assert.equal(adCodeFromSearch(landing('example-1', medium)), null);
  assert.equal(adCodeFromSearch(''), null);
  assert.equal(adCodeFromSearch('?utm_content=example-1'), null);
  assert.equal(adCodeFromSearch('?utm_medium=cpc'), null);
});

test('a malformed or hostile ad name has no code', () => {
  const names = ['', 'a', 'x'.repeat(41), 'a b', 'a_b', 'a.b', 'example-1\n', '{{ad.id}}', '<script>alert(1)</script>', '" onload="x', '../skill', 'user@example.com', 'exämple', '\u212Aelvin', '%00'];
  for (const name of names) assert.equal(adCodeFromSearch(landing(name)), null, JSON.stringify(name));
  assert.equal(adCodeFromSearch('?utm_medium=cpc&utm_content=%E0%A4%A'), null);
});

test('the code stays for the session, and the latest paid landing wins', () => {
  const store = memory();
  assert.equal(sessionAdCode(landing('example-1'), () => store), adCodeFor('example-1'));
  assert.equal(sessionAdCode('', () => store), adCodeFor('example-1'));
  assert.equal(sessionAdCode(landing('<b>'), () => store), adCodeFor('example-1'));
  assert.equal(sessionAdCode(landing('example-2'), () => store), adCodeFor('example-2'));
  assert.equal(sessionAdCode('', () => store), adCodeFor('example-2'));
});

test('a visit without an ad stores nothing', () => {
  const store = memory();
  assert.equal(sessionAdCode('?utm_medium=email&utm_content=example-1', () => store), null);
  assert.equal(store.items.size, 0);
});

test('a stored value that is not a code is ignored', () => {
  const store = memory();
  sessionAdCode(landing('example-1'), () => store);
  for (const key of store.items.keys()) store.items.set(key, 'evil&x=1');
  assert.equal(sessionAdCode('', () => store), null);
});

test('blocked storage still gives the landing its code', () => {
  const blocked = () => { throw new Error('SecurityError'); };
  assert.equal(sessionAdCode(landing('example-1'), blocked), adCodeFor('example-1'));
  assert.equal(sessionAdCode('', blocked), null);
  const full = {getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); }};
  assert.equal(sessionAdCode(landing('example-1'), () => full), adCodeFor('example-1'));
});

// 31^5 codes: 5,000 names are expected to share about 0.4 pairs, so an even spread leaves a handful at most over ten such sets.
test('codes spread evenly over 5,000 look-alike names', () => {
  let shared = 0;
  for (let set = 0; set < 10; set++) shared += 5000 - new Set(Array.from({length: 5000}, (_, i) => adCodeFor(`s${set}-ad-${i}`))).size;
  assert.ok(shared <= 12, `${shared} shared codes over ten sets`);
});
