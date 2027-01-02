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
  return validDimensions(headerDimensions(bytes) ?? jpegDimensions(bytes, bytes.length));
}

/**
 * The size of a base64 image, decoding only as much as that needs. `not-base64` when the text is not standard base64
 * (RFC 4648 section 4, with spaces, tabs and line breaks anywhere) as far as it was decoded: decoders disagree on every
 * other character, so clients could see images of different sizes. The URL-safe `-` and `_` count anywhere, since
 * common decoders drop them or fail. Null when the text is fine but shows no size (see `readImageDimensions`).
 */
export function readImageDimensionsFromBase64(text: string): ImageDimensions | 'not-base64' | null {
  if (text.includes('-') || text.includes('_')) return 'not-base64';
  const file = new Base64Bytes(text);
  // Read before the JPEG, whose walk moves the window on.
  const header = headerDimensions(file.bytes.subarray(0, file.length));
  const isJpeg = file.length >= 2 && file.bytes[0] === 0xff && file.bytes[1] === 0xd8;
  const shortHeader = file.length < HEADER_BYTES;
  const dimensions = header ?? (isJpeg ? jpegDimensions(file.bytes, file.length, file) : null);
  if (!dimensions && file.malformed && (isJpeg || shortHeader)) return 'not-base64';
  return validDimensions(dimensions);
}

function validDimensions(dimensions: ImageDimensions | null): ImageDimensions | null {
  return dimensions && dimensions.width > 0 && dimensions.height > 0 ? dimensions : null;
}

/** Every format but JPEG has its size in this many bytes. */
const HEADER_BYTES = 30;

/** The size in the first bytes of a PNG, WebP or GIF. */
function headerDimensions(bytes: Uint8Array): ImageDimensions | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, Math.min(HEADER_BYTES, bytes.byteLength));
  return pngDimensions(view) ?? webpDimensions(view) ?? gifDimensions(view);
}

/** The value of each base64 character, by its code; -1 for any other. */
const BASE64_VALUES = new Int8Array(128).fill(-1);
[...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].forEach((char, value) => { BASE64_VALUES[char.charCodeAt(0)] = value; });

function base64Value(code: number): number {
  return BASE64_VALUES[code] ?? -1;
}

/** The whitespace every base64 decoder skips: a tab, a line break or a space. */
function isWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

/** A base64 text's bytes, read forward one window at a time: the text can be tens of megabytes, and all of it metadata. */
class Base64Bytes {
  readonly bytes = new Uint8Array(3 * 1024);
  /** How many of `bytes` are decoded. */
  length = 0;
  /** Whether decoding stopped at a character that standard base64 does not have there. */
  malformed = false;
  private next = 0;
  private bits = 0;
  private bitCount = 0;

  constructor(private readonly text: string) {
    this.decode();
  }

  /** Drops the first `count` bytes, which may reach past the window, and decodes more behind the rest. */
  advance(count: number): void {
    let drop = count;
    while (drop > this.length) {
      drop -= this.length;
      this.length = 0;
      this.decode();
      if (this.length === 0) return;
    }
    this.bytes.copyWithin(0, drop, this.length);
    this.length -= drop;
    this.decode();
  }

  /** Fills the window from `length` on. */
  private decode(): void {
    const { text, bytes } = this;
    let { length, next, bits, bitCount } = this;
    while (length < bytes.length && next < text.length) {
      // Four characters at a time, wherever they make three bytes.
      while (bitCount === 0 && next + 4 <= text.length && length + 3 <= bytes.length) {
        const group = (base64Value(text.charCodeAt(next)) << 18) | (base64Value(text.charCodeAt(next + 1)) << 12)
          | (base64Value(text.charCodeAt(next + 2)) << 6) | base64Value(text.charCodeAt(next + 3));
        // Negative when any of them is.
        if (group < 0) break;
        bytes[length] = group >>> 16;
        bytes[length + 1] = group >>> 8;
        bytes[length + 2] = group;
        length += 3;
        next += 4;
      }
      if (length === bytes.length || next === text.length) break;
      const code = text.charCodeAt(next);
      next += 1;
      const value = base64Value(code);
      if (value < 0) {
        if (isWhitespace(code)) {
          while (next < text.length && isWhitespace(text.charCodeAt(next))) next += 1;
          continue;
        }
        // The end: only whitespace may follow, and no more padding than the last group lacks.
        let padding = 1;
        this.malformed = code !== 0x3d;
        for (; next < text.length && !this.malformed; next += 1) {
          const rest = text.charCodeAt(next);
          if (rest === 0x3d) padding += 1;
          else this.malformed = !isWhitespace(rest);
        }
        this.malformed ||= padding > bitCount / 2;
        next = text.length;
        break;
      }
      bits = ((bits << 6) | value) & 0xffff;
      bitCount += 6;
      if (bitCount < 8) continue;
      bitCount -= 8;
      bytes[length] = bits >>> bitCount;
      length += 1;
    }
    // One character past the last group is less than a byte.
    if (next === text.length && bitCount === 6) this.malformed = true;
    this.length = length;
    this.next = next;
    this.bits = bits;
    this.bitCount = bitCount;
  }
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

/** The most of a segment read at once: a marker, a length, and a frame's precision, height, width and components. */
const JPEG_FRAME_BYTES = 10;

/** `bytes` holds the whole file up to `length`, or its start when `source` has the rest. */
function jpegDimensions(bytes: Uint8Array, length: number, source?: Base64Bytes): ImageDimensions | null {
  const uint16At = (offset: number): number => (bytes[offset]! << 8) | bytes[offset + 1]!;
  if (length < 2 || uint16At(0) !== 0xffd8) return null;
  let end = length;
  let offset = 2;
  let first = true;
  for (;;) {
    if (source && offset + JPEG_FRAME_BYTES > end) {
      source.advance(offset);
      end = source.length;
      offset = 0;
    }
    if (offset + 2 > end) return null;
    if (bytes[offset] !== 0xff) {
      // A marker has to follow the start; after a later segment, decoders skip any other bytes before the next one.
      if (first) return null;
      offset += 1;
      continue;
    }
    first = false;
    const marker = bytes[offset + 1]!;
    // Any number of 0xFF fill bytes can come before the marker's code.
    offset += marker === 0xff ? 1 : 2;
    // Markers with no segment: a stuffed zero, TEM, the restarts and a repeated start.
    if (marker === 0xff || marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    // The image data or the file's end: the size comes before them.
    if (marker === 0xda || marker === 0xd9 || offset + 2 > end) return null;
    const segmentLength = uint16At(offset);
    if (segmentLength < 2) return null;
    if (isStartOfFrame(marker)) {
      if (offset + 8 > end) return null;
      // Precision, height, width and the number of components, then three bytes for each.
      const components = bytes[offset + 7]!;
      return components > 0 && segmentLength === 8 + 3 * components ? { width: uint16At(offset + 5), height: uint16At(offset + 3) } : null;
    }
    offset += segmentLength;
  }
}

/** SOF0 to SOF15. C4 (Huffman tables), C8 (reserved) and CC (arithmetic coding) share the range but are no frame. */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}
