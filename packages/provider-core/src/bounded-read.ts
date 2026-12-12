/**
 * A response's body, or null once it passes `maxBytes`: the body is read in
 * chunks and the read cancelled at the limit, whatever Content-Length says. A
 * body that fails to arrive throws.
 */
export async function readBounded(response: Response, maxBytes: number): Promise<Buffer | null> {
  // Content-Length counts the bytes as sent: only an unencoded body is read as long as it says.
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  const length = !encoding || encoding === 'identity' ? Number(response.headers.get('content-length')) : NaN;
  if (!response.body) return Buffer.alloc(0);
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body.cancel();
    return null;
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

/**
 * A response's JSON object, or null when its body passes `maxBytes`, is not JSON, or is not an object. A body that fails
 * to arrive throws.
 */
export async function readJsonObject(response: Response, maxBytes: number): Promise<Record<string, unknown> | null> {
  const body = await readBounded(response, maxBytes);
  return body ? jsonObject(body) : null;
}

/** The JSON object in `body`, or null when it is not JSON or not an object. */
export function jsonObject(body: Buffer): Record<string, unknown> | null {
  try {
    return asJsonObject(JSON.parse(body.toString('utf8')) as unknown);
  } catch {
    return null;
  }
}

/** `value` when it is a JSON object (not null, not an array), else null. */
export function asJsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
