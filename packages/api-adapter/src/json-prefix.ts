/**
 * Reads a JSON object as it arrives, a piece at a time, and says whether what came so far can still be the start
 * of one JSON object (`feed` is true) and whether it is one whole object already (`whole`). A stream of tool
 * arguments is checked with it before each piece goes to a client whose SDK parses every prefix it gets.
 */
export interface JsonObjectPrefixReader {
  /**
   * Reads `text` after what came before and returns how much of it (in UTF-16 units) continues a JSON object. Once
   * a character cannot, the reader is done: it reads nothing more.
   */
  feed(text: string): number;
  /** The text read so far is one whole JSON object (whitespace after it aside). */
  whole(): boolean;
  /** The number or literal still being read at the end of what came so far (its characters end the text), or null. */
  openToken(): string | null;
}

type Expect = 'value' | 'key-or-end' | 'key' | 'colon' | 'after-value' | 'value-or-end' | 'done';
type Container = '{' | '[';

interface ReaderState {
  expect: Expect;
  stack: Container[];
  /** Inside a string: whether it is a key, and the escape being read (`\\` alone, or `u` with the hex digits left). */
  string: { key: boolean; escape: null | 'start' | number } | null;
  /** A number or literal being read. */
  token: string | null;
}

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);
const NUMBER_CHARS = /[-+.eE0-9]/;
const WHOLE_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
// What can still become a number (RFC 8259 section 6): a minus alone, an integer part, then a fraction whose dot
// follows a digit, then an exponent that follows a digit. Not `-.5`, `-e1` or `1.e2`.
const NUMBER_PREFIX = /^-?(?:(?:0|[1-9]\d*)(?:\.\d*)?|(?:0|[1-9]\d*)(?:\.\d+)?[eE][+-]?\d*)?$/;
const LITERALS = ['true', 'false', 'null'];

export function createJsonObjectPrefixReader(): JsonObjectPrefixReader {
  const state: ReaderState = { expect: 'value', stack: [], string: null, token: null };
  let broken = false;

  const afterValue = (s: ReaderState): void => {
    s.expect = s.stack.length === 0 ? 'done' : 'after-value';
  };

  /** Ends the number or literal being read; false when it is not a whole one. */
  const endToken = (s: ReaderState): boolean => {
    const token = s.token!;
    s.token = null;
    if (!(LITERALS.includes(token) || WHOLE_NUMBER.test(token))) return false;
    afterValue(s);
    return true;
  };

  const startValue = (s: ReaderState, ch: string): boolean => {
    if (ch === '{') {
      s.stack.push('{');
      s.expect = 'key-or-end';
      return true;
    }
    if (s.stack.length === 0) return false; // The top level is an object.
    if (ch === '[') {
      s.stack.push('[');
      s.expect = 'value-or-end';
      return true;
    }
    if (ch === '"') {
      s.string = { key: false, escape: null };
      return true;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9') || ch === 't' || ch === 'f' || ch === 'n') {
      s.token = ch;
      return true;
    }
    return false;
  };

  const close = (s: ReaderState, ch: string): boolean => {
    if (ch !== '}' && ch !== ']') return false;
    const open = s.stack.pop();
    if ((ch === '}' && open !== '{') || (ch === ']' && open !== '[')) return false;
    afterValue(s);
    return true;
  };

  const readChar = (s: ReaderState, ch: string): boolean => {
    if (s.string) {
      const str = s.string;
      if (str.escape === 'start') {
        if (ch === 'u') str.escape = 4;
        else if ('"\\/bfnrt'.includes(ch)) str.escape = null;
        else return false;
        return true;
      }
      if (typeof str.escape === 'number') {
        if (!/[0-9a-fA-F]/.test(ch)) return false;
        str.escape = str.escape === 1 ? null : str.escape - 1;
        return true;
      }
      if (ch === '\\') {
        str.escape = 'start';
        return true;
      }
      if (ch === '"') {
        s.string = null;
        if (str.key) s.expect = 'colon';
        else afterValue(s);
        return true;
      }
      return ch >= ' ';
    }
    if (s.token !== null) {
      const literal = LITERALS.find((word) => word.startsWith(s.token!));
      if (literal) {
        if (s.token.length < literal.length) {
          if (literal[s.token.length] !== ch) return false;
          s.token += ch;
          return true;
        }
      } else if (NUMBER_CHARS.test(ch) && NUMBER_PREFIX.test(s.token + ch)) {
        s.token += ch;
        return true;
      }
      if (!endToken(s)) return false;
    }
    if (WHITESPACE.has(ch)) return true;
    switch (s.expect) {
      case 'done':
        return false;
      case 'value':
        return startValue(s, ch);
      case 'value-or-end':
        return ch === ']' ? close(s, ch) : startValue(s, ch);
      case 'key-or-end':
        if (ch === '}') return close(s, ch);
        if (ch !== '"') return false;
        s.string = { key: true, escape: null };
        return true;
      case 'key':
        if (ch !== '"') return false;
        s.string = { key: true, escape: null };
        return true;
      case 'colon':
        if (ch !== ':') return false;
        s.expect = 'value';
        return true;
      case 'after-value':
        if (ch === ',') {
          s.expect = s.stack.at(-1) === '{' ? 'key' : 'value';
          return true;
        }
        return close(s, ch);
    }
  };

  return {
    feed(text) {
      if (broken) return 0;
      let read = 0;
      for (const ch of text) {
        if (!readChar(state, ch)) {
          broken = true;
          return read;
        }
        read += ch.length;
      }
      return read;
    },
    whole() {
      return !broken && state.token === null && state.string === null && state.expect === 'done';
    },
    openToken() {
      return broken ? null : state.token;
    },
  };
}
