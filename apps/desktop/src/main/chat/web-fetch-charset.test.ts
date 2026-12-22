import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeResponseText } from './web-fetch-charset.js';

// "日本語" in Shift_JIS and "café" in ISO-8859-1.
const JAPANESE = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);
const FRENCH = Buffer.from([0x63, 0x61, 0x66, 0xe9]);

const page = (meta: string, text: Buffer) => Buffer.concat([Buffer.from(meta), text]);

test('decodes with the charset of the Content-Type header', () => {
  assert.equal(decodeResponseText(JAPANESE, 'text/html; charset=Shift_JIS'), '日本語');
  assert.equal(decodeResponseText(FRENCH, 'text/plain; charset="iso-8859-1"'), 'café');
  assert.match(decodeResponseText(page('<meta charset="shift_jis">', Buffer.from('café')), 'text/html; charset=utf-8'), /café$/);
});

test('decodes with the charset of the HTML meta tag when the header has none', () => {
  assert.match(decodeResponseText(page('<meta charset="shift_jis">', JAPANESE), 'text/html'), /日本語$/);
  assert.match(decodeResponseText(page('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">', FRENCH), 'text/html'), /café$/);
  assert.match(decodeResponseText(page('<meta charset="shift_jis">', JAPANESE), 'text/html; charset=nope'), /日本語$/);
});

test('falls back to UTF-8', () => {
  const utf8 = Buffer.from('café 日本語');
  assert.equal(decodeResponseText(utf8, 'text/html'), 'café 日本語');
  assert.equal(decodeResponseText(utf8, 'text/plain; charset=nope'), 'café 日本語');
  assert.match(decodeResponseText(page('<meta charset="nope">', utf8), 'text/html'), /café 日本語$/);
  assert.match(decodeResponseText(page('<meta charset="utf-16">', utf8), 'text/html'), /café 日本語$/);
  assert.equal(decodeResponseText(Buffer.from('\ufeffcafé'), 'text/plain; charset=iso-8859-1'), 'café');
  assert.equal(decodeResponseText(new Uint8Array(), 'unknown'), '');
});
