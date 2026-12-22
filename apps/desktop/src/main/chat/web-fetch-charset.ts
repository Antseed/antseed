// How far into an HTML page its <meta> charset is looked for.
const CHARSET_SCAN_BYTES = 4096;

// A decoder for a charset label, or null when it is missing or unknown.
function decoderFor(label: string | undefined) {
  if (!label) return null;
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

/** Decodes a response the way browsers do: UTF-8 byte order mark, Content-Type charset, the HTML's own `<meta>` charset, then UTF-8. */
export function decodeResponseText(bytes: Uint8Array, contentType: string): string {
  const utf8 = new TextDecoder();
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return utf8.decode(bytes);
  let decoder = decoderFor(/\bcharset\s*=\s*["']?([^\s"';]+)/i.exec(contentType)?.[1]);
  if (!decoder && /html/i.test(contentType)) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, CHARSET_SCAN_BYTES));
    decoder = decoderFor(/<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([^\s"'/>;]+)/i.exec(head)?.[1]);
    // A <meta> readable as ASCII cannot be in a UTF-16 page; browsers read such a page as UTF-8.
    if (decoder?.encoding.startsWith('utf-16')) decoder = null;
  }
  return (decoder ?? utf8).decode(bytes);
}
