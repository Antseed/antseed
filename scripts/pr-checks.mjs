// What pr-guard and pr-hygiene share: which text is a secret, how text from a pull request may be printed, and how git is
// run. CI logs are public, so neither script prints a secret, or anything git printed when it failed.
import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';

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

// Where a key can start: not inside a word, but also right after an escape such as the \n of a JSON string.
const START = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}))`;
// The first group, when there is one, is the value that may be a placeholder.
const SECRETS = [
  // Every real key of this form has a digit; words such as `task-...` don't start at a boundary.
  [new RegExp(`${START}(sk-(?=[A-Za-z0-9_-]*\\d)[A-Za-z0-9_-]{20,})`, 'g'), 'an API key (sk-)'],
  [new RegExp(`(?:${START}|(?<=[_-]))(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})`, 'g'), 'a GitHub token'],
  [new RegExp(`(?:${START}|(?<=[_-]))(AKIA[0-9A-Z]{16})(?![0-9A-Z])`, 'g'), 'an AWS access key'],
  // With the rest of the text, which may be the key itself.
  [/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*/g, 'a PEM private key'],
  [/private_?key["'\]]{0,2}\s*[:=]\s*["'`]?(?:0x)?([0-9a-f]{64})(?![0-9a-f])/gi, 'a raw private key'],
  [/(?:g\.alchemy\.com|\.infura\.io)\/(?:ws\/)?v[23]\/([A-Za-z0-9_-]{20,})/g, 'an RPC URL with its key'],
];
// Too common in the repo to report, but never worth printing: what may be a raw private key without its name (most are
// hashes), and a URL with a login or a credential in its query. git keeps one slash of a URL in a path.
const UNPRINTABLE = [
  /([0-9a-f]{64,})/gi,
  /[a-z][a-z0-9+.-]*:\/{1,2}[^\s/?#@]*@\S*/gi,
  /[a-z][a-z0-9+.-]*:\/{1,2}\S*[?&][^\s=&]*(?:key|token|secret|password|auth|sig|signature)=\S*/gi,
];

const isSecret = (value) => typeof value !== 'string' || !(ANVIL_KEYS.has(value.toLowerCase()) || PLACEHOLDERS.has(value));

/** The secrets in a text, as messages without the secret. */
export const secretsIn = (text) => SECRETS.filter(([pattern]) => [...text.matchAll(pattern)].some(([, value]) => isSecret(value)))
  .map(([, what]) => `has what looks like ${what}; treat it as leaked and replace it`);

/** A text from a pull request with its secrets taken out. Use it before any escaping, which could split a secret. */
export const redact = (text) => [...SECRETS.map(([pattern]) => pattern), ...UNPRINTABLE]
  .reduce((out, pattern) => out.replace(pattern, (match, value) => (isSecret(value) ? '[hidden]' : match)), String(text));

/** A path from a pull request, or a note in its place if redact() would take something out of it. */
export const redactPath = (path) => (redact(path) === path ? path : '[hidden: the file name may hold a secret]');

/** A failure whose message is safe to print. */
export class CheckError extends Error {}

// Stands for bytes that are not UTF-8. Valid UTF-8 can't decode to it, unlike U+FFFD, which a text may contain.
const INVALID = '\uDCFF';
/** Matches a line that is not text: it has a NUL byte or bytes that are not UTF-8. With the `u` flag, because INVALID is
 * also half of some characters. */
export const NOT_TEXT = new RegExp(`[\\0${INVALID}]`, 'u');

/** git's output as text, with INVALID in the lines that are not UTF-8. */
export function decode(bytes) {
  if (isUtf8(bytes)) return bytes.toString('utf8');
  const lines = [];
  for (let start = 0; start <= bytes.length;) {
    const end = bytes.indexOf(10, start);
    const line = bytes.subarray(start, end < 0 ? bytes.length : end);
    lines.push(isUtf8(line) ? line.toString('utf8') : line.toString('utf8').replaceAll('\uFFFD', INVALID));
    if (end < 0) break;
    start = end + 1;
  }
  return lines.join('\n');
}

/** Runs git in `cwd`: git(args, { allowed, input }) returns { status, stdout }, with stdout as bytes. git's own output
 * can hold the lines it read, so an error names only the command. */
export const gitIn = (cwd) => (args, { allowed = [0], input } = {}) => {
  const { status, stdout, error } = spawnSync('git', ['-c', 'core.quotePath=false', '-c', 'log.showRoot=true', ...args],
    { cwd, input, maxBuffer: 256 * 1024 * 1024 });
  if (error || !allowed.includes(status)) throw new CheckError(`git ${args[0]} failed (${error?.code ?? `exit ${status}`})`);
  return { status, stdout };
};

/** The commit a command line option names. */
export function commitOf(git, option, ref) {
  const { status, stdout } = git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { allowed: [0, 1, 128] });
  if (status !== 0) throw new CheckError(`--${option} is not a commit in this repository`);
  return stdout.toString('utf8').trim();
}

// --text and --no-textconv: a NUL byte, a .gitattributes entry or a textconv filter in the PR must not replace a file's
// lines with "Binary files differ" or other text.
export const DIFF = ['--unified=0', '--no-color', '--no-ext-diff', '--text', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/'];

/** Ends a script that could not check the pull request, printing only messages from these scripts: any other error may
 * quote what it was reading. */
export function couldNotCheck(script, error) {
  console.log(`::error::${script} could not check this pull request: ${error instanceof CheckError ? error.message : 'unexpected error'}`);
  process.exit(2);
}
