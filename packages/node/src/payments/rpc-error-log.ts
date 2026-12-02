/**
 * Replace HTTP(S) URLs in diagnostic text using the caller's display policy. A URL runs to the next
 * space, double quote or angle bracket, characters a URL cannot hold unencoded. Apostrophes and
 * backticks can appear in a path or query, and a key after one must not survive.
 */
export function replaceHttpUrls(text: string, replace: (url: string) => string): string {
  return text.replace(/\bhttps?:\/\/[^\s"<>]+/gi, replace);
}

/** `text` with every HTTP(S) URL replaced whole: an RPC URL can hold a key anywhere, and a fallback's origin alone can be a secret. */
export function redactRpcUrls(text: string): string {
  return replaceHttpUrls(text, () => '[redacted RPC URL]');
}

/** Keep credential-bearing endpoint URLs out of local RPC diagnostics. */
export function formatRpcErrorForLog(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactRpcUrls(message);
  return redacted.length > 500 ? `${redacted.slice(0, 500)}…` : redacted;
}
