import path from 'node:path';
import type { ChatPermissionMode, ToolApprovalRequest } from './permissions.js';

const RISKY_TOOLS = new Set(['bash', 'edit', 'write', 'start_dev_server', 'web_fetch']);
const AUTO_ALLOWED_TOOL_PERMISSION_KEYS = new Set(['bash:read', 'bash:git-read']);

type BashPermissionClass = {
  key: string;
  label: string;
  title: string;
  alwaysAllowLabel: string;
  canAlwaysAllow: boolean;
};

/**
 * The tool permissions a run gets: the model's saved mode, which only the
 * request can lower. A request can't raise it: the renderer's value may come
 * from another chat that was on screen when a held send went out.
 */
export function effectivePermissionMode(saved: ChatPermissionMode, requested: ChatPermissionMode | null): ChatPermissionMode {
  return requested === 'manual' ? 'manual' : saved;
}

export function requiresToolApproval(mode: ChatPermissionMode, toolName: string): boolean {
  return mode === 'manual' && RISKY_TOOLS.has(toolName);
}

export function isToolPermissionAutoAllowed(permissionKey: string): boolean {
  return AUTO_ALLOWED_TOOL_PERMISSION_KEYS.has(permissionKey);
}

/**
 * Whether a tool call runs without a prompt: its class is auto-allowed, or the
 * user saved "always allow" for it. A saved grant counts only for a class that
 * can be always-allowed, so a class that always asks (`bash:sensitive`,
 * `bash:other`) asks even when a grant for its key exists.
 */
export async function isToolCallPreapproved(
  approval: Pick<ToolApprovalRequest, 'permissionKey' | 'canAlwaysAllow'>,
  isSavedForModel: (permissionKey: string) => Promise<boolean>,
): Promise<boolean> {
  if (isToolPermissionAutoAllowed(approval.permissionKey)) return true;
  return approval.canAlwaysAllow && await isSavedForModel(approval.permissionKey);
}

function hasScope(scopeId: string | null | undefined): boolean {
  return Boolean(scopeId?.trim());
}

function scopeSuffix(scopeId: string | null | undefined): string {
  return hasScope(scopeId) ? 'for this model' : 'once';
}

function hasShellWriteOperator(command: string): boolean {
  return /(^|[^<>])>{1,2}([^>]|$)|\btee\b/.test(command);
}

function isSensitiveShellCommand(command: string): boolean {
  return [
    /\bsudo\b/,
    /\bsu(?:do)?\s+-/,
    /\brm\s+(?:-[^\n\s]*[rf][^\n\s]*\s+){1,}/,
    /\b(?:chmod|chown|chgrp|kill|killall|pkill|dd|mkfs|mount|umount|diskutil|launchctl|crontab)\b/,
    /\bgit\s+(?:reset\s+--hard|clean\s+-[^\n\s]*f|push\s+--force(?:-with-lease)?|checkout\s+-f)\b/,
    /\b(?:security|codesign|spctl|xattr)\b/,
  ].some((pattern) => pattern.test(command));
}

function isNetworkShellCommand(command: string): boolean {
  return /\b(?:curl|wget|ssh|scp|rsync|nc|netcat|telnet|ftp|sftp)\b/.test(command);
}

// `--type=bool` -> `--type`. An option written without `=` takes its value
// from the next word.
function optionName(word: string): string {
  return word.split('=', 1)[0] ?? word;
}

// find predicates that run a program, delete or write a file.
const FIND_UNSAFE_PREDICATES = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls',
]);

// ripgrep options that run another program.
const RG_PROGRAM_OPTIONS = new Set(['--pre', '--hostname-bin']);

// sed options that only change how it reads and prints: short flags that may
// be combined (`-nE`), and their long names. `-e`/`--expression` take a script.
const SED_SHORT_FLAGS = 'nErszu';
const SED_LONG_FLAGS = new Set([
  '--quiet', '--silent', '--regexp-extended', '--separate', '--null-data',
  '--zero-terminated', '--unbuffered', '--posix', '--debug', '--sandbox',
]);
// sed commands that only print, delete from the output or move text between
// the pattern and hold spaces. `s` and `y` are parsed on their own; `w`, `W`,
// `e`, `r`, `R` and every other command are not read-only (or not known).
const SED_PRINT_COMMANDS = 'pPdDqQ=lnNgGhHxz';

// The script of a read-only sed: `[addr[,addr]][!]cmd` separated by `;`, with
// `s///` and `y///` flags that never write (`w`) or run (`e`) anything.
function isReadOnlySedScript(script: string): boolean {
  let i = 0;
  let depth = 0;
  // Reads up to and past the closing delimiter of a regex or replacement.
  const skipDelimited = (delim: string): boolean => {
    while (i < script.length) {
      const ch = script[i];
      if (ch === '\\') {
        i += 2;
      } else if (ch === delim) {
        i += 1;
        return true;
      } else {
        i += 1;
      }
    }
    return false;
  };
  const skipDigits = () => {
    while (/[0-9]/.test(script[i] ?? '')) i += 1;
  };
  const skipSpaces = () => {
    while (/\s/.test(script[i] ?? '')) i += 1;
  };
  // An address, if one starts here; false when it is malformed.
  const skipAddress = (): boolean => {
    const ch = script[i] ?? '';
    if (/[0-9]/.test(ch)) {
      skipDigits();
      if (script[i] === '~') {
        i += 1;
        skipDigits();
      }
    } else if (ch === '$') {
      i += 1;
    } else if (ch === '/' || ch === '\\') {
      const delim = ch === '/' ? '/' : script[i + 1] ?? '';
      if (!delim || delim === '\\') return false;
      i += ch === '/' ? 1 : 2;
      if (!skipDelimited(delim)) return false;
      while (/[IM]/.test(script[i] ?? '')) i += 1;
    }
    return true;
  };

  while (i < script.length) {
    skipSpaces();
    if (script[i] === ';') {
      i += 1;
      continue;
    }
    if (i >= script.length) break;
    if (!skipAddress()) return false;
    skipSpaces();
    if (script[i] === ',') {
      i += 1;
      skipSpaces();
      if (script[i] === '+' || script[i] === '~') {
        i += 1;
        skipDigits();
      } else if (!skipAddress()) {
        return false;
      }
    }
    skipSpaces();
    if (script[i] === '!') i += 1;
    skipSpaces();
    const command = script[i] ?? '';
    i += 1;
    if (command === '{') {
      depth += 1;
      continue;
    }
    if (command === '}') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (command === 's' || command === 'y') {
      const delim = script[i] ?? '';
      if (!delim || delim === '\\' || /\s/.test(delim)) return false;
      i += 1;
      if (!skipDelimited(delim) || !skipDelimited(delim)) return false;
      if (command === 's') {
        while (/[gpiImM0-9]/.test(script[i] ?? '')) i += 1;
      }
    } else if (command && SED_PRINT_COMMANDS.includes(command)) {
      if ('qQl'.includes(command)) {
        skipSpaces();
        skipDigits();
      }
    } else {
      return false;
    }
    skipSpaces();
    // A command ends at `;`, `}` or the end of the script.
    if (i < script.length && script[i] !== ';' && script[i] !== '}') return false;
  }
  return depth === 0;
}

// sed reads when it takes only print options (no `-i`/`--in-place` in any
// spelling, no `-f` script file) and every script is a read-only script.
function isReadOnlySedInvocation(args: string[]): boolean {
  const words = [...args];
  const scripts: string[] = [];
  const operands: string[] = [];
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    if (word === '--') {
      operands.push(...words);
      break;
    }
    if (word === '--expression') {
      const script = words.shift();
      if (script === undefined) return false;
      scripts.push(script);
    } else if (word.startsWith('--expression=')) {
      scripts.push(word.slice('--expression='.length));
    } else if (word.startsWith('--')) {
      if (!SED_LONG_FLAGS.has(word)) return false;
    } else if (word.startsWith('-') && word.length > 1) {
      const cluster = word.slice(1);
      const scriptAt = cluster.indexOf('e');
      const flags = scriptAt === -1 ? cluster : cluster.slice(0, scriptAt);
      if (![...flags].every((flag) => SED_SHORT_FLAGS.includes(flag))) return false;
      if (scriptAt !== -1) {
        const script = cluster.slice(scriptAt + 1) || words.shift();
        if (script === undefined) return false;
        scripts.push(script);
      }
    } else {
      operands.push(word);
    }
  }
  if (scripts.length === 0) {
    const script = operands.shift();
    if (script === undefined) return false;
    scripts.push(script);
  }
  return scripts.every(isReadOnlySedScript);
}

// awk reads when it takes only `-F` and `-v` and its program has no pipe, no
// output redirect, no `system()`, no `getline` and no gawk `@load`/`@include`.
function isReadOnlyAwkInvocation(args: string[]): boolean {
  const words = [...args];
  let program: string | undefined;
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    if (word === '--') {
      program = words.shift();
      break;
    }
    if (word === '-F' || word === '-v') {
      if (words.shift() === undefined) return false;
    } else if (/^-[Fv]./.test(word)) {
      continue;
    } else if (word.startsWith('-')) {
      return false;
    } else {
      program = word;
      break;
    }
  }
  return program !== undefined && !/[|>@]|\bsystem\b|\bgetline\b/.test(program);
}

// The read-only shell commands, each with the check its arguments must pass.
// The rest only read and print.
const READ_ONLY_SHELL_COMMANDS = new Map<string, (args: string[]) => boolean>([
  ['pwd', () => true],
  ['ls', () => true],
  ['cat', () => true],
  ['head', () => true],
  ['tail', () => true],
  ['wc', () => true],
  ['echo', () => true],
  ['printf', () => true],
  ['which', () => true],
  ['whereis', () => true],
  ['type', () => true],
  ['grep', () => true],
  ['rg', (args) => !args.some((word) => RG_PROGRAM_OPTIONS.has(optionName(word)))],
  ['find', (args) => !args.some((word) => FIND_UNSAFE_PREDICATES.has(word))],
  ['sed', isReadOnlySedInvocation],
  ['awk', isReadOnlyAwkInvocation],
]);

type ShellStage = {
  /** The stage as written, for the checks that read its text. */
  text: string;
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

// Splits a command into pipe stages and each stage into the words its program
// receives, honouring single and double quotes and backslash escapes, so a `|`
// or a space inside quotes stays part of a word. Returns null for anything
// whose commands or arguments can't be read off the text: an open quote, a
// dangling backslash at the end, command or process substitution, a comment,
// chaining or background (`;`, `&`, `||`), a subshell, a newline or an empty
// stage. Such a command is never auto-allowed or saved; it asks every time.
function parsePipeline(command: string): ShellStage[] | null {
  if (/[\r\n]/.test(command)) return null;
  const stages: ShellStage[] = [];
  let stageStart = 0;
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
  const endStage = (end: number): boolean => {
    endWord();
    if (words.length === 0) return false;
    stages.push({ text: command.slice(stageStart, end).trim(), words, redirects, expands });
    stageStart = end + 1;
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
      if (next === '|' || !endStage(i)) return null;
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
  if (quote || !endStage(command.length)) return null;
  return stages;
}

// A stage whose program and arguments are exactly its words: no redirect, no
// word the shell computes, and no `NAME=value` prefix that sets the program's
// environment (`PATH`, `LD_PRELOAD`, `GIT_*` and the like).
function isSimpleStage(stage: ShellStage): boolean {
  const [program = ''] = stage.words;
  return !stage.redirects && !stage.expands && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(program);
}

// A read-only shell command, judged on the arguments it receives, so a quoted
// or escaped spelling (`-ex'ec'`, `--in\-place`) gets the same answer. The
// program is named exactly: `./cat` or `CAT` is another program.
function isReadOnlyStage(stage: ShellStage): boolean {
  const [program = '', ...args] = stage.words;
  const isRead = READ_ONLY_SHELL_COMMANDS.get(program);
  return isSimpleStage(stage) && isRead !== undefined && isRead(args);
}

// The one read-only pipeline check for shell and git commands: the first stage
// passes its own check and every later stage the plain read check, so
// `grep foo file | wc -l` and `git log | head` auto-allow while a pipe into
// `sh`, `node` and the like does not.
function isReadOnlyPipeline(stages: ShellStage[], isReadOnlyFirstStage: (stage: ShellStage) => boolean): boolean {
  const [first, ...rest] = stages;
  return first !== undefined && isReadOnlyFirstStage(first) && rest.every(isReadOnlyStage);
}

const GIT_CONFIG_READ_FLAGS = new Set([
  '--global', '--system', '--local', '--worktree', '--includes', '--no-includes',
  '--show-origin', '--show-scope', '--name-only', '--null', '-z',
  '--bool', '--int', '--bool-or-int', '--path', '--expiry-date',
  // Options of the `git config get` subcommand.
  '--all', '--regexp', '--show-names',
]);
// Options that take the next word as their value unless written `--opt=value`.
const GIT_CONFIG_VALUE_OPTIONS = new Set(['--file', '-f', '--blob', '--type', '--default', '--value', '--url']);
type PositionalCount = { min: number; max: number };
const GIT_CONFIG_READ_SUBCOMMANDS = new Map<string, PositionalCount>([
  ['get', { min: 1, max: 1 }],
  ['list', { min: 0, max: 0 }],
]);
// Read modes and how many positionals (key, value pattern or URL) each takes.
const GIT_CONFIG_READ_MODES = new Map<string, PositionalCount>([
  ['--get', { min: 1, max: 2 }],
  ['--get-all', { min: 1, max: 2 }],
  ['--get-regexp', { min: 1, max: 2 }],
  ['--get-urlmatch', { min: 2, max: 2 }],
  ['--list', { min: 0, max: 0 }],
  ['-l', { min: 0, max: 0 }],
]);

// `git config` reads when every option comes before the positionals and is a
// read mode, a scope or a format option, and the positionals fit the mode: a
// plain `git config <key>` reads, while a second word after the key is the
// value it writes (git takes `git config core.pager --get` as a write).
function isGitConfigRead(args: string[]): boolean {
  const words = [...args];
  const subcommand = GIT_CONFIG_READ_SUBCOMMANDS.get(words[0] ?? '');
  if (subcommand) words.shift();
  let mode = subcommand ?? { min: 1, max: 1 };
  while (words[0]?.startsWith('-')) {
    const option = words.shift() ?? '';
    const readMode = subcommand ? undefined : GIT_CONFIG_READ_MODES.get(option);
    if (readMode) {
      mode = readMode;
    } else if (GIT_CONFIG_VALUE_OPTIONS.has(optionName(option))) {
      if (!option.includes('=')) words.shift();
    } else if (!GIT_CONFIG_READ_FLAGS.has(option)) {
      return false;
    }
  }
  return words.length >= mode.min
    && words.length <= mode.max
    && words.every((word) => !word.startsWith('-'));
}

const GIT_BRANCH_LIST_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current',
  '--color', '--no-color', '--column', '--no-column', '-i', '--ignore-case', '--omit-empty',
]);
const GIT_BRANCH_COMMIT_FILTERS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at']);
const GIT_BRANCH_VALUE_OPTIONS = new Set(['--sort', '--format']);

// `git branch` reads only in list mode: listing flags, an optional commit after
// a filter such as `--merged`, and name patterns only after `--list`/`-l`.
// Any other word creates, deletes, renames or sets up a branch.
function isGitBranchList(args: string[]): boolean {
  const words = [...args];
  let listMode = false;
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    const hasValue = word.includes('=');
    if (word === '--list' || word === '-l') {
      listMode = true;
    } else if (GIT_BRANCH_COMMIT_FILTERS.has(optionName(word))) {
      if (!hasValue && words[0] !== undefined && !words[0].startsWith('-')) words.shift();
    } else if (GIT_BRANCH_VALUE_OPTIONS.has(optionName(word))) {
      if (!hasValue) words.shift();
    } else if (!GIT_BRANCH_LIST_FLAGS.has(word) && !(listMode && !word.startsWith('-'))) {
      return false;
    }
  }
  return true;
}

// The `git remote` actions that read, and the options each one takes.
const GIT_REMOTE_READ_ACTION_OPTIONS = new Map<string, ReadonlySet<string>>([
  ['get-url', new Set(['--push', '--all'])],
  ['show', new Set(['-n'])],
]);

// `git remote` reads as `git remote [-v]`, `git remote show <name>` and
// `git remote get-url [--push|--all] <name>`; add, set-url, remove, rename,
// prune and the rest change the remotes.
function isGitRemoteRead(args: string[]): boolean {
  const [action, ...rest] = args;
  if (action === undefined) return true;
  if (action === '-v' || action === '--verbose') return rest.length === 0;
  const options = GIT_REMOTE_READ_ACTION_OPTIONS.get(action);
  if (!options) return false;
  const names = rest.filter((word) => !options.has(word));
  return names.length >= 1 && names.every((word) => !word.startsWith('-'));
}

const READ_ONLY_GIT_SUBCOMMANDS = new Map<string, (args: string[]) => boolean>([
  ['status', () => true],
  ['diff', () => true],
  ['log', () => true],
  ['show', () => true],
  ['rev-parse', () => true],
  ['ls-files', () => true],
  ['branch', isGitBranchList],
  ['remote', isGitRemoteRead],
  ['config', isGitConfigRead],
]);

// Options of read-only subcommands that write a file (`--output`) or run a
// configured diff program (`--ext-diff`). Git accepts no abbreviation of them.
const GIT_FILE_OR_PROGRAM_OPTIONS = new Set(['--output', '--ext-diff']);

// A plain `git <read-only subcommand>`, judged on the arguments git receives:
// no env or `-c` before it (those can set a pager, an external diff or another
// program git runs), no shell redirect or computed word, none of the options
// above, and `branch`, `remote` and `config` only in a form that reads.
function isReadOnlyGitStage(stage: ShellStage): boolean {
  const [program, subcommand = '', ...args] = stage.words;
  if (program !== 'git' || !isSimpleStage(stage)) return false;
  const isRead = READ_ONLY_GIT_SUBCOMMANDS.get(subcommand);
  return isRead !== undefined
    && !args.some((word) => GIT_FILE_OR_PROGRAM_OPTIONS.has(optionName(word)))
    && isRead(args);
}

// Global options a "git changes" grant may cover. `-c`, `--config-env`,
// `--exec-path`, `--git-dir` and the rest can point git at another program or
// another repository's config, so they ask every time.
const GIT_CHANGE_GLOBAL_FLAGS = new Set(['--no-pager', '-P', '--no-optional-locks']);

// A git change the user can save a grant for: one simple git command (the
// caller has checked there is no pipe, chain, redirect or computed word) with
// a subcommand and only the global options above or `-C <dir>`.
function isGitChangeStage(stage: ShellStage): boolean {
  const [program, ...args] = stage.words;
  if (program !== 'git') return false;
  for (let word = args.shift(); word !== undefined; word = args.shift()) {
    if (word === '-C') {
      if (args.shift() === undefined) return false;
    } else if (!word.startsWith('-')) {
      return true;
    } else if (!GIT_CHANGE_GLOBAL_FLAGS.has(word)) {
      return false;
    }
  }
  return false;
}

// Programs that run another command given as their arguments or read a script,
// so their own name says nothing about what runs. They ask every time.
const COMMAND_RUNNERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'env', 'exec', 'eval', 'command', 'builtin',
  'source', '.', 'xargs', 'nohup', 'nice', 'time', 'timeout', 'watch', 'script', 'parallel',
]);

function isFileChangingShellCommand(command: string): boolean {
  return hasShellWriteOperator(command)
    || /\b(?:mv|cp|mkdir|touch|install|ln|python|python3|node|npm|pnpm|yarn|bun)\b/.test(command);
}

// Always asks: it can't be saved, and a saved grant never covers it.
function otherShellCommand(scopeId?: string | null): BashPermissionClass {
  return {
    key: 'bash:other',
    label: 'other shell commands',
    title: 'Allow shell command?',
    alwaysAllowLabel: `Always allow shell commands ${scopeSuffix(scopeId)}`,
    canAlwaysAllow: false,
  };
}

function networkShellCommand(scopeId?: string | null): BashPermissionClass {
  return {
    key: 'bash:network',
    label: 'network shell commands',
    title: 'Allow network shell command?',
    alwaysAllowLabel: `Always allow network commands ${scopeSuffix(scopeId)}`,
    canAlwaysAllow: hasScope(scopeId),
  };
}

// A git remote reached over ssh: an `ssh://` (or `git+ssh://`) URL or the
// scp-like `user@host:path`, which git also takes as ssh. (Without `user@` it
// reads the same as a refspec such as `main:main`, so that form is not caught.)
function isGitSshRemote(word: string): boolean {
  return /^(?:git\+ssh|ssh\+git|ssh):\/\//i.test(word) || /^[\w.+-]+@[\w.-]+:(?!\/\/)/.test(word);
}

// The order matters: a class that auto-allows needs every pipe stage proven
// read-only, and a class the user can save ("always allow") is returned only
// for one simple command whose program and arguments are all known. Anything
// else (a pipeline with a non-read stage, chaining, a redirect, a computed
// word, an env prefix, a command runner) asks every time.
function classifyBashCommand(command: string, scopeId?: string | null): BashPermissionClass {
  const normalized = command.trim().toLowerCase();
  const canAlwaysAllow = hasScope(scopeId);

  if (isSensitiveShellCommand(normalized)) {
    return {
      key: 'bash:sensitive',
      label: 'sensitive shell commands',
      title: 'Allow sensitive shell command?',
      alwaysAllowLabel: 'Always allow sensitive shell commands',
      canAlwaysAllow: false,
    };
  }

  // The original text: program names, git subcommands and options are case-sensitive.
  const stages = parsePipeline(command);
  if (!stages) return otherShellCommand(scopeId);

  if (isReadOnlyPipeline(stages, isReadOnlyGitStage)) {
    return {
      key: 'bash:git-read',
      label: 'read-only git commands',
      title: 'Allow read-only git command?',
      alwaysAllowLabel: `Always allow read-only git ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  if (isReadOnlyPipeline(stages, isReadOnlyStage)) {
    return {
      key: 'bash:read',
      label: 'read-only shell commands',
      title: 'Allow read-only shell command?',
      alwaysAllowLabel: `Always allow read-only shell ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  const [stage] = stages;
  if (stages.length !== 1 || !stage || !isSimpleStage(stage)) return otherShellCommand(scopeId);
  const program = path.basename(stage.words[0] ?? '').toLowerCase();
  if (COMMAND_RUNNERS.has(program)) return otherShellCommand(scopeId);

  if (program === 'git') {
    if (!isGitChangeStage(stage)) return otherShellCommand(scopeId);
    // A git command that runs ssh (an `ssh://` or `user@host:path` remote)
    // stays a network command, as it was before git changes had their own class.
    if (isNetworkShellCommand(normalized) || stage.words.some(isGitSshRemote)) return networkShellCommand(scopeId);
    return {
      key: 'bash:git-write',
      label: 'git change commands',
      title: 'Allow git change command?',
      alwaysAllowLabel: `Always allow git changes ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  if (isNetworkShellCommand(normalized)) return networkShellCommand(scopeId);

  if (isFileChangingShellCommand(normalized)) {
    return {
      key: 'bash:write',
      label: 'shell commands that can change files',
      title: 'Allow file-changing shell command?',
      alwaysAllowLabel: `Always allow file-changing shell ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  return otherShellCommand(scopeId);
}

export function describeToolApproval(toolName: string, input: Record<string, unknown>, scopeId?: string | null): Pick<ToolApprovalRequest, 'permissionKey' | 'permissionLabel' | 'title' | 'description' | 'subject' | 'alwaysAllowLabel' | 'canAlwaysAllow'> {
  const canAlwaysAllow = hasScope(scopeId);
  if (toolName === 'bash') {
    const command = typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2);
    const bashClass = classifyBashCommand(command, scopeId);
    return {
      permissionKey: bashClass.key,
      permissionLabel: bashClass.label,
      title: bashClass.title,
      description: '',
      subject: command,
      alwaysAllowLabel: bashClass.alwaysAllowLabel,
      canAlwaysAllow: bashClass.canAlwaysAllow,
    };
  }
  if (toolName === 'edit') {
    return {
      permissionKey: 'edit',
      permissionLabel: 'file edits',
      title: 'Allow file edit?',
      description: '',
      subject: typeof input.path === 'string' ? input.path : JSON.stringify(input, null, 2),
      alwaysAllowLabel: `Always allow file edits ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }
  if (toolName === 'write') {
    return {
      permissionKey: 'write',
      permissionLabel: 'file writes',
      title: 'Allow file write?',
      description: '',
      subject: typeof input.path === 'string' ? input.path : JSON.stringify(input, null, 2),
      alwaysAllowLabel: `Always allow file writes ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }
  if (toolName === 'start_dev_server') {
    return {
      permissionKey: 'start_dev_server',
      permissionLabel: 'dev server starts',
      title: 'Allow dev server?',
      description: '',
      subject: typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2),
      alwaysAllowLabel: `Always allow dev servers ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }
  if (toolName === 'web_fetch') {
    const url = typeof input.url === 'string' ? input.url : typeof input.URL === 'string' ? input.URL : '';
    return {
      permissionKey: 'web_fetch',
      permissionLabel: 'web fetches',
      title: 'Allow web fetch?',
      description: '',
      subject: url || JSON.stringify(input, null, 2),
      alwaysAllowLabel: `Always allow web fetches ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }
  return {
    permissionKey: toolName,
    permissionLabel: toolName,
    title: `Allow ${toolName}?`,
    description: `The agent wants to run ${toolName}.`,
    subject: JSON.stringify(input, null, 2),
    alwaysAllowLabel: `Always allow ${toolName} ${scopeSuffix(scopeId)}`,
    canAlwaysAllow,
  };
}
