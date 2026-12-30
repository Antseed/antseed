/*
 * tokenx's `estimateTokenCount` in one pass over the text, without a string per word. tokenx splits
 * a text into runs of white space, runs of punctuation and words, and counts each by its length and
 * the characters in it. Only numbers and white space differ: here they count by their length too, so
 * the count grows with every text. `pricing.test.ts` checks that all other text gets the same count.
 */

// Kinds of a UTF-16 code unit, by tokenx's own patterns. Words are made of the kinds above PUNCTUATION.
const SPACE = 1;
/** White space outside ASCII, such as a no-break space. */
const WIDE_SPACE = 2;
const PUNCTUATION = 3;
const CJK = 4;
const ACCENTED = 5;
const SLAVIC = 6;
const OTHER = 7;

const PATTERNS: ReadonlyArray<[kind: number, pattern: RegExp]> = [
  [SPACE, /[ \t-\r]/],
  [WIDE_SPACE, /\s/],
  [PUNCTUATION, /[.,!?;(){}[\]<>:/\\|@#$%^&*+=`~_-]/],
  [CJK, /[\u4E00-\u9FFF\u3400-\u4DBF\u3000-\u303F\uFF00-\uFFEF\u30A0-\u30FF\u2E80-\u2EFF\u31C0-\u31EF\u3200-\u32FF\u3300-\u33FF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/],
  [ACCENTED, /[äöüßẞéèêëàâîïôûùüÿçœæáíóúñ]/i],
  [SLAVIC, /[ąćęłńóśźżěščřžýůúďťň]/i],
];

/** White space per token. Shorter runs count nothing, as in tokenx: a space between words, indentation. */
const SPACES_PER_TOKEN = 32;
/** One outside ASCII counts as this many: tokenizers rarely merge those. */
const WIDE_SPACE_WEIGHT = 8;

/** The kind of each code unit, filled as they are met; 0 is not met yet. */
const kinds = new Uint8Array(0x10000);

function classify(code: number): number {
  const char = String.fromCharCode(code);
  return kinds[code] = PATTERNS.find(([, pattern]) => pattern.test(char))?.[0] ?? OTHER;
}

/** The kind of the code unit at `index`; 0 at the end of the text. */
function kindAt(text: string, index: number): number {
  if (index >= text.length) return 0;
  const code = text.charCodeAt(index);
  return kinds[code] || classify(code);
}

export function countTokensFast(text: string): number {
  let tokens = 0;
  let at = 0;
  while (at < text.length) {
    const start = at;
    const first = kindAt(text, at);
    if (first <= WIDE_SPACE) {
      let spaces = 0;
      for (let kind = first; kind === SPACE || kind === WIDE_SPACE; kind = kindAt(text, at)) {
        spaces += kind === SPACE ? 1 : WIDE_SPACE_WEIGHT;
        at += 1;
      }
      tokens += Math.floor(spaces / SPACES_PER_TOKEN);
      continue;
    }
    if (first === PUNCTUATION) {
      do at += 1; while (kindAt(text, at) === PUNCTUATION);
      const length = at - start;
      tokens += length <= 3 ? 1 : Math.ceil(length / 2);
      continue;
    }
    let seen = 0;
    for (let kind = first; kind > PUNCTUATION; kind = kindAt(text, at)) {
      seen |= 1 << kind;
      at += 1;
    }
    const length = at - start;
    if (seen & (1 << CJK)) tokens += codePoints(text, start, at);
    else if (length <= 3) tokens += 1;
    else tokens += Math.ceil(length / (seen & (1 << ACCENTED) ? 3 : seen & (1 << SLAVIC) ? 3.5 : 6));
  }
  return tokens;
}

function codePoints(text: string, start: number, end: number): number {
  let count = 0;
  for (let at = start; at < end; at += (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1) count += 1;
  return count;
}
