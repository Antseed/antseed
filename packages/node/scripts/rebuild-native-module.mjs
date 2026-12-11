import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const npmCliAt = (...root) => path.resolve(...root, 'node_modules', 'npm', 'bin', 'npm-cli.js');

function windowsNpmCliCandidates(dir) {
  return [npmCliAt(dir), npmCliAt(dir, '..')];
}

function resolveNpmCli() {
  // Only npm's own CLI: pnpm 12 sets npm_execpath to its native executable, which is not a Node script.
  const envNpmExecPath = process.env.npm_execpath;
  if (envNpmExecPath && path.basename(envNpmExecPath) === 'npm-cli.js' && existsSync(envNpmExecPath)) {
    return envNpmExecPath;
  }

  try {
    const resolved = execFileSync(
      process.execPath,
      ['-p', "require.resolve('npm/bin/npm-cli.js')"],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (resolved.length > 0 && existsSync(resolved)) {
      return resolved;
    }
  } catch {
    // fall through
  }

  try {
    const prefix = execFileSync(
      'npm',
      ['config', 'get', 'prefix'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const prefixCandidates = process.platform === 'win32'
      ? windowsNpmCliCandidates(prefix)
      : [npmCliAt(prefix, 'lib')];
    for (const candidate of prefixCandidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // fall through
  }

  const commonCandidates = process.platform === 'win32'
    ? windowsNpmCliCandidates(path.dirname(process.execPath))
    : [
        npmCliAt('/usr/local/lib'),
        npmCliAt('/opt/homebrew/lib'),
        npmCliAt(path.dirname(process.execPath), '..', 'lib'),
      ];
  return commonCandidates.find((candidate) => existsSync(candidate));
}

export function rebuildNativeModule(packageDir, moduleName) {
  const npmCli = resolveNpmCli();
  if (npmCli === undefined) {
    throw new Error(`Unable to locate npm-cli.js for runtime ${process.execPath}`);
  }

  execFileSync(
    process.execPath,
    [npmCli, 'rebuild', moduleName, '--build-from-source'],
    {
      cwd: packageDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        npm_config_arch: process.arch,
        npm_config_build_from_source: 'true',
      },
    },
  );
}
