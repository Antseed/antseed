#!/usr/bin/env node
// pr-guard: the mechanical part of checking a pull request for a supply-chain attack. It reads only the git diff
// between the base branch and the PR head; it runs nothing from the PR and needs no secrets.
//
// It FAILS on what is never needed in this repo:
//   - bidirectional or zero-width Unicode characters added to a text file (they make code read differently from
//     how it runs);
//   - a lockfile package that resolves outside registry.npmjs.org (a tarball URL or a git dependency);
//   - an install-time script (preinstall, install, postinstall, prepare) added or changed in a package.json, or
//     a change to a pnpmfile or workspace install settings, from an author outside the team.
// It WARNS, for a maintainer to read, on changes to sensitive paths (CI, agent instructions, install and build
// tooling, contracts, dependencies) and on added lines that look like hidden behavior (eval, child_process,
// long encoded strings). A warning is not a verdict: it says where to look.
//
// Usage: node scripts/pr-guard.mjs --base <ref> [--head HEAD] [--author-association MEMBER]
// CI runs the copy on the base branch, so a PR cannot weaken the check that reviews it.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const TEAM_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];
const WORKSPACE = 'pnpm-workspace.yaml';
const PNPMFILE = /(^|\/)\.pnpmfile\.[cm]js$/i;
const WORKSPACE_INSTALL_SETTINGS = [
  'allowBuilds', 'dangerouslyAllowAllBuilds', 'configDependencies', 'pnpmfile', 'globalPnpmfile', 'ignorePnpmfile',
  'nodeOptions',
];
// U+202A-U+202E and U+2066-U+2069 reorder text; U+200B-U+200D, U+2060 and U+FEFF are invisible.
const HIDDEN_CHARS = /[\u202A-\u202E\u2066-\u2069\u200B-\u200D\u2060\uFEFF]/u;
const ALLOWED_REGISTRY = 'https://registry.npmjs.org/';
const BINARY_EXTENSIONS = /\.(png|jpe?g|gif|webp|ico|icns|pdf|woff2?|ttf|otf|mp4|mov|webm|wasm|zip|gz|tgz|node|dylib|so|dll|exe|bin)$/i;

const SENSITIVE = [
  [/^\.github\//, 'CI and repository settings'],
  [/(^|\/)(AGENTS|CLAUDE)\.md$/, 'agent instructions'],
  [/^\.(agents|claude|codex)\//, 'agent skills and settings'],
  [/(^|\/)CODEOWNERS$/, 'code owners'],
  [/(^|\/)package\.json$/, 'package manifest'],
  [/^pnpm-lock\.yaml$|^pnpm-workspace\.yaml$|(^|\/)\.npmrc$|^patches\//, 'dependency resolution'],
  [/^scripts\/|(^|\/)Dockerfile[^/]*$|^flake\.(nix|lock)$|(^|\/)(vite|vitest|tsup|esbuild|electron-builder)\.config\.[cm]?[jt]s$/, 'build and release tooling'],
  [/^packages\/contracts\//, 'smart contracts'],
];

const SUSPICIOUS = [
  [/\beval\s*\(|\bnew\s+Function\s*\(/, 'evaluates a string as code'],
  [/\bchild_process\b|\bexecSync\s*\(|\bspawnSync?\s*\(/, 'starts a process'],
  // anything but one plain string literal (a template literal with ${...} counts as computed)
  [/\b(?:require|import)\s*\(\s*(?!(['"])[^'"]*\1\s*[),])(?!`[^`$]*`\s*[),])(?=\S)(?!\))/, 'loads a module from a computed path'],
  [/[A-Za-z0-9+/]{200,}={0,2}/, 'long base64-like string'],
  [/(?:\\x[0-9a-fA-F]{2}){16,}|(?:\\u[0-9a-fA-F]{4}){12,}/, 'long escaped byte sequence'],
  [/\batob\s*\(|Buffer\.from\([^)]*['"]base64['"]/, 'decodes base64'],
  [/https?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\//, 'calls a raw IP address'],
  [/\.(ssh|aws|antseed)\/|id_rsa|keychain|wallet\.json|PRIVATE_KEY/, 'reads keys, wallets or credentials'],
];

// --- pure checks (exported for tests) -----------------------------------------------------------------------------

/** Files and added lines from `git diff --unified=0` output: [{ path, status, added: [{ line, text }] }]. */
export function parseDiff(diff) {
  const files = [];
  let file = null;
  let line = 0;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const match = raw.match(/ ("?)b\/(.+)\1$/);
      file = { path: match ? gitPath(match[1] + 'b/' + match[2] + match[1]) : '', status: 'modified', added: [] };
      files.push(file);
    } else if (!file) {
      continue;
    } else if (raw.startsWith('new file mode')) {
      file.status = 'added';
      file.symlink = raw.endsWith(' 120000');
    } else if (raw.startsWith('new mode')) {
      file.symlink = raw.endsWith(' 120000');
    } else if (raw.startsWith('deleted file mode')) {
      file.status = 'deleted';
    } else if (raw.startsWith('rename from ')) {
      file.previousPath = gitPath(raw.slice(12), false);
    } else if (raw.startsWith('rename to ')) {
      file.path = gitPath(raw.slice(10), false);
    } else if (raw.startsWith('--- ') && raw !== '--- /dev/null' && file.status === 'deleted') {
      file.path = gitPath(raw.slice(4));
    } else if (raw.startsWith('+++ ')) {
      if (raw !== '+++ /dev/null') file.path = gitPath(raw.slice(4));
    } else if (raw.startsWith('@@')) {
      line = Number(raw.match(/\+(\d+)/)?.[1] ?? 0);
    } else if (raw.startsWith('+')) {
      file.added.push({ line, text: raw.slice(1) });
      line += 1;
    }
  }
  return files;
}

/** A path as git prints it: maybe in C-style quotes (special characters, octal-escaped UTF-8 bytes), maybe with an
 * `a/` or `b/` prefix. Unquoted here so a quoted name can't slip past the path rules. */
export function gitPath(text, prefixed = true) {
  let path = text;
  if (path.startsWith('"') && path.endsWith('"')) {
    const bytes = [];
    const body = path.slice(1, -1);
    const simple = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '\\': 92, '"': 34 };
    for (let i = 0; i < body.length; i += 1) {
      // A raw character (core.quotePath=false keeps non-ASCII unescaped) becomes its UTF-8 bytes, like the escapes.
      if (body[i] !== '\\') { bytes.push(...Buffer.from(body[i])); continue; }
      const next = body[i + 1];
      if (/[0-7]/.test(next)) { bytes.push(parseInt(body.slice(i + 1, i + 4), 8)); i += 3; } else { bytes.push(simple[next] ?? next.charCodeAt(0)); i += 1; }
    }
    path = Buffer.from(bytes).toString('utf8');
  }
  return prefixed ? path.replace(/^[ab]\//, '') : path;
}

export function hiddenCharacters(file) {
  if (BINARY_EXTENSIONS.test(file.path)) return [];
  return file.added.filter(({ text, line }) => HIDDEN_CHARS.test(line === 1 ? text.replace(/^\uFEFF/, '') : text))
    .map(({ line }) => ({ path: file.path, line, message: 'adds a bidirectional or zero-width Unicode character' }));
}

export function lockfileSources(file) {
  if (file.path !== 'pnpm-lock.yaml') return [];
  const out = [];
  for (const { text, line } of file.added) {
    const tarball = text.match(/tarball:\s*([^\s,}]+)/);
    if (tarball && !tarball[1].startsWith(ALLOWED_REGISTRY)) out.push({ path: file.path, line, message: `resolves a package from ${tarball[1]}` });
    if (/type:\s*git\b|\bcodeload\.github\.com|git\+(ssh|https?):/.test(text)) out.push({ path: file.path, line, message: 'resolves a package from a git repository' });
  }
  return out;
}

/** Install-time scripts a package.json change adds or alters. */
export function installScriptChanges(path, before, after) {
  const out = [];
  const beforeScripts = (before && before.scripts) || {};
  const afterScripts = (after && after.scripts) || {};
  for (const name of INSTALL_SCRIPTS) {
    const old = beforeScripts[name];
    const now = afterScripts[name];
    if (now !== undefined && now !== old) out.push({ path, message: `${old === undefined ? 'adds' : 'changes'} the "${name}" script: ${now}` });
  }
  return out;
}

/** Dependency names a package.json change adds, or whose version spec changes. */
export function dependencyChanges(path, before, after) {
  const out = [];
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const old = (before && before[field]) || {};
    for (const [name, spec] of Object.entries((after && after[field]) || {})) {
      if (old[name] === undefined) out.push({ path, message: `adds ${field.replace('ies', 'y')} ${name}@${spec}` });
      else if (old[name] !== spec) out.push({ path, message: `changes ${name} from ${old[name]} to ${spec}` });
    }
  }
  return out;
}

export function sensitiveArea(path) {
  return SENSITIVE.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}

export function suspiciousLines(file) {
  if (BINARY_EXTENSIONS.test(file.path) || /(^|\/)(pnpm-lock\.yaml|package-lock\.json)$|\.(svg|map|snap|lock)$/.test(file.path)) return [];
  const out = [];
  for (const { text, line } of file.added) {
    for (const [pattern, why] of SUSPICIOUS) {
      if (pattern.test(text)) out.push({ path: file.path, line, message: why });
    }
  }
  return out;
}

/** Everything the guard reports for one PR: { failures, warnings }. `readConfig(ref, path)` reads a file at a ref. */
export function review({ files, readConfig, base, head, external }) {
  const failures = [];
  const warnings = [];
  const installFindings = external ? failures : warnings;   // fail for outside authors, warn for the team
  for (const file of files) {
    if (PNPMFILE.test(file.path)) installFindings.push({ path: file.path, message: 'changes a pnpm install hook' });
    if (file.path === WORKSPACE || file.previousPath === WORKSPACE) {
      const before = file.status === 'added' ? {} : readConfig(base, WORKSPACE);
      const removed = file.status === 'deleted' || file.path !== WORKSPACE;
      const after = removed ? {} : file.symlink ? null : readConfig(head, WORKSPACE);
      if (!before || !after) {
        installFindings.push({ path: WORKSPACE, message: "workspace install settings can't be checked" });
      } else if (WORKSPACE_INSTALL_SETTINGS.some(key => !isDeepStrictEqual(before[key], after[key]))) {
        installFindings.push({ path: WORKSPACE, message: 'changes workspace install settings' });
      }
    }
    if (file.status === 'deleted') {
      const area = sensitiveArea(file.path);
      if (area) warnings.push({ path: file.path, message: `deletes ${area}` });
      continue;
    }
    failures.push(...hiddenCharacters(file), ...lockfileSources(file));
    if (/(^|\/)package\.json$/.test(file.path)) {
      const before = file.status === 'added' ? null : readConfig(base, file.path);
      const after = readConfig(head, file.path);
      if (file.symlink || after === null) {
        // A manifest the guard can't read can't be checked: a symlink, or a file that isn't JSON.
        installFindings.push({ path: file.path, message: `${file.symlink ? 'is a symlink' : 'is not valid JSON'}, so its install scripts can't be checked` });
      } else {
        installFindings.push(...installScriptChanges(file.path, before, after));
        warnings.push(...dependencyChanges(file.path, before, after));
      }
    }
    const area = sensitiveArea(file.path);
    if (area) warnings.push({ path: file.path, message: `changes ${area}` });
    warnings.push(...suspiciousLines(file));
  }
  return { failures, warnings };
}

export function summary({ failures, warnings }, external) {
  const lines = ['## pr-guard', '', external
    ? 'The author is outside the team: a maintainer reads every warning below before this PR merges.'
    : 'The author is on the team.'];
  const list = (items) => items.map((i) => `- \`${i.path}${i.line ? `:${i.line}` : ''}\` ${i.message}`);
  lines.push('', failures.length ? `### Failed (${failures.length})` : '### No failures', ...list(failures));
  lines.push('', warnings.length ? `### Look here (${warnings.length})` : '### Nothing to look at', ...list(warnings.slice(0, 200)));
  if (warnings.length > 200) lines.push(`- ...and ${warnings.length - 200} more`);
  return lines.join('\n');
}

// --- command line -------------------------------------------------------------------------------------------------

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function main() {
  const base = arg('base');
  const head = arg('head', 'HEAD');
  if (!base) {
    console.error('usage: pr-guard.mjs --base <ref> [--head HEAD] [--author-association MEMBER]');
    process.exit(2);
  }
  const { parse: parseYaml } = createRequire(import.meta.url)('yaml');
  const association = (arg('author-association') ?? '').toUpperCase();
  const external = !TEAM_ASSOCIATIONS.has(association);
  const mergeBase = git('merge-base', base, head).trim();
  const files = parseDiff(git('-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-color', '--no-ext-diff', '--find-renames', mergeBase, head));
  const readConfig = (ref, path) => {
    try {
      const source = git('show', `${ref}:${path}`);
      return path === WORKSPACE ? parseYaml(source, { merge: true }) ?? {} : JSON.parse(source);
    } catch { return null; }
  };
  const result = review({ files, readConfig, base: mergeBase, head, external });
  for (const f of result.failures) console.log(`::error file=${f.path}${f.line ? `,line=${f.line}` : ''}::${f.message}`);
  for (const w of result.warnings) console.log(`::warning file=${w.path}${w.line ? `,line=${w.line}` : ''}::${w.message}`);
  const text = summary(result, external);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  else console.log(text);
  process.exit(result.failures.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
