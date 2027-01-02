// How the approval policy reads a git command: which forms only read, which
// are git changes a saved grant may cover, which go over the network, and
// which it can't fully parse or that run a program named in their arguments
// (those ask every time). Option tables follow `git <command> -h`.

import { hasGlob, optionName, type ShellStage } from './shell-parse.js';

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

/**
 * The options of a git action, each written `-s|--long`, `-s` or `--long`
 * (the spellings of one option): `values` take a value (the next word, or
 * attached as `--opt=value` or `-ovalue`); `optional` take one only when
 * attached (`--opt[=value]`, `-o[value]`); `flags` take none; `programs` run
 * another program or set config for a new repository.
 */
type GitOptionSpec = {
  values: readonly string[];
  optional?: readonly string[];
  flags: readonly string[];
  programs?: readonly string[];
};

type GitOptionKind = 'value' | 'optional' | 'flag' | 'program';

/**
 * Operands, and each option given by its canonical (long, if any) name with
 * its value (undefined for a flag or an optional value left out).
 */
type GitArgs = { operands: string[]; options: Map<string, string | undefined> };

const optionTables = new WeakMap<GitOptionSpec, Map<string, { name: string; kind: GitOptionKind }>>();

// Every spelling of every option in a spec, mapped to its canonical name.
function optionTable(spec: GitOptionSpec): Map<string, { name: string; kind: GitOptionKind }> {
  let table = optionTables.get(spec);
  if (!table) {
    table = new Map();
    const groups: [readonly string[] | undefined, GitOptionKind][] = [
      [spec.values, 'value'], [spec.optional, 'optional'], [spec.flags, 'flag'], [spec.programs, 'program'],
    ];
    for (const [entries = [], kind] of groups) {
      for (const entry of entries) {
        const spellings = entry.split('|');
        const name = spellings[spellings.length - 1] ?? entry;
        for (const spelling of spellings) table.set(spelling, { name, kind });
      }
    }
    optionTables.set(spec, table);
  }
  return table;
}

// The `--no-` form of a long option, or the form without it.
function oppositeOption(name: string): string | undefined {
  if (!name.startsWith('--')) return undefined;
  return name.startsWith('--no-') ? `--${name.slice(5)}` : `--no-${name.slice(2)}`;
}

/**
 * Parses a git action's arguments the way git's option parser does: long
 * options by full name (an abbreviation is unknown), short options alone or
 * clustered (`-qv`, `-bmain`). Returns null, so the caller asks every time,
 * for anything it can't read with certainty: an unknown option (it might take
 * a value, so operands can't be told apart), an option that runs a program,
 * and any option given twice or with its opposite (`--repo a --repo b`,
 * `-f --no-fetch`), where git's last-one-wins or error rules would decide.
 */
function parseGitArgs(args: string[], spec: GitOptionSpec): GitArgs | null {
  const table = optionTable(spec);
  const parsed: GitArgs = { operands: [], options: new Map() };
  const record = (name: string, value?: string): boolean => {
    const opposite = oppositeOption(name);
    if (parsed.options.has(name) || (opposite !== undefined && parsed.options.has(opposite))) return false;
    parsed.options.set(name, value);
    return true;
  };
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? '';
    if (word === '--') {
      parsed.operands.push(...args.slice(i + 1));
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      parsed.operands.push(word);
    } else if (word.startsWith('--')) {
      const option = table.get(optionName(word));
      if (!option || option.kind === 'program') return null;
      const equals = word.indexOf('=');
      let value = equals === -1 ? undefined : word.slice(equals + 1);
      if (option.kind === 'value' && value === undefined) {
        i += 1;
        value = args[i];
      }
      if (!record(option.name, value)) return null;
    } else {
      for (let j = 1; j < word.length; j += 1) {
        const option = table.get(`-${word[j]}`);
        if (!option || option.kind === 'program') return null;
        if (option.kind === 'flag') {
          if (!record(option.name)) return null;
          continue;
        }
        // The rest of the cluster is the value; a required one is otherwise
        // the next word.
        let value: string | undefined = word.slice(j + 1) || undefined;
        if (option.kind === 'value' && value === undefined) {
          i += 1;
          value = args[i];
        }
        if (!record(option.name, value)) return null;
        break;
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
  ['add', {
    values: ['-t|--track', '-m|--master'],
    optional: ['--mirror'],
    flags: ['-f|--fetch', '--no-fetch', '--tags', '--no-tags', '--no-mirror'],
  }],
  ['rename', { values: [], flags: ['--progress', '--no-progress'] }],
  ['remove', { values: [], flags: [] }],
  ['rm', { values: [], flags: [] }],
  ['set-head', { values: [], flags: ['-a|--auto', '-d|--delete'] }],
  ['set-branches', { values: [], flags: ['--add'] }],
  ['get-url', { values: [], flags: ['--push', '--all'] }],
  ['set-url', { values: [], flags: ['--push', '--add', '--delete'] }],
  ['show', { values: [], flags: ['-n'] }],
  ['prune', { values: [], flags: ['-n|--dry-run'] }],
  ['update', { values: [], flags: ['-p|--prune'] }],
]);

type GitRemoteCommand = { action: string | undefined } & GitArgs;

// `git remote [-v|--verbose] [<action> <args>]`, parsed once for the read,
// network and change checks. Null when anything in it is not understood.
function parseGitRemote(args: string[]): GitRemoteCommand | null {
  let start = 0;
  while (args[start] === '-v' || args[start] === '--verbose') start += 1;
  const action = args[start];
  if (action === undefined) return { action, operands: [], options: new Map() };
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

// Read-only subcommands whose operands after `--` are all pathspecs: a glob
// there only adds paths, so it changes nothing git does but which files it reads.
const GIT_PATHSPEC_READS = new Set(['log', 'diff', 'show', 'status', 'ls-files']);

// Flags of those subcommands that take no value, so a `--` right after one
// is the end of options and not the option's value (`git log --grep -- x`
// passes `--` to `--grep`).
const GIT_PATHSPEC_READ_FLAGS = new Set([
  '--oneline', '--stat', '--shortstat', '--numstat', '--name-only', '--name-status', '-p', '--patch',
  '--cached', '--staged', '--short', '-s', '--porcelain', '--graph', '--decorate', '--all', '--follow',
  '--no-merges', '--merges', '--reverse', '--abbrev-commit', '--no-color', '--color', '-w', '--others',
  '--modified', '--deleted', '--untracked-files', '--ignored', '--word-diff', '--summary', '--raw',
]);

// Every glob in a git read is a pathspec: the subcommand reads only paths after
// `--`, each glob comes after a `--` that ends the options (it follows the
// subcommand, an operand, an attached `--opt=value` or a flag that takes no
// value), and nothing else globs.
function globsArePathspecs(stage: ShellStage, subcommand: string): boolean {
  if (!hasGlob(stage)) return true;
  if (!GIT_PATHSPEC_READS.has(subcommand)) return false;
  const end = stage.words.indexOf('--', 2);
  if (end === -1) return false;
  const before = stage.words[end - 1] ?? '';
  const endsOptions = end === 2
    || !before.startsWith('-')
    || before.includes('=')
    || GIT_PATHSPEC_READ_FLAGS.has(before);
  return endsOptions && stage.globs.every((glob, index) => glob === 'none' || index > end);
}

// Options of read-only subcommands that write a file (`--output`) or run a
// configured diff program (`--ext-diff`). Git accepts no abbreviation of them.
const GIT_FILE_OR_PROGRAM_OPTIONS = new Set(['--output', '--ext-diff']);

/**
 * A plain `git <read-only subcommand>`, judged on the arguments git receives:
 * no env or `-c` before it (those can set a pager, an external diff or another
 * program git runs), no shell redirect or computed word, none of the options
 * above, and `branch`, `remote` and `config` only in a form that reads. No
 * glob either: it can turn one word into several, and `config`, `branch` and
 * `remote` read or write by how many arguments they get.
 *
 * Not covered: `diff`, `log -p` and `show` run a textconv or external diff
 * driver when git config and `.gitattributes` name one, as they did before
 * this check existed. Setting that config takes a command the user approves.
 */
export function isReadOnlyGitStage(stage: ShellStage): boolean {
  const [program, subcommand = '', ...args] = stage.words;
  if (program !== 'git' || stage.redirects || stage.expands || !globsArePathspecs(stage, subcommand)) return false;
  const isRead = READ_ONLY_GIT_SUBCOMMANDS.get(subcommand);
  return isRead !== undefined
    && !args.some((word) => GIT_FILE_OR_PROGRAM_OPTIONS.has(optionName(word)))
    && isRead(args);
}

// Global options a "git changes" grant may cover. `-c`, `--config-env`,
// `--exec-path`, `--git-dir` and the rest can point git at another program or
// another repository's config, so they ask every time.
const GIT_CHANGE_GLOBAL_FLAGS = new Set(['--no-pager', '-P', '--no-optional-locks']);

export type GitInvocation = { subcommand: string; args: string[] };

/**
 * The subcommand and its arguments of a git command a grant may cover: one
 * simple git command (the caller has checked there is no pipe, chain, redirect
 * or computed word) with only the global options above or `-C <dir>`. Null
 * for anything else.
 */
export function gitInvocation(stage: ShellStage): GitInvocation | null {
  const [program, ...args] = stage.words;
  // A glob can turn one word into several, and git reads `config`, `branch`
  // and `remote` arguments by their count: never saveable.
  if (program !== 'git' || hasGlob(stage)) return null;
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

const NETWORK_FAMILY_FLAGS = ['-4|--ipv4', '-6|--ipv6'];

const FETCH_OPTIONS: GitOptionSpec = {
  values: [
    '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--refmap', '-o|--server-option',
    '-j|--jobs', '--negotiation-restrict', '--negotiation-tip', '--negotiation-include', '--filter',
    '--recurse-submodules-default', '--submodule-prefix',
  ],
  optional: ['--recurse-submodules'],
  flags: [
    '--all', '-a|--append', '--atomic', '--unshallow', '--refetch', '--update-shallow',
    '--no-update-shallow', '--dry-run', '--porcelain', '-f|--force', '-k|--keep', '-m|--multiple',
    '--prefetch', '-p|--prune', '-P|--prune-tags', '-n|--no-tags', '-t|--tags',
    '--no-recurse-submodules', '-u|--update-head-ok', '-q|--quiet', '-v|--verbose', '--progress',
    '--no-progress', '--write-fetch-head', '--no-write-fetch-head', '--set-upstream',
    '--auto-maintenance', '--no-auto-maintenance', '--auto-gc', '--no-auto-gc',
    '--show-forced-updates', '--no-show-forced-updates', '--write-commit-graph',
    '--no-write-commit-graph', '--negotiate-only', '--stdin', ...NETWORK_FAMILY_FLAGS,
  ],
  programs: ['--upload-pack'],
};

const PULL_OPTIONS: GitOptionSpec = {
  values: [
    '-s|--strategy', '-X|--strategy-option', '--cleanup', '--depth', '--deepen', '--shallow-since',
    '--shallow-exclude', '--refmap', '-o|--server-option', '--negotiation-restrict',
    '--negotiation-tip', '--negotiation-include',
  ],
  // In pull, unlike fetch, `-j`/`--jobs` take a value only when attached.
  optional: ['-r|--rebase', '--log', '--signoff', '-S|--gpg-sign', '-j|--jobs', '--recurse-submodules'],
  flags: [
    '-v|--verbose', '-q|--quiet', '--progress', '--no-progress', '--no-recurse-submodules',
    '--no-rebase', '-n|--no-stat', '--stat', '--compact-summary', '--no-compact-summary', '--no-log',
    '--no-signoff', '--squash', '--no-squash', '--commit', '--no-commit', '--edit', '--no-edit',
    '--ff', '--no-ff', '--ff-only', '--verify', '--no-verify', '--verify-signatures',
    '--no-verify-signatures', '--autostash', '--no-autostash', '--no-gpg-sign',
    '--allow-unrelated-histories', '--all', '-a|--append', '-f|--force', '-t|--tags', '--no-tags',
    '-p|--prune', '-k|--keep', '--dry-run', '--unshallow', '--update-shallow',
    '--show-forced-updates', '--no-show-forced-updates', '--set-upstream', ...NETWORK_FAMILY_FLAGS,
  ],
  programs: ['--upload-pack'],
};

const CLONE_OPTIONS: GitOptionSpec = {
  values: [
    '-j|--jobs', '--reference', '--reference-if-able', '-o|--origin', '-b|--branch', '--revision',
    '--depth', '--shallow-since', '--shallow-exclude', '--separate-git-dir', '--ref-format',
    '--server-option', '--filter', '--bundle-uri',
  ],
  optional: ['--recurse-submodules', '--recursive'],
  flags: [
    '-v|--verbose', '-q|--quiet', '--progress', '--no-progress', '--reject-shallow',
    '--no-reject-shallow', '-n|--no-checkout', '--checkout', '--bare', '--no-bare', '--mirror',
    '--no-mirror', '-l|--local', '--no-local', '--no-hardlinks', '--hardlinks', '-s|--shared',
    '--no-shared', '--no-recurse-submodules', '--dissociate', '--single-branch', '--no-single-branch',
    '--tags', '--no-tags', '--shallow-submodules', '--no-shallow-submodules',
    '--also-filter-submodules', '--remote-submodules', '--no-remote-submodules', '--sparse',
    ...NETWORK_FAMILY_FLAGS,
  ],
  programs: ['-u|--upload-pack', '-c|--config', '--template'],
};

const PUSH_OPTIONS: GitOptionSpec = {
  values: ['--repo', '-o|--push-option', '--recurse-submodules'],
  optional: ['--force-with-lease', '--signed'],
  flags: [
    '-v|--verbose', '-q|--quiet', '--all', '--branches', '--mirror', '-d|--delete', '--tags',
    '-n|--dry-run', '--porcelain', '-f|--force', '--no-force-with-lease', '--force-if-includes',
    '--no-force-if-includes', '--no-recurse-submodules', '--thin', '--no-thin', '-u|--set-upstream',
    '--progress', '--no-progress', '--prune', '--no-prune', '--no-verify', '--verify', '--follow-tags',
    '--no-follow-tags', '--no-signed', '--atomic', '--no-atomic', ...NETWORK_FAMILY_FLAGS,
  ],
  programs: ['--receive-pack', '--exec'],
};

const LS_REMOTE_OPTIONS: GitOptionSpec = {
  values: ['--sort', '-o|--server-option'],
  flags: ['-q|--quiet', '-t|--tags', '-b|--branches', '--heads', '--refs', '--get-url', '--exit-code', '--symref'],
  programs: ['--upload-pack', '--exec'],
};

const ARCHIVE_OPTIONS: GitOptionSpec = {
  values: ['--format', '--prefix', '--add-file', '--add-virtual-file', '-o|--output', '--mtime', '--remote'],
  flags: ['--worktree-attributes', '-v|--verbose', '-l|--list', ...'0123456789'.split('').map((n) => `-${n}`)],
  programs: ['--exec'],
};

const SUBMODULE_ADD_OPTIONS: GitOptionSpec = {
  values: ['-b|--branch', '--name', '--reference', '--depth'],
  flags: ['-f|--force', '--dissociate', '-q|--quiet'],
};

/**
 * A git action that contacts a remote: its options, and the repositories it
 * contacts given its parsed arguments (by default its first operand). An ssh
 * repository makes the command a network command; anything `parseGitArgs`
 * can't read makes it ask every time.
 */
type GitTransportRule = {
  options: GitOptionSpec;
  repositories?: (parsed: GitArgs) => (string | undefined)[];
};

const firstOperand = ({ operands }: GitArgs): (string | undefined)[] => [operands[0]];

const GIT_TRANSPORT_RULES = new Map<string, GitTransportRule>([
  ['clone', { options: CLONE_OPTIONS }],
  // With `--multiple`, every operand is a repository.
  ['fetch', {
    options: FETCH_OPTIONS,
    repositories: ({ operands, options }) => (options.has('--multiple') ? operands : [operands[0]]),
  }],
  ['pull', { options: PULL_OPTIONS }],
  // The repository operand wins over `--repo`; refspecs never count.
  ['push', { options: PUSH_OPTIONS, repositories: ({ operands, options }) => [operands[0] ?? options.get('--repo')] }],
  ['ls-remote', { options: LS_REMOTE_OPTIONS }],
  ['archive', { options: ARCHIVE_OPTIONS, repositories: ({ options }) => [options.get('--remote')] }],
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

export type GitChangeClass = 'network' | 'change' | 'ask';

/**
 * How a saveable git command is classed: `network` for a command that goes
 * over the network the network grant covers (a transport action whose
 * repository is an ssh remote, `git remote show` without `-n`, `remote add -f`
 * of an ssh remote), `change` for every other git command this file fully
 * understands, and `ask` for anything not understood or that runs a program
 * named in its arguments.
 */
export function classifyGitInvocation({ subcommand, args }: GitInvocation): GitChangeClass {
  if (GIT_PROGRAM_ACTIONS.get(subcommand)?.(args)) return 'ask';
  if (subcommand === 'remote') {
    const remote = parseGitRemote(args);
    if (!remote) return 'ask';
    if (remote.action === 'show') return remote.options.has('-n') ? 'change' : 'network';
    const fetches = remote.action === 'add' && remote.options.has('--fetch');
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
  return (rule.repositories ?? firstOperand)(parsed).some(isGitSshRemote) ? 'network' : 'change';
}
