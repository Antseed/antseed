#!/usr/bin/env node
// pr-hygiene: what must not land in this public repository, checked on what a pull request adds. It reads only git,
// needs no install and no secrets, and never prints the text it matched or what git printed: a line it reports may
// hold a secret, and CI logs are public.
//
// It FAILS on a secret (an API key, token, private key or keyed RPC URL) or a file that holds secrets or local data
// (.env, *.pem, *.sqlite, ...) in any commit of the PR, because a merge keeps every commit; and, in the PR's result and
// its commit messages, on AI attribution, the paths of a local agent harness, conflict markers and trailing whitespace.
// It WARNS, and passes, on a home directory path, a raw IP address and an internal ticket id.
//
// Usage: node scripts/pr-hygiene.mjs --base <ref> [--head HEAD]
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { annotation, isBinary, parseDiff } from './pr-guard.mjs';

// The made-up keys tests and docs use, whole: a key that only contains one of them is reported. A new one needs no
// entry here if it can't be a real key, such as `sk-example-key` (no digit).
const PLACEHOLDERS = new Set([
  'sk-or-v1-0123456789abcdef0123', 'sk-abcdefghijklmnopqrstuvwxyz0123', 'sk-ant-api03-secret-key-value', 'sk-ant-api03-secret-key-value-1',
  'AbCdEfGhIjKlMnOpQrStUvWx',
  'AKIAIOSFODNN7EXAMPLE', // from the AWS documentation
]);
// The private keys Anvil prints for its default mnemonic. They are public; tests and local chains use them.
const ANVIL_KEYS = new Set([
  'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a', '8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  '92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e', '4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
  'dbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97', '2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6',
]);

// The first group, when there is one, is the value that may be a placeholder.
const SECRETS = [
  // Every real key of this form has a digit; words such as `task-...` don't start at a boundary.
  [/(?<![A-Za-z0-9_-])(sk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,})/g, 'an API key (sk-)'],
  [/(?<![A-Za-z0-9])(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, 'a GitHub token'],
  [/(?<![A-Za-z0-9])(AKIA[0-9A-Z]{16})(?![0-9A-Z])/g, 'an AWS access key'],
  [/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g, 'a PEM private key'],
  [/private_?key["'\]]{0,2}\s*[:=]\s*["'`]?(?:0x)?([0-9a-f]{64})(?![0-9a-f])/gi, 'a raw private key'],
  [/(?:g\.alchemy\.com|\.infura\.io)\/(?:ws\/)?v[23]\/([A-Za-z0-9_-]{20,})/g, 'an RPC URL with its key'],
];

const SECRET_FILES = /(^|\/)\.env(\.local|\.[^/]+\.local)?$|\.(pem|p8|p12|pfx|sqlite3?)$/i;

const AGENT = String.raw`anthropic|openai|\bcodex\b|\bcopilot\b|\bgemini\b|cursoragent|\bclaude(?=\s*(?:<|\(|code|opus|sonnet|haiku|fable|$))`;
const FORBIDDEN = [
  // A trailer starts its line; a sentence that quotes one does not.
  [new RegExp(`^\\s*(?:co-authored-by:.*(?:${AGENT})|[a-z]+(?:-[a-z]+)*-by:.*noreply@anthropic\\.com)`, 'i'), 'has an AI attribution trailer'],
  [/^\W*generated (?:with|by) \[?claude code/i, 'has an AI attribution line'],
  // ~/.hermes/config.yaml and .hermes/skills belong to Hermes Agent, an app Antseed connects to.
  [/\.antseed-wt\/|\.hermes\/(?!config\.yaml|skills\b)/, 'has a path of a local agent harness'],
];

const ADVISORY = [
  [/(?<![\w.~/-])\/(?:Users|home)\/[A-Za-z0-9]|\b[A-Za-z]:\\+Users\\/, 'has a home directory path'],
  [/(?<![\w-])I-\d+\b/, 'has what looks like an internal ticket id'],
];
// Loopback, unspecified, broadcast and the documentation ranges name no real host.
const HARMLESS_IP = /^(?:127\.|0\.0\.0\.0$|255\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;
// Numbers and ids in these files are generated.
const GENERATED = /(^|\/)(pnpm-lock\.yaml|package-lock\.json)$|\.(svg|map|snap|lock)$/;

const hasRawIp = (text) => [...text.matchAll(/(?<![\w.-])(?:\d{1,3}\.){3}\d{1,3}(?![\w.-])/g)]
  .some(([ip]) => ip.split('.').every((part) => Number(part) <= 255) && !HARMLESS_IP.test(ip));

const isSecret = (value) => value === undefined || !(ANVIL_KEYS.has(value.toLowerCase()) || PLACEHOLDERS.has(value));

/** The secrets in a line, as messages without the secret. */
const secretsIn = (text) => SECRETS.filter(([pattern]) => [...text.matchAll(pattern)].some(([, value]) => isSecret(value)))
  .map(([, what]) => `has what looks like ${what}; treat it as leaked and replace it`);

/** What is wrong with one line: { errors, warnings }, each a list of messages without the matched text. */
export function checkLine(text, { generated = false } = {}) {
  const errors = secretsIn(text);
  for (const [pattern, message] of FORBIDDEN) if (pattern.test(text)) errors.push(message);
  const warnings = [];
  if (!generated) {
    for (const [pattern, message] of ADVISORY) if (pattern.test(text)) warnings.push(message);
    if (hasRawIp(text)) warnings.push('has a raw IP address');
  }
  return { errors, warnings };
}

/** A path as it can be printed: hidden if its name holds a secret, and without control characters. */
const printable = (path) => (secretsIn(path).length ? '[hidden: the file name holds a secret]' : path.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '?'));

/** The secrets one parsed diff adds: [{ path, line, message, text }], where `text` is the line and is never printed. */
function addedSecrets(files) {
  const out = [];
  for (const file of files) {
    const { path, status, added } = file;
    if (status === 'deleted') continue;
    if (SECRET_FILES.test(path)) out.push({ path, message: 'is a file that holds secrets or local data; do not commit it', text: '' });
    out.push(...secretsIn(path).map((message) => ({ path, message: `its name ${message}`, text: '' })));
    if (isBinary(file)) continue;
    for (const { line, text } of added) out.push(...secretsIn(text).map((message) => ({ path, line, message, text })));
  }
  return out;
}

/**
 * Findings for a PR: { errors, warnings } of { commit, path, line, message }, with printable paths. `files` is the
 * parsed diff of its result, `commits` its commits, oldest first: { id, message, files }. A secret that a commit adds
 * and the result no longer has is reported once, at the first commit with it.
 */
export function review(files, commits) {
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const addSecrets = (found, commit) => {
    for (const { text, ...finding } of found) {
      const key = JSON.stringify([finding.path, finding.message, text]);
      if (commit && seen.has(key)) continue;
      seen.add(key);
      errors.push({ ...commit, ...finding });
    }
  };
  addSecrets(addedSecrets(files));
  for (const file of files) {
    if (file.status === 'deleted' || isBinary(file)) continue;
    const generated = GENERATED.test(file.path);
    for (const { line, text } of file.added) {
      const secrets = secretsIn(text);
      const found = checkLine(text, { generated });
      errors.push(...found.errors.filter((message) => !secrets.includes(message)).map((message) => ({ path: file.path, line, message })));
      warnings.push(...found.warnings.map((message) => ({ path: file.path, line, message })));
    }
  }
  for (const { id, message, files: changed } of commits) {
    const commit = { commit: id.slice(0, 12) };
    addSecrets(addedSecrets(changed), commit);
    for (const text of message.split('\n')) {
      const found = checkLine(text);
      errors.push(...found.errors.map((problem) => ({ ...commit, message: problem })));
      warnings.push(...found.warnings.map((problem) => ({ ...commit, message: problem })));
    }
  }
  const shown = (finding) => (finding.path === undefined ? finding : { ...finding, path: printable(finding.path) });
  return { errors: errors.map(shown), warnings: warnings.map(shown) };
}

const WHITESPACE = ['trailing whitespace', 'space before tab in indent', 'indent with spaces', 'tab in indent', 'new blank line at EOF', 'leftover conflict marker'];

/** What `git diff --check` reports, as findings without the lines it prints: after each problem comes the line, which
 * starts with a plus. */
export function whitespaceFindings(output) {
  const out = [];
  for (const raw of output.split('\n')) {
    const match = raw.startsWith('+') ? null : raw.match(/^(.+):(\d+): ([a-zA-Z ,]+?)\.?$/);
    if (!match) continue;
    const found = match[3].split(', ');
    const reasons = WHITESPACE.filter((reason) => found.includes(reason));
    if (reasons.length) out.push({ path: printable(match[1]), line: Number(match[2]), message: `has ${reasons.join(', ')}` });
  }
  return out;
}

/** A failure whose message is safe to print. */
export class HygieneError extends Error {}

const DIFF = ['--unified=0', '--no-color', '--no-ext-diff', '--text', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/'];

/** Reviews what `head` adds to its merge base with `base`, and each commit on the way, in the git repository at `cwd`. */
export function hygiene({ base, head = 'HEAD', cwd }) {
  // git's own output can hold the lines it read, so an error names only the command.
  const run = (allowed, ...args) => {
    const { status, stdout, error } = spawnSync('git', ['-c', 'core.quotePath=false', '-c', 'log.showRoot=true', ...args],
      { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (error || !allowed.includes(status)) throw new HygieneError(`git ${args[0]} failed (${error?.code ?? `exit ${status}`})`);
    return { status, stdout };
  };
  const git = (...args) => run([0], ...args).stdout;
  const commitOf = (name, ref) => {
    const { status, stdout } = run([0, 1, 128], 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`);
    if (status !== 0) throw new HygieneError(`--${name} is not a commit in this repository`);
    return stdout.trim();
  };
  const from = commitOf('base', base);
  const to = commitOf('head', head);
  const mergeBase = git('merge-base', from, to).trim();

  // --text and --no-textconv: a .gitattributes entry or a NUL byte in the PR must not hide a file's lines.
  const files = parseDiff(git('diff', ...DIFF, mergeBase, to));

  const range = `${from}..${to}`;
  // --remerge-diff shows a merge as what its author changed in git's own merge, so not the lines main brings in. The
  // marker is random: no line of a diff can pass for the start of a commit.
  const marker = `commit-${randomUUID()} `;
  const patches = new Map(git('log', '--reverse', `--format=${marker}%H`, '--remerge-diff', ...DIFF, range).split(marker).slice(1)
    .map((entry) => [entry.slice(0, entry.indexOf('\n')), parseDiff(entry)]));
  const commits = git('log', '--reverse', '-z', '--format=%H %P%n%B', range).split('\0').filter(Boolean).map((entry) => {
    const end = entry.indexOf('\n');
    const [id, ...parents] = entry.slice(0, end).trim().split(' ');
    // git remerges two parents only.
    const changed = parents.length > 2 ? parseDiff(git('diff', ...DIFF, parents[0], id)) : patches.get(id);
    if (!changed) throw new HygieneError('git log left out a commit');
    return { id, message: entry.slice(end + 1), files: changed };
  });

  const result = review(files, commits);
  const check = run([0, 2], 'diff', '--check', '--no-color', '--no-ext-diff', mergeBase, to);
  const whitespace = whitespaceFindings(check.stdout);
  if (check.status !== 0 && whitespace.length === 0) whitespace.push({ message: 'git diff --check found a whitespace problem; run it locally to see where' });
  return { errors: [...result.errors, ...whitespace], warnings: result.warnings };
}

/** One finding as a workflow command. An annotation can only point at a file of the result, so a commit is named in the text. */
function show(level, { commit, path, line, message }) {
  if (commit === undefined && path !== undefined) return annotation(level, { path, line, message });
  const place = [commit && `commit ${commit}`, path && `${path}${line ? `:${line}` : ''}`].filter(Boolean).join(', ');
  const text = `${place ? `${place}: ` : ''}${message}`.replace(/%/g, '%25');
  return `::${level}::${text}`;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string', default: 'HEAD' } } }));
  } catch {
    values = {};
  }
  if (!values.base) {
    console.error('usage: pr-hygiene.mjs --base <ref> [--head HEAD]');
    process.exit(2);
  }
  let result;
  try {
    result = hygiene(values);
  } catch (error) {
    // Only this script's own messages: any other error may quote what it was reading.
    console.log(`::error::pr-hygiene could not check this pull request: ${error instanceof HygieneError ? error.message : 'unexpected error'}`);
    process.exit(2);
  }
  for (const finding of result.errors) console.log(show('error', finding));
  for (const finding of result.warnings) console.log(show('warning', finding));
  console.log(`pr-hygiene: ${result.errors.length} errors, ${result.warnings.length} warnings`);
  process.exit(result.errors.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
