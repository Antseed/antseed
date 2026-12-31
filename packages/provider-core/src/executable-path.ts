import { accessSync, constants as fsConstants } from 'node:fs';
import { delimiter as pathDelimiter, join as pathJoin, resolve as pathResolve } from 'node:path';

/**
 * Resolves `command` to one absolute path, the same file `child_process.spawn`
 * would run: a path containing a separator resolves relative to the current
 * working directory (the same way `spawn` already treats one), and a bare
 * name (no separator) is looked up on `PATH`, the same lookup `spawn` itself
 * performs for one, with `PATHEXT` on Windows. Returns `null` when a bare
 * name is not found anywhere on `PATH`.
 */
export function resolveExecutablePath(command: string): string | null {
  if (command.includes('/') || command.includes('\\')) return pathResolve(command);
  const pathEnv = process.env['PATH'] ?? '';
  const extensions = process.platform === 'win32' ? (process.env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of pathEnv.split(pathDelimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = pathJoin(dir, `${command}${ext}`);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Try the next candidate.
      }
    }
  }
  return null;
}
