import { describe, expect, it } from 'vitest';
import { parseExplicitImageSize, readImageDimensions, readImageDimensionsFromBase64 } from '../src/image-dimensions.js';

const ascii = (text: string): number[] => Array.from(text, (char) => char.charCodeAt(0));
const be16 = (value: number): number[] => [(value >> 8) & 0xff, value & 0xff];
const be32 = (value: number): number[] => [...be16(value >>> 16), ...be16(value & 0xffff)];
const le16 = (value: number): number[] => be16(value).reverse();
const le24 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
const bytes = (...parts: number[][]): Uint8Array => Uint8Array.from(parts.flat());
const base64 = (data: Uint8Array): string => Buffer.from(data).toString('base64');

const PNG_SIGNATURE = [0x89, ...ascii('PNG\r\n'), 0x1a, 0x0a];
const png = (width: number, height: number, ...rest: number[][]): Uint8Array =>
  bytes(PNG_SIGNATURE, be32(13), ascii('IHDR'), be32(width), be32(height), [8, 2, 0, 0, 0], [0, 0, 0, 0], ...rest);

const SOI = [0xff, 0xd8];
const segment = (marker: number, payload: number[]): number[] => [0xff, marker, ...be16(payload.length + 2), ...payload];
const sof = (marker: number, width: number, height: number): number[] => segment(marker, [8, ...be16(height), ...be16(width), 1, 1, 0x11, 0]);

const le32 = (value: number): number[] => be32(value).reverse();
/** A WebP file of one chunk, padded to an even length, with the lengths it really has unless told otherwise. */
const riff = (chunk: string, payload: number[], chunkSize = payload.length, fileSize = 12 + payload.length + (payload.length % 2)): Uint8Array =>
  bytes(ascii('RIFF'), le32(fileSize), ascii('WEBP'), ascii(chunk), le32(chunkSize), payload, payload.length % 2 ? [0] : []);
const lossy = (width: number, height: number, frameTag = 0): Uint8Array =>
  riff('VP8 ', [frameTag, 0, 0, 0x9d, 0x01, 0x2a, ...le16(width), ...le16(height)]);
const lossless = (width: number, height: number): Uint8Array => {
  const bits = ((width - 1) | ((height - 1) << 14)) >>> 0;
  return riff('VP8L', [0x2f, ...le16(bits & 0xffff), ...le16(bits >>> 16)]);
};
const extended = (width: number, height: number): Uint8Array => riff('VP8X', [0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)]);
const gif = (version: string, width: number, height: number): Uint8Array => bytes(ascii(version), le16(width), le16(height), [0, 0, 0]);

/** The first 48 bytes of files written by cwebp, as base64: the size is read from the start of a longer file. */
const CWEBP = {
  lossy: 'UklGRiILAABXRUJQVlA4IBYLAADQTQGdASoABgAEP83m8XO/uDOsoAgD8DmJaW7h',
  lossless: 'UklGRmQAAABXRUJQVlA4TFcAAAAv/8X/AAcQEf0PCASS/dEXKKL/Gf/5z3/+85//',
  extended: 'UklGRgIHAABXRUJQVlA4WAoAAAAQAAAAAAUAzwIAQUxQSDgAAAABB9C/iAgISJL+',
};

describe('readImageDimensions', () => {
  it.each([
    ['lossy', 1536, 1024],
    ['lossless', 1536, 1024],
    ['extended', 1281, 720],
  ] as const)('reads a %s WebP an encoder wrote', (kind, width, height) => {
    expect(readImageDimensionsFromBase64(CWEBP[kind])).toEqual({ width, height });
  });

  it.each<[string, Uint8Array, number, number]>([
    ['a PNG', png(1536, 1024), 1536, 1024],
    ['a PNG with chunks after its header', png(1280, 720, be32(4), ascii('gAMA'), [0, 0, 0, 0], [0, 0, 0, 0]), 1280, 720],
    ['a baseline JPEG', bytes(SOI, sof(0xc0, 1280, 720)), 1280, 720],
    ['a progressive JPEG', bytes(SOI, sof(0xc2, 1024, 1536)), 1024, 1536],
    ['a JPEG with metadata before its frame', bytes(SOI, segment(0xe0, ascii('JFIF\0')), segment(0xe1, [...SOI, ...sof(0xc0, 160, 120)]), sof(0xc0, 1536, 1024)), 1536, 1024],
    ['a JPEG with extraneous bytes between segments', bytes(SOI, segment(0xe0, ascii('JFIF\0')), [0x00], sof(0xc0, 512, 512)), 512, 512],
    ['a JPEG with fill bytes before a marker', bytes(SOI, [0xff, 0xff, 0xff], sof(0xc0, 640, 480)), 640, 480],
    ['a JPEG with restart markers before its frame', bytes(SOI, [0xff, 0xd0, 0xff, 0x01], sof(0xc1, 640, 480)), 640, 480],
    ['a JPEG whose Huffman and arithmetic tables come first', bytes(SOI, sof(0xc4, 1, 2), sof(0xcc, 3, 4), sof(0xc8, 5, 6), sof(0xc0, 640, 480)), 640, 480],
    ['a lossy WebP', lossy(1280, 720), 1280, 720],
    ['a lossy WebP with scaling bits', lossy(1280 | 0x4000, 720 | 0x8000), 1280, 720],
    ['a lossless WebP', lossless(1536, 1024), 1536, 1024],
    ['the largest lossless WebP', lossless(16384, 16384), 16384, 16384],
    ['an extended WebP', extended(70_000, 1024), 70_000, 1024],
    ['a GIF87a', gif('GIF87a', 320, 200), 320, 200],
    ['a GIF89a', gif('GIF89a', 320, 200), 320, 200],
  ])('reads %s', (_name, data, width, height) => {
    expect(readImageDimensions(data)).toEqual({ width, height });
    expect(readImageDimensionsFromBase64(base64(data))).toEqual({ width, height });
    // A view into a larger buffer is read from its own start.
    const shifted = new Uint8Array(data.length + 3);
    shifted.set(data, 3);
    expect(readImageDimensions(shifted.subarray(3))).toEqual({ width, height });
  });

  it.each<[string, Uint8Array]>([
    ['no bytes', new Uint8Array()],
    ['text', bytes(ascii('mock-image-bytes'))],
    ['a PNG cut before its height', png(1536, 1024).subarray(0, 23)],
    ['a PNG with a broken signature', bytes([0x88], [...png(1536, 1024)].slice(1))],
    ['a PNG that starts with another chunk', bytes(PNG_SIGNATURE, be32(13), ascii('CgBI'), be32(1), be32(1))],
    ['a PNG of zero width', png(0, 1024)],
    ['a JPEG that ends after its start', bytes(SOI)],
    ['a JPEG cut inside its frame header', bytes(SOI, sof(0xc0, 1280, 720)).subarray(0, 8)],
    ['a JPEG whose image data starts before any frame', bytes(SOI, segment(0xda, [0]), sof(0xc0, 1, 1))],
    ['a JPEG segment shorter than its own length', bytes(SOI, [0xff, 0xe0, 0, 1], sof(0xc0, 1, 1))],
    ['a JPEG with no marker where one belongs', bytes(SOI, [0x00], sof(0xc0, 1, 1))],
    ['a JPEG of zero height', bytes(SOI, sof(0xc0, 1280, 0))],
    ['a WebP cut before its size', lossy(1280, 720).subarray(0, 28)],
    ['a lossy WebP that is no key frame', lossy(1280, 720, 1)],
    ['a WebP with an unknown first chunk', riff('ALPH', Array<number>(16).fill(0))],
    ['a PNG whose header chunk is longer than a header', bytes(PNG_SIGNATURE, be32(14), ascii('IHDR'), be32(1536), be32(1024), Array<number>(10).fill(0))],
    ['a WebP file shorter than its first chunk', riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(1280), ...le16(720)], 10, 21)],
    ['a lossy WebP whose chunk ends before its size', riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(1280), ...le16(720)], 9)],
    ['a lossless WebP whose chunk ends before its size', riff('VP8L', [0x2f, 0, 0, 0, 0], 4)],
    ['a lossless WebP of a version that does not exist', riff('VP8L', [0x2f, 0, 0, 0, 0x20])],
    ['an extended WebP whose chunk ends before its size', riff('VP8X', Array<number>(10).fill(0), 9)],
    ['a JPEG frame header with no room for its components', bytes(SOI, [0xff, 0xc0, 0, 10, 8, ...be16(720), ...be16(1280), 1, 1, 0x11, 0])],
    ['a WebP file with no room for its odd chunk\'s padding', riff('VP8L', [0x2f, ...le16(1279), ...le16(180)], 5, 17)],
    ['a JPEG frame header longer than its components', bytes(SOI, segment(0xc0, [8, ...be16(720), ...be16(1280), 1, 1, 0x11, 0, 0]))],
    ['a JPEG frame header without components', bytes(SOI, segment(0xc0, [8, ...be16(720), ...be16(1280), 0]))],
    ['a GIF cut before its height', gif('GIF89a', 320, 200).subarray(0, 8)],
  ])('reads no size from %s', (_name, data) => {
    expect(readImageDimensions(data)).toBeNull();
    expect(readImageDimensionsFromBase64(base64(data))).toBeNull();
  });

  it('never throws on damaged files', () => {
    const files = [png(64, 32), bytes(SOI, segment(0xe1, Array<number>(40).fill(0xff)), sof(0xc0, 64, 32)), lossy(64, 32), lossless(64, 32), extended(64, 32), gif('GIF89a', 64, 32)];
    let seed = 1;
    const random = (limit: number): number => { seed = (seed * 48271) % 2147483647; return seed % limit; };
    for (const file of files) {
      for (let round = 0; round < 500; round += 1) {
        const damaged = file.slice(0, 1 + random(file.length));
        damaged[random(damaged.length)] = random(256);
        expect(() => readImageDimensions(damaged)).not.toThrow();
      }
    }
  });
});

describe('readImageDimensionsFromBase64', () => {
  it('finds the frame of a JPEG behind more metadata than it decodes first', () => {
    const metadata = Array.from({ length: 4 }, () => segment(0xe2, Array<number>(65_000).fill(0)));
    const jpeg = bytes(SOI, ...metadata, sof(0xc2, 1536, 1024));
    expect(readImageDimensionsFromBase64(base64(jpeg))).toEqual({ width: 1536, height: 1024 });
  });

  it('finds the frame of a JPEG behind more than 12 MiB of comment segments', () => {
    const comment = new Uint8Array(65_537);
    comment[0] = 0xff;
    comment[1] = 0xfe;
    comment[2] = 0xff;
    comment[3] = 0xff;
    const frame = Uint8Array.from(sof(0xc0, 512, 512));
    const jpeg = new Uint8Array(2 + 195 * comment.length + frame.length);
    jpeg.set(SOI, 0);
    for (let i = 0; i < 195; i += 1) jpeg.set(comment, 2 + i * comment.length);
    jpeg.set(frame, 2 + 195 * comment.length);
    expect(readImageDimensions(jpeg)).toEqual({ width: 512, height: 512 });
    expect(readImageDimensionsFromBase64(base64(jpeg))).toEqual({ width: 512, height: 512 });
  });

  it('reads a JPEG frame wherever its header falls, with line breaks and extraneous bytes before it', () => {
    for (let length = 9_190; length < 9_250; length += 1) {
      const jpeg = bytes(SOI, segment(0xfe, Array<number>(length).fill(0)), [0x00, 0x11], sof(0xc0, 1280, 720), [0xff, 0xda], Array<number>(5_000).fill(0));
      expect(readImageDimensionsFromBase64(base64(jpeg)), String(length)).toEqual({ width: 1280, height: 720 });
      expect(readImageDimensionsFromBase64(base64(jpeg).replace(/(.{76})/g, '$1\r\n')), String(length)).toEqual({ width: 1280, height: 720 });
    }
  });

  it('reads a large JPEG whatever follows its frame, and no size from one cut before it', () => {
    const text = base64(bytes(SOI, segment(0xfe, Array<number>(20_000).fill(0)), sof(0xc0, 1280, 720)));
    for (const rest of ['', '=', 'A', 'AAAA', 'AAAAA', '!']) {
      expect(readImageDimensionsFromBase64(text.replace(/=+$/, '') + rest), rest).toEqual({ width: 1280, height: 720 });
    }
    expect(readImageDimensionsFromBase64(text.slice(0, 20_000))).toBeNull();
  });

  it.each([['fill bytes', 0xff], ['extraneous bytes', 0x00]])('reads past 12 MiB of %s without stalling', (_name, value) => {
    const jpeg = new Uint8Array(12 * 1024 * 1024 + 100).fill(value);
    jpeg.set([...SOI, ...segment(0xe0, [0])]);
    jpeg.set(sof(0xc0, 640, 480), jpeg.length - sof(0xc0, 640, 480).length);
    const startedAt = performance.now();
    expect(readImageDimensionsFromBase64(base64(jpeg))).toEqual({ width: 640, height: 480 });
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });

  it('reads base64 with line breaks', () => {
    const file = new Uint8Array(20_000);
    file.set(png(1536, 1024));
    expect(readImageDimensionsFromBase64(base64(file).replace(/(.{76})/g, '$1\r\n'))).toEqual({ width: 1536, height: 1024 });
  });

  const large = new Uint8Array(20_000);
  large.set(png(1280, 720));
  it.each<[string, string]>([
    ['as many spaces as it decodes first', ' '.repeat(4096) + base64(large)],
    ['far more whitespace than that', '\r\n\t '.repeat(50_000) + base64(large)],
    ['whitespace that leaves a few characters in the first window', ' '.repeat(4070) + base64(large)],
    ['whitespace inside the first groups', base64(large).replace(/^(.)(..)(.{5})/, `$1 \n$2${' '.repeat(5000)}$3\t`)],
    ['whitespace across the edge of the first window', `${base64(large).slice(0, 4094)}\n \n${base64(large).slice(4094)}`],
    ['whitespace around the padding of a short file', ` ${base64(png(1280, 720).slice(0, 28)).replace(/=/g, ' =\n')} `],
    ['whitespace before a file with no padding', `\n${base64(png(1280, 720).slice(0, 28)).replace(/=/g, '')}`],
  ])('reads base64 with %s', (_name, text) => {
    expect(readImageDimensionsFromBase64(text)).toEqual({ width: 1280, height: 720 });
  });

  it('reads a file with one character more than its groups of four', () => {
    const text = base64(png(1280, 720, [0, 0, 0]));
    expect(text).not.toContain('=');
    expect(readImageDimensionsFromBase64(`${text}A`)).toEqual({ width: 1280, height: 720 });
  });

  describe('of text that is not standard base64', () => {
    const insert = (text: string, at: number, stray: string): string => text.slice(0, at) + stray + text.slice(at);
    const urlSafe = (text: string): string => text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const raised = (text: string, every: number): string => text.replace(/./g, (char, at: number) => (at % every === 0 ? String.fromCharCode(char.charCodeAt(0) + 0x100) : char));
    // Bytes that encode to both characters the URL-safe alphabet replaces.
    const metadata = (length: number): number[] => Array.from({ length }, (_, i) => [0xfb, 0xef, 0xff][i % 3]!);
    const files: Array<[string, string]> = [
      ['a PNG', base64(png(1280, 720, metadata(30)))],
      ['a JPEG', base64(bytes(SOI, segment(0xfe, metadata(30)), sof(0xc0, 1280, 720)))],
      ['a JPEG behind more metadata than it decodes first', base64(bytes(SOI, segment(0xfe, metadata(9_000)), sof(0xc0, 1280, 720), metadata(3_000)))],
      ['a lossy WebP', base64(bytes([...lossy(1280, 720)], metadata(30)))],
      ['a lossless WebP', base64(bytes([...lossless(1280, 720)], metadata(30)))],
      ['an extended WebP', base64(bytes([...extended(1536, 1024)], metadata(30)))],
      ['a GIF', base64(bytes([...gif('GIF89a', 1280, 720)], metadata(30)))],
    ];

    it.each(files)('refuses %s with any other character before its size', (_name, text) => {
      expect(readImageDimensionsFromBase64(text)).toMatchObject({ width: expect.any(Number) });
      for (const stray of ['!', '.', '%', ':', '"', '\0', '\v', '\f', '\x7f', '\u00a0', '\u00e9', '\u0141', '\u2028', '!'.repeat(5_000), '=']) {
        for (const at of [0, 1, 8, 12]) {
          expect(readImageDimensionsFromBase64(insert(text, at, stray)), `${JSON.stringify(stray.slice(0, 3))} at ${at}`).toBe('not-base64');
        }
      }
    });

    it.each(files)('refuses %s in the URL-safe alphabet, wherever its characters are', (_name, text) => {
      expect(urlSafe(text)).toMatch(/[-_]/);
      expect(readImageDimensionsFromBase64(urlSafe(text))).toBe('not-base64');
      for (const stray of ['-', '_']) {
        for (const at of [0, 8, text.length]) expect(readImageDimensionsFromBase64(insert(text, at, stray)), `${stray} at ${at}`).toBe('not-base64');
      }
    });

    it.each(files)('refuses %s that only some decoders read', (_name, text) => {
      const same: Array<[string, (encoded: string) => string]> = [
        [raised(text, 1), (encoded) => encoded],
        [raised(text, 3), (encoded) => encoded],
        [String.fromCharCode(text.charCodeAt(0) + 0x100) + text.slice(1), (encoded) => encoded],
        [text.replace(/./g, (char) => `%${char.charCodeAt(0).toString(16)}`), unescape],
        [`%u00${text.charCodeAt(0).toString(16)}${text.slice(1)}`, unescape],
        [`%${text.charCodeAt(0).toString(16)}${text.slice(1, 11)}%\n${text.slice(11)}`, unescape],
        [encodeURIComponent(String.fromCharCode(text.charCodeAt(0) + 0x100)) + text.slice(1), decodeURIComponent],
      ];
      for (const [encoded, decode] of same) {
        expect(Buffer.from(decode(encoded), 'base64').subarray(0, 6)).toEqual(Buffer.from(text, 'base64').subarray(0, 6));
        expect(readImageDimensionsFromBase64(encoded), encoded.slice(0, 20)).toBe('not-base64');
      }
    });

    /** A 512x512 JPEG whose second comment holds a 1536x1024 frame from character `at` on. */
    const jpegWithDecoy = (at: number): string => {
      const decoy = base64(Uint8Array.from(sof(0xc0, 1536, 1024))).replace(/=+$/, '');
      const text = base64(bytes(SOI, segment(0xfe, Array<number>(30).fill(0)), segment(0xfe, Array<number>(4_094).fill(0)), sof(0xc0, 512, 512)));
      return text.slice(0, at) + decoy + text.slice(at + decoy.length);
    };

    it('refuses a JPEG that has another size for decoders that skip an underscore', () => {
      const encoded = insert(jpegWithDecoy(5_383), 6, '_');
      expect(readImageDimensions(Buffer.from(encoded, 'base64'))).toEqual({ width: 1536, height: 1024 });
      expect(readImageDimensions(Buffer.from(encoded.replace('_', ''), 'base64'))).toEqual({ width: 512, height: 512 });
      expect(readImageDimensionsFromBase64(encoded)).toBe('not-base64');
    });

    it.each(['%41', '%4\n1', '%\r\n4\t1'])('refuses a JPEG that has another size as a data URL, where %j stands for a character', async (escape) => {
      const text = jpegWithDecoy(4_855);
      expect(text[6]).toBe('A');
      const encoded = `${text.slice(0, 6)}${escape}${text.slice(7)}`;
      expect(readImageDimensions(Buffer.from(encoded, 'base64'))).toEqual({ width: 1536, height: 1024 });
      const shown = new Uint8Array(await (await fetch(`data:image/jpeg;base64,${encoded}`)).arrayBuffer());
      expect(readImageDimensions(shown)).toEqual({ width: 512, height: 512 });
      expect(readImageDimensionsFromBase64(encoded)).toBe('not-base64');
    });

    it('refuses a JPEG with one deep inside its metadata, and reads one behind its frame', () => {
      const text = base64(bytes(SOI, segment(0xfe, Array<number>(9_000).fill(0)), sof(0xc0, 1280, 720), metadata(3_000)));
      for (const stray of ['!', '=', '%', '\u0141']) {
        for (const at of [4_095, 4_096, 4_097, 6_000, 12_000]) {
          expect(readImageDimensionsFromBase64(insert(text, at, stray)), `${stray} at ${at}`).toBe('not-base64');
        }
        expect(readImageDimensionsFromBase64(insert(text, 12_100, stray)), stray).toEqual({ width: 1280, height: 720 });
      }
    });

    it('checks a format it does not read as far as another format has its size', () => {
      const other = base64(bytes(ascii('mock-image-bytes'), Array<number>(60).fill(0)));
      expect(readImageDimensionsFromBase64(insert(other, 39, '!'))).toBe('not-base64');
      expect(readImageDimensionsFromBase64(insert(other, 40, '!'))).toBeNull();
      expect(readImageDimensionsFromBase64(insert(other, 40, '_'))).toBe('not-base64');
    });

    // How many characters hold each format's size.
    it.each<[string, Uint8Array, number]>([
      ['a PNG', png(1280, 720), 32], ['a lossy WebP', lossy(1280, 720), 40], ['a lossless WebP', lossless(1280, 720), 34],
      ['an extended WebP', extended(1280, 720), 40], ['a GIF', gif('GIF89a', 1280, 720), 14], ['a JPEG', bytes(SOI, sof(0xc0, 1280, 720)), 16],
    ])('reads %s that breaks off right behind its size, and refuses it one character earlier', (_name, file, sizeEnd) => {
      const text = base64(bytes([...file], Array<number>(30).fill(0)));
      for (const stray of ['!', '%41', '%u0041', '\u0141', '%C5%A9', '=A', '\0']) {
        const behind = insert(text, sizeEnd, stray);
        expect(readImageDimensionsFromBase64(behind), stray).toEqual({ width: 1280, height: 720 });
        // Whatever a decoder makes of the rest, it saw the same size.
        for (const decoded of [behind, unescape(behind), behind.replace(/[^A-Za-z0-9+/]/g, '')]) {
          expect(readImageDimensions(Buffer.from(decoded, 'base64')) ?? { width: 1280, height: 720 }).toEqual({ width: 1280, height: 720 });
        }
        expect(readImageDimensionsFromBase64(insert(text, sizeEnd - 1, stray)), stray).toBe('not-base64');
      }
    });

    it.each([
      [18, ['', ' \n'], ['=', '==']],
      [19, ['', '=', '==', ' =\r\n=\t'], ['===', '=A', '==!', '= A', '=\u00a0']],
      [20, ['', '=', ' =\r\n'], ['==', ' =\r\n=\t', '=A', '=!']],
    ])('takes only whitespace and the padding that is missing for the end of %i bytes', (length, ends, others) => {
      const text = base64(png(1280, 720).slice(0, length)).replace(/=+$/, '');
      for (const end of ends) expect(readImageDimensionsFromBase64(text + end), end).toBeNull();
      for (const end of others) expect(readImageDimensionsFromBase64(text + end), end).toBe('not-base64');
    });

    it.each(['=', '====', 'A', 'A=', 'A===', 'AAAAA', 'AAAA=', 'AA==='])('refuses %s, which ends in no whole byte or has too much padding', (text) => {
      expect(readImageDimensionsFromBase64(text)).toBe('not-base64');
    });

    it('reads a size whatever padding follows it', () => {
      for (const end of ['A', '=', '====']) expect(readImageDimensionsFromBase64(base64(png(1280, 720)) + end), end).toEqual({ width: 1280, height: 720 });
    });

    it('refuses 32 MiB of it without reading it more than once', () => {
      // Stuffed bytes behind each kind of character that decoders disagree on.
      const text = `/9j/4AAC_-\u0141%2f${'/wD/AP8A'.repeat(4 * 1024 * 1024)}`;
      text.charCodeAt(text.length - 1);
      const startedAt = performance.now();
      expect(readImageDimensionsFromBase64(text)).toBe('not-base64');
      expect(performance.now() - startedAt).toBeLessThan(400);
    });
  });

  it.each([['stuffed bytes', '/wD/AP8A'], ['the smallest segments', '/+AAAv/g'], ['broken lines', 'AAA\n']])('reads 32 MiB of %s without copying it', (_name, filler) => {
    const text = `/9j/4AAC${filler.repeat(Math.floor(32 * 1024 * 1024 / filler.length))}`;
    // The process's highest memory use so far, in KiB: it holds however busy the machine is, unlike a time.
    const before = process.resourceUsage().maxRSS;
    expect(readImageDimensionsFromBase64(text)).toBeNull();
    expect(process.resourceUsage().maxRSS - before).toBeLessThan(256 * 1024);
  });

  it('takes no later bytes of a JPEG without a frame for the start of another format', () => {
    const lateGif = bytes(SOI, segment(0xfe, Array<number>(3_066).fill(0)), [...gif('GIF89a', 1280, 720)]);
    const lateWebp = bytes(SOI, segment(0xfe, Array<number>(3_066).fill(0)), [...extended(1280, 720)]);
    for (const file of [lateGif, lateWebp]) {
      expect(readImageDimensions(file)).toBeNull();
      expect(readImageDimensionsFromBase64(base64(file))).toBeNull();
    }
  });

  it.each<[string, 'not-base64' | null]>([
    ['', null], [' \n', null], ['aW1hZ2U=', null], ['!!not base64!!', 'not-base64'], ['data:image/png;base64,iVBORw0KGgo=', 'not-base64'],
  ])('reads no size from %j', (text, result) => {
    expect(readImageDimensionsFromBase64(text)).toBe(result);
  });
});

describe('parseExplicitImageSize', () => {
  it.each([['1536x1024', 1536, 1024], [' 720x1280 ', 720, 1280]])('reads %j', (size, width, height) => {
    expect(parseExplicitImageSize(size)).toEqual({ width, height });
  });

  it.each([undefined, '', 'auto', 'square_hd', '1024', '1024X1024', '0x1024', '01024x1024', '1024x1024x3', '1024 x 1024', '-1x5', '99999999999999999999x1'])('reads no size from %j', (size) => {
    expect(parseExplicitImageSize(size)).toBeNull();
  });
});
