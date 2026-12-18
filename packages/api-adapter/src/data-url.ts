import { base64Bytes } from '@antseed/protocol';

export { base64Bytes };

/**
 * The bytes of an inline `data:<kind>/...;base64,` source, or null when
 * `source` is not one (a URL, another media type, or broken base64).
 */
export function inlineMediaBytes(source: unknown, kind: 'video' | 'audio'): Uint8Array | null {
  if (typeof source !== 'string') return null;
  const match = /^data:([a-z]+)\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,]*)*;base64,/i.exec(source.slice(0, 256));
  if (!match || match[1]!.toLowerCase() !== kind) return null;
  return base64Bytes(source.slice(match[0].length));
}
