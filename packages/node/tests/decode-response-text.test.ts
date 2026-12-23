import { describe, expect, it } from 'vitest';
import { decodeResponseText } from '../src/utils/decode-response-text.js';

// "日本語" in Shift_JIS and "café" in ISO-8859-1.
const JAPANESE = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);
const FRENCH = Buffer.from([0x63, 0x61, 0x66, 0xe9]);

/** The text of a page with this markup in front of it. */
const read = (markup: string, text: Uint8Array, contentType = 'text/html') =>
  decodeResponseText(Buffer.concat([Buffer.from(markup), text]), contentType).slice(markup.length);

const utf16be = (text: string) => Buffer.from(text, 'utf16le').swap16();

describe('decodeResponseText', () => {
  it('reads the charset parameter of the Content-Type header', () => {
    expect(read('', JAPANESE, 'text/html; charset=Shift_JIS')).toBe('日本語');
    expect(read('', FRENCH, 'text/plain; charset="iso-8859-1"')).toBe('café');
    expect(read('', FRENCH, 'TEXT/PLAIN;format=flowed;Charset=ISO-8859-1')).toBe('café');
    expect(read('', FRENCH, 'text/plain; title="a; charset=utf-8"; charset=iso-8859-1')).toBe('café');
    expect(read('', FRENCH, 'text/plain; x-charset=utf-8; charset=iso-8859-1')).toBe('café');
    expect(read('', Buffer.from('café', 'utf16le'), 'text/plain; charset=utf-16')).toBe('café');
  });

  it('prefers the header to the HTML, unless its charset is unsupported', () => {
    expect(read('<meta charset="shift_jis">', Buffer.from('café'), 'text/html; charset=utf-8')).toBe('café');
    expect(read('<meta charset="shift_jis">', JAPANESE, 'text/html; charset=nope')).toBe('日本語');
  });

  it.each([
    '<meta charset="shift_jis">',
    "<meta charset='shift_jis'>",
    '<meta charset=shift_jis>',
    '<META\n\tCharSet = " Shift_JIS " />',
    '<meta/charset=shift_jis>',
    '<meta name="viewport" content="width=device-width" charset="shift_jis">',
    '<meta http-equiv="Content-Type" content="text/html; charset=shift_jis">',
    '<meta content=\'text/html; charset="shift_jis"\' http-equiv=content-type>',
    '<!doctype html><html lang="ja"><head><title>x</title><meta charset="shift_jis">',
    '<meta charset="nope"><meta charset="shift_jis">',
    '<meta charset="shift_jis"><meta charset="utf-8">',
    '<meta charset="shift_jis" charset="utf-8">',
  ])('reads a meta tag: %s', (markup) => {
    expect(read(markup, JAPANESE)).toBe('日本語');
  });

  it.each([
    '<!-- <meta charset="utf-8"> -->',
    '<!-- a > b <meta charset="utf-8"> -->',
    '<!--><!---><!-- <meta charset="utf-8"> -->',
    '<script>const page = \'<meta charset="utf-8">\'</script>',
    '<style>/* <meta charset="utf-8"> */</style>',
    '<title>How to use <meta charset="utf-8"></title>',
    '<SCRIPT async>"</scripts><meta charset=utf-8>"</Script >',
    '<body data-head=\'<meta charset="utf-8">\'>',
    '<body title="a > b" data-head="<meta charset=utf-8>">',
    '<meta name="description" content="charset=utf-8">',
    '<meta name="description" content="<meta charset=utf-8>">',
    '<meta data-charset="utf-8">',
    '<metadata charset="utf-8">',
    '</meta charset="utf-8">',
  ])('skips what only looks like a declaration: %s', (markup) => {
    expect(read(`${markup}<meta charset="shift_jis">`, JAPANESE)).toBe('日本語');
  });

  it('reads a meta charset only in text/html', () => {
    const meta = '<meta charset="windows-1252">';
    for (const contentType of ['application/vnd.example.html+json', 'text/x-html', 'text/plain']) {
      expect(read(meta, Buffer.from('café'), contentType)).toBe('café');
    }
    for (const contentType of ['TEXT/HTML ;x=y', 'text/html, text/html; charset=utf-8']) {
      expect(read(meta, FRENCH, contentType)).toBe('café');
    }
  });

  it('finds no declaration after <plaintext>', () => {
    expect(read('<plaintext></plaintext><meta charset=windows-1252>', Buffer.from('café'))).toBe('café');
  });

  it('finds no declaration in markup that never ends', () => {
    for (const open of ['<!-- ', '<script>', '<body title="']) {
      expect(read(`${open}<meta charset="shift_jis">`, Buffer.from('café'))).toBe('café');
    }
    // The scan stops inside the tag.
    expect(read(`${' '.repeat(4080)}<meta charset="shift_jis">`, Buffer.from('café'))).toBe('café');
  });

  it('reads a meta UTF-16 as UTF-8 and x-user-defined as windows-1252', () => {
    for (const label of ['utf-16', 'UTF-16LE', 'utf-16be']) {
      expect(read(`<meta charset="${label}"><meta charset="shift_jis">`, Buffer.from('café'))).toBe('café');
    }
    expect(read('<meta charset="X-User-Defined">', FRENCH)).toBe('café');
  });

  it('puts a byte order mark before every declaration', () => {
    const marked = '\ufeffcafé 日本語';
    for (const bytes of [Buffer.from(marked), Buffer.from(marked, 'utf16le'), utf16be(marked)]) {
      for (const contentType of ['', 'text/plain', 'text/plain; charset=iso-8859-1', 'text/html; charset=utf-8']) {
        expect(decodeResponseText(bytes, contentType)).toBe('café 日本語');
      }
    }
    const page = '<meta charset="shift_jis">café';
    expect(decodeResponseText(Buffer.from(`\ufeff${page}`, 'utf16le'), 'text/html')).toBe(page);
  });

  it('falls back to UTF-8', () => {
    for (const contentType of ['', 'unknown', 'text/html', 'text/html; charset', 'text/plain; charset=nope', 'application/json']) {
      expect(read('', Buffer.from('café 日本語'), contentType)).toBe('café 日本語');
    }
    expect(read('<meta charset="nope">', Buffer.from('café'))).toBe('café');
    // Only HTML declares its charset in a <meta>.
    expect(read('<meta charset="shift_jis">', Buffer.from('café'), 'text/plain; name="page.html"')).toBe('café');
    expect(decodeResponseText(new Uint8Array(), 'text/html')).toBe('');
    expect(read('', FRENCH)).toBe('caf\ufffd');
  });
});
