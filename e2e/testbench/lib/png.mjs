import { crc32, deflateSync } from 'node:zlib';

const SIZE = /^([1-9]\d{0,4})x([1-9]\d{0,4})$/;
/** Enough for a 4096x4096 image. A larger one would take the mock's memory, and block it while it compresses. */
const MAX_PIXELS = 4096 * 4096;
const MAX_CACHED = 16;
const cache = new Map();

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

/**
 * The PNG a mock image upstream answers with: a black image of the requested `WIDTHxHEIGHT`, as buyers and sellers
 * refuse an image of another size, or `fallback` when the request names no such size or one over `MAX_PIXELS`.
 */
export function pngOfSize(size, fallback) {
  const match = SIZE.exec(typeof size === 'string' ? size : '');
  if (!match) return fallback;
  const cached = cache.get(size);
  if (cached) return cached;
  const [width, height] = [Number(match[1]), Number(match[2])];
  if (width * height > MAX_PIXELS) return fallback;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per sample, then color type 0 (grayscale) and the defaults
  const png = Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
  cache.set(size, png);
  return png;
}
