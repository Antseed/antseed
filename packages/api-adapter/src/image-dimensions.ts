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

/** Base64 characters decoded at a time (a multiple of 4). Every format but JPEG has its size in the first 30 bytes. */
const BASE64_CHARS = 4 * 1024;

/**
 * `readImageDimensions` for a base64 image, decoding only as much of it as its size needs. Read as clients decode it,
 * who skip characters that are not base64: a check that gave up on one would let the image through. Some take `-` and
 * `_` for the URL-safe `+` and `/`, and others skip those too, so both are tried.
 */
export function readImageDimensionsFromBase64(text: string): ImageDimensions | null {
  const skipOthers = (part: string): string => part.replace(/[^A-Za-z0-9+/]+/g, '');
  return base64Dimensions(text, (part) => skipOthers(part.replace(/-/g, '+').replace(/_/g, '/')))
    ?? (/[-_]/.test(text) ? base64Dimensions(text, skipOthers) : null);
}

/** `clean` keeps the base64 characters of a part of `text`, in the standard alphabet. */
function base64Dimensions(text: string, clean: (part: string) => string): ImageDimensions | null {
  const { base64, whole } = base64Prefix(text, BASE64_CHARS, clean);
  const bytes = decodeBase64(base64);
  const dimensions = readImageDimensions(bytes);
  if (dimensions || whole || bytes[0] !== 0xff || bytes[1] !== 0xd8) return dimensions;
  // A JPEG's size follows its metadata, however long that is.
  const size = jpegDimensions(base64ByteReader(clean(text)));
  return size && size.width > 0 && size.height > 0 ? size : null;
}

/** The bytes of base64 without padding. One character over a group of four holds no whole byte, and is left out. */
function decodeBase64(base64: string): Uint8Array {
  return base64Bytes(base64.length % 4 === 1 ? base64.slice(0, -1) : base64) ?? new Uint8Array(0);
}

/** What `jpegDimensions` needs of a file's bytes. A `DataView` is one. */
type ByteReader = Pick<DataView, 'byteLength' | 'getUint8' | 'getUint16'>;

/** The bytes of `base64`, which has no other characters, decoded only where they are read. */
function base64ByteReader(base64: string): ByteReader {
  let bytes: Uint8Array = new Uint8Array(0);
  let start = 0;
  const getUint8 = (offset: number): number => {
    if (offset < start || offset >= start + bytes.length) {
      // Three bytes are four characters: decode from the group that holds this one.
      start = offset - (offset % 3);
      const from = (start / 3) * 4;
      bytes = decodeBase64(base64.slice(from, from + BASE64_CHARS));
    }
    return bytes[offset - start] ?? 0;
  };
  return { byteLength: Math.floor((base64.length * 3) / 4), getUint8, getUint16: (offset) => (getUint8(offset) << 8) | getUint8(offset + 1) };
}

/**
 * The first `limit` characters (a multiple of 4) that `clean` keeps of a string, and whether that is all of them.
 * The scan stops once it has them, so skipped characters, however many, never hide an image.
 */
function base64Prefix(text: string, limit: number, clean: (part: string) => string): { base64: string; whole: boolean } {
  let base64 = '';
  let offset = 0;
  for (; base64.length <= limit && offset < text.length; offset += limit) {
    base64 += clean(text.slice(offset, offset + limit));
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

function jpegDimensions(view: ByteReader): ImageDimensions | null {
  if (view.byteLength < 2 || view.getUint16(0) !== 0xffd8) return null;
  let offset = 2;
  while (offset < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) {
      // A marker has to follow the start; after a later segment, decoders skip any other bytes before the next one.
      if (offset === 2) return null;
      offset += 1;
      continue;
    }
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
