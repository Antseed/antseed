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

/** Characters decoded first. Every format but JPEG has its size in the first 30 bytes. */
const FIRST_BASE64_CHARS = 4 * 1024;
/** A JPEG's size follows its metadata, which can be megabytes: decode up to this much, more than a seller can send in one answer. */
const MAX_BASE64_CHARS = 16 * 1024 * 1024;

/** `readImageDimensions` for a base64 image, decoding only as much of it as its size needs. */
export function readImageDimensionsFromBase64(text: string): ImageDimensions | null {
  for (let limit = FIRST_BASE64_CHARS; ; limit *= 16) {
    const bytes = base64Prefix(text, limit);
    if (!bytes) return null;
    const dimensions = readImageDimensions(bytes);
    if (dimensions) return dimensions;
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    if (!isJpeg || limit >= text.length || limit >= MAX_BASE64_CHARS) return null;
  }
}

/** The bytes of a base64 string's first `limit` characters, line breaks included; null when they are not base64. */
function base64Prefix(text: string, limit: number): Uint8Array | null {
  if (text.length <= limit) return base64Bytes(text);
  const compact = text.slice(0, limit).replace(/\s+/g, '');
  return base64Bytes(compact.slice(0, compact.length - (compact.length % 4)));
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
  if (view.byteLength < 24 || !hasText(view, 0, '\x89PNG\r\n\x1a\n') || !hasText(view, 12, 'IHDR') || view.getUint32(8) < 13) return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function gifDimensions(view: DataView): ImageDimensions | null {
  if (view.byteLength < 10 || !(hasText(view, 0, 'GIF87a') || hasText(view, 0, 'GIF89a'))) return null;
  return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
}

function webpDimensions(view: DataView): ImageDimensions | null {
  if (!hasText(view, 0, 'RIFF') || !hasText(view, 8, 'WEBP')) return null;
  // The first chunk's name (12), its size (16) and its payload (20).
  if (hasText(view, 12, 'VP8 ') && view.byteLength >= 30) {
    // Lossy: a key frame (the first bit is 0) with its start code; the top two bits of each side are a scale.
    if ((view.getUint8(20) & 1) !== 0 || !hasText(view, 23, '\x9d\x01\x2a')) return null;
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  }
  if (hasText(view, 12, 'VP8L') && view.byteLength >= 25) {
    // Lossless: a signature byte, then 14 bits of width - 1 and 14 bits of height - 1.
    if (view.getUint8(20) !== 0x2f) return null;
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (hasText(view, 12, 'VP8X') && view.byteLength >= 30) {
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
      if (length < 7 || offset + 7 > view.byteLength) return null;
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
