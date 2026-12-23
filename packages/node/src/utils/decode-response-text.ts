import { MIMEType, TextDecoder } from 'node:util';

/** How far into an HTML page its `<meta>` charset is looked for. */
const CHARSET_SCAN_BYTES = 4096;

/** A Content-Type of HTML, also when a proxy joined two headers with a comma. */
const HTML_TYPE = /^\s*text\/html\s*(?:[;,]|$)/i;
/** The next comment, declaration or tag; a tag's name is captured, without the slash of an end tag. */
const MARKUP = /<(?:!--|[!?]|\/?([a-z][^\t\n\f\r />]*)|\/)/i;
/** One attribute at the start of the text: its name, then its value in double, single or no quotes. */
const ATTRIBUTE = /^[\t\n\f\r /]*([^\t\n\f\r />][^\t\n\f\r />=]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\t\n\f\r >]*)))?/;
/** The charset in the `content` of `<meta http-equiv="Content-Type">`. */
const CONTENT_CHARSET = /charset[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ;"'][^\t\n\f\r ;]*))/i;
/** Elements that hold text: what looks like a tag inside one is not a tag. */
const TEXT_ELEMENTS = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);

/**
 * Decodes the body of an HTTP response. The first of these that names an
 * encoding `TextDecoder` supports decides:
 *
 * 1. a byte order mark: UTF-8, UTF-16BE or UTF-16LE
 * 2. the `charset` parameter of the Content-Type header
 * 3. for `text/html`, the first `<meta>` charset that a heuristic scan finds in
 *    the first 4 KB
 * 4. UTF-8
 *
 * Never throws: bytes that are invalid in the encoding become U+FFFD.
 */
export function decodeResponseText(bytes: Uint8Array, contentType: string): string {
  const decoder = byteOrderMarkDecoder(bytes)
    ?? decoderFor(headerCharset(contentType))
    ?? (HTML_TYPE.test(contentType) ? metaDecoder(bytes.subarray(0, CHARSET_SCAN_BYTES)) : null)
    ?? new TextDecoder();
  return decoder.decode(bytes);
}

function byteOrderMarkDecoder(bytes: Uint8Array): TextDecoder | null {
  const [a, b, c] = bytes;
  if (a === 0xef && b === 0xbb && c === 0xbf) return new TextDecoder();
  if (a === 0xfe && b === 0xff) return decoderFor('utf-16be');
  if (a === 0xff && b === 0xfe) return decoderFor('utf-16le');
  return null;
}

function headerCharset(contentType: string): string | null {
  try {
    return new MIMEType(contentType).params.get('charset');
  } catch {
    return null;
  }
}

/** A decoder for a charset label, or null when it is missing or unsupported. */
function decoderFor(label: string | null | undefined): TextDecoder | null {
  if (!label) return null;
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

/**
 * Scans the start of an HTML page for a charset declaration without parsing the
 * page. Skips comments and the text of elements such as `<script>`.
 */
function metaDecoder(head: Uint8Array): TextDecoder | null {
  // Every byte becomes one character, and markup is ASCII in the encodings a <meta> can declare.
  let rest = new TextDecoder('latin1').decode(head);
  for (let markup; (markup = MARKUP.exec(rest)); ) {
    rest = rest.slice(markup.index + markup[0].length);
    const name = markup[1]?.toLowerCase();
    if (!name) {
      const end = (markup[0] === '<!--' ? /^-?>|-->/ : />/).exec(rest);
      if (!end) return null;
      rest = rest.slice(end.index + end[0].length);
      continue;
    }
    const isEndTag = markup[0].startsWith('</');
    const attributes = name === 'meta' && !isEndTag ? new Map<string, string>() : null;
    for (let attribute; (attribute = ATTRIBUTE.exec(rest)); rest = rest.slice(attribute[0].length)) {
      if (!attributes) continue;
      const key = attribute[1]!.toLowerCase();
      if (!attributes.has(key)) attributes.set(key, attribute[2] ?? attribute[3] ?? attribute[4] ?? '');
    }
    // The scan ended inside this tag, so its last value may be cut short.
    if (!rest.includes('>')) return null;
    if (isEndTag) continue;
    if (attributes) {
      const decoder = declaredDecoder(attributes);
      if (decoder) return decoder;
    } else if (name === 'plaintext') {
      return null; // Everything after it is text.
    } else if (TEXT_ELEMENTS.has(name)) {
      const end = new RegExp(`</${name}[\\t\\n\\f\\r />]`, 'i').exec(rest);
      if (!end) return null;
      rest = rest.slice(end.index);
    }
  }
  return null;
}

/** The decoder that a `<meta>` tag's attributes declare, or null. */
function declaredDecoder(attributes: Map<string, string>): TextDecoder | null {
  let label = attributes.get('charset');
  if (label === undefined && attributes.get('http-equiv')?.toLowerCase() === 'content-type') {
    const match = CONTENT_CHARSET.exec(attributes.get('content') ?? '');
    label = match?.[1] ?? match?.[2] ?? match?.[3];
  }
  // The standard's two exceptions: windows-1252 for x-user-defined, and UTF-8 for
  // UTF-16, because a tag that reads as ASCII cannot be in a UTF-16 page.
  if (label?.trim().toLowerCase() === 'x-user-defined') return decoderFor('windows-1252');
  const decoder = decoderFor(label);
  return decoder?.encoding.startsWith('utf-16') ? new TextDecoder() : decoder;
}
