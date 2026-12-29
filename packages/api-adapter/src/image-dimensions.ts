import { base64Bytes } from './data-url.js';

/** An image's size in pixels. */
export interface ImageDimensions {
  width: number;
  height: number;
}

const EXPLICIT_SIZE = /^([1-9]\d*)x([1-9]\d*)$/;

/** The pixels a `WIDTHxHEIGHT` size asks for; null for `auto`, a preset name, or no size: any image satisfies those. */
export function parseExplicitImageSize(size: string | undefined): ImageDimensions | null {
  const match = EXPLICIT_SIZE.exec(size?.trim() ?? '');
  if (!match) return null;
  const [width, height] = [Number(match[1]), Number(match[2])];
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) ? { width, height } : null;
}

/**
 * The size a PNG, JPEG, WebP or GIF file declares in its header. Null when the bytes are another
 * format, end before the size, or declare a zero dimension.
 */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dimensions = pngDimensions(view) ?? jpegDimensions(view) ?? webpDimensions(view) ?? gifDimensions(view);
  return dimensions && dimensions.width > 0 && dimensions.height > 0 ? dimensions : null;
}

/** Base64 characters decoded first. Every format but JPEG has its size in the first 30 bytes. */
const FIRST_BASE64_CHARS = 4 * 1024;
/** A JPEG's size follows its metadata, which can be megabytes: decode up to this much, more than a seller plugin sends in one answer. */
const MAX_BASE64_CHARS = 16 * 1024 * 1024;

/** `readImageDimensions` for a base64 image, decoding only as much of it as its size needs. */
export function readImageDimensionsFromBase64(text: string): ImageDimensions | null {
  for (let limit = FIRST_BASE64_CHARS; ; limit *= 16) {
    const { base64, whole } = base64Prefix(text, limit);
    const bytes = base64Bytes(base64);
    if (!bytes) return null;
    const dimensions = readImageDimensions(bytes);
    if (dimensions) return dimensions;
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    if (!isJpeg || whole || limit >= MAX_BASE64_CHARS) return null;
  }
}

/**
 * A base64 string's first `limit` characters (a multiple of 4), not counting the whitespace a decoder
 * skips, and whether that is all of it. The scan stops once it has them, so whitespace, however long,
 * never hides an image.
 */
function base64Prefix(text: string, limit: number): { base64: string; whole: boolean } {
  let base64 = '';
  let offset = 0;
  for (; base64.length <= limit && offset < text.length; offset += limit) {
    base64 += text.slice(offset, offset + limit).replace(/[\t\n\f\r ]+/g, '');
  }
  return base64.length <= limit ? { base64, whole: true } : { base64: base64.slice(0, limit), whole: false };
}

/** Whether the bytes at `offset` are `text`, one character per byte. */
function hasText(view: DataView, offset: number, text: string): boolean {
  if (view.byteLength < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (view.getUint8(offset + i) !== text.charCodeAt(i)) return false;
  }
  return true;
}

function pngDimensions(view: DataView): ImageDimensions | null {
  // The signature, then the IHDR chunk: its length, its name, the width and the height.
  if (view.byteLength < 24 || !hasText(view, 0, '\x89PNG\r\n\x1a\n') || !hasText(view, 12, 'IHDR') || view.getUint32(8) !== 13) return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function gifDimensions(view: DataView): ImageDimensions | null {
  if (view.byteLength < 10 || !(hasText(view, 0, 'GIF87a') || hasText(view, 0, 'GIF89a'))) return null;
  return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
}

function webpDimensions(view: DataView): ImageDimensions | null {
  if (!hasText(view, 0, 'RIFF') || !hasText(view, 8, 'WEBP')) return null;
  // The first chunk's name (12), its size (16) and its payload (20), padded to an even size. The file's size (4)
  // counts from 'WEBP' on.
  if (view.byteLength < 20) return null;
  const chunkSize = view.getUint32(16, true);
  if (view.getUint32(4, true) < 12 + chunkSize + (chunkSize & 1)) return null;
  if (hasText(view, 12, 'VP8 ') && chunkSize >= 10 && view.byteLength >= 30) {
    // Lossy: a key frame (the first bit is 0) with its start code; the top two bits of each side are a scale.
    if ((view.getUint8(20) & 1) !== 0 || !hasText(view, 23, '\x9d\x01\x2a')) return null;
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  }
  if (hasText(view, 12, 'VP8L') && chunkSize >= 5 && view.byteLength >= 25) {
    // Lossless: a signature byte, then 14 bits of width - 1, 14 bits of height - 1, an alpha bit and a 3-bit version of 0.
    const bits = view.getUint32(21, true);
    if (view.getUint8(20) !== 0x2f || bits >>> 29 !== 0) return null;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (hasText(view, 12, 'VP8X') && chunkSize >= 10 && view.byteLength >= 30) {
    // Extended: 24 bits each of the canvas's width - 1 and height - 1.
    const uint24 = (offset: number): number => view.getUint16(offset, true) | (view.getUint8(offset + 2) << 16);
    return { width: uint24(24) + 1, height: uint24(27) + 1 };
  }
  return null;
}

function jpegDimensions(view: DataView): ImageDimensions | null {
  if (view.byteLength < 2 || view.getUint16(0) !== 0xffd8) return null;
  let offset = 2;
  while (offset < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) return null;
    // Any number of 0xFF fill bytes can come before the marker's code.
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset += 1;
    if (offset >= view.byteLength) return null;
    const marker = view.getUint8(offset);
    offset += 1;
    // The image data or its end: the size comes before both.
    if (marker === 0xda || marker === 0xd9) return null;
    // Markers with no segment: a stuffed zero, TEM, the restarts and a repeated start.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > view.byteLength) return null;
    const length = view.getUint16(offset);
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      // Precision, height, width and the number of components, then three bytes for each.
      if (offset + 8 > view.byteLength) return null;
      const components = view.getUint8(offset + 7);
      if (components === 0 || length !== 8 + 3 * components) return null;
      return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
    }
    offset += length;
  }
  return null;
}

/** SOF0 to SOF15. C4 (Huffman tables), C8 (reserved) and CC (arithmetic coding) share the range but are no frame. */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}
