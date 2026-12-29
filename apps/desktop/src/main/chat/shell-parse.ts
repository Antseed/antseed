// A shell lexer for the approval policy: it reads a command line the way the
// shell would hand it to programs, so the policy judges the arguments a
// program actually receives rather than the text as written.

export type ShellStage = {
  /** The arguments the program receives, quotes removed. */
  words: string[];
  /**
   * An unquoted `>` or `<`: the shell connects a file, so the program's input,
   * output or (with an option-like file name) arguments differ from `words`.
   */
  redirects: boolean;
  /**
   * A word the shell computes (`$VAR`, a brace, or a glob that can expand to
   * an option), so the program may receive other arguments than `words`.
   */
  expands: boolean;
};

const GLOB_CHARS = '*?[';

/**
 * Splits a command into pipe stages and each stage into the words its program
 * receives, honouring single and double quotes and backslash escapes, so a `|`
 * or a space inside quotes stays part of a word. Returns null for anything
 * whose commands or arguments can't be read off the text: an open quote, a
 * dangling backslash at the end, command or process substitution, a comment,
 * chaining or background (`;`, `&`, `||`), a subshell, a newline or an empty
 * stage.
 */
export function parsePipeline(command: string): ShellStage[] | null {
  if (/[\r\n]/.test(command)) return null;
  const stages: ShellStage[] = [];
  let words: string[] = [];
  let redirects = false;
  let expands = false;
  let word = '';
  let inWord = false;
  let globAtStart = false;
  let hasGlob = false;
  let hasBrace = false;
  let quote: '"' | "'" | null = null;

  const endWord = () => {
    if (!inWord) return;
    if (hasBrace || (hasGlob && (globAtStart || word.startsWith('-')))) expands = true;
    words.push(word);
    word = '';
    inWord = false;
    globAtStart = false;
    hasGlob = false;
    hasBrace = false;
  };
  const endStage = (): boolean => {
    endWord();
    if (words.length === 0) return false;
    stages.push({ words, redirects, expands });
    words = [];
    redirects = false;
    expands = false;
    return true;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? '';
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '`' || (ch === '$' && next === '(')) return null;
      if (ch === '$') expands = true;
      // In double quotes a backslash escapes only `$`, a backtick, `"` and itself.
      if (ch === '\\' && next !== undefined && '$`"\\'.includes(next)) {
        word += next;
        i += 1;
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === '\\') {
      // Outside quotes a backslash makes the next character literal.
      if (next === undefined) return null;
      word += next;
      inWord = true;
      i += 1;
    } else if (/\s/.test(ch)) {
      endWord();
    } else if (ch === '|') {
      if (next === '|' || !endStage()) return null;
    } else if (ch === '>' || ch === '<') {
      if (next === '(') return null;
      endWord();
      redirects = true;
    } else if (';&()`'.includes(ch) || (ch === '#' && !inWord) || (ch === '$' && next === '(')) {
      return null;
    } else {
      if (ch === '$') expands = true;
      if (ch === '{' || ch === '}') hasBrace = true;
      if (GLOB_CHARS.includes(ch)) {
        if (!inWord) globAtStart = true;
        hasGlob = true;
      }
      word += ch;
      inWord = true;
    }
  }
  if (quote || !endStage()) return null;
  return stages;
}
