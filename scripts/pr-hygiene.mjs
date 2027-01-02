#!/usr/bin/env node
// pr-hygiene: what must not land in this public repository, checked on the lines and commit messages a pull request
// adds. It reads only git, needs no install and no secrets, and never prints the text it matched.
//
// It FAILS on a secret (an API key, token, private key or keyed RPC URL), a file that holds secrets or local data
// (.env, *.pem, *.sqlite, ...), AI attribution, and the paths of a local agent harness.
// It WARNS, and passes, on a home directory path, a raw IP address and an internal ticket id.
//
// A test that needs a key uses an obvious placeholder (see PLACEHOLDER) or one of Anvil's public development keys.
//
// Usage: node scripts/pr-hygiene.mjs --base <ref> [--head HEAD]
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { annotation, BINARY_EXTENSIONS, parseDiff } from './pr-guard.mjs';

// Words and runs that a made-up key has and a random one practically never does.
const PLACEHOLDER = /example|secret|placeholder|dummy|fake|leaked|redacted|your[-_]|abcdefgh|01234567|12345678|(.)\1{5}/i;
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
  [new RegExp(`co-authored-by:.*(?:${AGENT})`, 'i'), 'has an AI attribution trailer'],
  [/noreply@anthropic\.com/i, 'has an AI attribution address'],
  [/generated (?:with|by) \[?claude code/i, 'has an AI attribution line'],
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

const isSecret = (value) => value === undefined || !(ANVIL_KEYS.has(value.toLowerCase()) || PLACEHOLDER.test(value));

/** What is wrong with one line: { errors, warnings }, each a list of messages without the matched text. */
export function checkLine(text, { generated = false } = {}) {
  const errors = SECRETS.filter(([pattern]) => [...text.matchAll(pattern)].some(([, value]) => isSecret(value)))
    .map(([, what]) => `has what looks like ${what}; treat it as leaked and replace it`);
  for (const [pattern, message] of FORBIDDEN) if (pattern.test(text)) errors.push(message);
  const warnings = [];
  if (!generated) {
    for (const [pattern, message] of ADVISORY) if (pattern.test(text)) warnings.push(message);
    if (hasRawIp(text)) warnings.push('has a raw IP address');
  }
  return { errors, warnings };
}

/** Findings for parsed diff files and commits ({ id, message }): { errors, warnings } of { path, line, message }. */
export function review(files, commits) {
  const errors = [];
  const warnings = [];
  const add = (found, at) => {
    errors.push(...found.errors.map((message) => ({ ...at, message })));
    warnings.push(...found.warnings.map((message) => ({ ...at, message })));
  };
  for (const { path, status, added } of files) {
    if (status === 'deleted') continue;
    if (SECRET_FILES.test(path)) errors.push({ path, message: 'is a file that holds secrets or local data; do not commit it' });
    if (BINARY_EXTENSIONS.test(path)) continue;
    const generated = GENERATED.test(path);
    for (const { line, text } of added) add(checkLine(text, { generated }), { path, line });
  }
  for (const { id, message } of commits) {
    for (const text of message.split('\n')) add(checkLine(text), { commit: id.slice(0, 12) });
  }
  return { errors, warnings };
}

/** Reviews what `head` adds to its merge base with `base`, in the git repository at `cwd`. */
export function hygiene({ base, head = 'HEAD', cwd }) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const mergeBase = git('merge-base', base, head).trim();
  // --text and --no-textconv: a .gitattributes entry or a NUL byte in the PR must not hide a file's lines.
  const files = parseDiff(git('-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-color', '--no-ext-diff', '--text', '--no-textconv',
    '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', mergeBase, head));
  const commits = git('log', '-z', '--format=%H%n%B', `${mergeBase}..${head}`).split('\0').filter(Boolean)
    .map((entry) => ({ id: entry.slice(0, entry.indexOf('\n')), message: entry.slice(entry.indexOf('\n') + 1) }));
  return review(files, commits);
}

const show = (level, finding) => (finding.commit
  ? `::${level}::commit ${finding.commit} ${finding.message}`
  : annotation(level, finding));

function main() {
  const { values } = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string', default: 'HEAD' } } });
  if (!values.base) {
    console.error('usage: pr-hygiene.mjs --base <ref> [--head HEAD]');
    process.exit(2);
  }
  const { errors, warnings } = hygiene(values);
  for (const finding of errors) console.log(show('error', finding));
  for (const finding of warnings) console.log(show('warning', finding));
  console.log(`pr-hygiene: ${errors.length} errors, ${warnings.length} warnings`);
  process.exit(errors.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
