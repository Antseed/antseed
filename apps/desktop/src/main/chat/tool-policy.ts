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

// The options of a git action: those that take a value (the next word, or
// attached as `--opt=value` or `-ovalue`), those that take none, and those
// that run another program or set config for a new repository.
type GitOptionSpec = {
  values: readonly string[];
  flags: readonly string[];
  programs?: readonly string[];
};

type GitArgs = { operands: string[]; options: Set<string> };

// Parses a git action's arguments the way git's option parser does: long
// options by full name (an abbreviation is unknown), short options alone or
// clustered (`-qv`, `-bmain`). Returns null when an option is unknown (it
// might take a value, so operands can't be told apart) or runs a program:
// the caller then asks every time.
function parseGitArgs(args: string[], { values, flags, programs = [] }: GitOptionSpec): GitArgs | null {
  const parsed: GitArgs = { operands: [], options: new Set() };
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? '';
    if (word === '--') {
      parsed.operands.push(...args.slice(i + 1));
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      parsed.operands.push(word);
    } else if (word.startsWith('--')) {
      const name = optionName(word);
      if (programs.includes(name)) return null;
      if (values.includes(name)) {
        if (!word.includes('=')) i += 1;
      } else if (!flags.includes(name)) {
        return null;
      }
      parsed.options.add(name);
    } else {
      for (let j = 1; j < word.length; j += 1) {
        const option = `-${word[j]}`;
        if (programs.includes(option)) return null;
        parsed.options.add(option);
        if (values.includes(option)) {
          // The rest of the cluster is the value, or else the next word.
          if (j === word.length - 1) i += 1;
          break;
        }
        if (!flags.includes(option)) return null;
      }
    }
  }
  return parsed;
}

// A git remote reached over ssh: an `ssh://` (or `git+ssh://`) URL or the
// scp-like `user@host:path`, which git also takes as ssh. (Without `user@` it
// reads the same as a refspec such as `main:main`, so that form is not caught.)
function isGitSshRemote(word: string | undefined): boolean {
  return word !== undefined
    && (/^(?:git\+ssh|ssh\+git|ssh):\/\//i.test(word) || /^[\w.+-]+@[\w.-]+:(?!\/\/)/.test(word));
}

// Every `git remote` action and its options. An action or option not listed
// here makes the command ask every time.
const GIT_REMOTE_ACTIONS = new Map<string, GitOptionSpec>([
  ['add', { values: ['-t', '-m'], flags: ['-f', '--fetch', '--tags', '--no-tags', '--mirror'] }],
  ['rename', { values: [], flags: ['--progress', '--no-progress'] }],
  ['remove', { values: [], flags: [] }],
  ['rm', { values: [], flags: [] }],
  ['set-head', { values: [], flags: ['-a', '--auto', '-d', '--delete'] }],
  ['set-branches', { values: [], flags: ['--add'] }],
  ['get-url', { values: [], flags: ['--push', '--all'] }],
  ['set-url', { values: [], flags: ['--push', '--add', '--delete'] }],
  ['show', { values: [], flags: ['-n'] }],
  ['prune', { values: [], flags: ['-n', '--dry-run'] }],
  ['update', { values: [], flags: ['-p', '--prune'] }],
]);

type GitRemoteCommand = { action: string | undefined } & GitArgs;

// `git remote [-v|--verbose] [<action> <args>]`, parsed once for the read,
// network and change checks. Null when anything in it is not understood.
function parseGitRemote(args: string[]): GitRemoteCommand | null {
  let start = 0;
  while (args[start] === '-v' || args[start] === '--verbose') start += 1;
  const action = args[start];
  if (action === undefined) return { action, operands: [], options: new Set() };
  const spec = GIT_REMOTE_ACTIONS.get(action);
  const parsed = spec ? parseGitArgs(args.slice(start + 1), spec) : null;
  return parsed && { action, ...parsed };
}

// `git remote` reads locally as `git remote [-v]`, `git remote show -n <name>`
// and `git remote get-url [--push|--all] <name>`.
function isGitRemoteRead(args: string[]): boolean {
  const remote = parseGitRemote(args);
  if (!remote) return false;
  if (remote.action === undefined) return true;
  if (remote.action === 'get-url') return remote.operands.length === 1;
  return remote.action === 'show' && remote.options.has('-n') && remote.operands.length >= 1;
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
  programs: ['--upload-pack'],
};

const PULL_OPTIONS: GitOptionSpec = {
  values: [...FETCH_OPTIONS.values, '-s', '--strategy', '-X', '--strategy-option'],
  flags: [
    ...FETCH_OPTIONS.flags, '--rebase', '--no-rebase', '-r', '--ff', '--no-ff', '--ff-only',
    '--squash', '--no-squash', '--commit', '--no-commit', '--edit', '--no-edit', '-e', '--stat',
    '--no-stat', '--autostash', '--no-autostash', '--verify', '--no-verify', '--signoff',
    '--no-signoff', '--allow-unrelated-histories', '--log', '--no-log',
  ],
  programs: ['--upload-pack'],
};

const CLONE_OPTIONS: GitOptionSpec = {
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
  programs: ['-u', '--upload-pack', '-c', '--config', '--template'],
};

const PUSH_OPTIONS: GitOptionSpec = {
  values: ['--repo', '-o', '--push-option'],
  flags: [
    '--all', '--branches', '--mirror', '--tags', '--follow-tags', '--no-follow-tags', '--atomic',
    '--no-atomic', '-n', '--dry-run', '--porcelain', '--delete', '-d', '--prune', '-u',
    '--set-upstream', '--thin', '--no-thin', '-q', '--quiet', '-v', '--verbose', '--progress',
    '--no-progress', '--verify', '--no-verify', '--force-with-lease', '--no-force-with-lease',
    '--force-if-includes', '--no-force-if-includes', '-f', '--force', '--signed', '--no-signed',
    '--recurse-submodules', '--no-recurse-submodules', '-4', '-6', '--ipv4', '--ipv6',
  ],
  programs: ['--receive-pack', '--exec'],
};

const LS_REMOTE_OPTIONS: GitOptionSpec = {
  values: ['-o', '--server-option', '--sort'],
  flags: [
    '--heads', '--tags', '-h', '-t', '--branches', '-b', '--refs', '-q', '--quiet',
    '--exit-code', '--get-url', '--symref',
  ],
  programs: ['--upload-pack', '--exec'],
};

const ARCHIVE_OPTIONS: GitOptionSpec = {
  values: ['--format', '-o', '--output', '--prefix', '--remote', '--add-file', '--add-virtual-file', '--mtime'],
  flags: ['-l', '--list', '-v', '--verbose', '--worktree-attributes', ...'0123456789'.split('').map((n) => `-${n}`)],
  programs: ['--exec'],
};

const SUBMODULE_ADD_OPTIONS: GitOptionSpec = {
  values: ['-b', '--branch', '--name', '--reference', '--depth'],
  flags: ['-f', '--force', '--dissociate', '-q', '--quiet'],
};

function optionValue(args: string[], option: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? '';
    if (word === option) return args[i + 1];
    if (word.startsWith(`${option}=`)) return word.slice(option.length + 1);
  }
  return undefined;
}

/**
 * A git action that contacts a remote: its options, and the repositories it
 * contacts given its parsed arguments. An ssh repository makes the command a
 * network command; an unknown option makes it ask every time.
 */
type GitTransportRule = {
  options: GitOptionSpec;
  repositories: (parsed: GitArgs, args: string[]) => (string | undefined)[];
};

const GIT_TRANSPORT_RULES = new Map<string, GitTransportRule>([
  ['clone', { options: CLONE_OPTIONS, repositories: ({ operands }) => [operands[0]] }],
  // With `--multiple`, every operand is a repository.
  ['fetch', {
    options: FETCH_OPTIONS,
    repositories: ({ operands, options }) => (options.has('--multiple') ? operands : [operands[0]]),
  }],
  ['pull', { options: PULL_OPTIONS, repositories: ({ operands }) => [operands[0]] }],
  // The repository operand wins over `--repo`; refspecs never count.
  ['push', { options: PUSH_OPTIONS, repositories: ({ operands }, args) => [operands[0] ?? optionValue(args, '--repo')] }],
  ['ls-remote', { options: LS_REMOTE_OPTIONS, repositories: ({ operands }) => [operands[0]] }],
  ['archive', { options: ARCHIVE_OPTIONS, repositories: (_parsed, args) => [optionValue(args, '--remote')] }],
]);

// Git actions whose arguments name a command git runs: they ask every time.
// The rest of what runs is the user's own config (hooks, aliases, drivers).
const GIT_PROGRAM_ACTIONS = new Map<string, (args: string[]) => boolean>([
  ['submodule', (args) => args.includes('foreach')],
  ['bisect', (args) => args[0] === 'run'],
  ['rebase', (args) => mentionsGitOption(args, ['--exec'], 'x')],
  ['difftool', (args) => mentionsGitOption(args, ['--extcmd'], 'x')],
  ['grep', (args) => mentionsGitOption(args, ['--open-files-in-pager'], 'O')],
  ['filter-branch', () => true],
  ['filter-repo', () => true],
  ['instaweb', () => true],
  ['daemon', () => true],
  ['shell', () => true],
  ['send-email', () => true],
  ['web--browse', () => true],
  ['upload-pack', () => true],
  ['receive-pack', () => true],
  ['upload-archive', () => true],
]);

// Whether any word could be one of these long options (git also takes a
// unique prefix, so any prefix counts) or a short-option cluster with `short`.
function mentionsGitOption(args: string[], longOptions: readonly string[], short: string): boolean {
  return args.some((word) => (
    word.startsWith('--')
      ? word.length > 2 && longOptions.some((option) => option.startsWith(optionName(word)))
      : word.startsWith('-') && word.slice(1).includes(short)
  ));
}

type GitChangeClass = 'network' | 'change' | 'ask';

// How a saveable git command is classed: `network` for a command that goes
// over the network the network grant covers (a transport action whose
// repository is an ssh remote, `git remote show` without `-n`, `remote add -f`
// of an ssh remote), `change` for every other git command git and this file
// fully understand, and `ask` for anything not understood or that runs a
// program named in its arguments.
function classifyGitInvocation({ subcommand, args }: GitInvocation): GitChangeClass {
  if (GIT_PROGRAM_ACTIONS.get(subcommand)?.(args)) return 'ask';
  if (subcommand === 'remote') {
    const remote = parseGitRemote(args);
    if (!remote) return 'ask';
    if (remote.action === 'show') return remote.options.has('-n') ? 'change' : 'network';
    const fetches = remote.action === 'add' && (remote.options.has('-f') || remote.options.has('--fetch'));
    return fetches && isGitSshRemote(remote.operands[1]) ? 'network' : 'change';
  }
  if (subcommand === 'submodule') {
    let start = 0;
    while (args[start] === '--quiet' || args[start] === '-q' || args[start] === '--cached') start += 1;
    if (args[start] !== 'add') return args[start]?.startsWith('-') ? 'ask' : 'change';
    const parsed = parseGitArgs(args.slice(start + 1), SUBMODULE_ADD_OPTIONS);
    if (!parsed) return 'ask';
    return isGitSshRemote(parsed.operands[0]) ? 'network' : 'change';
  }
  const rule = GIT_TRANSPORT_RULES.get(subcommand);
  if (!rule) return 'change';
  const parsed = parseGitArgs(args, rule.options);
  if (!parsed) return 'ask';
  return rule.repositories(parsed, args).some(isGitSshRemote) ? 'network' : 'change';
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
    const gitClass = git ? classifyGitInvocation(git) : 'ask';
    if (gitClass === 'ask') return otherShellCommand(scopeId);
    if (gitClass === 'network') return networkShellCommand(scopeId);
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
