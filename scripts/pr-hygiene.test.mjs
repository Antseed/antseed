import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLine, hygiene, review } from './pr-hygiene.mjs';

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

test('a placeholder, a public Anvil key and text that only resembles a key pass', () => {
  for (const line of [
    'sk-or-v1-0123456789abcdef0123', 'Token sk-abcdefghijklmnopqrstuvwxyz0123 has expired', 'sk-ant-api03-secret-key-value-1',
    `sk-${'a'.repeat(32)}`, 'https://base-mainnet.g.alchemy.com/v2/<key>', 'https://base-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWx/more',
    "DEPLOYER_PRIVATE_KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'", 'PRIVATE_KEY=0x...',
    "pem.includes('BEGIN PRIVATE KEY')", 'task-force-number-12-of-the-release', `txHash = '0x${hex}'`,
  ]) assert.deepEqual(checkLine(line), { errors: [], warnings: [] }, line);
});

test('AI attribution is an error; a person and a mention of the rule are not', () => {
  for (const line of [trailer('Claude Opus <user@example.com>'), trailer('Claude <user@example.com>'), trailer('Codex <user@example.com>'),
    trailer('GitHub Copilot <user@example.com>').toLowerCase(), trailer('Gemini <user@example.com>'), `user <${'noreply'}@anthropic.com>`,
    `Generated ${'with'} [Claude Code](https://example.com)`]) {
    assert.equal(checkLine(line).errors.length, 1, line);
  }
  for (const line of [trailer('Claude Example <user@example.com>'), trailer('Ada Example <ada@example.com>'), 'No `Co-Authored-By` trailer for an agent, no "Generated with" line',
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

test('a pull request is checked from git: added lines, commit messages and lines hidden from the diff', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-hygiene-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=user@example.com', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const [secret] = secrets['a GitHub token'];
  git('init', '-q');
  const base = commit({ 'old.ts': `${secret}\n` }, 'base');
  const clean = commit({ 'a.ts': 'export {};\n' }, 'fix: a clean change');
  assert.deepEqual(hygiene({ base, cwd: dir }), { errors: [], warnings: [] });

  const head = commit({ 'a.ts': `export {};\n\0\n${secret}\n`, '.gitattributes': '*.ts -diff\n' }, `fix: more\n\n${trailer('Claude <user@example.com>')}`);
  assert.deepEqual(hygiene({ base: clean, cwd: dir }).errors, [
    { path: 'a.ts', line: 3, message: 'has what looks like a GitHub token; treat it as leaked and replace it' },
    { commit: head.slice(0, 12), message: 'has an AI attribution trailer' },
  ]);

  const script = fileURLToPath(new URL('./pr-hygiene.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
  const failed = run('--base', base);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /^::error file=a\.ts,line=3::has what looks like a GitHub token/m);
  assert.ok(!(failed.stdout + failed.stderr).includes(random), 'the secret is not in the output');
  assert.equal(run('--base', base, '--head', clean).status, 0);
  assert.equal(run().status, 2);
});
