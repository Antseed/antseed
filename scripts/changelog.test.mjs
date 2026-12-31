import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cutChangelog, parseFile, planPackages, pullTag, readFiles } from './changelog.mjs';

const HISTORY = `## 2026-01-01 — CLI 0.1.1

### Packages

- \`@antseed/cli@0.1.1\`

### Fixed

- CLI: an old fix.
`;
const changelog = (unreleased, history = HISTORY) => `# Changelog\n\nIntro.\n\n## Unreleased\n\n${unreleased}${history}`;
const file = (name, text) => ({ name, text, entries: parseFile(name, text).entries });
const entry = (name, text) => file(`changelog.d/${name}.md`, text);
/** The new changelog of a cut that must leave no entry waiting. */
const cutAllEntries = (...args) => {
  const { changelog: text, waiting: rest } = cutChangelog(...args);
  assert.deepEqual(rest, []);
  return text;
};
/** The files there are after a cut, and the first lines of the entries it left. */
const left = (files, result) => [...new Map([...files, ...result.files].map(({ name, text }) => [name, text]))].filter(([, text]) => text !== null).map(([name, text]) => file(name, text));
const waiting = (result) => result.waiting.map(({ lines }) => lines[0]);
const NPM = { packages: [{ name: '@antseed/payments', version: '0.1.6' }, { name: '@antseed/ants', version: '0.1.5' }, { name: '@antseed/node', version: '0.2.2' }, { name: '@antseed/cli', version: '0.1.2' }], skipped: [] };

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
    entry('fix-c', '### Fixed\r\r- Node: old Mac line ends.\r'),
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
- Node: old Mac line ends.

`));
});

test('a second npm release the same day gets its own section above the first', () => {
  const first = cutAllEntries(changelog(''), [entry('a', '### Fixed\n\n- CLI: one.\n')], { packages: [{ name: '@antseed/cli', version: '0.1.2' }], skipped: [] }, '2026-01-02');
  const second = cutAllEntries(first, [entry('b', '### Fixed\n\n- CLI: two.\n')], { packages: [{ name: '@antseed/cli', version: '0.1.3' }], skipped: [] }, '2026-01-02');
  assert.deepEqual(second.match(/^## .*/gm), ['## Unreleased', '## 2026-01-02 — CLI 0.1.3', '## 2026-01-02 — CLI 0.1.2', '## 2026-01-01 — CLI 0.1.1']);
  assert.ok(second.indexOf('- CLI: two.') < second.indexOf('## 2026-01-02 — CLI 0.1.2'));
});

test('an entry that names a package goes into the release that publishes it', () => {
  const cli = { name: '@antseed/cli', version: '0.1.2' };
  const plugin = { name: '@antseed/provider-openai', version: '0.1.1' };
  const longer = { name: '@antseed/provider-openai-responses', version: '0.1.5' };
  const payments = { name: '@antseed/payments', version: '0.1.6' };
  const entries = [
    entry('a', '### Fixed\n\n- Sellers (`@antseed/provider-openai`): plugin.\n  - Nested.\n- provider-openai-responses: other plugin.\n- Buyer payments: mentions provider-openai.\n- provider-openai-responses and CLI: both.\n'),
  ];
  const pluginSection = `## 2026-01-02 — provider-openai 0.1.1

### Packages

- \`@antseed/provider-openai@0.1.1\`

### Fixed

- Sellers (\`@antseed/provider-openai\`): plugin.
  - Nested.

`;
  const cliSection = `## 2026-01-02 — CLI 0.1.2

### Packages

- \`@antseed/cli@0.1.2\`

### Fixed

- Buyer payments: mentions provider-openai.
- provider-openai-responses and CLI: both.

`;
  const pluginRelease = { packages: [plugin], skipped: [cli, longer, payments] };
  const cliRelease = { packages: [cli], skipped: [plugin, longer, payments] };

  const pluginFirst = cutChangelog(changelog(''), entries, pluginRelease, '2026-01-02');
  assert.equal(pluginFirst.changelog, changelog(pluginSection));
  assert.deepEqual(waiting(pluginFirst), ['- provider-openai-responses: other plugin.', '- Buyer payments: mentions provider-openai.', '- provider-openai-responses and CLI: both.']);
  assert.equal(cutChangelog(pluginFirst.changelog, left(entries, pluginFirst), cliRelease, '2026-01-02').changelog, changelog(cliSection + pluginSection));

  const cliFirst = cutChangelog(changelog(''), entries, cliRelease, '2026-01-02');
  assert.equal(cliFirst.changelog, changelog(cliSection));
  assert.deepEqual(waiting(cliFirst), ['- Sellers (`@antseed/provider-openai`): plugin.', '- provider-openai-responses: other plugin.']);
  assert.equal(cutChangelog(cliFirst.changelog, left(entries, cliFirst), pluginRelease, '2026-01-02').changelog, changelog(pluginSection + cliSection));
});

test('a release without the CLI and Node is named after its packages', () => {
  const text = cutAllEntries(changelog(''), [], { packages: [{ name: '@antseed/provider-example', version: '0.1.1' }], skipped: [] }, '2026-01-02');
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
  const npmRelease = { packages: [{ name: '@antseed/cli', version: '0.1.2' }], skipped: [] };

  const desktop = cutChangelog(before, entries, { desktop: '0.3.1' }, '2026-01-03');
  assert.equal(desktop.changelog, changelog(`### Fixed\n\n- Gateway console: a fix.\n  - Nested.\n\n${desktopSection}`));
  assert.deepEqual(left(entries, desktop).map(({ name, text }) => ({ name, text })), [
    { name: 'changelog.d/mixed.md', text: '### Fixed\n\n- Desktop and CLI: both.\n- CLI: desktop is only mentioned.\n' },
    { name: 'changelog.d/npm.md', text: entries[1].text },
  ]);
  assert.deepEqual(waiting(desktop), ['- Gateway console: a fix.', '- Desktop and CLI: both.', '- CLI: desktop is only mentioned.', '- Node/CLI/Desktop: all three.']);
  assert.equal(cutAllEntries(desktop.changelog, left(entries, desktop), npmRelease, '2026-01-02'), changelog(npmSection + desktopSection));

  const npm = cutChangelog(before, entries, npmRelease, '2026-01-02');
  assert.deepEqual(waiting(npm), ['- Desktop: from Unreleased.', '-  Desktop: new.', '- Desktop: a fix.', '- Desktop: a change.']);
  assert.equal(cutAllEntries(npm.changelog, left(entries, npm), { desktop: '0.3.1' }, '2026-01-03'), changelog(desktopSection + npmSection));
});

test('a desktop cut joins the CLI release of the day past a plugin release, or opens its own section', () => {
  const headings = (text) => text.match(/^## \d.*/gm);
  const withPlugin = cutAllEntries(changelog(''), [], { packages: [{ name: '@antseed/provider-example', version: '0.1.1' }], skipped: [] }, '2026-01-01');
  const first = cutAllEntries(withPlugin, [], { desktop: '0.3.1' }, '2026-01-01');
  assert.deepEqual(headings(first), ['## 2026-01-01 — provider-example 0.1.1', '## 2026-01-01 — CLI 0.1.1, Desktop 0.3.1']);
  const second = cutAllEntries(first, [], { desktop: '0.3.2' }, '2026-01-01');
  assert.deepEqual(headings(second), ['## 2026-01-01 — Desktop 0.3.2', ...headings(first)]);
  assert.deepEqual(headings(cutAllEntries(second, [], { desktop: '0.3.3' }, '2026-01-02')), ['## 2026-01-02 — Desktop 0.3.3', ...headings(second)]);
});

test('keeps an Unreleased subsection the entry files may not use, after the known ones', () => {
  const text = cutAllEntries(changelog('### Security\n\n- Node: hardened.\n\n### Fixed\n\n- Node: fixed.\n\n'), [], NPM, '2026-01-02');
  assert.match(text, /### Fixed\n\n- Node: fixed\.\n\n### Security\n\n- Node: hardened\.\n\n## 2026-01-01/);
});

test('refuses a changelog in which an entry could get lost or go to the wrong release', () => {
  const refused = (text, message) => assert.throws(() => cutChangelog(text, [], NPM, '2026-01-02'), { message });
  refused(changelog('- CLI: no heading.\n\n'), 'CHANGELOG.md:7: a bullet before the first "### " heading');
  refused(changelog('### Fixed\n\n- Desktop: one.\n* CLI: two.\n\n'), /^CHANGELOG\.md:10: not part of a bullet/);
  refused(changelog('### Fixed\n\n- Desktop: one.\n - CLI: one space.\n\n'), /^CHANGELOG\.md:10: not part of a bullet/);
  refused(changelog('### Fixed\n\n- CLI: one.\n\n## Changed\n\n- Desktop: two.\n\n'), 'CHANGELOG.md:11: not a dated release: "## Changed"');
  refused(changelog('### Fixed\n\n- CLI: one.\n\n### Fixed - Desktop: two.\n\n'), 'CHANGELOG.md:11: a heading has only words, not "### Fixed - Desktop: two."');
  refused(changelog('### Fixed - Desktop: one.\n\n- CLI: two.\n- Desktop: three.\n\n'), 'CHANGELOG.md:7: a heading has only words, not "### Fixed - Desktop: one."');
  refused(changelog('### Added\n\n### Fixed\n\n- CLI: one.\n\n'), 'CHANGELOG.md:7: no bullet under "### Added"');
  refused(changelog('### Packages\n\n- `@antseed/cli@0.1.2`\n\n'), /^CHANGELOG\.md:7: "### Packages" lists a release's versions/);
  refused(HISTORY, 'CHANGELOG.md: the first section must be "## Unreleased"');
});

test('reads a label as the text before the first colon, in any spelling of the package', () => {
  const relay = { name: '@antseed/relay', version: '0.1.1' };
  const plugin = { name: '@antseed/provider-openai', version: '0.1.1' };
  const own = ['- relay: short.', '- Relay: capital.', '- payments and relay: a list.', '- `@antseed/cli`/`relay`: another.', '- `relay`/`@antseed/cli`: the other way round.', '- @antseed/relay: full.', '- Sellers (\n  `@antseed/provider-openai`): on two lines.'];
  const others = ['- Fixed provider-openai, without a label.', '- Sellers, on\n  two lines.\n  - provider-openai: nested.', '- Relay docs: a word in a longer label.', '- An ordered list.\n  1. relay: nested.', '- A heading.\n  ### relay: nested', '- A code block.\n  ```json\n  {"relay": 1}\n  ```'];
  const entries = [entry('a', `### Fixed\n\n${[...own, ...others].join('\n')}\n`)];
  const result = cutChangelog(changelog(''), entries, { packages: [relay, plugin], skipped: [{ name: '@antseed/cli', version: '0.1.1' }] }, '2026-01-02');
  assert.ok(result.changelog.includes(`### Fixed\n\n${own.join('\n')}\n\n## 2026-01-01`));
  assert.equal(left(entries, result)[0].text, `### Fixed\n\n${others.join('\n')}\n`);
  assert.equal(result.waiting[0].at, 'changelog.d/a.md:3');
});

test('names what is wrong with an entry file', () => {
  const problems = (text) => parseFile('f.md', text).problems;
  assert.deepEqual(problems('### Added\n\n- One.\n  - Nested.\n\n### Removed\n- Two,\n  continued.\n'), []);
  assert.deepEqual(problems('\n'), ['f.md: empty']);
  assert.deepEqual(problems('- One.\n'), ['f.md:1: a bullet before the first "### " heading']);
  assert.match(problems('### Bugs\n\n- One.\n')[0], /^f\.md:1: unknown heading "### Bugs"; use "### Added"/);
  assert.match(problems('## Fixed\n\n- One.\n')[0], /^f\.md:1: unknown heading/);
  assert.deepEqual(problems('### Added\n\n### Fixed\n\n- One.\n'), ['f.md:1: no bullet under "### Added"']);
  assert.match(problems('### Fixed\n\n- One,\nnot indented.\n')[0], /^f\.md:4: not part of a bullet/);
  assert.match(problems('### Fixed\n\n  - Nested under nothing.\n')[0], /^f\.md:3: not part of a bullet/);
});

test('reads the files by name, without the README, and stops at any it would otherwise skip', (t) => {
  const good = '### Fixed\n\n- One.\n';
  assert.deepEqual(readFiles(repoWith(t, { 'README.md': 'About.', 'b.md': good, 'a.md': good })).map(({ name }) => name), ['changelog.d/a.md', 'changelog.d/b.md']);
  const repo = repoWith(t, { 'a.txt': good, 'bad.md': 'text\n' });
  mkdirSync(join(repo, 'changelog.d', 'fix'));
  assert.throws(() => readFiles(repo), (error) => ['changelog.d/a.txt: only .md', 'changelog.d/bad.md:1:', 'changelog.d/fix: only .md'].every((part) => error.message.includes(part)));
});

test('refuses a file that is not UTF-8', (t) => {
  const repo = repoWith(t, { 'a.md': Buffer.from('### Fixed\n\n- CLI: caf\xe9.\n', 'latin1') });
  assert.throws(() => readFiles(repo), /changelog\.d\/a\.md: not valid UTF-8/);
});

test('an npm release publishes the versions npm does not have, unless an earlier publish did not finish', async () => {
  const cli = { name: '@antseed/cli', version: '0.1.1' };
  const node = { name: '@antseed/node', version: '0.2.2' };
  const text = changelog('### Fixed\n\n- `@antseed/node@0.2.2`\n\n');
  const onNpm = (...names) => async (name) => names.includes(name);
  assert.deepEqual(await planPackages(text, [cli, node], onNpm('@antseed/cli')), { packages: [node], skipped: [cli] });
  await assert.rejects(planPackages(text, [cli, node], onNpm()), /Finish that publish first:\n- `@antseed\/cli@0\.1\.1`$/);
  await assert.rejects(planPackages(text, [cli], onNpm('@antseed/cli')), /bump the versions first/);
});

test("a cut tags each file's entries above any nested list, and leaves Unreleased ones alone", () => {
  const before = changelog('### Fixed\n\n- Node: from Unreleased.\n\n');
  const entries = [
    entry('fix-a', '### Fixed\n\n- CLI: one line\n  and its continuation.\n  - Nested.\n'),
    entry('fix-b', '### Fixed\n\n- Node: no pull request found.\n'),
  ];
  const text = cutAllEntries(before, entries, NPM, '2026-01-02', new Map([['changelog.d/fix-a.md', '(#12, @someone)']]));
  assert.ok(text.includes('- Node: from Unreleased.\n- CLI: one line\n  and its continuation. (#12, @someone)\n  - Nested.\n- Node: no pull request found.\n'));
});

test('a tag names the merged pull request and its author, no bot, and nothing when it cannot be read', () => {
  const answers = (pull) => (command) => (command === 'git' ? 'abc123' : pull);
  assert.equal(pullTag('changelog.d/a.md', answers('12 User someone')), '(#12, @someone)');
  assert.equal(pullTag('changelog.d/a.md', answers('13 Bot renovate[bot]')), '(#13)');
  assert.equal(pullTag('changelog.d/a.md', answers('')), null);
  assert.equal(pullTag('changelog.d/a.md', () => ''), null);
  assert.equal(pullTag('changelog.d/a.md', () => { throw new Error('offline'); }), null);
});
