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

function hasScope(scopeId: string | null | undefined): boolean {
  return Boolean(scopeId?.trim());
}

function scopeSuffix(scopeId: string | null | undefined): string {
  return hasScope(scopeId) ? 'for this model' : 'once';
}

function firstShellWord(command: string): string {
  const match = /^\s*(?:env\s+)?(?:\w+=\S+\s+)*([\w./-]+)/.exec(command);
  return path.basename(match?.[1] || '').toLowerCase();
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

const READ_ONLY_SHELL_COMMANDS = new Set([
  'pwd', 'ls', 'find', 'grep', 'rg', 'cat', 'head', 'tail', 'wc', 'sed', 'awk',
  'echo', 'printf', 'which', 'whereis', 'type',
]);

// Shell constructs that can smuggle a second, unclassified command past a
// first-word allowlist: command/process substitution, newlines (multi-statement
// scripts), and chaining/background operators. A command containing any of these
// is never eligible for the silent auto-allow path — it must be classified by
// its riskiest reachable command, which forces an explicit prompt.
function hasUnsafeShellComposition(command: string): boolean {
  return /[\r\n]/.test(command)
    || /\$\(|`|<\(|>\(/.test(command)
    || /[;&]/.test(command);
}

// Several allowlisted commands are general-purpose interpreters or have
// file-writing flags, so the first-word match alone is not sufficient. These
// guards reject intra-command escape forms that would otherwise smuggle a
// silent `bash:read` auto-allow (awk `system()`/`getline`, sed `e`/`w`
// commands and flags, sed `-f` script-from-file, find `-exec*`/`-ok*`, and
// find `-fprint*`/`-fls` arbitrary file write).
function isReadOnlySegment(segment: string): boolean {
  const word = firstShellWord(segment);
  return READ_ONLY_SHELL_COMMANDS.has(word)
    && !hasShellWriteOperator(segment)
    && !/\bfind\b[^\n]*(?:\s-delete|\s-(?:exec|execdir|ok|okdir)\b|\s-fprint(?:f|0)?\b|\s-fls\b)/.test(segment)
    && !/\bsed\b[^\n]*\s(?:-i(?:\s|$)|-f(?:\s|=)|['"](?:\s*(?:[0-9$~!,]+|\/[^\/'"]*\/)?\s*!?[ew](?:[\s'";}]|$)|[^'"]*(?:\/[gipm0-9]*[ew][gipm0-9]*(?:['"\s]|$)|[;{\s](?:[0-9$~!,]+|\/[^\/'"]*\/)?\s*!?[ew](?:[\s'";}]|$))))/.test(segment)
    && !/\bawk\b[^\n]*(?:\bsystem\s*\(|\bgetline\b|\{[^}]*(?:\|\s*["']|["']\s*\|))/.test(segment);
}

function pipeStages(command: string): string[] {
  return command.split('|').map((segment) => segment.trim()).filter(Boolean);
}

function isReadOnlyShellCommand(command: string): boolean {
  if (hasUnsafeShellComposition(command)) return false;
  // Pipes are allowed only when every stage is itself read-only (e.g.
  // `grep foo file | wc -l`), so a pipe into `sh`/`node`/etc. cannot auto-allow.
  const segments = pipeStages(command);
  if (segments.length === 0) return false;
  return segments.every(isReadOnlySegment);
}

// Splits a pipe stage into words, dropping the quotes around quoted parts.
// Returns null when a quote is left open.
function shellWords(segment: string): string[] | null {
  const words = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  if (words.join('').length !== segment.replace(/\s+/g, '').length) return null;
  return words.map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
}

// `--type=bool` -> `--type`. An option written without `=` takes its value
// from the next word.
function optionName(word: string): string {
  return word.split('=', 1)[0] ?? word;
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

// `git remote` reads as `git remote [-v]`, `git remote show <name>` and
// `git remote get-url [--push|--all] <name>`; add, set-url, remove, rename,
// prune and the rest change the remotes.
function isGitRemoteRead(args: string[]): boolean {
  const [action, ...rest] = args;
  if (action === undefined) return true;
  if (action === '-v' || action === '--verbose') return rest.length === 0;
  const options = action === 'get-url' ? new Set(['--push', '--all']) : action === 'show' ? new Set(['-n']) : null;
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

// A plain `git <read-only subcommand>`: no env or `-c` before it (those can set
// a pager, an external diff or another program git runs), no shell redirect, no
// option that writes a file (`--output`) or runs a configured diff program
// (`--ext-diff`), and `branch`, `remote` and `config` only in a form that reads.
function isReadOnlyGitSegment(segment: string): boolean {
  const words = shellWords(segment);
  if (!words || words[0] !== 'git') return false;
  const [, subcommand = '', ...args] = words;
  const isRead = READ_ONLY_GIT_SUBCOMMANDS.get(subcommand);
  if (!isRead) return false;
  if (hasShellWriteOperator(segment) || /\s--(?:output|ext-diff)(?:[\s=]|$)/.test(segment)) return false;
  return isRead(args);
}

// The first pipe stage is a read-only git command and every later stage passes
// the same check as the plain read path, so `git log | head` auto-allows and
// `git log | sh` does not.
function isReadOnlyGitCommand(command: string): boolean {
  if (hasUnsafeShellComposition(command)) return false;
  const [first, ...rest] = pipeStages(command);
  return first !== undefined && isReadOnlyGitSegment(first) && rest.every(isReadOnlySegment);
}

function isFileChangingShellCommand(command: string): boolean {
  return hasShellWriteOperator(command)
    || /\b(?:mv|cp|mkdir|touch|install|ln|python|python3|node|npm|pnpm|yarn|bun)\b/.test(command);
}

function classifyBashCommand(command: string, scopeId?: string | null): BashPermissionClass {
  const normalized = command.trim().toLowerCase();
  const word = firstShellWord(command);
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

  if (isNetworkShellCommand(normalized)) {
    return {
      key: 'bash:network',
      label: 'network shell commands',
      title: 'Allow network shell command?',
      alwaysAllowLabel: `Always allow network commands ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  if (word === 'git') {
    if (isReadOnlyGitCommand(normalized)) {
      return {
        key: 'bash:git-read',
        label: 'read-only git commands',
        title: 'Allow read-only git command?',
        alwaysAllowLabel: `Always allow read-only git ${scopeSuffix(scopeId)}`,
        canAlwaysAllow,
      };
    }
    return {
      key: 'bash:git-write',
      label: 'git change commands',
      title: 'Allow git change command?',
      alwaysAllowLabel: `Always allow git changes ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  if (isReadOnlyShellCommand(normalized)) {
    return {
      key: 'bash:read',
      label: 'read-only shell commands',
      title: 'Allow read-only shell command?',
      alwaysAllowLabel: `Always allow read-only shell ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  if (isFileChangingShellCommand(normalized)) {
    return {
      key: 'bash:write',
      label: 'shell commands that can change files',
      title: 'Allow file-changing shell command?',
      alwaysAllowLabel: `Always allow file-changing shell ${scopeSuffix(scopeId)}`,
      canAlwaysAllow,
    };
  }

  return {
    key: 'bash:other',
    label: 'other shell commands',
    title: 'Allow shell command?',
    alwaysAllowLabel: `Always allow shell commands ${scopeSuffix(scopeId)}`,
    canAlwaysAllow: false,
  };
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
