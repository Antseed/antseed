/**
 * JSON for security decisions: `JSON.parse` keeps the last of two equal keys, so a checker and the
 * program it checks can read different values from the same text. This rejects that text instead.
 *
 * The same file is in packages/antseed-verifier/src and packages/node/src/verification, because the
 * verifier has no internal dependencies; `strict-json.test.ts` in node checks that they are equal.
 */

export const STRICT_JSON_MAX_DEPTH = 64

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const WHITESPACE: ReadonlySet<string> = new Set([' ', '\t', '\n', '\r'])

/** Text that is JSON but that this parser refuses. */
export class StrictJsonError extends SyntaxError {}

/** The index of the quote that closes the string opened at `start`, in text already known to be JSON. */
function stringEnd(text: string, start: number): number {
  let end = start
  for (;;) {
    end = text.indexOf('"', end + 1)
    let backslashes = 0
    while (text[end - 1 - backslashes] === '\\') backslashes += 1
    if (backslashes % 2 === 0) return end
  }
}

/**
 * Parse RFC 8259 JSON. Throws on anything `JSON.parse` rejects (trailing tokens included), an object
 * with a repeated key (compared unescaped, at any depth), more than 64 nested levels, and the keys
 * `__proto__`, `constructor` and `prototype`.
 */
export function parseStrictJson(text: string): unknown {
  const value: unknown = JSON.parse(text)
  // The text is JSON from here on, so a string followed by a colon is an object key.
  const open: (Set<string> | null)[] = []
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (char === '{' || char === '[') {
      open.push(char === '{' ? new Set() : null)
      if (open.length > STRICT_JSON_MAX_DEPTH) throw new StrictJsonError(`JSON is nested more than ${STRICT_JSON_MAX_DEPTH} levels deep`)
    } else if (char === '}' || char === ']') {
      open.pop()
    } else if (char === '"') {
      const end = stringEnd(text, i)
      let next = end + 1
      while (WHITESPACE.has(text[next] ?? '')) next += 1
      if (text[next] === ':') {
        const key = JSON.parse(text.slice(i, end + 1)) as string
        if (FORBIDDEN_KEYS.has(key)) throw new StrictJsonError(`JSON has the forbidden key "${key}"`)
        const keys = open.at(-1)!
        if (keys.has(key)) throw new StrictJsonError(`JSON repeats the key ${JSON.stringify(key.slice(0, 64))}`)
        keys.add(key)
      }
      i = end
    }
  }
  return value
}
