/**
 * A response's body, or null once it passes `maxBytes`: the body is read in
 * chunks and the read cancelled at the limit, whatever Content-Length says. A
 * body that fails to arrive throws.
 */
export async function readBounded(response: Response, maxBytes: number): Promise<Buffer | null> {
  // Content-Length counts the bytes as sent: only an unencoded body is read as long as it says.
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  const length = !encoding || encoding === 'identity' ? Number(response.headers.get('content-length')) : NaN;
  if (!response.body || (Number.isFinite(length) && length > maxBytes)) {
    await response.body?.cancel();
    return response.body ? null : Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
