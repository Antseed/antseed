import { spawnSync } from 'node:child_process';
import { REPOSITORY_ROOT } from './paths.mjs';

/**
 * Builds the child-process environment. When `replaceEnv` is true, `env` is used as-is so keys
 * deliberately deleted from a prepared environment are never restored from `process.env`. Keys
 * explicitly mapped to `undefined` are always omitted.
 */
function buildChildEnv(env, replaceEnv = false) {
  const merged = replaceEnv ? { ...(env ?? {}) } : { ...process.env, ...(env ?? {}) };
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[key];
  }
  return merged;
}

/**
 * Runs a command synchronously and fails loudly on a non-zero exit.
 * `capture` buffers output; `echo: false` keeps that output off the console.
 */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPOSITORY_ROOT,
    env: buildChildEnv(options.env, options.replaceEnv === true),
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
  });
  if (options.capture && result.stdout) process.stdout.write(options.echo === false ? '' : result.stdout);
  if (options.capture && result.stderr) process.stderr.write(options.echo === false ? '' : result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture && result.stderr?.trim() ? `: ${result.stderr.trim()}` : '';
    throw new Error(`${command} exited with status ${result.status}${detail}`);
  }
  return (result.stdout ?? '').trim();
}

export function capture(command, args, options = {}) {
  return run(command, args, { capture: true, echo: false, ...options });
}

export function sourceCommit() {
  return capture('git', ['rev-parse', 'HEAD']);
}

export function gitStatusPorcelain() {
  return capture('git', ['status', '--porcelain']);
}
