import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact, redactPath } from './pr-checks.mjs';
import {
  annotation, dependencyChanges, diffHidingAttributes, effectiveAttributeChanges, gitPath, guard, hiddenCharacters, installScriptChanges, loadYaml, lockfileEntries, markdownText,
  npmLockfileEntries, packageManagerChanges, parseDiff, readYaml, review, sensitiveArea, summary, suspiciousLines,
} from './pr-guard.mjs';

const YAML = loadYaml();

const diff = (path, added, header = '') => [
  `diff --git a/${path} b/${path}`, header, `--- a/${path}`, `+++ b/${path}`, '@@ -1,0 +5,2 @@', ...added.map((l) => `+${l}`),
].filter(Boolean).join('\n');

/** `read` for review(): files at each ref, as text or as a value written out as JSON or YAML by the file's name. */
const reader = (refs) => (ref, path) => {
  const value = refs[ref]?.[path];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  return /\.ya?ml$/.test(path) ? YAML.stringify(value) : JSON.stringify(value);
};
const reviewAs = (external, files, refs) => review({ files, read: reader(refs), yaml: YAML, attributes: () => new Map(), isBinary: () => true, base: 'base', head: 'head', external });
function assertOutsideFailureAndTeamWarning(files, refs, expected, label) {
  assert.deepEqual(reviewAs(true, files, refs).failures, [expected], label);
  const team = reviewAs(false, files, refs);
  assert.deepEqual(team.failures, [], label);
  assert.ok(team.warnings.some((w) => w.path === expected.path && w.message === expected.message), label);
}
const messages = (findings) => findings.map((f) => f.message);
const changed = (path, status = 'modified') => ({ path, status, added: [] });

/** The first document of a pnpm lockfile, which pins pnpm and config dependencies. */
const pinningDocument = (pnpm) => [
  '---', "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    configDependencies: {}',
  '    packageManagerDependencies:', '      pnpm:', `        specifier: ${pnpm}`, `        version: ${pnpm}`, '',
  'packages:', '', `  pnpm@${pnpm}:`, `    resolution: {integrity: sha512-pnpm-${pnpm}}`, '',
].join('\n');

/** The second document of a pnpm lockfile, with the given `packages` entries. */
const dependencyDocument = (packages = "  a@1.0.0:\n    resolution: {integrity: sha512-a}\n") => [
  '---', "lockfileVersion: '9.0'", '', 'packages:', '', packages,
].join('\n');

/** A pnpm lockfile: the document that pins pnpm, then the dependency tree with the given `packages` entries. */
const lockfile = (pnpm, packages) => `${pinningDocument(pnpm)}\n${dependencyDocument(packages)}`;

test('annotations keep the path and message of a finding inside one workflow command', () => {
  assert.equal(annotation('warning', { path: 'a.ts', line: 3, message: 'starts a process' }), '::warning file=a.ts,line=3::starts a process');
  assert.equal(annotation('error', { path: 'pnpm-workspace.yaml', message: 'changes workspace settings other than packages and catalogs: a\nb\r%' }),
    '::error file=pnpm-workspace.yaml::changes workspace settings other than packages and catalogs: a%0Ab%0D%25');
  assert.equal(annotation('error', { path: 'dir,x/a:b\n.yaml', message: 'adds an .npmrc' }), '::error file=dir%2Cx/a%3Ab%0A.yaml::adds an .npmrc');
});

test('parseDiff numbers added lines and tracks new files', () => {
  const files = parseDiff(`${diff('a.ts', ['one', 'two'])}\n${diff('b.ts', ['x'], 'new file mode 100644')}`);
  assert.deepEqual(files.map((f) => [f.path, f.status]), [['a.ts', 'modified'], ['b.ts', 'added']]);
  assert.deepEqual(files[0].added, [{ line: 5, text: 'one' }, { line: 6, text: 'two' }]);
});

test('a path with a space is read without the tab git prints after it', () => {
  const files = parseDiff([
    'diff --git a/packages/a b/package.json b/packages/a b/package.json', 'new file mode 100644', '--- /dev/null',
    '+++ b/packages/a b/package.json\t', '@@ -0,0 +1 @@', '+{}',
    'diff --git a/a b/x.bin b/a b/x.bin', 'new file mode 100644', 'Binary files /dev/null and b/a b/x.bin differ',
  ].join('\n'));
  assert.deepEqual(files.map((f) => f.path), ['packages/a b/package.json', 'a b/x.bin']);
});

test('content lines that look like file headers stay content', () => {
  const files = parseDiff([
    'diff --git a/pnpm-workspace.yaml b/pnpm-workspace.yaml', '--- a/pnpm-workspace.yaml', '+++ b/pnpm-workspace.yaml',
    '@@ -3 +3,3 @@', '-  core-js: false', '+  core-js: true', '+++ b/docs/notes.md: 1', '+scriptShell: ./tools/sh',
    'diff --git a/.pnpmfile.cjs b/.pnpmfile.cjs', 'new file mode 100644', '--- /dev/null', '+++ b/.pnpmfile.cjs',
    '@@ -0,0 +1,3 @@', '+/*', '+++ b/docs/hooks-example.md', '+*/',
    'diff --git a/.npmrc b/.npmrc', 'deleted file mode 100644', '--- a/.npmrc', '+++ /dev/null',
    '@@ -1,2 +0,0 @@', '-x=1', '--- a/docs/old.md',
  ].join('\n'));
  assert.deepEqual(files.map((f) => [f.path, f.status]), [['pnpm-workspace.yaml', 'modified'], ['.pnpmfile.cjs', 'added'], ['.npmrc', 'deleted']]);
  assert.deepEqual(files[0].added.map((a) => a.text), ['  core-js: true', '++ b/docs/notes.md: 1', 'scriptShell: ./tools/sh']);
  assert.deepEqual(files[1].added.map((a) => a.text), ['/*', '++ b/docs/hooks-example.md', '*/']);
  assert.deepEqual(messages(reviewAs(true, files.slice(1), {}).failures), ['changes a pnpm install hook', 'deletes an .npmrc']);
});

test('hidden characters fail, a leading byte-order mark does not', () => {
  const [file] = parseDiff(diff('src/a.ts', ['const isAdmin = false; /* \u202E } \u2066if (isAdmin)\u2069 */', 'plain']));
  assert.equal(hiddenCharacters(file).length, 1);
  const bom = { path: 'x.json', added: [{ line: 1, text: '\uFEFF{}' }] };
  assert.equal(hiddenCharacters(bom).length, 0);
  assert.equal(hiddenCharacters({ path: 'logo.png', added: [{ line: 3, text: '\uDCFFPNG\0\u200B' }] }).length, 0);
  // Text behind a binary extension is still read.
  const script = { path: 'logo.png', added: [{ line: 3, text: 'eval(x) // \u200B' }] };
  assert.equal(hiddenCharacters(script).length, 1);
  assert.equal(suspiciousLines(script).length, 1);
});

test('a valid lockfile passes however its YAML writes a package name or a registry URL', () => {
  // Added lines that only a parser reads right: a workspace dependency named `tarball` (its value on the next line),
  // and registry URLs in single quotes and in double quotes with a YAML escape (\x68 is "h").
  const packages = [
    '  tarball@1.0.0:', '    resolution: {integrity: sha512-t}', '',
    '  a@1.0.0:', "    resolution: {integrity: sha512-a, tarball: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz'}", '',
    '  b@1.0.0:', '    resolution: {integrity: sha512-b, tarball: "\\x68ttps://registry.npmjs.org/b/-/b-1.0.0.tgz"}', '',
    'importers:', '', '  apps/x:', '    dependencies:', '      tarball:', '        specifier: ^1.0.0', '        version: 1.0.0', '',
  ];
  const head = lockfile('12.26.0', packages.join('\n'));
  assert.deepEqual(lockfileEntries('pnpm-lock.yaml', readYaml(head, YAML).documents), []);
  const files = parseDiff(diff('pnpm-lock.yaml', packages));
  const refs = { base: { 'pnpm-lock.yaml': lockfile('12.26.0') }, head: { 'pnpm-lock.yaml': head } };
  for (const external of [true, false]) assert.deepEqual(reviewAs(external, files, refs).failures, [], `external: ${external}`);
});

test('install script additions and changes are reported', () => {
  const before = { scripts: { build: 'tsc', postinstall: 'node a.js' } };
  const after = { scripts: { build: 'tsc', postinstall: 'node b.js', prepare: 'curl x | sh' } };
  assert.deepEqual(installScriptChanges('package.json', before, after).map((c) => c.message), [
    'changes the "postinstall" script', 'adds the "prepare" script']);
  assert.deepEqual(installScriptChanges('package.json', before, before), []);
  const pnpmScripts = { scripts: { preprepare: 'a', postprepare: 'b', 'pnpm:devPreinstall': 'c' } };
  assert.deepEqual(installScriptChanges('package.json', null, pnpmScripts).map((c) => c.message), [
    'adds the "preprepare" script', 'adds the "postprepare" script', 'adds the "pnpm:devPreinstall" script']);
});

test('dependency additions and version changes are listed', () => {
  const out = dependencyChanges('p/package.json', { dependencies: { a: '^1.0.0' } }, { dependencies: { a: '^2.0.0', b: '1.0.0' }, devDependencies: { c: '1' } });
  assert.deepEqual(out.map((c) => c.message), ['changes the version of dependency a', 'adds dependency b', 'adds devDependency c']);
});

test('sensitive paths', () => {
  assert.equal(sensitiveArea('.github/workflows/ci.yml'), 'CI and repository settings');
  assert.equal(sensitiveArea('packages/node/AGENTS.md'), 'agent instructions');
  assert.equal(sensitiveArea('.agents/skills/publish/SKILL.md'), 'agent skills and settings');
  assert.equal(sensitiveArea('apps/cli/package.json'), 'package manifest');
  assert.equal(sensitiveArea('apps/cli/.gitattributes'), 'git attributes, which can hide a file from a diff');
  assert.equal(sensitiveArea('apps/cli/src/index.ts'), null);
});

test('suspicious lines are warnings with a reason', () => {
  const [file] = parseDiff(diff('src/x.ts', ['eval(payload)', "import('./' + name)", `const k = '${'A'.repeat(240)}'`, 'const ok = 1']));
  assert.deepEqual(suspiciousLines(file).map((s) => s.message), ['evaluates a string as code', 'loads a module from a computed path', 'long base64-like string']);
});

test('install script changes fail for outside authors and warn for the team', () => {
  const files = parseDiff(diff('package.json', ['"postinstall": "node x.js"']));
  const refs = { base: { 'package.json': { scripts: {} } }, head: { 'package.json': { scripts: { postinstall: 'node x.js' } } } };
  const outside = reviewAs(true, files, refs);
  const team = reviewAs(false, files, refs);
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
  const { warnings } = reviewAs(true, deleted, {});
  assert.deepEqual(warnings.map((w) => w.message), ['deletes CI and repository settings']);
});

test('workspace settings other than packages, catalog and catalogs fail for outside authors and warn for the team', () => {
  const files = [changed('pnpm-workspace.yaml')];
  const before = { packages: ['apps/*'], catalog: { typescript: '^7.0.2' }, nodeLinker: 'hoisted', allowBuilds: { esbuild: true } };
  const check = (head, external = true) => reviewAs(external, files, { base: { 'pnpm-workspace.yaml': before }, head: { 'pnpm-workspace.yaml': head } });
  const message = (keys) => `changes workspace settings other than packages and catalogs: ${keys}`;

  // The project list and the catalogs may change.
  const open = { ...before, packages: ['apps/*', 'tools/*'], catalog: { typescript: '^7.1.0' }, catalogs: { next: { react: '^20.0.0' } } };
  assert.deepEqual(check(open).failures, []);
  assert.deepEqual(messages(check(open, false).warnings), ['changes dependency resolution']);

  // Any other key, added, removed or changed, including settings pnpm adds in later releases.
  for (const [head, keys] of [
    [{ ...before, allowBuilds: { esbuild: true, 'core-js': true } }, 'allowBuilds'],
    [{ ...before, nodeLinker: undefined }, 'nodeLinker'],
    [{ ...before, trustLockfile: true }, 'trustLockfile'],
    [{ ...before, enableGlobalVirtualStore: true, scriptShell: './sh' }, 'enableGlobalVirtualStore, scriptShell'],
    [{ ...before, include: ['more-settings.yaml'] }, 'include'],
    [{ ...before, permissions: { 'core-js': { build: true } } }, 'permissions'],
    [{ ...before, registries: { default: 'https://registry.example.com/' } }, 'registries'],
  ]) {
    assert.deepEqual(check(head).failures, [{ path: 'pnpm-workspace.yaml', message: message(keys) }]);
    const team = check(head, false);
    assert.deepEqual(team.failures, []);
    assert.deepEqual(messages(team.warnings), [message(keys), 'changes dependency resolution']);
  }
});

test('a new or removed workspace file is compared with an empty one', () => {
  const added = [changed('pnpm-workspace.yaml', 'added')];
  assert.deepEqual(reviewAs(true, added, { head: { 'pnpm-workspace.yaml': { packages: ['apps/*'] } } }).failures, []);
  assert.deepEqual(messages(reviewAs(true, added, { head: { 'pnpm-workspace.yaml': { packages: ['apps/*'], nodeLinker: 'hoisted' } } }).failures),
    ['changes workspace settings other than packages and catalogs: nodeLinker']);
  const deleted = [changed('pnpm-workspace.yaml', 'deleted')];
  assert.deepEqual(messages(reviewAs(true, deleted, { base: { 'pnpm-workspace.yaml': { packages: ['apps/*'], allowBuilds: { esbuild: true } } } }).failures),
    ['changes workspace settings other than packages and catalogs: allowBuilds']);
});

test('renaming away the active workspace config requires install settings review', () => {
  const files = parseDiff([
    'diff --git a/pnpm-workspace.yaml b/archived-workspace.yaml',
    'similarity index 100%',
    'rename from pnpm-workspace.yaml',
    'rename to archived-workspace.yaml',
  ].join('\n'));
  const refs = { base: { 'pnpm-workspace.yaml': { allowBuilds: { esbuild: true } } } };
  const finding = { path: 'pnpm-workspace.yaml', message: 'changes workspace settings other than packages and catalogs: allowBuilds' };
  assert.deepEqual(reviewAs(true, files, refs).failures, [finding]);
  const team = reviewAs(false, files, refs);
  assert.deepEqual(team.failures, []);
  assert.deepEqual(team.warnings.filter((w) => w.path === 'pnpm-workspace.yaml'),
    [finding, { path: 'pnpm-workspace.yaml', message: 'renames away dependency resolution' }]);
});

test('YAML that pnpm could read differently fails in the workspace file for outside authors and warns for the team', () => {
  const files = [changed('pnpm-workspace.yaml')];
  for (const [head, feature] of [
    ['packages:\n  - &apps "apps/*"\ncatalog:\n  x: *apps\n', 'an alias'],
    ['packages:\n  - &apps "apps/*"\n', 'an anchor'],
    ['packages: []\n<<: {allowBuilds: {core-js: true}}\n', 'a merge key'],
    ['catalog: {}\nallowBuilds: {core-js: true}\ncatalog: {}\n', 'a duplicate key'],
    ['packages: []\n---\nallowBuilds: {core-js: true}\n', 'more than one YAML document'],
    ['packages: !!seq []\n', 'an explicit tag'],
    ['%YAML 1.2\n---\npackages: []\n', 'a YAML directive'],
    ['? [packages]\n: []\n', 'a key that is not a plain value'],
    ['\uFEFF%YAML 1.1\n---\npackages: []\n', 'a YAML directive'],
    ['packages: []\n# sorted\rscriptShell: ./sh\n', 'a line break other than a newline, or a control character'],
    ['packages: []\n# sorted\u2028scriptShell: ./sh\n', 'a line break other than a newline, or a control character'],
    ['packages: []\n# sorted\u0085scriptShell: ./sh\n', 'a line break other than a newline, or a control character'],
  ]) {
    const refs = { base: { 'pnpm-workspace.yaml': 'packages: []\n' }, head: { 'pnpm-workspace.yaml': head } };
    const [failure] = reviewAs(true, files, refs).failures;
    assert.ok(failure?.message.includes(feature) && failure.message.endsWith('which pnpm could read differently from this check'), `${feature}: ${failure?.message}`);
    const team = reviewAs(false, files, refs);
    assert.equal(team.failures.length, 0);
    assert.ok(team.warnings.some((w) => w.message.includes(feature)), feature);
  }
});

test('a workspace file the guard cannot read fails for outside authors and warns for the team', () => {
  const message = "can't be read, so its install settings can't be checked";
  for (const [files, head] of [
    [[changed('pnpm-workspace.yaml')], 'packages: [\n'],                       // not YAML
    [[changed('pnpm-workspace.yaml')], '- apps/*\n'],                          // not a mapping
    [[{ ...changed('pnpm-workspace.yaml'), symlink: true }], 'packages: []\n'],  // a symlink
  ]) {
    const refs = { base: { 'pnpm-workspace.yaml': 'packages: []\n' }, head: { 'pnpm-workspace.yaml': head } };
    assertOutsideFailureAndTeamWarning(files, refs, { path: 'pnpm-workspace.yaml', message }, head);
  }
});

test('pnpm files anywhere but the root workspace file and lockfile fail for outside authors and warn for the team', () => {
  for (const [file, message] of [
    [changed('apps/desktop/pnpm-workspace.yaml', 'added'), 'adds a pnpm workspace file'],
    [changed('pnpm-workspace.yml', 'added'), 'adds a pnpm workspace file'],
    [changed('packages/node/pnpm-lock.yaml', 'added'), 'adds a pnpm lockfile'],
    [changed('pnpm-lock.main.yaml', 'added'), 'adds a pnpm lockfile'],
    [changed('.npmrc', 'added'), 'adds an .npmrc'],
    [changed('apps/cli/.npmrc'), 'changes an .npmrc'],
    [changed('apps/cli/.npmrc', 'deleted'), 'deletes an .npmrc'],
    [changed('apps/cli/package.yaml', 'added'), 'adds a package.yaml or package.json5 manifest'],
    [changed('package.json5', 'added'), 'adds a package.yaml or package.json5 manifest'],
    [{ ...changed('docs/old-workspace.yaml'), previousPath: 'apps/x/pnpm-workspace.yaml' }, 'renames away a pnpm workspace file'],
  ]) {
    const path = file.previousPath ?? file.path;
    assertOutsideFailureAndTeamWarning([file], {}, { path, message }, file.path);
  }
});

test('a binding.gyp or a changed gypfile fails for outside authors and warns for the team', () => {
  const message = 'a binding.gyp, which pnpm builds on install';
  for (const [file, expected] of [
    [changed('apps/cli/binding.gyp', 'added'), { path: 'apps/cli/binding.gyp', message: `adds ${message}` }],
    [changed('binding.gyp'), { path: 'binding.gyp', message: `changes ${message}` }],
    [{ ...changed('apps/cli/binding.gyp'), previousPath: 'docs/build.txt' }, { path: 'apps/cli/binding.gyp', message: `changes ${message}` }],
    [{ ...changed('docs/build.txt'), previousPath: 'apps/cli/binding.gyp' }, { path: 'apps/cli/binding.gyp', message: `renames away ${message}` }],
  ]) {
    assertOutsideFailureAndTeamWarning([file], {}, expected, file.path);
  }
  const files = [changed('apps/cli/package.json')];
  const refs = { base: { 'apps/cli/package.json': { name: 'cli', gypfile: false } }, head: { 'apps/cli/package.json': { name: 'cli' } } };
  assertOutsideFailureAndTeamWarning(files, refs, { path: 'apps/cli/package.json', message: 'removes "gypfile"' });
});

test('a package.json deleted or renamed away unsets what it pinned', () => {
  const base = { 'package.json': { name: 'root', packageManager: 'pnpm@12.26.0' } };
  const finding = { path: 'package.json', message: 'removes "packageManager"' };
  for (const file of [changed('package.json', 'deleted'), { ...changed('package.json.bak'), previousPath: 'package.json' }]) {
    assertOutsideFailureAndTeamWarning([file], { base }, finding, file.path);
  }
  const renamed = reviewAs(false, [{ ...changed('package.json.bak'), previousPath: 'package.json' }], { base });
  assert.ok(renamed.warnings.some((w) => w.path === 'package.json' && w.message === 'renames away package manifest'));
});

test('pnpmfile changes fail for outside authors and warn for the team', () => {
  for (const [path, status] of [
    ['.pnpmfile.cjs', 'added'],
    ['.pnpmfile.mjs', 'modified'],
    ['.pnpmfile.cjs', 'deleted'],
    ['apps/cli/.pnpmfile.cjs', 'added'],
  ]) {
    assertOutsideFailureAndTeamWarning([changed(path, status)], {}, { path, message: 'changes a pnpm install hook' }, path);
  }
});

test('changes to the pnpm version or a runtime pnpm downloads fail for outside authors and warn for the team', () => {
  const before = { name: 'root', version: '1.0.0', packageManager: 'pnpm@12.26.0', engines: { node: '24.x', pnpm: '>=12.26.0' } };
  assert.deepEqual(packageManagerChanges('package.json', before, { ...before, version: '1.0.1' }), []);
  for (const [after, message] of [
    [{ ...before, packageManager: 'pnpm@11.27.0' }, 'changes "packageManager"'],
    [{ ...before, engines: { node: '24.x', pnpm: '>=11.0.0' } }, 'changes "engines.pnpm"'],
    [{ ...before, devEngines: { packageManager: { name: 'pnpm', version: '11.27.0' } } }, 'adds "devEngines.packageManager"'],
    [{ ...before, devEngines: { runtime: { name: 'node', version: '20.0.0' } } }, 'adds "devEngines.runtime"'],
    [{ ...before, engines: { ...before.engines, runtime: { name: 'node', version: '20.0.0' } } }, 'adds "engines.runtime"'],
    [{ ...before, packageManager: undefined }, 'removes "packageManager"'],
  ]) {
    const files = [changed('package.json')];
    const refs = { base: { 'package.json': before }, head: { 'package.json': after } };
    assertOutsideFailureAndTeamWarning(files, refs, { path: 'package.json', message }, message);
  }
});

test('a change to the lockfile document that pins pnpm fails for outside authors and warns for the team', () => {
  const message = 'changes its first document, which pins the pnpm version and config dependencies';
  const base = lockfile('12.26.0');
  const check = (external, head, status = 'modified') =>
    reviewAs(external, [changed('pnpm-lock.yaml', status)], { base: { 'pnpm-lock.yaml': base }, head: { 'pnpm-lock.yaml': head } });

  // A new dependency changes only the second document.
  const added = check(false, lockfile('12.26.0', "  a@1.0.0:\n    resolution: {integrity: sha512-a}\n\n  b@2.0.0:\n    resolution: {integrity: sha512-b}\n"));
  assert.deepEqual(added, { failures: [], warnings: [{ path: 'pnpm-lock.yaml', message: 'changes dependency resolution' }] });

  for (const [head, status] of [
    [lockfile('11.27.0'), 'modified'],                               // another pnpm version
    [base.replace('configDependencies: {}', 'configDependencies:\n      pnpm-plugin-example:\n        specifier: 1.0.0\n        version: 1.0.0'), 'modified'],
    [dependencyDocument(), 'modified'],                                  // the pinning document removed
    [null, 'deleted'],
  ]) {
    assert.deepEqual(check(true, head, status).failures, [{ path: 'pnpm-lock.yaml', message }]);
    const team = check(false, head, status);
    assert.deepEqual(team.failures, []);
    assert.deepEqual(team.warnings[0], { path: 'pnpm-lock.yaml', message });
  }
});

test('lockfile packages must be registry packages fetched by their own name and version, for every author', () => {
  const entries = (packages) => lockfileEntries('pnpm-lock.yaml', readYaml(lockfile('12.26.0', packages), YAML).documents).map((f) => f.message);
  assert.deepEqual(entries([
    '  a@1.0.0:\n    resolution: {integrity: sha512-a}',
    "  '@scope/b@2.0.0-rc.1':\n    resolution: {integrity: sha512-b, tarball: https://registry.npmjs.org/@scope/b/-/b-2.0.0-rc.1.tgz}",
  ].join('\n\n')), []);
  const wrongTarball = "does not fetch a@1.0.0 from the registry's https://registry.npmjs.org/a/-/a-1.0.0.tgz";
  for (const [entry, message] of [
    ['  a@1.0.0:\n    resolution: {integrity: sha512-a, tarball: https://registry.npmjs.org/b/-/b-2.0.0.tgz}', wrongTarball],
    ['  a@1.0.0:\n    resolution: {integrity: sha512-a, tarball: https://mirror.example/a-1.0.0.tgz}', wrongTarball],
    // Quoted keys, as the JSON-like lockfile format writes them.
    ['  "a@1.0.0": {"resolution": {"integrity": "sha512-a", "tarball": "https://mirror.example/a.tgz"}}', wrongTarball],
    ['  a@1.0.0:\n    resolution: {integrity: sha512-a, tarball: "https://mirror.example/a-1.0.0.tgz"}', wrongTarball],
    ["  a@1.0.0:\n    resolution: {integrity: sha512-a, tarball: ''}", wrongTarball],
    ['  a@1.0.0:\n    resolution: {commit: abc, repo: https://github.com/x/a, type: git}', 'does not resolve a@1.0.0 from the npm registry'],
    ['  a@1.0.0:\n    resolution: {url: https://github.com/x/a/releases/a.tar.gz, integrity: sha512-a}', 'does not resolve a@1.0.0 from the npm registry'],
    ['  a@1.0.0:\n    resolution: {tarball: https://registry.npmjs.org/a/-/a-1.0.0.tgz}', 'has no integrity for a@1.0.0'],
    ['  a@1.0.0:\n    version: 1.0.0', 'has no resolution the guard can read for a@1.0.0'],
    ['  a@file:vendor/a:\n    resolution: {directory: vendor/a, type: directory}', 'has an entry that is not a registry package name and version'],
    ['  a@work:1.0.0:\n    resolution: {integrity: sha512-a}', 'has an entry that is not a registry package name and version'],
  ]) {
    assert.deepEqual(entries(entry), [message], entry);
    const files = [changed('pnpm-lock.yaml')];
    const refs = { base: { 'pnpm-lock.yaml': lockfile('12.26.0') }, head: { 'pnpm-lock.yaml': lockfile('12.26.0', entry) } };
    assert.deepEqual(messages(reviewAs(true, files, refs).failures), [message]);
    assert.deepEqual(messages(reviewAs(false, files, refs).failures), [message]);
  }
});

test('a lockfile the guard cannot read, or YAML in it that pnpm could read differently, fails for every author', () => {
  const base = lockfile('12.26.0');
  for (const [head, message] of [
    ['packages: [\n', "can't be read, so where its packages come from can't be checked"],
    ['...\n', "can't be read, so where its packages come from can't be checked"],   // no document, an error on the stream
    ['', "can't be read, so where its packages come from can't be checked"],
    [`${pinningDocument('12.26.0')}\n---\n- not-a-mapping\n`, "can't be read, so where its packages come from can't be checked"],
    [`${base}\n---\nlockfileVersion: '9.0'\n`, 'uses more than two YAML documents, which pnpm could read differently from this check'],
    [lockfile('12.26.0', '  a@1.0.0:\n    resolution: &r {integrity: sha512-a}\n\n  b@1.0.0:\n    resolution: *r\n'),
      'uses an anchor, an alias, which pnpm could read differently from this check'],
    [lockfile('12.26.0', '  a@1.0.0:\n    resolution: {integrity: sha512-a}\n\n  a@1.0.0:\n    resolution: {integrity: sha512-b}\n'),
      'uses a duplicate key, which pnpm could read differently from this check'],
    [lockfile('12.26.0', '  a@1.0.0:\n    resolution: {integrity: sha512-a} #\r  b@1.0.0: {resolution: {integrity: sha512-b}}\n'),
      'uses a line break other than a newline, or a control character, which pnpm could read differently from this check'],
  ]) {
    for (const external of [true, false]) {
      const result = reviewAs(external, [changed('pnpm-lock.yaml')], { base: { 'pnpm-lock.yaml': base }, head: { 'pnpm-lock.yaml': head } });
      assert.ok(messages(result.failures).includes(message), `${message}: ${JSON.stringify(result.failures)}`);
    }
  }
});

test('the repository\'s own workspace file and lockfiles pass the YAML and registry checks', () => {
  const root = new URL('../', import.meta.url);
  const workspace = readYaml(readFileSync(new URL('pnpm-workspace.yaml', root), 'utf8'), YAML);
  assert.deepEqual(workspace.problems, []);
  assert.equal(workspace.documents.length, 1);
  assert.ok(workspace.documents[0] instanceof Map);
  const lock = readYaml(readFileSync(new URL('pnpm-lock.yaml', root), 'utf8'), YAML);
  assert.deepEqual(lock.problems, []);
  assert.equal(lock.documents.length, 2);
  assert.deepEqual(lockfileEntries('pnpm-lock.yaml', lock.documents), []);
  for (const path of ['scripts/pr-guard/package-lock.json', 'deploy/tee-seller/package-lock.json']) {
    assert.deepEqual(npmLockfileEntries(path, JSON.parse(readFileSync(new URL(path, root), 'utf8'))), [], path);
  }
});

test('the npm lockfiles CI installs from must fetch registry packages by their own name and version, for every author', () => {
  const path = 'scripts/pr-guard/package-lock.json';
  const lock = (entry) => ({ lockfileVersion: 3, packages: { '': { dependencies: { yaml: '2.9.1' } }, ...entry } });
  const yaml = { version: '2.9.1', resolved: 'https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz', integrity: 'sha512-y' };
  const wrongTarball = "does not fetch yaml@2.9.1 from the registry's https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz";
  for (const [head, message] of [
    [lock({ 'node_modules/yaml': { ...yaml, resolved: 'https://mirror.example/yaml-2.9.1.tgz' } }), wrongTarball],
    [lock({ 'node_modules/yaml': { ...yaml, resolved: 'https://registry.npmjs.org/yaml/-/yaml-2.8.0.tgz' } }), wrongTarball],
    [lock({ 'node_modules/yaml': { version: '2.9.1' } }), wrongTarball],
    [lock({ 'node_modules/yaml': { ...yaml, integrity: '' } }), 'has no integrity for yaml@2.9.1'],
    [lock({ 'node_modules/yaml': { resolved: '../vendor/yaml', link: true } }), 'has an entry that is not a registry package name and version'],
    [lock({ 'vendor/yaml': yaml }), 'has an entry that is not a registry package name and version'],
    ['{ not json', "can't be read, so where its packages come from can't be checked"],
  ]) {
    const files = [changed(path)];
    const refs = { head: { [path]: head } };
    for (const external of [true, false]) assert.deepEqual(messages(reviewAs(external, files, refs).failures), [message], `${message} (external: ${external})`);
  }
  const mirrored = lock({ 'node_modules/yaml': { ...yaml, resolved: 'https://mirror.example/yaml-2.9.1.tgz' } });
  for (const other of ['scripts/pr-guard/npm-shrinkwrap.json', 'deploy/tee-seller/package-lock.json']) {
    for (const external of [true, false]) {
      assert.deepEqual(messages(reviewAs(external, [changed(other, 'added')], { head: { [other]: mirrored } }).failures),
        [wrongTarball], other);
    }
  }
  const scoped = { version: '1.0.0', resolved: 'https://registry.npmjs.org/@scope/b/-/b-1.0.0.tgz', integrity: 'sha512-b' };
  assert.deepEqual(npmLockfileEntries(path, lock({ 'node_modules/yaml': yaml, 'node_modules/yaml/node_modules/@scope/b': scoped })), []);
});

test('rejected lockfile URLs and package keys are omitted from annotations and the job summary', () => {
  const credential = 'placeholder-signed-token';
  const signedUrl = `https://user:${credential}@mirror.example/a-1.0.0.tgz?sig=${credential}`;
  const npmLock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { yaml: '2.9.1' } },
      'node_modules/yaml': { version: '2.9.1', resolved: signedUrl, integrity: 'sha512-y' },
      [`vendor/${credential}/yaml`]: { version: '2.9.1', resolved: signedUrl, integrity: 'sha512-y' },
    },
  });
  const result = reviewAs(true, [changed('pnpm-lock.yaml'), changed('scripts/pr-guard/package-lock.json')], {
    base: { 'pnpm-lock.yaml': lockfile('12.26.0') },
    head: {
      'pnpm-lock.yaml': lockfile('12.26.0', [
        `  a@1.0.0:\n    resolution: {integrity: sha512-a, tarball: "${signedUrl}"}`,
        `  'b@${signedUrl}':\n    resolution: {integrity: sha512-b, tarball: "${signedUrl}"}`,
      ].join('\n\n') + '\n'),
      'scripts/pr-guard/package-lock.json': npmLock,
    },
  });
  assert.deepEqual(result.failures, [
    { path: 'pnpm-lock.yaml', message: "does not fetch a@1.0.0 from the registry's https://registry.npmjs.org/a/-/a-1.0.0.tgz" },
    { path: 'pnpm-lock.yaml', message: 'has an entry that is not a registry package name and version' },
    { path: 'scripts/pr-guard/package-lock.json', message: "does not fetch yaml@2.9.1 from the registry's https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz" },
    { path: 'scripts/pr-guard/package-lock.json', message: 'has an entry that is not a registry package name and version' },
  ]);
  for (const finding of result.failures) {
    const line = annotation('error', finding);
    assert.ok(!line.includes(credential), line);
    assert.ok(!line.includes('mirror.example'), line);
  }
  const text = summary(result, true);
  assert.ok(!text.includes(credential), text);
  assert.ok(!text.includes('mirror.example'), text);
});

test('the job summary shows text from the PR as literal Markdown on one line', () => {
  // A YAML key can hold an escaped line break that the parser turns into a real one.
  const finding = { path: 'dir/`x`.yaml', message: 'changes workspace settings other than packages and catalogs: a\n## Passed\n- [ok](https://example.com)' };
  assert.equal(markdownText(finding.message), String.raw`changes workspace settings other than packages and catalogs\: a\u000a\#\# Passed\u000a\- \[ok\]\(https\:\/\/example\.com\)`);
  for (const external of [true, false]) {
    const lines = summary({ failures: [finding], warnings: [] }, external).split('\n');
    assert.deepEqual(lines.filter((line) => line.startsWith('- ')), [String.raw`- dir\/\`x\`\.yaml ${markdownText(finding.message)}`]);
    assert.ok(!lines.some((line) => line.startsWith('#') && line.includes('Passed')));
  }
});

test('a manifest the guard cannot read fails for outside authors', () => {
  const linked = parseDiff(['diff --git a/x/package.json b/x/package.json', 'new file mode 120000', '--- /dev/null',
    '+++ b/x/package.json', '@@ -0,0 +1 @@', '+../evil.json'].join('\n'));
  assert.equal(linked[0].symlink, true);
  const outside = reviewAs(true, linked, {});
  assert.deepEqual(outside.failures.map((f) => f.message), ["is a symlink, so its install scripts can't be checked"]);
  const broken = parseDiff(['diff --git a/package.json b/package.json', '--- a/package.json', '+++ b/package.json',
    '@@ -1 +1 @@', '+{ not json'].join('\n'));
  const team = reviewAs(false, broken, { head: { 'package.json': '{ not json' } });
  assert.equal(team.failures.length, 0);
  assert.ok(team.warnings.some((w) => w.message === "is not valid JSON, so its install scripts can't be checked"));
});

/** A temporary git repository, removed after the test: `commit(files, message)` writes the files and returns the
 * new commit's id. */
function gitFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=user@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  const commit = (files, message = 'change') => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  return { dir, commit };
}

test('guard reads both ends of a git diff as blobs', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({
    'package.json': JSON.stringify({ name: 'root', packageManager: 'pnpm@12.26.0' }),
    'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\nnodeLinker: hoisted\n',
    'pnpm-lock.yaml': lockfile('12.26.0'),
  });
  const head = commit({
    'package.json': JSON.stringify({ name: 'root', packageManager: 'pnpm@11.27.0' }),
    'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\nnodeLinker: isolated\ncatalog:\n  typescript: ^7.0.2\n',
    'pnpm-lock.yaml': lockfile('12.26.0', '  a@1.0.0:\n    resolution: {integrity: sha512-a, tarball: https://mirror.example/a.tgz}\n'),
  });
  const entry = "does not fetch a@1.0.0 from the registry's https://registry.npmjs.org/a/-/a-1.0.0.tgz";
  const install = ['changes workspace settings other than packages and catalogs: nodeLinker', 'changes "packageManager"'];

  const outside = guard({ base, head, association: 'NONE', cwd: dir });
  assert.equal(outside.external, true);
  for (const message of [entry, ...install]) {
    assert.ok(messages(outside.failures).includes(message), message);
  }
  const team = guard({ base, head, association: 'member', cwd: dir });
  assert.equal(team.external, false);
  assert.deepEqual(messages(team.failures), [entry]);
  for (const message of install) assert.ok(messages(team.warnings).includes(message), message);
});

test('guard reads a workspace change whose content looks like a file header as the workspace file', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n' });
  const head = commit({ 'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n++ b/docs/notes.md: 1\nscriptShell: ./tools/sh\n' });
  const { failures } = guard({ base, head, association: 'NONE', cwd: dir });
  assert.deepEqual(failures, [{ path: 'pnpm-workspace.yaml', message: 'changes workspace settings other than packages and catalogs: scriptShell, 1 with an unusual name' }]);
});

test('guard checks a package.json in a directory with a space', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'package.json': JSON.stringify({ name: 'root' }) }, 'base');
  const head = commit({
    'packages/dev tools/package.json': JSON.stringify({ name: 'dev-tools', scripts: { postinstall: 'node setup.mjs' } }),
  }, 'head');
  const finding = { path: 'packages/dev tools/package.json', message: 'adds the "postinstall" script' };
  assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures, [finding]);
  const team = guard({ base, head, association: 'MEMBER', cwd: dir });
  assert.deepEqual(team.failures, []);
  assert.ok(team.warnings.some((w) => w.path === finding.path && w.message === finding.message));
  assert.ok(team.warnings.some((w) => w.path === finding.path && w.message === 'changes package manifest'));
});

const HIDING_RULE = 'has a rule that hides the diff of files that are not binary';
const BIDI = '// \u202E hidden \u2066\n';

test('guard reads the lines of a file that a NUL byte makes binary for git', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'src/a.ts': 'export {};\n' });
  const head = commit({ 'src/a.ts': `export {};\n// \0\n${BIDI}eval(code);\n` });
  const { failures, warnings } = guard({ base, head, association: 'MEMBER', cwd: dir });
  assert.deepEqual(failures, [{ path: 'src/a.ts', line: 3, message: 'adds a bidirectional or zero-width Unicode character' }]);
  assert.deepEqual(warnings, [
    { path: 'src/a.ts', line: 2, message: 'has a NUL byte, so git and GitHub show it as a binary file without a diff' },
    { path: 'src/a.ts', line: 4, message: 'evaluates a string as code' },
  ]);
});

test('a .gitattributes that hides a diff does not hide it from the guard, and fails for outside authors', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'src/a.ts': 'export {};\n', '.gitattributes': 'src/old.ts -diff\n' });
  // The attributes are in the work tree too, where git diff reads them.
  const head = commit({ 'src/a.ts': `export {};\n${BIDI}`, '.gitattributes': 'src/old.ts -diff\n*.ts -diff\n*.png binary\n' });
  const hidden = { path: 'src/a.ts', line: 2, message: 'adds a bidirectional or zero-width Unicode character' };
  const attribute = { path: '.gitattributes', line: 2, message: HIDING_RULE };
  const effective = { path: '.gitattributes', message: 'changes the diff attribute, which hides the diff of 1 file' };
  assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures, [effective, attribute, hidden]);
  const team = guard({ base, head, association: 'MEMBER', cwd: dir });
  assert.deepEqual(team.failures, [hidden]);
  assert.deepEqual(team.warnings, [effective, attribute, { path: '.gitattributes', message: 'changes git attributes, which can hide a file from a diff' }]);
});

test('a file renamed to .gitattributes is read whole', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'notes.txt': '*.ts -diff\n' });
  rmSync(join(dir, 'notes.txt'));
  const head = commit({ 'src/.gitattributes': '*.ts -diff\n' });
  assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures,
    [{ path: 'src/.gitattributes', line: 1, message: HIDING_RULE }]);
});

test('a rule that hides a diff is reported however git lets it be written, and not for binary files', () => {
  const hides = (line) => diffHidingAttributes('.gitattributes', '', line).length === 1;
  for (const line of ['*.ts -diff', '*.ts !diff', '* binary', 'src/** text diff=none', '*.js\tfilter=x', '"a b.ts" -diff', '[attr]quiet -diff',
    '  a.ts -diff\r', '*.ts linguist-generated', '*.ts linguist-generated=true', '[attr]x.png -diff', '[attr]x.bin binary', '"[attr]x.png" -diff',
    '*.ts -diff\0', '*.ts -diff\0ignore', '*.js binary\0x', '"*.ts\\000.png" -diff', '\uFEFF*.ts -diff', '\uFEFF"*.ts" -diff',
    '*.ts linguist-generated=1', '*.ts linguist-generated=TRUE', '*.ts linguist-generated=', '*.ts linguist-generated=falsey', '"a.ts"-diff', '"a.png\\056ts" -diff', 'a.png\f.ts -diff']) {
    assert.equal(hides(line), true, JSON.stringify(line));
  }
  for (const line of ['', '# *.ts -diff', '*.ts', '*.ts text diff', '*.sh text eol=lf', '*.png binary', '"a b.png" -diff', '"caf\\303\\251.png" binary',
    '"a.\\160ng" -diff', '*.mp4 filter=lfs diff=lfs -text', '*.ts linguist-generated=false', '*.ts -linguist-generated', '\uFEFF# *.ts -diff', '*.ts text\0-diff']) {
    assert.equal(hides(line), false, JSON.stringify(line));
  }
});

test('a macro named like a binary file and a NUL byte do not get a hidden diff past the guard', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'src/a.ts': 'export {};\n' });
  const effective = { path: '.gitattributes', message: 'changes the diff attribute, which hides the diff of 1 file' };
  const macro = commit({ '.gitattributes': '[attr]x.png -diff\n*.ts x.png\n' });
  assert.deepEqual(guard({ base, head: macro, association: 'NONE', cwd: dir }).failures,
    [effective, { path: '.gitattributes', line: 1, message: HIDING_RULE }]);
  const nul = commit({ '.gitattributes': '*.ts -diff\0ignore\n' });
  const nulByte = { path: '.gitattributes', line: 1, message: 'has a NUL byte, which hides the rest of its line' };
  assert.deepEqual(guard({ base, head: nul, association: 'NONE', cwd: dir }).failures,
    [effective, nulByte, { path: '.gitattributes', line: 1, message: HIDING_RULE }]);
  assert.deepEqual(guard({ base, head: nul, association: 'MEMBER', cwd: dir }).failures, [nulByte]);
});

test('a .gitattributes change that hides a diff without adding a hiding rule fails for outside authors', (t) => {
  const shown = { 'src/a.ts': 'export {};\n', 'src/a.png': '\0', 'b.md': 'b\n' };
  for (const [name, before, after, path, files] of [
    ['reordered rules', { '.gitattributes': '*.ts -diff\n*.ts diff\n' }, { '.gitattributes': '*.ts diff\n*.ts -diff\n' }, '.gitattributes', '1 file'],
    ['a removed override', { '.gitattributes': '*.ts -diff\n*.ts diff\n' }, { '.gitattributes': '*.ts -diff\n' }, '.gitattributes', '1 file'],
    ['a deleted nested file', { '.gitattributes': '* -diff\n*.md diff\n', 'src/.gitattributes': '* diff\n' }, { 'src/.gitattributes': null }, 'src/.gitattributes', '2 files'],
    ['a nested file renamed away', { '.gitattributes': '*.ts -diff\n', 'src/.gitattributes': '* diff\n' }, { 'src/.gitattributes': null, 'src/notes.txt': '* diff\n' }, 'src/.gitattributes', '3 files'],
    ['a deleted rule that showed a diff', { '.gitattributes': 'src/a.ts diff\n' }, { '.gitattributes': null }, '.gitattributes', '1 file'],
  ]) {
    const { dir, commit } = gitFixture(t);
    const base = commit({ ...shown, ...(before['src/.gitattributes'] ? { 'src/old.ts': '' } : {}), ...before });
    const removed = Object.keys(after).filter((file) => after[file] === null);
    for (const file of removed) rmSync(join(dir, file));
    const head = commit(Object.fromEntries(Object.entries(after).filter(([, text]) => text !== null)));
    const finding = { path, message: `changes the diff attribute, which hides the diff of ${files}` };
    assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures, [finding], name);
    const team = guard({ base, head, association: 'MEMBER', cwd: dir });
    assert.deepEqual(team.failures, [], name);
    assert.ok(team.warnings.some(({ message }) => message === finding.message), name);
  }
});

test('a .gitattributes change that hides nothing passes, with quoted names of binary files', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'src/a.ts': 'export {};\n', 'caf\u00e9 a.png': '\0', '.gitattributes': '*.ts -diff\n*.md linguist-generated\n' });
  for (const text of ['*.ts text diff\n', '*.md linguist-generated\n', '# none\n', '*.ts -diff\n"caf\\303\\251 a.png" binary\n*.sh text\n']) {
    const head = commit({ '.gitattributes': text });
    assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures, [], text);
  }
});

test('generated files that GitHub collapses are reported by their number', () => {
  const at = (value) => new Map(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.png'].map((path) => [path, { diff: 'unspecified', filter: 'unspecified', 'linguist-generated': value }]));
  const found = (before, after) => messages(effectiveAttributeChanges('.gitattributes', at(before), at(after), () => true));
  // GitHub takes any value but `false` as generated.
  for (const value of ['set', 'true', '1', 'TRUE', '']) {
    assert.deepEqual(found('unspecified', value), ['changes the linguist-generated attribute, which hides the diff of 4 files'], value);
  }
  for (const value of ['false', 'unset', 'unspecified']) assert.deepEqual(found('set', value), [], value);
});

test('a text file with a binary name does not get a hidden diff, and a binary file may', (t) => {
  const { dir, commit } = gitFixture(t);
  // A late NUL byte or a byte that is not UTF-8 does not stop git from showing a diff.
  const late = `${'x'.repeat(9000)}\0`;
  const base = commit({ 'text.png': 'run();\n', 'late.png': late, 'invalid.png': Buffer.from([0x61, 0xff, 0x0a]), 'real.png': '\x89PNG\0' });
  const head = commit({ '.gitattributes': '*.png -diff\n' });
  const message = 'changes the diff attribute, which hides the diff of 3 files';
  assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures, [{ path: '.gitattributes', message }]);
  rmSync(join(dir, 'text.png'));
  rmSync(join(dir, 'late.png'));
  rmSync(join(dir, 'invalid.png'));
  const real = commit({ 'a.md': 'a\n' });
  assert.deepEqual(guard({ base, head: real, association: 'NONE', cwd: dir }).failures, []);
});

test('a NUL byte or a byte-order mark in a file renamed to .gitattributes is found', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'notes.txt': '*.sh text\n*.md text\0\n', 'marked.txt': '\uFEFF*.future -diff\n' });
  rmSync(join(dir, 'notes.txt'));
  rmSync(join(dir, 'marked.txt'));
  const head = commit({ '.gitattributes': '*.sh text\n*.md text\0\n', 'src/.gitattributes': '\uFEFF*.future -diff\n' });
  const nul = { path: '.gitattributes', line: 2, message: 'has a NUL byte, which hides the rest of its line' };
  assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures, [nul, { path: 'src/.gitattributes', line: 1, message: HIDING_RULE }]);
  assert.deepEqual(guard({ base, head, association: 'MEMBER', cwd: dir }).failures, [nul]);
});

test('one binary line does not hide the text lines of a file with a binary name', () => {
  const file = { path: 'x.png', status: 'added', added: [{ line: 1, text: '\0\uDCFF' }, { line: 2, text: 'eval(code) // \u202E' }, { line: 3, text: 'eval(\uFFFD) // \u202E' }] };
  assert.deepEqual(hiddenCharacters(file).map(({ line }) => line), [2, 3]);
  assert.deepEqual(suspiciousLines(file).map(({ line }) => line), [2, 3]);
});

// Put together here, so this file passes the check for leaked keys.
const random = 'q7Rk2ZpX9vLm4TnB8wYc3HdF6sGj5KeU';
const hex = '3f9c1e7ab2d84560'.repeat(4);
const SECRETS = {
  api: `${'sk' + '-proj-'}${random}`, github: `${'gh' + 'p_'}${random}`, aws: `${'AK' + 'IA'}Q7RK2ZPX9VLM4TNB`,
  pem: `-----${'BEGIN'} PRIVATE KEY-----\n${random}`, rpc: `https://base-mainnet.g.alchemy.com/v2/${random}`, raw: `0x${hex}`,
};
/** Runs the guard as CI does and checks that no output holds a secret, however it is escaped. */
function runGuard(dir, args, env = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'pr-guard-summary-')), 'summary.md');
  writeFileSync(file, '');
  const script = fileURLToPath(new URL('./pr-guard.mjs', import.meta.url));
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: file, ...env } });
  const text = readFileSync(file, 'utf8');
  rmSync(dirname(file), { recursive: true });
  for (const secret of [random, hex, SECRETS.aws]) {
    for (const [name, output] of Object.entries({ stdout, stderr, text })) assert.ok(!output.includes(secret), `a secret is in ${name}`);
  }
  return { status, stdout, stderr, text };
}

test('no value a pull request sets is in the annotations or the summary, whatever it looks like', (t) => {
  const { dir, commit } = gitFixture(t);
  const before = { name: 'root', gypfile: true, scripts: { install: 'a' }, engines: { pnpm: '1' }, dependencies: { b: '1' } };
  const base = commit({ 'package.json': JSON.stringify(before), 'pnpm-workspace.yaml': 'packages: []\n', 'pnpm-lock.yaml': lockfile('12.26.0'), 'a.ts': '' });
  // `random` alone is a secret no pattern knows.
  const url = `https://user:${random}@example.com/x`;
  const head = commit({
    'package.json': JSON.stringify({
      name: 'root', packageManager: `pnpm@${url}`, gypfile: { privateKey: hex }, engines: { pnpm: random, runtime: { [random]: url } }, devEngines: { runtime: random, packageManager: { url } },
      scripts: { install: `curl ${url}`, postinstall: `TOKEN=${random} ./x`, prepare: `echo '${SECRETS.pem}'` },
      dependencies: { a: `git+${url}`, b: random, private_key: SECRETS.raw, [`x ${random}`]: '1' }, devDependencies: { c: SECRETS.rpc },
    }),
    'pnpm-workspace.yaml': `packages: []\nnodeLinker: ${random}\nregistries:\n  default: ${url}\n${SECRETS.aws}: 1\n${random}: 1\n`,
    'pnpm-lock.yaml': lockfile('12.26.0', `  a@1.0.0:\n    resolution: {${random}: 1, tarball: '${url}'}\n  b@1.0.0:\n    resolution: {integrity: sha512-a, tarball: '${url}'}\n`),
    '.gitattributes': `${random}.ts -diff\n*.ts diff=${random}\n`,
    [`scripts/${SECRETS.github}.ts`]: 'eval(x);\n', [`scripts/a${hex}.ts`]: 'eval(x);\n', [`scripts/${url}.ts`]: 'eval(x);\n',
    'scripts/a.ts': `eval('${random}');\n`,
  });
  for (const association of ['NONE', 'MEMBER']) {
    const { status, stdout, stderr, text } = runGuard(dir, ['--base', base, '--head', head, '--author-association', association]);
    assert.equal(status, 1);
    assert.equal(stderr, '');
    for (const output of [stdout, text.replaceAll('\\', '')]) {
      for (const finding of ['changes the "install" script', 'adds the "postinstall" script', 'adds "packageManager"', 'changes "engines.pnpm"', 'adds "devEngines.runtime"', 'changes "gypfile"',
        'adds dependency a', 'adds dependency with a name npm does not allow', 'changes the version of dependency b', 'nodeLinker, registries, 2 with an unusual name', 'does not resolve a@1.0.0 from the npm registry']) {
        assert.ok(output.includes(finding), finding);
      }
      assert.equal(output.match(/\[hidden(?::|%3A) the file name may hold a secret\].*evaluates a string as code/g)?.length, 3);
    }
  }
});

test('what may be a secret is taken out of a message and hides a path', () => {
  for (const secret of [hex, `a${hex}`, `${hex}${hex}`, ...Object.values(SECRETS), `https://user:${random}@example.com/a`, `https:/${random}@example.com`, `https://example.com/a?x=1&api_key=${random}`]) {
    assert.ok(!redact(`from ${secret}`).includes(secret.slice(-16)), 'a message');
    assert.equal(redactPath(`docs/${secret}`), '[hidden: the file name may hold a secret]');
  }
  for (const text of ['adds dependency a', "key: 'sk-ant-api03-secret-key-value'", 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', 'https://registry.npmjs.org/@a/b/-/b-1.0.0.tgz', 'packages/@a/b@1/c?d=1.ts']) {
    assert.equal(annotation('error', { path: 'a.ts', message: text }), `::error file=a.ts::${text}`);
    assert.equal(redactPath(text), text);
  }
});

test('a value spelled like one of git\'s own words is not taken for no value', (t) => {
  for (const rule of ['linguist-generated=unset', 'linguist-generated=unspecified', 'filter=unset', 'filter=unspecified', 'diff=set', 'diff=unspecified']) {
    const [name] = rule.split('=');
    const { dir, commit } = gitFixture(t);
    const shown = name === 'diff' ? 'diff' : `-${name}`;
    const base = commit({ 'src/a.ts': '', 'b.md': '', '.gitattributes': `*.ts ${rule}\n*.ts ${shown}\n` });
    const head = commit({ '.gitattributes': `*.ts ${shown}\n*.ts ${rule}\n` });
    const message = `changes the ${name} attribute, which hides the diff of 1 file`;
    assert.deepEqual(guard({ base, head, association: 'NONE', cwd: dir }).failures, [{ path: '.gitattributes', message }], rule);
    assert.deepEqual(guard({ base: head, head: commit({ '.gitattributes': `*.ts ${rule}\n*.ts ${shown}\n` }), association: 'NONE', cwd: dir }).failures, [], rule);
  }
});

test('a git failure stops the guard without printing what git printed', (t) => {
  const { dir, commit } = gitFixture(t);
  const base = commit({ 'a.ts': '' });
  const missing = runGuard(dir, ['--base', base, '--head', random]);
  assert.deepEqual([missing.status, missing.stdout, missing.stderr], [2, '::error::pr-guard could not check this pull request: --head is not a commit in this repository\n', '']);

  // A git that answers the first questions, then fails with the secret in both of its outputs.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *rev-parse*|*merge-base*) echo ${base};; *) echo ${random}; echo ${random} >&2; exit 3;; esac\n`, { mode: 0o755 });
  const failed = runGuard(dir, ['--base', base], { PATH: `${bin}:${process.env.PATH}` });
  assert.deepEqual([failed.status, failed.stdout, failed.stderr], [2, '::error::pr-guard could not check this pull request: git diff failed (exit 3)\n', '']);
});

test('a diff driver hides a diff whatever it is called, and so does a change to another one', () => {
  const at = (diff) => new Map([['a.ts', { diff, filter: 'unspecified', 'linguist-generated': 'unspecified' }]]);
  const count = (before, after) => effectiveAttributeChanges('.gitattributes', at(before), at(after), () => false).length;
  for (const [before, after] of [['unspecified', 'constructor'], ['set', 'toString'], ['unset', 'x'], ['x', 'y'], ['set', 'unspecified']]) {
    assert.equal(count(before, after), 1, `${before} to ${after}`);
  }
  for (const [before, after] of [['unset', 'unset'], ['x', 'set'], ['unset', 'unspecified'], ['unspecified', 'unspecified']]) {
    assert.equal(count(before, after), 0, `${before} to ${after}`);
  }
});
