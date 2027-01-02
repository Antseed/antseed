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
// Usage: node scripts/pr-hygiene.mjs --base <ref> [--head HEAD] [--merge <GitHub's merge of head into base>]
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CheckError, commitOf, couldNotCheck, decode, DIFF, gitIn, NOT_TEXT, redactPath, secretsIn } from './pr-checks.mjs';
import { annotation, parseDiff, textLines } from './pr-guard.mjs';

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

/** A path as it can be printed: hidden if its name may hold a secret, and without control characters. */
const printable = (path) => redactPath(path).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '?');

const shown = (finding) => (finding.path === undefined ? finding : { ...finding, path: printable(finding.path) });

/** The secrets one parsed diff adds: [{ path, line, message, text }], where `text` is the line and is never printed. */
function addedSecrets(files) {
  const out = [];
  for (const { path, status, added } of files) {
    if (status === 'deleted') continue;
    if (SECRET_FILES.test(path)) out.push({ path, message: 'is a file that holds secrets or local data; do not commit it', text: '' });
    out.push(...secretsIn(path).map((message) => ({ path, message: `its name ${message}`, text: '' })));
    // A binary file too: a key in its bytes leaks the same.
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
    if (file.status === 'deleted') continue;
    const generated = GENERATED.test(file.path);
    for (const { line, text } of textLines(file)) {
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
  return { errors: errors.map(shown), warnings: warnings.map(shown) };
}

/** Whether a file's added text is mostly not text: over a tenth of it is NUL bytes or bytes that are not UTF-8. Compressed
 * data is far over that, and a text with a few such bytes far under it. */
function isBinary({ added }) {
  let length = 0;
  let binary = 0;
  for (const { text } of added) {
    length += text.length;
    if (NOT_TEXT.test(text)) binary += text.split(NOT_TEXT).length - 1;
  }
  return binary * 10 > length;
}

/** Whether a line has at least eight visible characters and no control characters. */
const isReadable = (text) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) && text.replace(/\s/g, '').length >= 8;

/** The blank lines at the end of a text, as { count, first }: how many, and the number of the first. */
function blankEnd(text) {
  const lines = text.replace(/\n$/, '').split('\n');
  let count = 0;
  while (count < lines.length - 1 && /^[ \t\r]*$/.test(lines.at(-1 - count))) count += 1;
  return { count, first: lines.length - count + 1 };
}

/**
 * The whitespace errors and conflict markers `git diff --check` looks for by default, on the added lines themselves. That
 * command follows the .gitattributes files of the PR, skips a file with a NUL byte, and prints each line. `before(path)`
 * and `after(path)` return a file's text at each end.
 *
 * In a binary file the lines that are text count too. Short pieces of compressed data often end in a space by chance, so a
 * whitespace error there needs a line with at least eight visible characters. A PDF's own format has spaces at line ends.
 */
export function whitespaceFindings(files, { before, after }) {
  const out = [];
  for (const file of files) {
    const { path, previousPath = path, status, added } = file;
    if (status === 'deleted') continue;
    const binary = isBinary(file);
    const pdf = /\.pdf$/i.test(path) && added.some(({ text }) => NOT_TEXT.test(text));
    for (const { line, text } of added) {
      if (binary && NOT_TEXT.test(text)) continue;
      const checked = !pdf && (!binary || isReadable(text));
      const reasons = [
        checked && /[ \t\r]$/.test(text) && 'trailing whitespace',
        checked && /^\t* +\t/.test(text.replace(/[ \t\r]+$/, '')) && 'space before tab in indent',
        /^([<=>|])\1{6}(?:[ \t\r]|$)/.test(text) && 'leftover conflict marker',
      ].filter(Boolean);
      if (reasons.length) out.push({ path, line, message: `has ${reasons.join(', ')}` });
    }
    if (binary || pdf) continue;
    // Deleting the last lines can leave a blank one at the end too, so this does not go by the added lines.
    const end = blankEnd(after(path));
    if (end.count && end.count > (status === 'added' ? 0 : blankEnd(before(previousPath)).count)) {
      out.push({ path, line: end.first, message: 'has a new blank line at the end of the file' });
    }
  }
  return out;
}

/**
 * Reviews a pull request in the git repository at `cwd`: each commit from `base` to `head`, and its result. The result is
 * what `merge`, GitHub's merge of `head` into the base branch, adds to that branch: the files the other CI jobs run on.
 * Without `merge`, or when it is `head` itself, it is what `head` adds to its merge base with `base`.
 */
export function hygiene({ base, head = 'HEAD', merge, cwd }) {
  const run = gitIn(cwd);
  const git = (...args) => decode(run(args).stdout);
  const from = commitOf(run, 'base', base);
  const to = commitOf(run, 'head', head);
  const result = merge === undefined ? to : commitOf(run, 'merge', merge);
  let before;
  if (result === to) {
    before = git('merge-base', from, to).trim();
  } else {
    // main may have moved on between the event's base and the merge, so its first parent can be a later commit.
    const parents = git('rev-list', '--parents', '-n', '1', result).trim().split(' ').slice(1);
    if (parents.length !== 2 || parents[1] !== to || run(['merge-base', '--is-ancestor', from, parents[0]], { allowed: [0, 1] }).status !== 0) {
      throw new CheckError('--merge is not a merge of --head into --base');
    }
    [before] = parents;
  }
  const files = parseDiff(git('diff', ...DIFF, before, result));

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
    if (!changed) throw new CheckError('git log left out a commit');
    return { id, message: entry.slice(end + 1), files: changed };
  });

  const { errors, warnings } = review(files, commits);
  // A submodule has no text here.
  const textAt = (ref) => (path) => { const { status, stdout } = run(['show', `${ref}:${path}`], { allowed: [0, 128] }); return status === 0 ? decode(stdout) : ''; };
  const whitespace = whitespaceFindings(files, { before: textAt(before), after: textAt(result) });
  return { errors: [...errors, ...whitespace.map(shown)], warnings };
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
    ({ values } = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string', default: 'HEAD' }, merge: { type: 'string' } } }));
  } catch {
    values = {};
  }
  if (!values.base) {
    console.error('usage: pr-hygiene.mjs --base <ref> [--head HEAD] [--merge <ref>]');
    process.exit(2);
  }
  let result;
  try {
    result = hygiene(values);
  } catch (error) {
    couldNotCheck('pr-hygiene', error);
  }
  for (const finding of result.errors) console.log(show('error', finding));
  for (const finding of result.warnings) console.log(show('warning', finding));
  console.log(`pr-hygiene: ${result.errors.length} errors, ${result.warnings.length} warnings`);
  process.exit(result.errors.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
