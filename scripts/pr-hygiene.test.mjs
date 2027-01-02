import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CheckError, decode, NOT_TEXT } from './pr-checks.mjs';
import { checkLine, hygiene, review, whitespaceFindings } from './pr-hygiene.mjs';

// Every forbidden string is put together here, so this file passes the check it tests.
const random = 'q7Rk2ZpX9vLm4TnB8wYc3HdF6sGj5KeU';
const hex = '3f9c1e7ab2d84560'.repeat(4);
const secrets = {
  'an API key (sk-)': [`key: "${'sk' + '-proj-'}${random}"`, `${'sk' + '-ant-api03-'}${random}`],
  'a GitHub token': [`${'gh' + 'p_'}${random}`, `${'gh' + 's_'}${random}`, `${'github' + '_pat_'}${random}`],
  'an AWS access key': [`${'AK' + 'IA'}Q7RK2ZPX9VLM4TNB`],
  'a PEM private key': ['', 'RSA ', 'OPENSSH '].map((kind) => `-----${'BEGIN'} ${kind}PRIVATE KEY-----`),
  'a raw private key': [`PRIVATE_KEY=${hex}`, `DEPLOYER_PRIVATE_KEY: '0x${hex}'`, `{"privateKey":"${hex}"}`],
  'an RPC URL with its key': [`https://base-mainnet.g.alchemy.com/v2/${random}`, `wss://base-mainnet.infura.io/ws/v3/${random}`],
};
const trailer = (who) => `Co-Authored${'-By'}: ${who}`;

test('each kind of secret is an error that does not repeat the secret', () => {
  for (const [what, lines] of Object.entries(secrets)) {
    for (const line of lines) {
      assert.deepEqual(checkLine(line).errors, [`has what looks like ${what}; treat it as leaked and replace it`], what);
    }
  }
});

test('a known placeholder, a public Anvil key and text that only resembles a key pass', () => {
  for (const line of [
    'sk-or-v1-0123456789abcdef0123', 'Token sk-abcdefghijklmnopqrstuvwxyz0123 has expired', 'sk-ant-api03-secret-key-value', 'sk-ant-api03-secret-key-value-1',
    'sk-example-key',
    'https://base-mainnet.g.alchemy.com/v2/<key>', 'https://base-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWx/more',
    "DEPLOYER_PRIVATE_KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'", 'PRIVATE_KEY=0x...',
    "pem.includes('BEGIN PRIVATE KEY')", 'task-force-number-12-of-the-release', `txHash = '0x${hex}'`,
  ]) assert.deepEqual(checkLine(line), { errors: [], warnings: [] }, line);
});

test('a real key is not excused by a placeholder word or a repeated character in it', () => {
  const sk = 'sk' + '-';
  for (const line of [`${sk}example${random}`, `${sk}proj-secret-${random}`, `${sk}aaaaaaaa${random}`, `${sk}or-v1-0123456789abcdef0123${random}`, `${sk}ant-api03-secret-key-value-12`,
    `https://x.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWx${random}`, `PRIVATE_KEY=000000${hex.slice(6)}`]) {
    assert.equal(checkLine(line).errors.length, 1);
  }
});

test('AI attribution is an error; a person and a mention of the rule are not', () => {
  for (const line of [trailer('Claude Opus <user@example.com>'), trailer('Claude <user@example.com>'), trailer('Codex <user@example.com>'),
    trailer('GitHub Copilot <user@example.com>').toLowerCase(), trailer('Gemini <user@example.com>'), `  ${trailer('Ada')} <${'noreply'}@anthropic.com>`, `Signed-off-by: Ada <${'noreply'}@anthropic.com>`,
    `\u{1F916} Generated ${'with'} [Claude Code](https://example.com)`,
    `Generated ${'with'} [Claude Code](https://example.com)`]) {
    assert.equal(checkLine(line).errors.length, 1, line);
  }
  for (const line of [trailer('Claude Example <user@example.com>'), trailer('Ada Example <ada@example.com>'), 'No `Co-Authored-By` trailer for an agent, no "Generated with" line',
    `Never end a message with \`${trailer('Claude <user@example.com>')}\`.`, `Write to <${'noreply'}@anthropic.com>`, `no "Generated ${'with'} Claude Code" line`,
    'Connect Claude Code to the gateway']) {
    assert.deepEqual(checkLine(line).errors, [], line);
  }
});

test('harness paths are errors, and the Hermes Agent app keeps its own', () => {
  assert.equal(checkLine(`see ~/${'.antseed'}-wt/x/notes.md`).errors.length, 1);
  assert.equal(checkLine(`see ~/${'.her'}mes/runs/1.md`).errors.length, 1);
  assert.deepEqual(checkLine("configPath: '~/.hermes/config.yaml', skillsDir: '.hermes/skills'").errors, []);
});

test('home paths, raw addresses and ticket ids only warn', () => {
  const home = 'has a home directory path';
  const ip = 'has a raw IP address';
  const ticket = 'has what looks like an internal ticket id';
  const users = 'Users';
  for (const [line, warnings] of [
    [`/${users}/example/code`, [home]], [`cd /${'home'}/example`, [home]], [`C:\\${users}\\example`, [home]], [`'C:\\\\${users}\\\\example'`, [home]],
    [`http://${'8.8.8'}.8:80/`, [ip]], [`fixes ${'I'}-139`, [ticket]],
    ['/site/assets/home/meadow.webm', []], ['http://127.0.0.1:8377', []], ['0.0.0.0', []], ['198.51.100.7', []], ['1.2.3.4.5', []], ['300.1.2.3', []],
    ['API-139', []], ['WI-1', []],
  ]) assert.deepEqual(checkLine(line), { errors: [], warnings }, line);
  assert.deepEqual(checkLine('M8.1.2.3', { generated: true }).warnings, []);
});

test('files that hold secrets or local data fail when added, not when deleted', () => {
  const files = (status) => ['.env', 'apps/cli/.env.local', 'certs/a.pem', 'a.p12', 'AuthKey.p8', 'data/x.sqlite'].map((path) => ({ path, status, added: [] }));
  assert.equal(review(files('added'), []).errors.length, 6);
  assert.equal(review(files('deleted'), []).errors.length, 0);
  assert.equal(review([{ path: 'apps/cli/.env.example', status: 'added', added: [] }, { path: 'src/env.ts', status: 'added', added: [] }], []).errors.length, 0);
});

test('a key is found in a file whatever its name or its other bytes', () => {
  const [secret] = secrets['a GitHub token'];
  const errors = (path, ...lines) => review([{ path, status: 'added', added: lines.map((text, index) => ({ line: index + 1, text })) }], []).errors;
  for (const lines of [[secret], [`\uDCFFPNG\0${secret}`], ['\0', secret], ['\uFFFD', secret]]) {
    for (const path of ['logo.png', 'a.ts']) {
      assert.deepEqual(errors(path, ...lines), [{ path, line: lines.length, message: leaked }]);
    }
  }
  // The other rules read the text lines of a binary file, and only those.
  assert.deepEqual(errors('logo.png', `\0${trailer('Claude <user@example.com>')}`, trailer('Claude <user@example.com>')).map(({ line }) => line), [2]);
  assert.deepEqual(errors('logo.png', `Co-authored${'-by'}: \uFFFD Claude <user@example.com>`).length, 1);
});

test('a key after an escaped character in a string is found', () => {
  for (const escape of ['\\n', '\\t', '\\u000a']) {
    for (const what of ['an API key (sk-)', 'a GitHub token', 'an AWS access key']) {
      const key = secrets[what].at(-1);
      assert.equal(checkLine(`"first${escape}${key}"`).errors.length, 1, `${what} after ${escape}`);
    }
  }
  assert.deepEqual(checkLine('C:\\task-force-number-12-of-the-release').errors, []);
});

test('bytes that are not UTF-8 are told apart from a replacement character in the text', () => {
  assert.equal(decode(Buffer.from('a\uFFFD\n\u00e9\n')), 'a\uFFFD\n\u00e9\n');
  assert.equal(decode(Buffer.concat([Buffer.from('a\uFFFD\n'), Buffer.from([0x62, 0xff, 0x0a]), Buffer.from('\u00e9')])), 'a\uFFFD\nb\uDCFF\n\u00e9');
  assert.equal(decode(Buffer.from([0xff, 0x0a])), '\uDCFF\n');
  assert.equal(decode(Buffer.alloc(0)), '');
  // U+1F4FF ends in the surrogate that marks invalid bytes.
  assert.deepEqual(['\u{1F4FF}', '\uDCFF', '\0', '\u{1F4FF}\uDCFF'].map((text) => NOT_TEXT.test(text)), [false, true, true, true]);
});

test('whitespace errors and conflict markers are found in added lines', () => {
  const found = (path, lines, after = '', before = '') => whitespaceFindings([{ path, status: 'modified', added: lines.map((line, index) => ({ line: index + 1, text: line })) }],
    { before: () => before, after: () => after })
    .map(({ line, message }) => [line, message]);
  assert.deepEqual(found('a.ts', ['a ', '\tb\t', 'c\r', ' \td ', '  ok', '\tok']), [
    [1, 'has trailing whitespace'], [2, 'has trailing whitespace'], [3, 'has trailing whitespace'], [4, 'has trailing whitespace, space before tab in indent'],
  ]);
  const marker = (char) => char.repeat(7);
  assert.deepEqual(found('a.ts', [`${marker('<')} ours`, marker('='), `${marker('>')} theirs`, `${marker('|')} base`, '='.repeat(8), `${marker('<')}x`, ` ${marker('=')}`, `${marker('=')}\u00a0`]).map(([line]) => line), [1, 2, 3, 4]);
  // Blank lines at the end of the file, not before more of it.
  assert.deepEqual(found('a.ts', ['a', ''], 'a\n\n'), [[2, 'has a new blank line at the end of the file']]);
  assert.deepEqual(found('a.ts', ['a', ''], 'a\n\nb\n'), []);
  assert.deepEqual(found('a.ts', ['b'], 'b\n\n', 'a\n\n'), []);
  assert.deepEqual(found('a.ts', [], 'a\n\n', 'a\n\nb\n'), [[2, 'has a new blank line at the end of the file']]);
  // The text lines of a file with binary lines count, in one that is mostly binary too. There a few characters before a
  // space are chance, and so is a blank line at the end.
  const binary = '\0\uDCFF'.repeat(40);
  assert.deepEqual(found('a.ts', [`${'a'.repeat(20)}\0`, 'x ']), [[2, 'has trailing whitespace']]);
  for (const path of ['a.ts', 'logo.png', 'tool']) {
    assert.deepEqual(found(path, [binary, 'const a = 1; ', ` \tconst a = 1;`, `${marker('<')} ours`, marker('='), 'x ', `${binary} `, ''], 'a\n\n').map(([line]) => line), [2, 3, 4, 5], path);
  }
  assert.deepEqual(found('a.pdf', [binary, '0000000016 00000 n ', `${marker('>')} theirs`], 'a\n\n').map(([line]) => line), [3]);
});

/** A temporary git repository: `commit(files, message)` writes the files (null deletes one) and returns the commit. */
function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-hygiene-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=user@example.com', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      if (text === null) rmSync(join(dir, path));
      else writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
  };
  const commit = (files, message = 'change') => {
    write(files);
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  return { dir, git, write, commit };
}
const script = fileURLToPath(new URL('./pr-hygiene.mjs', import.meta.url));
/** Runs the command and checks that it never prints the secret, whatever happens. */
function runScript(dir, args, env = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
  for (const secret of [random, hex]) assert.ok(!(stdout + stderr).includes(secret), 'the secret is in the output');
  return { status, stdout, stderr };
}
const leaked = 'has what looks like a GitHub token; treat it as leaked and replace it';
const localFile = 'is a file that holds secrets or local data; do not commit it';

test('a pull request is checked from git: added lines, commit messages and lines hidden from the diff', (t) => {
  const { dir, commit } = repository(t);
  const [secret] = secrets['a GitHub token'];
  const base = commit({ 'old.ts': `${secret}\n` }, 'base');
  const clean = commit({ 'a.ts': 'export {};\n' }, 'fix: a clean change');
  assert.deepEqual(hygiene({ base, cwd: dir }), { errors: [], warnings: [] });

  const head = commit({ 'a.ts': `export {};\n\0\n${secret}\n`, '.gitattributes': '*.ts -diff\n' }, `fix: more\n\n${trailer('Claude <user@example.com>')}`);
  assert.deepEqual(hygiene({ base: clean, cwd: dir }).errors, [
    { path: 'a.ts', line: 3, message: leaked },
    { commit: head.slice(0, 12), message: 'has an AI attribution trailer' },
  ]);

  const failed = runScript(dir, ['--base', base]);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /^::error file=a\.ts,line=3::has what looks like a GitHub token/m);
  assert.equal(runScript(dir, ['--base', base, '--head', clean]).status, 0);
  assert.equal(runScript(dir, []).status, 2);
});

test('a secret or local file that a later commit removes is still found, once', (t) => {
  const { dir, commit } = repository(t);
  const [secret, other] = secrets['a GitHub token'];
  const base = commit({ 'a.ts': 'export {};\n' }, 'base');
  const first = commit({ 'a.ts': `export {};\n${secret}\n`, '.env': 'A=1\n' });
  commit({ 'a.ts': `// moved\nexport {};\n${secret}\n`, '.env': 'A=2\n' });
  commit({ 'a.ts': 'export {};\n', '.env': null });
  const at = { commit: first.slice(0, 12) };
  assert.deepEqual(hygiene({ base, cwd: dir }).errors, [
    { ...at, path: '.env', message: localFile },
    { ...at, path: 'a.ts', line: 2, message: leaked },
  ]);
  const { status, stdout } = runScript(dir, ['--base', base]);
  assert.equal(status, 1);
  assert.ok(stdout.includes(`::error::commit ${at.commit}, a.ts:2: ${leaked}`), 'the commit and place are named');

  // One the result still has is reported there only; another secret in the same file is its own finding.
  const last = commit({ 'a.ts': `export {};\n${other}\n` });
  assert.ok(last);
  assert.deepEqual(hygiene({ base, cwd: dir }).errors.filter(({ path }) => path === 'a.ts'), [
    { path: 'a.ts', line: 2, message: leaked }, { ...at, path: 'a.ts', line: 2, message: leaked },
  ]);
});

test('a merge is checked for what its author changed, not for what main brings in', (t) => {
  const { dir, git, write, commit } = repository(t);
  const [secret, other] = secrets['a GitHub token'];
  const start = commit({ 'a.ts': 'one\n' }, 'base');
  git('checkout', '-q', '-b', 'pr');
  commit({ 'a.ts': 'mine\n' });
  git('checkout', '-q', '-b', 'trunk', start);
  const trunk = commit({ 'a.ts': 'theirs\n', 'main.ts': `${other}\n` });
  git('checkout', '-q', 'pr');
  assert.throws(() => git('merge', '-q', 'trunk'), 'the merge conflicts');
  write({ 'a.ts': `${secret}\n`, 'b.pem': 'x\n' });
  git('commit', '-q', '-m', 'merge');
  const merge = git('rev-parse', 'HEAD').slice(0, 12);
  commit({ 'a.ts': 'mine and theirs\n', 'b.pem': null });
  assert.deepEqual(hygiene({ base: trunk, cwd: dir }).errors, [
    { commit: merge, path: 'a.ts', line: 1, message: leaked },
    { commit: merge, path: 'b.pem', message: localFile },
  ]);
});

test('a whitespace error on a line with a secret reports both, and prints neither line', (t) => {
  const { dir, commit } = repository(t);
  const [secret] = secrets['a GitHub token'];
  const base = commit({ 'a.ts': 'export {};\n' }, 'base');
  commit({ 'a.ts': `export {};\nconst key = '${secret}'; \n` });
  const { status, stdout } = runScript(dir, ['--base', base]);
  assert.equal(status, 1);
  assert.deepEqual(stdout.trim().split('\n'), [
    `::error file=a.ts,line=2::${leaked}`, '::error file=a.ts,line=2::has trailing whitespace', 'pr-hygiene: 2 errors, 0 warnings',
  ]);
});

test('the attributes of the pull request and a NUL byte do not turn off the whitespace check', (t) => {
  const { dir, commit } = repository(t);
  const base = commit({ 'a.ts': 'export {};\n' }, 'base');
  commit({
    '.gitattributes': '* -whitespace -diff conflict-marker-size=20\n',
    'a.ts': `export {};\nx \n${'<'.repeat(7)} ours\n`, 'b.ts': '// a comment that is long enough\n\0\ny \n', 'c.ts': 'z\n\n',
  });
  assert.deepEqual(hygiene({ base, cwd: dir }).errors, [
    { path: 'a.ts', line: 2, message: 'has trailing whitespace' }, { path: 'a.ts', line: 3, message: 'has leftover conflict marker' },
    { path: 'b.ts', line: 3, message: 'has trailing whitespace' }, { path: 'c.ts', line: 2, message: 'has a new blank line at the end of the file' },
  ]);
});

test('with a merge commit, the result is what the merge adds to a main that has moved on', (t) => {
  const { dir, git, write, commit } = repository(t);
  const [secret, other] = secrets['a GitHub token'];
  const base = commit({ 'a.ts': 'one\n' }, 'base');
  git('checkout', '-q', '-b', 'pr');
  const first = commit({ 'b.ts': `${secret}\n` });
  const head = commit({ 'b.ts': 'x \n' });
  git('checkout', '-q', '-b', 'trunk', base);
  const trunk = commit({ 'main.ts': `${other} \n` });
  git('merge', '-q', '--no-ff', '--no-commit', 'pr');
  // Only the merge has this line: neither the base branch nor the pull request does.
  write({ 'merged.ts': 'y \n' });
  git('commit', '-q', '-m', `merge ${trailer('Claude <user@example.com>')}\n\n${trailer('Claude <user@example.com>')}`);
  const merge = git('rev-parse', 'HEAD');
  const inHistory = { commit: first.slice(0, 12), path: 'b.ts', line: 1, message: leaked };
  const inResult = { path: 'b.ts', line: 1, message: 'has trailing whitespace' };
  assert.deepEqual(hygiene({ base, head, cwd: dir }).errors, [inHistory, inResult]);
  const merged = [inHistory, inResult, { path: 'merged.ts', line: 1, message: 'has trailing whitespace' }];
  // The event's base can be older than the commit GitHub merged into.
  for (const from of [base, trunk]) assert.deepEqual(hygiene({ base: from, head, merge, cwd: dir }).errors, merged);
  assert.deepEqual(hygiene({ base, head, merge: head, cwd: dir }).errors, [inHistory, inResult]);

  for (const wrong of [first, trunk]) {
    const { status, stdout } = runScript(dir, ['--base', base, '--head', head, '--merge', wrong]);
    assert.equal(status, 2);
    assert.match(stdout, /--merge is not a merge of --head into --base$/m);
  }
  assert.match(runScript(dir, ['--base', merge, '--head', head, '--merge', merge]).stdout, /--merge is not a merge of --head into --base$/m);
  for (const missing of ['', random]) {
    assert.match(runScript(dir, ['--base', base, '--head', head, '--merge', missing]).stdout, /--merge is not a commit in this repository$/m);
  }
  assert.equal(runScript(dir, ['--base', base, '--head', head, '--merge', merge]).status, 1);
});

test('a secret in a file name is found and not printed', (t) => {
  const { dir, commit } = repository(t);
  const [secret] = secrets['a GitHub token'];
  const base = commit({ 'a.ts': 'export {};\n' }, 'base');
  commit({ [`${secret.match(/gh\w+/)[0]}.ts`]: 'x \n', [`keys/a${hex}.ts`]: 'y \n' });
  const { status, stdout } = runScript(dir, ['--base', base]);
  assert.equal(status, 1);
  assert.match(stdout, /^::error file=\[hidden%3A the file name may hold a secret\]::its name has what looks like a GitHub token/m);
  assert.equal(stdout.match(/^::error file=\[hidden%3A the file name may hold a secret\],line=1::has trailing whitespace$/gm)?.length, 2);
});

test('a git failure stops the check without printing what git printed', (t) => {
  const { dir, commit } = repository(t);
  const base = commit({ 'a.ts': 'export {};\n' }, 'base');
  for (const args of [['--base', random], ['--base', base, '--head', random], [`--base=--output=${random}`]]) {
    const { status, stdout } = runScript(dir, args);
    assert.equal(status, 2);
    assert.match(stdout, /^::error::pr-hygiene could not check this pull request: --(base|head) is not a commit in this repository$/m);
  }
  assert.throws(() => hygiene({ base: 'missing', cwd: dir }), CheckError);

  // A git that answers the first questions, then fails with the secret in both of its outputs.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *rev-parse*|*merge-base*) echo ${base};; *) echo ${random}; echo ${random} >&2; exit 3;; esac\n`, { mode: 0o755 });
  const { status, stdout } = runScript(dir, ['--base', base], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(status, 2);
  assert.equal(stdout, '::error::pr-hygiene could not check this pull request: git diff failed (exit 3)\n');
});
