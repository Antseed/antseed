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
  return dimensionsOf(bytes, (offset) => bytes[offset] ?? -1);
}

/** A file's byte at an offset, or -1 after its end. */
type ByteAt = (offset: number) => number;

/** Every format but JPEG has its size in this many bytes. */
const HEAD_BYTES = 30;

/** `head` is the start of the file, `HEAD_BYTES` or more unless it is shorter. */
function dimensionsOf(head: Uint8Array, byteAt: ByteAt): ImageDimensions | null {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const dimensions = pngDimensions(view) ?? jpegDimensions(byteAt) ?? webpDimensions(view) ?? gifDimensions(view);
  return dimensions && dimensions.width > 0 && dimensions.height > 0 ? dimensions : null;
}

/** Base64 decoders disagree on some characters. All skip the others that are not base64. */
interface Base64Decoder {
  /** Takes `-` and `_` for the URL-safe `+` and `/`, instead of skipping them. */
  urlSafe?: boolean;
  /** Reads only the low byte of a character above 0xFF, instead of skipping it. */
  lowByte?: boolean;
  /** Takes `%41` for the `A` it stands for in a URL, instead of skipping the `%` and reading `41`. */
  percent?: boolean;
}

/** The characters met so far that a decoder with the option of that name reads differently. */
type CharactersMet = Record<keyof Base64Decoder, boolean>;

/**
 * The sizes a base64 image has for the clients that decode it. More than one when their decoders read different images
 * out of it: Node's takes the URL-safe alphabet and low bytes, Python's skips both, and either may be given the text as a
 * `data:` URL, which is unescaped first. Decodes only as much as the size needs.
 */
export function readImageDimensionsFromBase64(text: string): ImageDimensions[] {
  // Where a reading met no such character, one with that option reads the same bytes.
  const met: CharactersMet = { urlSafe: false, lowByte: false, percent: false };
  const found = [decodedDimensions(text, { urlSafe: true }, met)];
  if (met.urlSafe) found.push(decodedDimensions(text, {}, met));
  if (met.lowByte) found.push(decodedDimensions(text, { urlSafe: true, lowByte: true }, met));
  if (met.percent) {
    found.push(decodedDimensions(text, { percent: true }, met));
    if (met.urlSafe || met.lowByte) found.push(decodedDimensions(text, { urlSafe: true, lowByte: true, percent: true }, met));
  }
  return found.filter((dimensions, index): dimensions is ImageDimensions => dimensions !== null
    && found.findIndex((other) => other?.width === dimensions.width && other.height === dimensions.height) === index);
}

/** The value of each base64 character, by its code; -1 for any other. */
const BASE64_VALUES = new Int8Array(128).fill(-1);
[...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].forEach((char, value) => { BASE64_VALUES[char.charCodeAt(0)] = value; });
const URL_SAFE_VALUES = Int8Array.from(BASE64_VALUES);
URL_SAFE_VALUES[0x2d] = 62;
URL_SAFE_VALUES[0x5f] = 63;

/** Bytes decoded at a time. */
const WINDOW_BYTES = 3 * 1024;

/** The size of a base64 image for one decoder. Notes in `met` the characters another one reads differently. */
function decodedDimensions(text: string, { urlSafe, lowByte, percent }: Base64Decoder, met: CharactersMet): ImageDimensions | null {
  const values = urlSafe ? URL_SAFE_VALUES : BASE64_VALUES;
  // The text can be tens of megabytes, and all of it can be metadata: one window is held, never a copy.
  const window = new Uint8Array(Math.min(WINDOW_BYTES, text.length));
  let start = 0;
  let length = 0;
  let next = 0;
  let bits = 0;
  let bitCount = 0;
  const decodeNextWindow = (): void => {
    start += length;
    length = 0;
    while (length < window.length && next < text.length) {
      let code = text.charCodeAt(next);
      next += 1;
      if (code === 0x25) {
        met.percent = true;
        if (percent) {
          // A URL's line breaks and tabs are dropped before it is unescaped, also inside an escape.
          const first = afterLineBreaks(text, next);
          const second = afterLineBreaks(text, first + 1);
          // Negative when either is no digit: then the `%` stands for itself.
          const escaped = (hexValue(text.charCodeAt(first)) << 4) | hexValue(text.charCodeAt(second));
          if (escaped >= 0) {
            code = escaped;
            next = second + 1;
          }
        }
      } else if (code > 0xff) {
        met.lowByte = true;
        if (lowByte) code &= 0xff;
      }
      if (code === 0x2d || code === 0x5f) met.urlSafe = true;
      const value = code < 128 ? values[code]! : -1;
      if (value < 0) continue;
      bits = ((bits << 6) | value) & 0xffff;
      bitCount += 6;
      if (bitCount < 8) continue;
      bitCount -= 8;
      window[length] = bits >>> bitCount;
      length += 1;
    }
  };
  decodeNextWindow();
  // The start is kept apart: the window moves on while a JPEG is read, and the other formats look at the start after that.
  return dimensionsOf(window.slice(0, Math.min(HEAD_BYTES, length)), (offset) => {
    while (length > 0 && offset >= start + length) decodeNextWindow();
    // Undefined before the window: `jpegDimensions` only reads forward.
    return length > 0 ? window[offset - start]! : -1;
  });
}

/** The first position from `index` on that holds no tab or line break. */
function afterLineBreaks(text: string, index: number): number {
  let position = index;
  for (let code = text.charCodeAt(position); code === 0x09 || code === 0x0a || code === 0x0d; code = text.charCodeAt(position)) position += 1;
  return position;
}

/** The value of a hexadecimal digit's character code; -1 for any other. */
function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  const lower = code | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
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

/** Reads forward only, never a byte before one it already read: the file may be decoded as it goes. */
function jpegDimensions(byteAt: ByteAt): ImageDimensions | null {
  // -1 past the end, as both bytes are then.
  const uint16At = (offset: number): number => {
    const high = byteAt(offset);
    const low = byteAt(offset + 1);
    return low < 0 ? -1 : (high << 8) | low;
  };
  if (uint16At(0) !== 0xffd8) return null;
  let offset = 2;
  for (let byte = byteAt(offset); byte >= 0; byte = byteAt(offset)) {
    if (byte !== 0xff) {
      // A marker has to follow the start; after a later segment, decoders skip any other bytes before the next one.
      if (offset === 2) return null;
      offset += 1;
      continue;
    }
    // Any number of 0xFF fill bytes can come before the marker's code.
    while (byteAt(offset) === 0xff) offset += 1;
    const marker = byteAt(offset);
    offset += 1;
    // The file's end, the image data or its end: the size comes before them.
    if (marker < 0 || marker === 0xda || marker === 0xd9) return null;
    // Markers with no segment: a stuffed zero, TEM, the restarts and a repeated start.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const length = uint16At(offset);
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      // Precision, height, width and the number of components, then three bytes for each.
      const height = uint16At(offset + 3);
      const width = uint16At(offset + 5);
      const components = byteAt(offset + 7);
      return components > 0 && length === 8 + 3 * components ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

/** SOF0 to SOF15. C4 (Huffman tables), C8 (reserved) and CC (arithmetic coding) share the range but are no frame. */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}
