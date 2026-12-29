import path from 'node:path';
import type { ChatPermissionMode, ToolApprovalDecision, ToolApprovalRequest } from './permissions.js';
import { isReadOnlySedInvocation } from './sed-script.js';
import { classifyGitInvocation, gitInvocation, isReadOnlyGitStage } from './git-policy.js';
import { isSimpleStage, optionName, parsePipeline, type ShellStage } from './shell-parse.js';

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

/**
 * What a decision does for an approval: "always allow" on one that can't be
 * saved (a class that always asks, an old Telegram keyboard, a forged
 * callback) allows it this once and saves nothing. The one place that rule
 * lives, for the chat runner and the Telegram bridge.
 */
export function effectiveToolApprovalDecision(decision: ToolApprovalDecision, canAlwaysAllow: boolean): ToolApprovalDecision {
  return decision === 'always_allow' && !canAlwaysAllow ? 'allow_once' : decision;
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
