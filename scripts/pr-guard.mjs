#!/usr/bin/env node
// pr-guard: the mechanical part of checking a pull request for a supply-chain attack. It reads only the git diff
// between the base branch and the PR head, and the files at both ends as git blobs; it runs nothing from the PR and
// needs no secrets. Its output is public, so it prints no secret it comes across (scripts/pr-checks.mjs).
//
// It FAILS on what is never needed in this repo:
//   - bidirectional or zero-width Unicode characters added to a text file (they make code read differently from
//     how it runs);
//   - a NUL byte in a .gitattributes file;
//   - a lockfile package that resolves outside registry.npmjs.org (a tarball URL, a git repository or any other
//     source), or whose tarball URL is not the registry's URL for that package's own name and version;
//   - from an author outside the team: a script pnpm runs on install (preinstall, install, postinstall, prepare
//     and the others in INSTALL_SCRIPTS) or its "gypfile" field added or changed in a package.json; a workspace
//     setting other than packages, catalog and catalogs changed in pnpm-workspace.yaml; a pnpmfile, .npmrc, pnpm
//     workspace file, pnpm lockfile, package.yaml/package.json5 or binding.gyp anywhere but the root workspace file
//     and lockfile; the pnpm version or a runtime pnpm downloads changed, or unset by deleting or renaming away a
//     package.json; a change to the lockfile's first document (the pnpm version and config dependencies it pins);
//     a .gitattributes change that hides the diff of a file that isn't binary: a rule added for it (-diff, !diff,
//     binary, diff=, filter=, linguist-generated), or any other change that makes git resolve to one;
//     and YAML that another parser could read differently (anchors, aliases, merge keys, tags, duplicate keys,
//     directives, extra documents, line breaks other than a newline and control characters). Unreadable or ambiguous
//     workspace YAML fails for outside authors and warns for team authors; unreadable or ambiguous root lockfile YAML
//     fails for every author.
// It WARNS, for a maintainer to read, on changes to sensitive paths (CI, agent instructions, install and build
// tooling, contracts, dependencies) and on added lines that look like hidden behavior (eval, child_process,
// long encoded strings). For an author on the team, the outside-author failures above are warnings too. A warning
// is not a verdict: it says where to look. A file the guard can't read or parse counts as a change it can't check.
//
// Usage: node scripts/pr-guard.mjs --base <ref> [--head HEAD] [--author-association MEMBER]
// CI runs the copy on the base branch, so a PR cannot weaken the check that reviews it. Its YAML parser is installed
// from scripts/pr-guard/package-lock.json (npm ci --prefix scripts/pr-guard --ignore-scripts).
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { CheckError, commitOf, couldNotCheck, decode, DIFF, gitIn, NOT_TEXT, redact, redactPath } from './pr-checks.mjs';

export const TEAM_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
// Scripts pnpm runs on install: the npm lifecycle ones, preprepare and postprepare around prepare, and the root
// project's pnpm:devPreinstall.
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'preprepare', 'prepare', 'postprepare', 'pnpm:devPreinstall'];
const WORKSPACE = 'pnpm-workspace.yaml';
const LOCKFILE = 'pnpm-lock.yaml';
// npm lockfiles that CI installs from with npm ci (which prefers a shrinkwrap): the guard's own YAML parser, and the TEE
// seller image. Every entry they install must come from the registry under its own name and version.
const NPM_LOCKFILES = /^(scripts\/pr-guard|deploy\/tee-seller)\/(package-lock|npm-shrinkwrap)\.json$/;
// The only workspace settings that list projects and catalog versions. Every other key changes how pnpm installs.
const OPEN_WORKSPACE_KEYS = new Set(['packages', 'catalog', 'catalogs']);
const PNPMFILE = /(^|\/)\.pnpmfile\.[^/]*$/i;
// Files pnpm reads settings, a lockfile or a project manifest from, or builds on install. Only the root workspace
// file and lockfile are expected; they have rules of their own.
const PNPM_FILES = [
  [/(^|\/)pnpm-workspace\.ya?ml$/i, 'a pnpm workspace file'],
  [/(^|\/)pnpm-lock[^/]*\.ya?ml$/i, 'a pnpm lockfile'],
  [/(^|\/)\.npmrc$/i, 'an .npmrc'],
  [/(^|\/)package\.(ya?ml|json5)$/i, 'a package.yaml or package.json5 manifest'],
  // pnpm runs `node-gyp rebuild` on install for a project with a binding.gyp and no install or preinstall script.
  [/(^|\/)binding\.gyp$/i, 'a binding.gyp, which pnpm builds on install'],
];
// package.json fields that choose the pnpm version, or a runtime pnpm downloads and runs.
const PACKAGE_MANAGER_FIELDS = [
  ['packageManager'], ['devEngines', 'packageManager'], ['engines', 'pnpm'], ['devEngines', 'runtime'], ['engines', 'runtime'],
];
// A lockfile key a registry package has: name@version, with an optional @scope/ and no protocol or path.
const REGISTRY_KEY = /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9._~-][a-z0-9._~-]*)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?)$/i;
// U+202A-U+202E and U+2066-U+2069 reorder text; U+200B-U+200D, U+2060 and U+FEFF are invisible.
const HIDDEN_CHARS = /[\u202A-\u202E\u2066-\u2069\u200B-\u200D\u2060\uFEFF]/u;
const ALLOWED_REGISTRY = 'https://registry.npmjs.org/';
export const BINARY_EXTENSIONS = /\.(png|jpe?g|gif|webp|ico|icns|pdf|woff2?|ttf|otf|mp4|mov|webm|wasm|zip|gz|tgz|node|dylib|so|dll|exe|bin)$/i;

const PACKAGE_JSON = /(^|\/)package\.json$/;
// Any case: on a case-insensitive file system git reads .GitAttributes too.
const GITATTRIBUTES = /(^|\/)\.gitattributes$/i;
// Attributes that make git, and GitHub's review page, show no diff for a file, or show something other than its bytes.
const DIFF_HIDING_ATTRIBUTE = /^(?:[-!]diff|diff=.*|binary|filter=.*|linguist-generated(?:=(?!false$).*)?)$/;
// How much a value `git check-attr` reports hides: 0 shows the diff, more hides more of it. A value written out as one of
// git's own words, as in `linguist-generated=unset`, comes with its equals sign, `=unset`.
const HIDES = {
  diff: (value) => {
    if (value === 'set') return 0;
    // Left to git, which hides the diff of a file with a NUL byte.
    return value === 'unspecified' ? 1 : 2;
  },
  filter: (value) => (['unspecified', 'unset'].includes(value) ? 0 : 1),
  // GitHub takes any value but `false` as generated.
  'linguist-generated': (value) => (['unspecified', 'unset', 'false'].includes(value) ? 0 : 1),
};

const SENSITIVE = [
  [/^\.github\//, 'CI and repository settings'],
  [/(^|\/)(AGENTS|CLAUDE)\.md$/, 'agent instructions'],
  [/^\.(agents|claude|codex)\//, 'agent skills and settings'],
  [/(^|\/)CODEOWNERS$/, 'code owners'],
  [GITATTRIBUTES, 'git attributes, which can hide a file from a diff'],
  [PACKAGE_JSON, 'package manifest'],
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
  let inHunks = false;   // after a file's first @@, every line is content until the next file's `diff --git`
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = { path: diffHeaderPath(raw), status: 'modified', added: [] };
      files.push(file);
      inHunks = false;
    } else if (!file) {
      continue;
    } else if (raw.startsWith('@@')) {
      inHunks = true;
      line = Number(raw.match(/\+(\d+)/)?.[1] ?? 0);
    } else if (inHunks) {
      // A content line starts with +, - or a space (or a backslash for "No newline at end of file"), so `+++ x`
      // here is the added line `++ x`, not a file header.
      if (raw.startsWith('+')) {
        file.added.push({ line, text: raw.slice(1) });
        line += 1;
      }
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
      file.path = headerPath(raw);
    } else if (raw.startsWith('+++ ')) {
      if (raw !== '+++ /dev/null') file.path = headerPath(raw);
    }
  }
  return files;
}

// The path on a `--- ` or `+++ ` line. git ends an unquoted path that contains a space with a tab there.
const headerPath = (raw) => gitPath(raw.slice(4).replace(/\t$/, ''));

// The new path on a `diff --git` line: `a/P b/P` when the path is the same on both sides, even if P has spaces;
// otherwise the last ` b/` part.
function diffHeaderPath(raw) {
  const names = raw.slice('diff --git '.length);
  const samePath = names.match(/^a\/([\s\S]*) b\/\1$/);
  if (samePath) return gitPath(`b/${samePath[1]}`);
  const match = raw.match(/ ("?)b\/(.+)\1$/);
  if (!match) return '';
  const [, quote, path] = match;
  return gitPath(`${quote}b/${path}${quote}`);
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

/** The added lines of a file to read as text. In a file with a binary extension these are only the lines that are text
 * themselves, so neither its name nor one binary line hides the others. */
export const textLines = ({ path, added }) => (BINARY_EXTENSIONS.test(path) ? added.filter(({ text }) => !NOT_TEXT.test(text)) : added);

export function hiddenCharacters(file) {
  return textLines(file).filter(({ text, line }) => HIDDEN_CHARS.test(line === 1 ? text.replace(/^\uFEFF/, '') : text))
    .map(({ line }) => ({ path: file.path, line, message: 'adds a bidirectional or zero-width Unicode character' }));
}

/** The rules in a .gitattributes file as git reads them, one per line: [{ line, text, pattern, attributes }]. */
function attributeRules(source) {
  // git skips a byte-order mark at the start of a checked out file.
  return (source ?? '').replace(/^\uFEFF/, '').split('\n').flatMap((raw, index) => {
    // git reads a line as a C string, which ends at a NUL byte, and so does a pattern with an escaped one.
    const text = raw.split('\0')[0];
    // A pattern in C-style quotes may have attributes right after the closing quote.
    const match = text.match(/^[ \t\r]*(?:("(?:[^"\\]|\\.)*")|([^ \t\r]+))([\s\S]*)$/);
    if (!match || match[2]?.startsWith('#')) return [];
    const [, quoted, plain, attributes] = match;
    return [{ line: index + 1, text, pattern: quoted ? gitPath(quoted, false).split('\0')[0] : plain, attributes: attributes.split(/[ \t\r]+/) }];
  });
}

/** Lines a .gitattributes change adds that hide the diff of files that aren't binary by their extension, whether or not
 * such a file exists yet. `before` and `after` are its text at each end: a renamed file has no added lines in the diff.
 * The messages quote nothing from the file. */
export function diffHidingAttributes(path, before, after) {
  const old = new Set(attributeRules(before).map(({ text }) => text));
  const out = [];
  for (const { line, text, pattern, attributes } of attributeRules(after)) {
    if (old.has(text)) continue;
    // [attr]name defines a macro that any other line can use, whatever its name looks like.
    if (!pattern.startsWith('[attr]') && BINARY_EXTENSIONS.test(pattern)) continue;
    if (attributes.some((attribute) => DIFF_HIDING_ATTRIBUTE.test(attribute))) out.push({ path, line, message: 'has a rule that hides the diff of files that are not binary' });
  }
  return out;
}

/** Files whose diff a change to the .gitattributes files hides, one finding per attribute. `before` and `after` map each
 * file at the head to its attributes under the rules at each end, as git resolves them: so a reordered, overridden or
 * deleted rule counts, in any directory. `isBinary(file)` says whether git shows no diff for its content anyway; it is
 * asked about a file with a binary extension. */
export function effectiveAttributeChanges(path, before, after, isBinary) {
  const out = [];
  for (const [attribute, hides] of Object.entries(HIDES)) {
    const files = [...after].filter(([file, values]) => {
      const old = before.get(file)[attribute];
      const now = values[attribute];
      const hidden = hides(now) > hides(old) || (hides(now) > 0 && now !== old && hides(now) === hides(old));
      return hidden && !(BINARY_EXTENSIONS.test(file) && isBinary(file));
    });
    if (files.length) out.push({ path, message: `changes the ${attribute} attribute, which hides the diff of ${files.length} ${files.length === 1 ? 'file' : 'files'}` });
  }
  return out;
}

/** A NUL byte in a file that isn't binary by its extension: git and GitHub then show no diff for it. */
function nulByte(file) {
  if (BINARY_EXTENSIONS.test(file.path)) return [];
  const first = file.added.find(({ text }) => text.includes('\0'));
  return first ? [{ path: file.path, line: first.line, message: 'has a NUL byte, so git and GitHub show it as a binary file without a diff' }] : [];
}

/** Findings for the text of a .gitattributes file at the head, or null if it can't be read: { failures, hiding }. The whole
 * file is read, not its added lines: a renamed file has none. */
function attributeFileFindings(path, before, after) {
  if (after === null) return { failures: [{ path, message: "can't be read, so what it hides can't be checked" }], hiding: [] };
  const line = after.split('\n').findIndex((text) => text.includes('\0')) + 1;
  // git ends a line at a NUL byte, and nothing needs one here.
  return { failures: line ? [{ path, line, message: 'has a NUL byte, which hides the rest of its line' }] : [], hiding: diffHidingAttributes(path, before, after) };
}

/** A YAML file that can't be read or parsed: no documents, nothing in it to read differently. */
const unreadableYaml = () => ({ documents: null, problems: [] });

/** The documents of a YAML file, with Maps for mappings, and what in it another YAML parser, such as pnpm's, could
 * read differently: { documents, problems }. `documents` is null when the file can't be parsed. */
export function readYaml(source, YAML) {
  const problems = new Set();
  try {
    // The yaml package also reads a directive right after a byte-order mark.
    if (/^\uFEFF?%/m.test(source)) problems.add('a YAML directive');
    // pnpm's parsers also end a line at a lone carriage return, U+0085, U+2028 or U+2029; the yaml package doesn't.
    if (/\r(?!\n)|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0085\u2028\u2029]/.test(source)) problems.add('a line break other than a newline, or a control character');
    const documents = [];
    const stream = YAML.parseAllDocuments(source, { uniqueKeys: true, merge: false });
    // With no document in it, the stream itself carries the parse errors.
    if (stream.errors?.length || stream.warnings?.length) return unreadableYaml();
    for (const doc of stream) {
      for (const error of [...doc.errors, ...doc.warnings]) {
        // pnpm reads a key longer than YAML's 1024-character limit as written, and so does this parser.
        if (error.code === 'KEY_OVER_1024_CHARS') continue;
        if (error.code !== 'DUPLICATE_KEY') return unreadableYaml();
        problems.add('a duplicate key');
      }
      YAML.visit(doc, {
        Node(_, node) {
          if (YAML.isAlias(node)) problems.add('an alias');
          if (node.anchor) problems.add('an anchor');
          if (node.tag) problems.add('an explicit tag');
        },
        Pair(_, pair) {
          if (!YAML.isScalar(pair.key)) problems.add('a key that is not a plain value');
          else if (pair.key.value === '<<') problems.add('a merge key');
        },
      });
      documents.push(doc.toJS({ mapAsMap: true }));
    }
    return { documents, problems: [...problems] };
  } catch {
    return unreadableYaml();
  }
}

/** Workspace settings by name in a message. pnpm's are camelCase words; any other key is only counted. */
function settingNames(keys) {
  const known = keys.filter((key) => /^[a-z]+(?:[A-Z][a-z]*)*$/.test(key));
  const other = keys.length - known.length;
  return [...known, ...(other ? [`${other} with an unusual name`] : [])].join(', ');
}

/** Workspace settings, other than the project list and catalogs, that differ between two parsed workspace files. */
export function workspaceSettingChanges(before, after) {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => !OPEN_WORKSPACE_KEYS.has(key) && !isDeepStrictEqual(before.get(key), after.get(key)))
    .map(String).sort();
}

/** The registry's tarball URL for a package name and version. */
const registryTarball = (name, version) => `${ALLOWED_REGISTRY}${name}/-/${name.split('/').pop()}-${version}.tgz`;

/** Why a tarball URL does not match the registry's canonical URL for a package, or undefined. */
function tarballProblem([, name, version], actual) {
  const expected = registryTarball(name, version);
  return actual !== expected ? `does not fetch ${name}@${version} from the registry's ${expected}` : undefined;
}

/** Why a lockfile integrity field is missing or empty, or undefined. */
const integrityProblem = (id, value) => (typeof value !== 'string' || !value ? `has no integrity for ${id}` : undefined);

/** Why one lockfile package entry is not a registry package fetched by its own name and version, or undefined. */
function registryEntryProblem(id, entry) {
  const match = id.match(REGISTRY_KEY);
  if (!match) return 'has an entry that is not a registry package name and version';
  const resolution = entry instanceof Map ? entry.get('resolution') : undefined;
  if (!(resolution instanceof Map)) return `has no resolution the guard can read for ${id}`;
  if ([...resolution.keys()].some((name) => name !== 'integrity' && name !== 'tarball')) return `does not resolve ${id} from the npm registry`;
  const integrityError = integrityProblem(id, resolution.get('integrity'));
  if (integrityError) return integrityError;
  const tarball = resolution.get('tarball');
  if (tarball === undefined) return undefined;
  return tarballProblem(match, tarball);
}

/** Lockfile packages that don't come from the npm registry by their own name and version. pnpm fetches a package
 * only by the resolution of its entry here, so these parsed entries, not the text of the file, are what is checked. */
export function lockfileEntries(path, documents) {
  const out = [];
  for (const doc of documents) {
    const packages = doc instanceof Map ? doc.get('packages') : undefined;
    if (packages === undefined || packages === null) continue;
    if (!(packages instanceof Map)) { out.push({ path, message: "has a packages section the guard can't read" }); continue; }
    for (const [key, entry] of packages) {
      const message = registryEntryProblem(String(key), entry);
      if (message) out.push({ path, message });
    }
  }
  return out;
}

/** Packages in an npm lockfile that don't come from the npm registry by their own name and version, with an
 * integrity. `lock` is the parsed file, or null if it isn't JSON. */
export function npmLockfileEntries(path, lock) {
  const packages = lock?.packages;
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) return [{ path, message: "can't be read, so where its packages come from can't be checked" }];
  const out = [];
  for (const [key, entry] of Object.entries(packages)) {
    if (key === '') continue;   // the guard's own package.json
    const id = `${key.replace(/^(.*\/)?node_modules\//, '')}@${entry?.version}`;
    const match = key.startsWith('node_modules/') ? id.match(REGISTRY_KEY) : null;
    if (!match) { out.push({ path, message: 'has an entry that is not a registry package name and version' }); continue; }
    const problem = tarballProblem(match, entry.resolved) ?? integrityProblem(id, entry.integrity);
    if (problem) out.push({ path, message: problem });
  }
  return out;
}

// The messages below name a field and never quote its value: a command, a URL or a setting can hold any kind of
// credential, and the output is public. The reviewer reads the value in the diff.

/** What happened to a field. */
function verb(old, now) {
  if (old === undefined) return 'adds';
  return now === undefined ? 'removes' : 'changes';
}

/** Install-time scripts a package.json change adds or alters. */
export function installScriptChanges(path, before, after) {
  const out = [];
  const beforeScripts = (before && before.scripts) || {};
  const afterScripts = (after && after.scripts) || {};
  for (const name of INSTALL_SCRIPTS) {
    const old = beforeScripts[name];
    const now = afterScripts[name];
    if (now !== undefined && now !== old) out.push({ path, message: `${verb(old, now)} the "${name}" script` });
  }
  // gypfile: false turns off the node-gyp build pnpm runs for a project with a binding.gyp.
  if (!isDeepStrictEqual(before?.gypfile, after?.gypfile)) out.push({ path, message: `${verb(before?.gypfile, after?.gypfile)} "gypfile"` });
  return out;
}

/** package.json fields that pick the pnpm version or a runtime, added, changed or removed. */
export function packageManagerChanges(path, before, after) {
  const field = (pkg, keys) => keys.reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), pkg);
  const out = [];
  for (const keys of PACKAGE_MANAGER_FIELDS) {
    const old = field(before, keys);
    const now = field(after, keys);
    if (!isDeepStrictEqual(old, now)) out.push({ path, message: `${verb(old, now)} "${keys.join('.')}"` });
  }
  return out;
}

/** A dependency's name in a message, if it can be one on npm. */
const packageName = (name) => (/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9._~-]+$/i.test(name) ? name : 'with a name npm does not allow');

/** Dependency names a package.json change adds, or whose version spec changes. */
export function dependencyChanges(path, before, after) {
  const out = [];
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const old = (before && before[field]) || {};
    for (const [name, spec] of Object.entries((after && after[field]) || {})) {
      if (old[name] === undefined) out.push({ path, message: `adds ${field.replace('ies', 'y')} ${packageName(name)}` });
      else if (old[name] !== spec) out.push({ path, message: `changes the version of ${field.replace('ies', 'y')} ${packageName(name)}` });
    }
  }
  return out;
}

export function sensitiveArea(path) {
  return SENSITIVE.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}

export function suspiciousLines(file) {
  if (/(^|\/)(pnpm-lock\.yaml|package-lock\.json)$|\.(svg|map|snap|lock)$/.test(file.path)) return [];
  const out = [];
  for (const { text, line } of textLines(file)) {
    for (const [pattern, why] of SUSPICIOUS) {
      if (pattern.test(text)) out.push({ path: file.path, line, message: why });
    }
  }
  return out;
}

// A file that isn't there: no documents, nothing in it to read differently.
const NO_FILE = () => ({ documents: [], problems: [], absent: true });

/** A finding when a parsed YAML file uses features pnpm could read differently, or null. */
function yamlInterpretationFinding(path, { problems }, extraProblem) {
  const reasons = extraProblem ? [...problems, extraProblem] : problems;
  if (!reasons.length) return null;
  return { path, message: `uses ${reasons.join(', ')}, which pnpm could read differently from this check` };
}

/** Findings for a change to the root workspace file: settings outside packages and catalogs that change, YAML pnpm
 * could read differently, or a file that can't be read. `before` and `after` are readYamlChange()'s. */
function workspaceFindings({ before, after }) {
  // The settings mapping: empty for a missing or empty file, null for one that isn't a mapping or can't be parsed.
  const settings = (parsed) => {
    if (!parsed.documents) return null;
    const [doc] = parsed.documents;
    if (doc === undefined || doc === null) return new Map();
    return doc instanceof Map ? doc : null;
  };
  const beforeSettings = settings(before);
  const afterSettings = settings(after);
  if (!beforeSettings || !afterSettings) return [{ path: WORKSPACE, message: "can't be read, so its install settings can't be checked" }];
  const ambiguous = yamlInterpretationFinding(WORKSPACE, after, after.documents.length > 1 ? 'more than one YAML document' : undefined);
  if (ambiguous) return [ambiguous];
  const changed = workspaceSettingChanges(beforeSettings, afterSettings);
  return changed.length ? [{ path: WORKSPACE, message: `changes workspace settings other than packages and catalogs: ${settingNames(changed)}` }] : [];
}

/** Findings for a change to the root lockfile: `failures` for every author (a package from outside the registry, a
 * file that can't be read, YAML pnpm could read differently) and `install` for a change to the documents that pin
 * pnpm and config dependencies. */
function lockfileFindings({ before, after }) {
  // A lockfile that is there must be readable: at least one document, and every document a mapping.
  const unusable = (parsed) => !parsed.documents
    || (!parsed.absent && (!parsed.documents.length || parsed.documents.some((doc) => !(doc instanceof Map))));
  if (unusable(after)) return { failures: [{ path: LOCKFILE, message: "can't be read, so where its packages come from can't be checked" }], install: [] };
  const failures = [];
  const ambiguous = yamlInterpretationFinding(LOCKFILE, after, after.documents.length > 2 ? 'more than two YAML documents' : undefined);
  if (ambiguous) failures.push(ambiguous);
  failures.push(...lockfileEntries(LOCKFILE, after.documents));
  // Every document but the last pins the pnpm version and config dependencies; the last is the dependency tree.
  const pinned = (parsed) => parsed.documents.slice(0, -1);
  const install = before.documents && isDeepStrictEqual(pinned(before), pinned(after)) ? []
    : [{ path: LOCKFILE, message: 'changes its first document, which pins the pnpm version and config dependencies' }];
  return { failures, install };
}

/** A root pnpm YAML file at both ends: before is what the base branch has; after is absent if the file left this path,
 * and unreadable if it can't be checked (a symlink, or a file that can't be parsed). */
function readYamlChange(file, path, { read, yaml, base, head }) {
  const readYamlAt = (ref) => {
    const source = read(ref, path);
    return source === null ? unreadableYaml() : readYaml(source, yaml);
  };
  const before = file.status === 'added' ? NO_FILE() : readYamlAt(base);
  let after;
  if (file.status === 'deleted' || file.path !== path) after = NO_FILE();
  else if (file.symlink) after = unreadableYaml();
  else after = readYamlAt(head);
  return { before, after };
}

/** Checks pnpm hooks, pnpm-managed files, the root workspace file, and the root lockfile for one diff entry. */
function checkPnpmFiles(file, renamedFrom, context) {
  const failures = [];
  const install = [];
  const verb = ({ added: 'adds', deleted: 'deletes' })[file.status] ?? 'changes';
  const paths = [file.path, renamedFrom].filter(Boolean);

  if (paths.some((path) => PNPMFILE.test(path))) {
    install.push({ path: file.path, message: 'changes a pnpm install hook' });
  }
  for (const path of paths) {
    if (path === WORKSPACE || path === LOCKFILE) continue;
    const kind = PNPM_FILES.find(([pattern]) => pattern.test(path))?.[1];
    if (kind) install.push({ path, message: `${path === file.path ? verb : 'renames away'} ${kind}` });
  }
  if (paths.includes(WORKSPACE)) install.push(...workspaceFindings(readYamlChange(file, WORKSPACE, context)));
  if (paths.includes(LOCKFILE)) {
    const lockfile = lockfileFindings(readYamlChange(file, LOCKFILE, context));
    failures.push(...lockfile.failures);
    install.push(...lockfile.install);
  }
  return { failures, install };
}

/** Everything the guard reports for one PR: { failures, warnings }. `read(ref, path)` returns a file's text at a ref,
 * or null; `yaml` is the `yaml` package; `attributes(ref)` returns the attributes of every file at the head under the
 * .gitattributes files at a ref, and `isBinary(path)` is about its content at the head, for effectiveAttributeChanges(). */
export function review({ files, read, yaml, attributes, isBinary, base, head, external }) {
  const failures = [];
  const warnings = [];
  const installFindings = external ? failures : warnings;   // fail for outside authors, warn for the team
  const readJson = (ref, path) => { try { return JSON.parse(read(ref, path)); } catch { return null; } };
  const attributeFile = files.flatMap(({ path, previousPath }) => [path, previousPath ?? path]).find((path) => GITATTRIBUTES.test(path));
  if (attributeFile) installFindings.push(...effectiveAttributeChanges(attributeFile, attributes(base), attributes(head), isBinary));
  for (const file of files) {
    const renamedFrom = file.previousPath && file.previousPath !== file.path ? file.previousPath : undefined;
    const pnpm = checkPnpmFiles(file, renamedFrom, { read, yaml, base, head });
    failures.push(...pnpm.failures);
    installFindings.push(...pnpm.install);

    // A package.json deleted or renamed away no longer pins anything at its path.
    const deleted = file.status === 'deleted';
    const removedPath = deleted ? file.path : renamedFrom;
    if (removedPath) {
      if (PACKAGE_JSON.test(removedPath)) {
        installFindings.push(...packageManagerChanges(removedPath, readJson(base, removedPath), null));
      }
      const area = sensitiveArea(removedPath);
      if (area) warnings.push({ path: removedPath, message: `${deleted ? 'deletes' : 'renames away'} ${area}` });
    }
    if (deleted) continue;
    failures.push(...hiddenCharacters(file));
    if (GITATTRIBUTES.test(file.path)) {
      const before = file.status === 'added' || renamedFrom ? null : read(base, file.path);
      const found = attributeFileFindings(file.path, before, read(head, file.path));
      failures.push(...found.failures);
      installFindings.push(...found.hiding);
    } else {
      warnings.push(...nulByte(file));
    }
    if (NPM_LOCKFILES.test(file.path)) failures.push(...npmLockfileEntries(file.path, readJson(head, file.path)));
    if (PACKAGE_JSON.test(file.path)) {
      const before = file.status === 'added' ? null : readJson(base, file.path);
      const after = readJson(head, file.path);
      if (file.symlink || after === null) {
        // A manifest the guard can't read can't be checked: a symlink, or a file that isn't JSON.
        installFindings.push({ path: file.path, message: `${file.symlink ? 'is a symlink' : 'is not valid JSON'}, so its install scripts can't be checked` });
      } else {
        installFindings.push(...installScriptChanges(file.path, before, after), ...packageManagerChanges(file.path, before, after));
        warnings.push(...dependencyChanges(file.path, before, after));
      }
    }
    const area = sensitiveArea(file.path);
    if (area) warnings.push({ path: file.path, message: `changes ${area}` });
    warnings.push(...suspiciousLines(file));
  }
  return { failures, warnings };
}

/** One finding as a GitHub Actions annotation, without secrets, and escaped as the Actions toolkit does so that text from
 * the PR (a path, a YAML key, a URL) stays inside this one command. */
export function annotation(level, { path, line, message }) {
  const data = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const property = (text) => data(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
  return `::${level} file=${property(redactPath(path))}${line ? `,line=${line}` : ''}::${data(redact(message))}`;
}

/** Text from the PR as literal Markdown on one line: every ASCII punctuation character escaped, and line breaks and
 * control characters shown as \u escapes. */
export function markdownText(text) {
  return String(text).replace(/[!-/:-@[-`{-~]/g, '\\$&')
    .replace(/[\x00-\x1f\x7f\x85\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function summary({ failures, warnings }, external) {
  const lines = ['## pr-guard', '', external
    ? 'The author is outside the team: a maintainer reads every warning below before this PR merges.'
    : 'The author is on the team.'];
  const list = (items) => items.map((i) => `- ${markdownText(redactPath(i.path))}${i.line ? `:${i.line}` : ''} ${markdownText(redact(i.message))}`);
  lines.push('', failures.length ? `### Failed (${failures.length})` : '### No failures', ...list(failures));
  lines.push('', warnings.length ? `### Look here (${warnings.length})` : '### Nothing to look at', ...list(warnings.slice(0, 200)));
  if (warnings.length > 200) lines.push(`- ...and ${warnings.length - 200} more`);
  return lines.join('\n');
}

// --- git and the command line -------------------------------------------------------------------------------------

/** The `yaml` package, from the directory whose package-lock.json pins it. */
export function loadYaml() {
  const require = createRequire(new URL('./pr-guard/package.json', import.meta.url));
  // Only the copy npm ci installed next to the guard, never a yaml package found further up the tree.
  const wanted = require('./package.json').dependencies.yaml;
  let version;
  try { ({ version } = require('./node_modules/yaml/package.json')); } catch { version = 'none'; }
  if (version !== wanted) throw new CheckError(`it needs yaml ${wanted} in scripts/pr-guard/node_modules, found ${version}; run npm run setup:pr-guard`);
  return require('./node_modules/yaml');
}

/** Reviews the diff between the merge base of `base` and `head` in the git repository at `cwd`. */
export function guard({ base, head = 'HEAD', association = '', cwd, yaml = loadYaml() }) {
  const run = gitIn(cwd);
  const git = (...args) => decode(run(args).stdout);
  const external = !TEAM_ASSOCIATIONS.has(association.toUpperCase());
  const to = commitOf(run, 'head', head);
  const mergeBase = git('merge-base', commitOf(run, 'base', base), to).trim();
  const files = parseDiff(git('diff', ...DIFF, mergeBase, to));
  // git exits with 128 when the path isn't in the commit.
  const blob = (ref, path) => { const { status, stdout } = run(['show', `${ref}:${path}`], { allowed: [0, 128] }); return status === 0 ? stdout : null; };
  const read = (ref, path) => { const bytes = blob(ref, path); return bytes && decode(bytes); };
  // git's own test: with a NUL byte this early it shows no diff, whatever the attributes.
  const isBinary = (path) => blob(to, path)?.subarray(0, 8000).includes(0) ?? false;
  const attributes = (ref) => {
    const paths = run(['ls-tree', '-r', '-z', '--full-tree', '--name-only', to]).stdout;
    const values = decode(run(['check-attr', `--source=${ref}`, '-z', '--stdin', ...Object.keys(HIDES)], { input: paths }).stdout).split('\0');
    const out = new Map();
    for (let i = 0; i + 2 < values.length; i += 3) {
      const [path, name, value] = values.slice(i, i + 3);
      out.set(path, { ...out.get(path), [name]: value });
    }
    // check-attr prints the same word for a state (`-name`, or no rule) and for that word as a value (`name=unset`). Only
    // the pathspec tells them apart. GitHub takes such a value as generated, and git as the name of a driver.
    const empty = git('hash-object', '-t', 'tree', '--stdin').trim();
    for (const name of Object.keys(HIDES)) {
      for (const word of ['set', 'unset', 'unspecified']) {
        const literal = git(`--attr-source=${ref}`, 'diff-tree', '-r', '-z', '--no-renames', '--name-only', empty, to, '--', `:(top,attr:${name}=${word})`);
        for (const path of literal.split('\0').filter(Boolean)) out.set(path, { ...out.get(path), [name]: `=${word}` });
      }
    }
    return out;
  };
  return { external, ...review({ files, read, yaml, attributes, isBinary, base: mergeBase, head: to, external }) };
}

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

function main() {
  const base = arg('base');
  if (!base) {
    console.error('usage: pr-guard.mjs --base <ref> [--head HEAD] [--author-association MEMBER]');
    process.exit(2);
  }
  let reviewed;
  try {
    reviewed = guard({ base, head: arg('head', 'HEAD'), association: arg('author-association') ?? '' });
  } catch (error) {
    couldNotCheck('pr-guard', error);
  }
  const { external, ...result } = reviewed;
  for (const f of result.failures) console.log(annotation('error', f));
  for (const w of result.warnings) console.log(annotation('warning', w));
  const text = summary(result, external);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  else console.log(text);
  process.exit(result.failures.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
