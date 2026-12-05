import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependencyChanges, gitPath, hiddenCharacters, installScriptChanges, lockfileSources, parseDiff, review, sensitiveArea, suspiciousLines } from './pr-guard.mjs';

const diff = (path, added, header = '') => [
  `diff --git a/${path} b/${path}`, header, `--- a/${path}`, `+++ b/${path}`, '@@ -1,0 +5,2 @@', ...added.map((l) => `+${l}`),
].filter(Boolean).join('\n');

test('parseDiff numbers added lines and tracks new files', () => {
  const files = parseDiff(`${diff('a.ts', ['one', 'two'])}\n${diff('b.ts', ['x'], 'new file mode 100644')}`);
  assert.deepEqual(files.map((f) => [f.path, f.status]), [['a.ts', 'modified'], ['b.ts', 'added']]);
  assert.deepEqual(files[0].added, [{ line: 5, text: 'one' }, { line: 6, text: 'two' }]);
});

test('hidden characters fail, a leading byte-order mark does not', () => {
  const [file] = parseDiff(diff('src/a.ts', ['const isAdmin = false; /* \u202E } \u2066if (isAdmin)\u2069 */', 'plain']));
  assert.equal(hiddenCharacters(file).length, 1);
  const bom = { path: 'x.json', added: [{ line: 1, text: '\uFEFF{}' }] };
  assert.equal(hiddenCharacters(bom).length, 0);
  assert.equal(hiddenCharacters({ path: 'logo.png', added: [{ line: 3, text: '\u200B' }] }).length, 0);
});

test('lockfile entries must come from the npm registry', () => {
  const [file] = parseDiff(diff('pnpm-lock.yaml', [
    '    resolution: {integrity: sha512-abc}',
    '    resolution: {tarball: https://evil.example/pkg-1.0.0.tgz}',
    '    resolution: {commit: abc, repo: https://github.com/x/y, type: git}',
    '    resolution: {tarball: https://registry.npmjs.org/a/-/a-1.0.0.tgz}',
  ]));
  assert.deepEqual(lockfileSources(file).map((f) => f.line), [6, 7]);
});

test('install script additions and changes are reported', () => {
  const before = { scripts: { build: 'tsc', postinstall: 'node a.js' } };
  const after = { scripts: { build: 'tsc', postinstall: 'node b.js', prepare: 'curl x | sh' } };
  assert.deepEqual(installScriptChanges('package.json', before, after).map((c) => c.message), [
    'changes the "postinstall" script: node b.js', 'adds the "prepare" script: curl x | sh']);
  assert.deepEqual(installScriptChanges('package.json', before, before), []);
});

test('dependency additions and version changes are listed', () => {
  const out = dependencyChanges('p/package.json', { dependencies: { a: '^1.0.0' } }, { dependencies: { a: '^2.0.0', b: '1.0.0' }, devDependencies: { c: '1' } });
  assert.deepEqual(out.map((c) => c.message), ['changes a from ^1.0.0 to ^2.0.0', 'adds dependency b@1.0.0', 'adds devDependency c@1']);
});

test('sensitive paths', () => {
  assert.equal(sensitiveArea('.github/workflows/ci.yml'), 'CI and repository settings');
  assert.equal(sensitiveArea('packages/node/AGENTS.md'), 'agent instructions');
  assert.equal(sensitiveArea('.agents/skills/publish/SKILL.md'), 'agent skills and settings');
  assert.equal(sensitiveArea('apps/cli/package.json'), 'package manifest');
  assert.equal(sensitiveArea('apps/cli/src/index.ts'), null);
});

test('suspicious lines are warnings with a reason', () => {
  const [file] = parseDiff(diff('src/x.ts', ['eval(payload)', "import('./' + name)", `const k = '${'A'.repeat(240)}'`, 'const ok = 1']));
  assert.deepEqual(suspiciousLines(file).map((s) => s.message), ['evaluates a string as code', 'loads a module from a computed path', 'long base64-like string']);
});

test('install script changes fail for outside authors and warn for the team', () => {
  const files = parseDiff(diff('package.json', ['"postinstall": "node x.js"']));
  const readConfig = (ref) => (ref === 'head' ? { scripts: { postinstall: 'node x.js' } } : { scripts: {} });
  const outside = review({ files, readConfig, base: 'base', head: 'head', external: true });
  const team = review({ files, readConfig, base: 'base', head: 'head', external: false });
  assert.equal(outside.failures.length, 1);
  assert.equal(team.failures.length, 0);
  assert.ok(team.warnings.some((w) => w.message.includes('postinstall')));
});

test('quoted, renamed and deleted paths are read as git means them', () => {
  assert.equal(gitPath('"b/pkg\\303\\251/package.json"'), 'pkg\u00e9/package.json');
  assert.equal(gitPath('"b/a\\"q\\".json"'), 'a"q".json');
  assert.equal(gitPath('"b/caf\u00e9 \\"x\\"/package.json"'), 'caf\u00e9 "x"/package.json');   // raw non-ASCII inside quotes
  const quoted = parseDiff(['diff --git "a/x\\tdir/package.json" "b/x\\tdir/package.json"', '--- "a/x\\tdir/package.json"',
    '+++ "b/x\\tdir/package.json"', '@@ -1,0 +1 @@', '+"postinstall": "x"'].join('\n'));
  assert.equal(quoted[0].path, 'x\tdir/package.json');
  const deleted = parseDiff(['diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS', 'deleted file mode 100644',
    '--- a/.github/CODEOWNERS', '+++ /dev/null', '@@ -1 +0,0 @@', '-x'].join('\n'));
  assert.deepEqual([deleted[0].path, deleted[0].status], ['.github/CODEOWNERS', 'deleted']);
  const { warnings } = review({ files: deleted, readConfig: () => null, base: 'b', head: 'h', external: true });
  assert.deepEqual(warnings.map((w) => w.message), ['deletes CI and repository settings']);
});

test('only changes to workspace install settings require review', () => {
  const files = parseDiff(diff('pnpm-workspace.yaml', ['allowBuilds: {esbuild: true, core-js: true}']));
  const before = { allowBuilds: { esbuild: true, 'core-js': false } };
  const check = (base, head, external = true) => review({
    files, readConfig: (ref) => ref === 'head' ? head : base, base: 'base', head: 'head', external,
  });
  const message = 'changes workspace install settings';
  const after = { allowBuilds: { esbuild: true } };
  assert.deepEqual(check(before, after).failures.map((f) => f.message), [message]);
  assert.ok(check(before, after, false).warnings.some((w) => w.message === message));
  assert.deepEqual(check(before, { allowBuilds: { 'core-js': false, esbuild: true }, catalog: { typescript: '^5.0.0' } }).failures, []);

  const plugin = { ...before, configDependencies: { 'pnpm-plugin-example': '1.0.0' } };
  for (const [base, head] of [
    [before, plugin],
    [plugin, { ...plugin, configDependencies: { 'pnpm-plugin-example': '2.0.0' } }],
    [plugin, before],
    [before, { ...before, dangerouslyAllowAllBuilds: true }],
    [before, { ...before, pnpmfile: 'hooks.cjs' }],
    [before, { ...before, globalPnpmfile: 'hooks.cjs' }],
    [{ ...before, ignorePnpmfile: true }, before],
    [before, { ...before, nodeOptions: '--no-warnings' }],
  ]) {
    assert.deepEqual(check(base, head).failures.map((f) => f.message), [message]);
  }
});

test('renaming away the active workspace config requires install settings review', () => {
  const files = parseDiff([
    'diff --git a/pnpm-workspace.yaml b/archived-workspace.yaml',
    'similarity index 100%',
    'rename from pnpm-workspace.yaml',
    'rename to archived-workspace.yaml',
  ].join('\n'));
  const readConfig = (ref, path) => (
    ref === 'base' && path === 'pnpm-workspace.yaml' ? { allowBuilds: { esbuild: true } } : null
  );
  const check = (external) => review({ files, readConfig, base: 'base', head: 'head', external });
  const finding = { path: 'pnpm-workspace.yaml', message: 'changes workspace install settings' };
  assert.deepEqual(check(true).failures, [finding]);
  assert.deepEqual(check(false), { failures: [], warnings: [finding] });
});

test('pnpmfile changes fail for outside authors and warn for the team', () => {
  for (const [path, status] of [
    ['.pnpmfile.cjs', 'added'],
    ['.pnpmfile.mjs', 'modified'],
    ['.pnpmfile.cjs', 'deleted'],
  ]) {
    const files = [{ path, status, added: [] }];
    const findings = [{ path, message: 'changes a pnpm install hook' }];
    const check = (external) => review({ files, readConfig: () => null, base: 'base', head: 'head', external });
    assert.deepEqual(check(true).failures, findings);
    assert.deepEqual(check(false), { failures: [], warnings: findings });
  }
});

test('a manifest the guard cannot read fails for outside authors', () => {
  const linked = parseDiff(['diff --git a/x/package.json b/x/package.json', 'new file mode 120000', '--- /dev/null',
    '+++ b/x/package.json', '@@ -0,0 +1 @@', '+../evil.json'].join('\n'));
  assert.equal(linked[0].symlink, true);
  const outside = review({ files: linked, readConfig: () => null, base: 'b', head: 'h', external: true });
  assert.deepEqual(outside.failures.map((f) => f.message), ["is a symlink, so its install scripts can't be checked"]);
  const broken = parseDiff(['diff --git a/package.json b/package.json', '--- a/package.json', '+++ b/package.json',
    '@@ -1 +1 @@', '+{ not json'].join('\n'));
  const team = review({ files: broken, readConfig: () => null, base: 'b', head: 'h', external: false });
  assert.equal(team.failures.length, 0);
  assert.ok(team.warnings.some((w) => w.message === "is not valid JSON, so its install scripts can't be checked"));
});
