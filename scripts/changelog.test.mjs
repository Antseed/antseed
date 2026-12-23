import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cutChangelog, entryProblems, readEntries, releasedPackages } from './changelog.mjs';

const HISTORY = `## 2026-01-01 — CLI 0.1.1

### Packages

- \`@antseed/cli@0.1.1\`

### Fixed

- CLI: an old fix.
`;
const changelog = (unreleased, history = HISTORY) => `# Changelog\n\nIntro.\n\n## Unreleased\n\n${unreleased}${history}`;
/** The new changelog of a cut that must leave nothing in the entry files. */
const cutAllEntries = (...args) => {
  const { changelog: text, files } = cutChangelog(...args);
  assert.ok(files.every((file) => file.text === null));
  return text;
};
const entry = (name, text) => ({ name: `changelog.d/${name}.md`, text });
const NPM = { packages: [{ name: '@antseed/payments', version: '0.1.6' }, { name: '@antseed/ants', version: '0.1.5' }, { name: '@antseed/node', version: '0.2.2' }, { name: '@antseed/cli', version: '0.1.2' }] };

/** A repository folder with these files in changelog.d/. */
function repoWith(t, files) {
  const repo = mkdtempSync(join(tmpdir(), 'changelog-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'changelog.d'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, 'changelog.d', name), text);
  return repo;
}

test('an npm cut moves the Unreleased entries and the files into a new section, text unchanged', () => {
  const before = changelog('### Fixed\n\n- Node: from Unreleased.\n  - Nested.\n\n');
  const entries = [
    entry('feat-a', '### Added\n\n- CLI: a new command.\n\n  A second paragraph.\n\n  ```sh\n  # not a heading\n  ```\n\n### Fixed\n\n- CLI: from a file.\n  - Nested one.\n    - Nested two.\n'),
    entry('fix-b', '### Fixed\r\n- Node: Windows line ends,\r\n  on two lines.\r\n'),
  ];
  assert.equal(cutAllEntries(before, entries, NPM, '2026-01-02'), changelog(`## 2026-01-02 — CLI 0.1.2, Node 0.2.2

### Packages

- \`@antseed/cli@0.1.2\`
- \`@antseed/node@0.2.2\`
- \`@antseed/ants@0.1.5\`
- \`@antseed/payments@0.1.6\`

### Added

- CLI: a new command.

  A second paragraph.

  \`\`\`sh
  # not a heading
  \`\`\`

### Fixed

- Node: from Unreleased.
  - Nested.
- CLI: from a file.
  - Nested one.
    - Nested two.
- Node: Windows line ends,
  on two lines.

`));
});

test('a second npm release the same day gets its own section above the first', () => {
  const first = cutAllEntries(changelog(''), [entry('a', '### Fixed\n\n- CLI: one.\n')], { packages: [{ name: '@antseed/cli', version: '0.1.2' }] }, '2026-01-02');
  const second = cutAllEntries(first, [entry('b', '### Fixed\n\n- CLI: two.\n')], { packages: [{ name: '@antseed/cli', version: '0.1.3' }] }, '2026-01-02');
  assert.deepEqual(second.match(/^## .*/gm), ['## Unreleased', '## 2026-01-02 — CLI 0.1.3', '## 2026-01-02 — CLI 0.1.2', '## 2026-01-01 — CLI 0.1.1']);
  assert.ok(second.indexOf('- CLI: two.') < second.indexOf('## 2026-01-02 — CLI 0.1.2'));
});

test('a release without the CLI takes only the entries whose label names its packages', () => {
  const before = changelog('### Fixed\n\n- Buyer proxy (`@antseed/cli`): waits.\n- Desktop: waits.\n\n');
  const entries = [
    entry('a', '### Fixed\n\n- Sellers (`@antseed/provider-openai`): ships.\n  - Nested.\n- `provider-openai-responses`: waits.\n- CLI: waits, and mentions provider-openai.\n'),
  ];
  const release = { packages: [{ name: '@antseed/provider-openai', version: '0.1.1' }] };
  const { changelog: text, files, waiting } = cutChangelog(before, entries, release, '2026-01-02');
  assert.match(text, /^## 2026-01-02 — provider-openai 0\.1\.1\n\n### Packages\n\n- `@antseed\/provider-openai@0\.1\.1`\n\n### Fixed\n\n- Sellers \(`@antseed\/provider-openai`\): ships\.\n  - Nested\.\n\n## 2026-01-01/m);
  assert.equal(files[0].text, '### Fixed\n\n- `provider-openai-responses`: waits.\n- CLI: waits, and mentions provider-openai.\n');
  assert.equal(waiting.length, 4);
});

test('a release without the CLI and Node is named after its packages', () => {
  const text = cutAllEntries(changelog(''), [], { packages: [{ name: '@antseed/provider-example', version: '0.1.1' }] }, '2026-01-02');
  assert.match(text, /^## 2026-01-02 — provider-example 0\.1\.1\n\n### Packages\n\n- `@antseed\/provider-example@0\.1\.1`\n\n## 2026-01-01/m);
});

test("a desktop cut joins the day's section, and leaves the older ones alone", () => {
  const entries = [entry('a', '### Changed\n\n- Desktop: a change.\n\n### Fixed\n\n- Desktop: a fix.\n')];
  assert.equal(cutAllEntries(changelog(''), entries, { desktop: '0.3.1' }, '2026-01-01'), changelog(`## 2026-01-01 — CLI 0.1.1, Desktop 0.3.1

### Packages

- \`@antseed/cli@0.1.1\`

### Desktop

- \`@antseed/desktop@0.3.1\`

### Changed

- Desktop: a change.

### Fixed

- CLI: an old fix.
- Desktop: a fix.
`, ''));
});

test('each kind of release takes its own entries and leaves the others, whichever comes first', () => {
  const before = changelog('### Fixed\n\n- Gateway console: a fix.\n  - Nested.\n- Desktop: from Unreleased.\n\n');
  const entries = [
    entry('mixed', '### Added\n\n-  Desktop: new.\n  - Nested.\n\n### Fixed\n\n- Desktop and CLI: both.\n- Desktop: a fix.\n- CLI: desktop is only mentioned.\n'),
    entry('npm', '### Fixed\n- Node/CLI/Desktop: all three.\n'),
    entry('desktop', '### Changed\n\n- Desktop: a change.\n'),
  ];
  const desktopSection = `## 2026-01-03 — Desktop 0.3.1

### Desktop

- \`@antseed/desktop@0.3.1\`

### Added

-  Desktop: new.
  - Nested.

### Changed

- Desktop: a change.

### Fixed

- Desktop: from Unreleased.
- Desktop: a fix.

`;
  const npmSection = `## 2026-01-02 — CLI 0.1.2

### Packages

- \`@antseed/cli@0.1.2\`

### Fixed

- Gateway console: a fix.
  - Nested.
- Desktop and CLI: both.
- CLI: desktop is only mentioned.
- Node/CLI/Desktop: all three.

`;
  const npmRelease = { packages: [{ name: '@antseed/cli', version: '0.1.2' }] };
  const left = (files) => files.filter(({ text }) => text !== null);

  const desktop = cutChangelog(before, entries, { desktop: '0.3.1' }, '2026-01-03');
  assert.equal(desktop.changelog, changelog(`### Fixed\n\n- Gateway console: a fix.\n  - Nested.\n\n${desktopSection}`));
  assert.deepEqual(left(desktop.files), [
    { name: 'changelog.d/mixed.md', text: '### Fixed\n\n- Desktop and CLI: both.\n- CLI: desktop is only mentioned.\n' },
    { name: 'changelog.d/npm.md', text: entries[1].text },
  ]);
  assert.deepEqual(desktop.waiting, ['- Gateway console: a fix.', '- Desktop and CLI: both.', '- CLI: desktop is only mentioned.', '- Node/CLI/Desktop: all three.']);
  assert.equal(cutAllEntries(desktop.changelog, left(desktop.files), npmRelease, '2026-01-02'), changelog(npmSection + desktopSection));

  const npm = cutChangelog(before, entries, npmRelease, '2026-01-02');
  assert.deepEqual(npm.waiting, ['- Desktop: from Unreleased.', '-  Desktop: new.', '- Desktop: a fix.', '- Desktop: a change.']);
  assert.equal(cutAllEntries(npm.changelog, left(npm.files), { desktop: '0.3.1' }, '2026-01-03'), changelog(desktopSection + npmSection));
});

test('a desktop cut opens its own section on another day, or when the newest one has a desktop version', () => {
  const first = cutAllEntries(changelog(''), [], { desktop: '0.3.1' }, '2026-01-02');
  const second = cutAllEntries(first, [], { desktop: '0.3.2' }, '2026-01-02');
  assert.deepEqual(second.match(/^## .*/gm), ['## Unreleased', '## 2026-01-02 — Desktop 0.3.2', '## 2026-01-02 — Desktop 0.3.1', '## 2026-01-01 — CLI 0.1.1']);
});

test('keeps an Unreleased subsection the entry files may not use, after the known ones', () => {
  const text = cutAllEntries(changelog('### Security\n\n- Node: hardened.\n\n### Fixed\n\n- Node: fixed.\n\n'), [], NPM, '2026-01-02');
  assert.match(text, /### Fixed\n\n- Node: fixed\.\n\n### Security\n\n- Node: hardened\.\n\n## 2026-01-01/);
});

test('refuses Unreleased text without a subsection, a stray line in it, and a changelog without Unreleased', () => {
  assert.throws(() => cutAllEntries(changelog('- CLI: no heading.\n\n'), [], NPM, '2026-01-02'), /text before the first "### " heading: - CLI: no heading\./);
  assert.throws(() => cutAllEntries(changelog('### Fixed\n\n- Desktop: one.\n* CLI: two.\n\n'), [], NPM, '2026-01-02'), /not part of a "- " bullet: \* CLI: two\./);
  assert.throws(() => cutAllEntries(HISTORY, [], NPM, '2026-01-02'), /no "## Unreleased" heading/);
});

test('names what is wrong with an entry file', () => {
  const problems = (text) => entryProblems('f.md', text);
  assert.deepEqual(problems('### Added\n\n- One.\n  - Nested.\n\n### Removed\n- Two,\n  continued.\n'), []);
  assert.deepEqual(problems('\n'), ['f.md: empty']);
  assert.deepEqual(problems('- One.\n'), ['f.md:1: text before the first heading']);
  assert.match(problems('### Bugs\n\n- One.\n')[0], /^f\.md:1: unknown heading "### Bugs"; use "### Added"/);
  assert.match(problems('## Fixed\n\n- One.\n')[0], /^f\.md:1: unknown heading/);
  assert.deepEqual(problems('### Added\n\n### Fixed\n\n- One.\n'), ['f.md:1: no bullet under "### Added"']);
  assert.match(problems('### Fixed\n\n- One,\nnot indented.\n')[0], /^f\.md:4: not part of a bullet/);
  assert.match(problems('### Fixed\n\n  - Nested under nothing.\n')[0], /^f\.md:3: not part of a bullet/);
});

test('reads the files by name, without the README, and stops at any it would otherwise skip', (t) => {
  const good = '### Fixed\n\n- One.\n';
  assert.deepEqual(readEntries(repoWith(t, { 'README.md': 'About.', 'b.md': good, 'a.md': good })).map(({ name }) => name), ['changelog.d/a.md', 'changelog.d/b.md']);
  const repo = repoWith(t, { 'a.txt': good, 'bad.md': 'text\n' });
  mkdirSync(join(repo, 'changelog.d', 'fix'));
  assert.throws(() => readEntries(repo), (error) => ['changelog.d/a.txt: only .md', 'changelog.d/bad.md:1:', 'changelog.d/fix: only .md'].every((part) => error.message.includes(part)));
});

test('refuses a file that is not UTF-8', (t) => {
  const repo = repoWith(t, { 'a.md': Buffer.from('### Fixed\n\n- CLI: caf\xe9.\n', 'latin1') });
  assert.throws(() => readEntries(repo), /changelog\.d\/a\.md: not valid UTF-8/);
});

test('a release publishes the versions neither the changelog nor npm has', async () => {
  const packages = [{ name: '@antseed/cli', version: '0.1.1' }, { name: '@antseed/telemetry', version: '0.1.3' }, { name: '@antseed/node', version: '0.2.2' }];
  const asked = [];
  const isOnNpm = async (name) => { asked.push(name); return name === '@antseed/telemetry'; };
  assert.deepEqual(await releasedPackages(changelog('### Fixed\n\n- `@antseed/node@0.2.2`\n\n### Packages\n\n- `@antseed/node@0.2.2`\n\n'), packages, isOnNpm), [{ name: '@antseed/node', version: '0.2.2' }]);
  assert.deepEqual(asked, ['@antseed/telemetry', '@antseed/node']);
});
