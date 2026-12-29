import path from 'node:path';
import type { ChatPermissionMode, ToolApprovalRequest } from './permissions.js';
import { isReadOnlySedInvocation } from './sed-script.js';
import { parsePipeline, type ShellStage } from './shell-parse.js';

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
  return stages.length > 0
    && stages.every((stage, index) => (index === 0 ? isReadOnlyFirstStage(stage) : isReadOnlyStage(stage)));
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

// The `git remote` actions that read locally, the options each one takes and
// the option it must have: `show` without `-n` asks the remote over the network.
const GIT_REMOTE_READ_ACTIONS = new Map<string, { options: ReadonlySet<string>; required?: string }>([
  ['get-url', { options: new Set(['--push', '--all']) }],
  ['show', { options: new Set(['-n']), required: '-n' }],
]);

// `git remote` reads as `git remote [-v]`, `git remote show -n <name>` and
// `git remote get-url [--push|--all] <name>`; add, set-url, remove, rename,
// prune and the rest change the remotes.
function isGitRemoteRead(args: string[]): boolean {
  const [action, ...rest] = args;
  if (action === undefined) return true;
  if (action === '-v' || action === '--verbose') return rest.length === 0;
  const read = GIT_REMOTE_READ_ACTIONS.get(action);
  if (!read || (read.required && !rest.includes(read.required))) return false;
  const names = rest.filter((word) => !read.options.has(word));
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
// above, and `branch`, `remote` and `config` only in a form that reads. No
// glob either: it can turn one word into several, and `config`, `branch` and
// `remote` read or write by how many arguments they get.
//
// Not covered: `diff`, `log -p` and `show` run a textconv or external diff
// driver when git config and `.gitattributes` name one, as they did before
// this check existed. Setting that config takes a command the user approves.
function isReadOnlyGitStage(stage: ShellStage): boolean {
  const [program, subcommand = '', ...args] = stage.words;
  if (program !== 'git' || !isSimpleStage(stage) || stage.globs) return false;
  const isRead = READ_ONLY_GIT_SUBCOMMANDS.get(subcommand);
  return isRead !== undefined
    && !args.some((word) => GIT_FILE_OR_PROGRAM_OPTIONS.has(optionName(word)))
    && isRead(args);
}

// Global options a "git changes" grant may cover. `-c`, `--config-env`,
// `--exec-path`, `--git-dir` and the rest can point git at another program or
// another repository's config, so they ask every time.
const GIT_CHANGE_GLOBAL_FLAGS = new Set(['--no-pager', '-P', '--no-optional-locks']);

type GitInvocation = { subcommand: string; args: string[] };

// The subcommand and its arguments of a git command a grant may cover: one
// simple git command (the caller has checked there is no pipe, chain, redirect
// or computed word) with only the global options above or `-C <dir>`. Null
// for anything else.
function gitInvocation(stage: ShellStage): GitInvocation | null {
  const [program, ...args] = stage.words;
  // A glob can turn one word into several, and git reads `config`, `branch`
  // and `remote` arguments by their count: never saveable.
  if (program !== 'git' || stage.globs) return null;
  for (let word = args.shift(); word !== undefined; word = args.shift()) {
    if (word === '-C') {
      if (args.shift() === undefined) return null;
    } else if (!word.startsWith('-')) {
      return { subcommand: word, args };
    } else if (!GIT_CHANGE_GLOBAL_FLAGS.has(word)) {
      return null;
    }
  }
  return null;
}

// The options of a git action: those that take the next word as their value
// (unless written `--opt=value`) and those that take none.
type GitOptionSpec = { values: readonly string[]; flags: readonly string[] };

// The operands of a git action, or undefined when an option the spec doesn't
// know comes up: it might take a value, so the operands can't be told apart.
function gitOperands(args: string[], { values, flags }: GitOptionSpec): string[] | undefined {
  const found: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? '';
    if (word === '--') return [...found, ...args.slice(i + 1)];
    if (!word.startsWith('-') || word === '-') {
      found.push(word);
    } else if (word.startsWith('--') && word.includes('=')) {
      const name = optionName(word);
      if (!values.includes(name) && !flags.includes(name)) return undefined;
    } else if (values.includes(word)) {
      i += 1;
    } else if (!flags.includes(word)) {
      return undefined;
    }
  }
  return found;
}

function optionValue(args: string[], option: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? '';
    if (word === option) return args[i + 1];
    if (word.startsWith(`${option}=`)) return word.slice(option.length + 1);
  }
  return undefined;
}

const FETCH_OPTIONS: GitOptionSpec = {
  values: [
    '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--refmap', '-o', '--server-option',
    '-j', '--jobs', '--negotiation-tip', '--filter', '--recurse-submodules-default', '--submodule-prefix',
  ],
  flags: [
    '--all', '-a', '--append', '--atomic', '--unshallow', '--update-shallow', '--dry-run', '--porcelain',
    '-f', '--force', '-k', '--keep', '--multiple', '--prefetch', '-p', '--prune', '-P', '--prune-tags',
    '-n', '--no-tags', '-t', '--tags', '--recurse-submodules', '--no-recurse-submodules', '-u',
    '--update-head-ok', '-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress',
    '--write-fetch-head', '--no-write-fetch-head', '--set-upstream', '--auto-maintenance',
    '--no-auto-maintenance', '--auto-gc', '--no-auto-gc', '--show-forced-updates',
    '--no-show-forced-updates', '-4', '-6', '--ipv4', '--ipv6',
  ],
};

/**
 * A git action that contacts a remote. `repository` names the repository it
 * contacts (undefined when it can't be told apart from the other arguments);
 * an ssh repository makes the command a network command. `programOptions` run
 * another program or set config for a new repository, so they always ask.
 */
type GitTransportRule = {
  repository: (args: string[]) => string | undefined;
  programOptions: readonly string[];
};

const GIT_TRANSPORT_RULES = new Map<string, GitTransportRule>([
  ['clone', {
    repository: (args) => gitOperands(args, {
      values: [
        '-b', '--branch', '-o', '--origin', '--depth', '--reference', '--reference-if-able',
        '--separate-git-dir', '-j', '--jobs', '--filter', '--shallow-since', '--shallow-exclude',
        '--bundle-uri', '--server-option', '--revision',
      ],
      flags: [
        '-l', '--local', '--no-local', '-s', '--shared', '--no-hardlinks', '-q', '--quiet', '-v',
        '--verbose', '-n', '--no-checkout', '--bare', '--mirror', '--dissociate', '--progress',
        '--no-tags', '--tags', '--single-branch', '--no-single-branch', '--recurse-submodules',
        '--recursive', '--shallow-submodules', '--no-shallow-submodules', '--remote-submodules',
        '--no-remote-submodules', '--sparse', '--also-filter-submodules', '--reject-shallow',
        '--no-reject-shallow',
      ],
    })?.[0],
    programOptions: ['-u', '--upload-pack', '-c', '--config', '--template'],
  }],
  ['fetch', {
    repository: (args) => gitOperands(args, FETCH_OPTIONS)?.[0],
    programOptions: ['--upload-pack'],
  }],
  ['pull', {
    repository: (args) => gitOperands(args, {
      values: [...FETCH_OPTIONS.values, '-s', '--strategy', '-X', '--strategy-option'],
      flags: [
        ...FETCH_OPTIONS.flags, '--rebase', '--no-rebase', '-r', '--ff', '--no-ff', '--ff-only',
        '--squash', '--no-squash', '--commit', '--no-commit', '--edit', '--no-edit', '-e', '--stat',
        '--no-stat', '--autostash', '--no-autostash', '--verify', '--no-verify', '--signoff',
        '--no-signoff', '--allow-unrelated-histories', '--log', '--no-log',
      ],
    })?.[0],
    programOptions: ['--upload-pack'],
  }],
  ['push', {
    // The repository operand, else `--repo`; refspecs never count.
    repository: (args) => {
      const operands = gitOperands(args, {
        values: ['--repo', '-o', '--push-option'],
        flags: [
          '--all', '--branches', '--mirror', '--tags', '--follow-tags', '--no-follow-tags', '--atomic',
          '--no-atomic', '-n', '--dry-run', '--porcelain', '--delete', '-d', '--prune', '-u',
          '--set-upstream', '--thin', '--no-thin', '-q', '--quiet', '-v', '--verbose', '--progress',
          '--no-progress', '--verify', '--no-verify', '--force-with-lease', '--no-force-with-lease',
          '--force-if-includes', '--no-force-if-includes', '-f', '--force', '--signed', '--no-signed',
          '--recurse-submodules', '--no-recurse-submodules', '-4', '-6', '--ipv4', '--ipv6',
        ],
      });
      return operands && (operands[0] ?? optionValue(args, '--repo'));
    },
    programOptions: ['--receive-pack', '--exec'],
  }],
  ['ls-remote', {
    repository: (args) => gitOperands(args, {
      values: ['-o', '--server-option', '--sort'],
      flags: [
        '--heads', '--tags', '-h', '-t', '--branches', '-b', '--refs', '-q', '--quiet',
        '--exit-code', '--get-url', '--symref',
      ],
    })?.[0],
    programOptions: ['--upload-pack', '--exec'],
  }],
  ['archive', {
    repository: (args) => optionValue(args, '--remote'),
    programOptions: ['--exec'],
  }],
  // `remote add` and `set-url` only edit local config; `remote add -f` also
  // fetches from the URL, its second operand.
  ['remote', {
    repository: ([action, ...rest]) => {
      if (action !== 'add' || !rest.some((word) => word === '-f' || word === '--fetch')) return undefined;
      return gitOperands(rest, {
        values: ['-t', '-m'],
        flags: ['-f', '--fetch', '--tags', '--no-tags', '--mirror'],
      })?.[1];
    },
    programOptions: [],
  }],
  // `git submodule [--quiet] add [<options>] [--] <repository> [<path>]` clones it.
  ['submodule', {
    repository: (args) => {
      const add = args.indexOf('add');
      if (add === -1 || args.slice(0, add).some((word) => !word.startsWith('-'))) return undefined;
      return gitOperands(args.slice(add + 1), {
        values: ['-b', '--branch', '--name', '--reference', '--depth'],
        flags: ['-f', '--force', '--dissociate', '-q', '--quiet'],
      })?.[0];
    },
    programOptions: [],
  }],
]);

function hasGitProgramOption({ subcommand, args }: GitInvocation): boolean {
  const options = GIT_TRANSPORT_RULES.get(subcommand)?.programOptions ?? [];
  return args.some((word) => options.some((option) => (
    option.startsWith('--') ? optionName(word) === option : word.startsWith(option) && !word.startsWith('--')
  )));
}

// A git remote reached over ssh: an `ssh://` (or `git+ssh://`) URL or the
// scp-like `user@host:path`, which git also takes as ssh. (Without `user@` it
// reads the same as a refspec such as `main:main`, so that form is not caught.)
function isGitSshRemote(word: string): boolean {
  return /^(?:git\+ssh|ssh\+git|ssh):\/\//i.test(word) || /^[\w.+-]+@[\w.-]+:(?!\/\/)/.test(word);
}

// A git command that goes over the network the network grant covers: a
// transport action whose repository is an ssh remote, or `git remote show`
// without `-n` (its `-n` form reads locally and is auto-allowed). When the
// repository can't be identified, the command stays a git change.
function isGitNetworkInvocation({ subcommand, args }: GitInvocation): boolean {
  if (subcommand === 'remote' && args[0] === 'show') return true;
  const repository = GIT_TRANSPORT_RULES.get(subcommand)?.repository(args);
  return repository !== undefined && isGitSshRemote(repository);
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
    const git = gitInvocation(stage);
    if (!git || hasGitProgramOption(git)) return otherShellCommand(scopeId);
    if (isGitNetworkInvocation(git)) return networkShellCommand(scopeId);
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
