/** Keep credential-bearing endpoint URLs out of local RPC diagnostics. */
export function formatRpcErrorForLog(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = message.replace(/\bhttps?:\/\/[^\s"'<>`]+/gi, '[redacted RPC URL]');
  return redacted.length > 500 ? `${redacted.slice(0, 500)}…` : redacted;
}
