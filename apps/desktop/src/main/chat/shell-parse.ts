// A shell lexer for the approval policy: it reads a command line the way the
// shell would hand it to programs, so the policy judges the arguments a
// program actually receives rather than the text as written.

export type ShellStage = {
  /**
   * The stage's words as tokens, quotes and escapes decoded. They are the
   * program's final argv only when none of the three flags below is set:
   * `redirects` (a redirect target is not an argument, and `2>f` leaves `2`
   * here), `expands` (the shell computes a word's value) and `globs` (the
   * shell may turn a word into any number of file names).
   */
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
  /**
   * Any unquoted `*`, `?` or `[`: the shell may replace the word with any
   * number of file names, so the argument count is unknown even when no name
   * can look like an option (`src/*`).
   */
  globs: boolean;
};

const GLOB_CHARS = '*?[';

// Characters that end the command or start one the lexer does not follow,
// when unquoted: chaining and background (`;`, `&`, so also `&&`, `&>`, `>&`,
// `|&`), subshells and extglobs (`(`, `)`), and backtick command substitution.
const UNQUOTED_STOP_CHARS = new Set([';', '&', '(', ')', '`']);

/**
 * Splits a command into pipe stages and each stage into the words its program
 * receives, following bash's quoting: single quotes keep everything, double
 * quotes keep all but `$`, a backtick and `\`, and an unquoted backslash makes
 * the next character literal. Only a space or a tab separates words. Returns
 * null for anything whose commands or arguments can't be read off the text:
 *
 * - command, process or arithmetic substitution (a backtick, `$(`, `$((`,
 *   `<(`, `>(`) outside single quotes;
 * - ANSI-C or locale quoting (`$'…'`, `$"…"`), whose escapes this lexer does
 *   not decode;
 * - chaining or background in any form (`;`, `&`, `&&`, `||`, `&>`, `|&`),
 *   subshells and groups with `(`/`)`, a comment;
 * - a newline, a carriage return or a NUL anywhere (so no here-doc and no
 *   line continuation), an open quote, a dangling backslash, an empty stage.
 *
 * What it keeps but flags: any redirect (`<`, `>`, `>>`, `2>file`, here-string
 * `<<<`) sets `redirects`; a `$` outside single quotes (parameter expansion,
 * `${x:=…}` included), a brace, or a glob that can expand to an option sets
 * `expands`; any glob sets `globs`. The policy never auto-allows or saves a
 * stage with `redirects` or `expands`, nor a git stage with `globs`. A tilde
 * expands to a directory path, which can't become an option, and a
 * non-interactive shell does no history (`!`) expansion, so both stay literal.
 */
export function parsePipeline(command: string): ShellStage[] | null {
  if (/[\r\n\0]/.test(command)) return null;
  const stages: ShellStage[] = [];
  let words: string[] = [];
  let redirects = false;
  let expands = false;
  let globs = false;
  let word = '';
  let inWord = false;
  let globAtStart = false;
  let hasGlob = false;
  let quote: '"' | "'" | null = null;

  const endWord = () => {
    if (!inWord) return;
    if (hasGlob && (globAtStart || word.startsWith('-'))) expands = true;
    if (hasGlob) globs = true;
    words.push(word);
    word = '';
    inWord = false;
    globAtStart = false;
    hasGlob = false;
  };
  const endStage = (): boolean => {
    endWord();
    if (words.length === 0) return false;
    stages.push({ words, redirects, expands, globs });
    words = [];
    redirects = false;
    expands = false;
    globs = false;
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
    if (ch === '$' && (next === "'" || next === '"')) {
      return null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === '\\') {
      // Outside quotes a backslash makes the next character literal.
      if (next === undefined) return null;
      word += next;
      inWord = true;
      i += 1;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '|') {
      if (next === '|' || !endStage()) return null;
    } else if (ch === '>' || ch === '<') {
      if (next === '(') return null;
      endWord();
      redirects = true;
    } else if (UNQUOTED_STOP_CHARS.has(ch) || (ch === '#' && !inWord) || (ch === '$' && next === '(')) {
      return null;
    } else {
      if (ch === '$') expands = true;
      // Brace expansion can turn the word into several.
      if (ch === '{' || ch === '}') expands = true;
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

/**
 * A stage whose program and arguments are exactly its words: no redirect, no
 * word the shell computes, and no `NAME=value` prefix that sets the program's
 * environment (`PATH`, `LD_PRELOAD`, `GIT_*` and the like).
 */
export function isSimpleStage(stage: ShellStage): boolean {
  const [program = ''] = stage.words;
  return !stage.redirects && !stage.expands && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(program);
}

/** `--type=bool` -> `--type`. An option written without `=` takes its value from the next word. */
export function optionName(word: string): string {
  return word.split('=', 1)[0] ?? word;
}
