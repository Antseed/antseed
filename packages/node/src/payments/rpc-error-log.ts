/**
 * Replace HTTP(S) URLs in diagnostic text using the caller's display policy. A URL runs to the next
 * space, double quote, angle bracket or backtick: an apostrophe is valid in a path, and a key after
 * it must not survive.
 */
export function replaceHttpUrls(text: string, replace: (url: string) => string): string {
  return text.replace(/\bhttps?:\/\/[^\s"<>`]+/gi, replace);
}

/** Keep credential-bearing endpoint URLs out of local RPC diagnostics. */
export function formatRpcErrorForLog(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = replaceHttpUrls(message, () => '[redacted RPC URL]');
  return redacted.length > 500 ? `${redacted.slice(0, 500)}…` : redacted;
}
