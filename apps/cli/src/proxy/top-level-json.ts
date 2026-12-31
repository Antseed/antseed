import { parseJsonObject } from '@antseed/api-adapter'

const QUOTE = 0x22
const COMMA = 0x2c
const COLON = 0x3a
const OPEN_BRACKET = 0x5b
const BACKSLASH = 0x5c
const CLOSE_BRACKET = 0x5d
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d

/** The longest a kept field's name can be: `"output"` with every letter escaped. */
const MAX_NAME_BYTES = 38
/** The brackets that close the open ones. Deeper than any reply goes; one that goes deeper is refused. */
const closers = new Uint8Array(1_000)
/** What the name of a kept field can start with: an escape, or its first letter. */
const NAME_STARTS = Buffer.from('\\iso')
const SCALAR = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/

/**
 * The `id` and `store` of a Responses reply too long to parse whole, with its
 * `output` left empty. Every other field is passed over and never copied. Null
 * when it is no such reply (it has no `output` array), was cut off, or has a
 * bracket that doesn't match. Any other error inside a nested value goes unseen.
 */
export function topLevelResponse(body: Uint8Array): Record<string, unknown> | null {
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  /** The JSON of the fields that count; of two with one name the last, as in `JSON.parse`. */
  const kept = new Map<string, string>()
  let at = afterSpace(bytes, 0)
  if (bytes[at] !== OPEN_BRACE) return null
  do {
    const name = afterSpace(bytes, at + 1)
    const nameEnd = bytes[name] === QUOTE ? stringEnd(bytes, name) : 0
    if (!nameEnd) return null
    const colon = afterSpace(bytes, nameEnd)
    if (bytes[colon] !== COLON) return null
    const value = afterSpace(bytes, colon + 1)
    const end = valueEnd(bytes, value)
    if (!end) return null
    const field = keptField(bytes, name, nameEnd)
    if (field) kept.set(field, bytes[value] === OPEN_BRACKET ? '[]' : bytes[value] === OPEN_BRACE ? '{}' : bytes.toString('utf8', value, end))
    at = afterSpace(bytes, end)
  } while (bytes[at] === COMMA)
  if (bytes[at] !== CLOSE_BRACE || afterSpace(bytes, at + 1) !== bytes.length || kept.get('output') !== '[]') return null
  return parseJsonObject(`{${[...kept].map(([field, value]) => `"${field}":${value}`).join()}}`)
}

/** The name at `start` when it is one that counts. */
function keptField(bytes: Buffer, start: number, end: number): string | null {
  if (end - start > MAX_NAME_BYTES || !NAME_STARTS.includes(bytes[start + 1]!)) return null
  const name = bytes.toString('latin1', start + 1, end - 1).replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  return name === 'id' || name === 'store' || name === 'output' ? name : null
}

function afterSpace(bytes: Buffer, start: number): number {
  let at = start
  while (bytes[at] === 0x20 || bytes[at] === 0x0a || bytes[at] === 0x0d || bytes[at] === 0x09) at += 1
  return at
}

/** Where the value at `start` ends (the byte after it); 0 when it doesn't, as in the two below. */
function valueEnd(bytes: Buffer, start: number): number {
  const first = bytes[start]
  if (first === QUOTE) return stringEnd(bytes, start)
  if (first === OPEN_BRACKET || first === OPEN_BRACE) return nestedEnd(bytes, start)
  let end = start
  while (end < bytes.length && bytes[end]! > 0x20 && bytes[end] !== COMMA && bytes[end] !== CLOSE_BRACE) end += 1
  return SCALAR.test(bytes.toString('latin1', start, end)) ? end : 0
}

function stringEnd(bytes: Buffer, start: number): number {
  for (let quote = bytes.indexOf(QUOTE, start + 1); quote >= 0; quote = bytes.indexOf(QUOTE, quote + 1)) {
    let before = quote - 1
    while (before > start && bytes[before] === BACKSLASH) before -= 1
    if ((quote - before) % 2 === 1) return quote + 1
  }
  return 0
}

function nestedEnd(bytes: Buffer, start: number): number {
  let depth = 0
  for (let at = start; at < bytes.length; at += 1) {
    const byte = bytes[at]
    if (byte === QUOTE) {
      const end = stringEnd(bytes, at)
      if (!end) return 0
      at = end - 1
    } else if (byte === OPEN_BRACKET || byte === OPEN_BRACE) {
      if (depth === closers.length) return 0
      closers[depth] = byte === OPEN_BRACKET ? CLOSE_BRACKET : CLOSE_BRACE
      depth += 1
    } else if (byte === CLOSE_BRACKET || byte === CLOSE_BRACE) {
      depth -= 1
      if (closers[depth] !== byte) return 0
      if (depth === 0) return at + 1
    }
  }
  return 0
}
