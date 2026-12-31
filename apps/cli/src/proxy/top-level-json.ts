import { parseJsonObject } from '@antseed/api-adapter'

const QUOTE = 0x22
const BACKSLASH = 0x5c

/**
 * The fields of a JSON object too long to parse whole, with every array and
 * object among them left empty: what those hold is passed over and never
 * copied. Null when it is no JSON object, or was cut off; an error inside a
 * nested value goes unseen.
 */
export function topLevelJson(body: Uint8Array): Record<string, unknown> | null {
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  const kept: Buffer[] = []
  let keptTo = 0
  let depth = 0
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at]
    if (byte === QUOTE) {
      at = stringEnd(bytes, at)
      if (at < 0) return null
    } else if (byte === 0x5b /* [ */ || byte === 0x7b /* { */) {
      depth += 1
      if (depth === 2) kept.push(bytes.subarray(keptTo, at + 1))
    } else if (byte === 0x5d /* ] */ || byte === 0x7d /* } */) {
      depth -= 1
      if (depth < 0) return null
      if (depth === 1) keptTo = at
    }
  }
  return depth === 0 ? parseJsonObject(Buffer.concat([...kept, bytes.subarray(keptTo)])) : null
}

/** Where the string that opens at `start` closes; -1 when it doesn't. */
function stringEnd(bytes: Buffer, start: number): number {
  let end = start
  for (;;) {
    end = bytes.indexOf(QUOTE, end + 1)
    let before = end - 1
    while (before > start && bytes[before] === BACKSLASH) before -= 1
    if (end < 0 || (end - before) % 2 === 1) return end
  }
}
