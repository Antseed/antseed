/** How a token starting at a position ends: complete before `next`, cut by the end of input, or invalid. */
type TokenScan = { kind: 'complete'; next: number } | { kind: 'prefix' } | { kind: 'invalid' };

const PREFIX: TokenScan = { kind: 'prefix' };
const INVALID: TokenScan = { kind: 'invalid' };

/** The JSON literals, by their first character. */
const KEYWORDS: Record<string, string> = { t: 'true', f: 'false', n: 'null' };

function isDigit(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  return code >= 48 && code <= 57;
}

/** An RFC 8259 string from its opening quote at `start`. */
function scanString(text: string, start: number): TokenScan {
  for (let i = start + 1; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '"') return { kind: 'complete', next: i + 1 };
    if (text.charCodeAt(i) < 0x20) return INVALID;
    if (c !== '\\') continue;
    if (++i >= text.length) return PREFIX;
    if (text.charAt(i) !== 'u') {
      if (!'"\\/bfnrt'.includes(text.charAt(i))) return INVALID;
      continue;
    }
    for (let k = 0; k < 4; k++) {
      if (++i >= text.length) return PREFIX;
      if (!/[0-9a-fA-F]/.test(text.charAt(i))) return INVALID;
    }
  }
  return PREFIX;
}

/** An RFC 8259 number from its first character (`-` or a digit) at `start`. */
function scanNumber(text: string, start: number): TokenScan {
  let i = start;
  if (text.charAt(i) === '-' && ++i >= text.length) return PREFIX;
  if (!isDigit(text, i)) return INVALID;
  if (text.charAt(i) === '0') i++;
  else while (isDigit(text, i)) i++;
  if (text.charAt(i) === '.') {
    if (++i >= text.length) return PREFIX;
    if (!isDigit(text, i)) return INVALID;
    while (isDigit(text, i)) i++;
  }
  if (text.charAt(i) === 'e' || text.charAt(i) === 'E') {
    if (text.charAt(i + 1) === '+' || text.charAt(i + 1) === '-') i++;
    if (++i >= text.length) return PREFIX;
    if (!isDigit(text, i)) return INVALID;
    while (isDigit(text, i)) i++;
  }
  return { kind: 'complete', next: i };
}

/**
 * Arguments cut mid-object: a strict prefix of an RFC 8259 JSON object whose root `{` never closed.
 * `toolArgumentsObject` already accepted every complete object, so this sees only rejected
 * arguments and checks them in one pass, without parsing them again.
 */
export function isTruncatedJsonObjectPrefix(args: unknown): boolean {
  if (typeof args !== 'string') return false;
  const stack: string[] = [];
  let state: 'value' | 'first-value' | 'key' | 'first-key' | 'colon' | 'after' = 'value';
  // Every token cut by the end of input is a prefix: the root object is still open there.
  for (let i = 0; i < args.length; i++) {
    const c = args.charAt(i);
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue;
    if (!stack.length && (state !== 'value' || c !== '{')) return false;
    if (c === '}' || c === ']') {
      const closable = state === 'after' || state === 'first-key' || state === 'first-value';
      if (!closable || stack.pop() !== (c === '}' ? '{' : '[')) return false;
      state = 'after';
      continue;
    }
    if (state === 'first-key') state = 'key';
    else if (state === 'first-value') state = 'value';
    if (state === 'after' || state === 'colon') {
      if (c !== (state === 'after' ? ',' : ':')) return false;
      state = state === 'colon' || stack.at(-1) === '[' ? 'value' : 'key';
      continue;
    }
    if (state === 'key' && c !== '"') return false;
    if (c === '{' || c === '[') {
      stack.push(c);
      state = c === '{' ? 'first-key' : 'first-value';
      continue;
    }
    if (c === '"' || c === '-' || isDigit(args, i)) {
      const scan = c === '"' ? scanString(args, i) : scanNumber(args, i);
      if (scan.kind !== 'complete') return scan.kind === 'prefix';
      // The loop steps onto the character after the token.
      i = scan.next - 1;
    } else {
      const word = Object.hasOwn(KEYWORDS, c) ? KEYWORDS[c] : undefined;
      if (!word) return false;
      for (let k = 1; k < word.length; k++) {
        if (i + k >= args.length) return true;
        if (args.charAt(i + k) !== word.charAt(k)) return false;
      }
      i += word.length - 1;
    }
    state = state === 'key' ? 'colon' : 'after';
  }
  return stack.length > 0;
}
