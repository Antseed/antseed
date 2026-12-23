#!/usr/bin/env node
/**
 * The changelog entries of merged pull requests, one file each in changelog.d/
 * (its README has the format), and the release step that moves them into
 * CHANGELOG.md.
 *
 * Usage:
 *   node scripts/changelog.mjs check
 *     Fails when a file in changelog.d/ is not in the format. CI runs it.
 *   node scripts/changelog.mjs cut [--desktop] [--date YYYY-MM-DD] [--keep <file>]...
 *     Run in the bump PR, after the version bumps. Moves everything under
 *     `## Unreleased` and every file in changelog.d/ into the release's
 *     section, then deletes the files.
 *     npm: always a new section, naming the packages whose version is neither
 *     in the changelog nor on npm.
 *     --desktop: the newest section when it is from the same day and has no
 *     desktop version yet, otherwise a new one.
 *     --keep leaves a file for the next release.
 *
 * A cut that finds a problem changes nothing.
 */
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { onNpm } from './npm-registry.mjs';
import { publishablePackages, root } from './publishable-packages.mjs';

const DIR = 'changelog.d';
const KINDS = ['Added', 'Changed', 'Removed', 'Fixed'];
/** The order of subsections in a release. A heading not listed here goes last. */
const ORDER = ['Packages', 'Desktop', ...KINDS];
const rank = (heading) => (ORDER.includes(heading) ? ORDER.indexOf(heading) : ORDER.length);
/** The packages that name a release, as its title spells them. */
const LEAD = { '@antseed/cli': 'CLI', '@antseed/node': 'Node' };

export class ChangelogError extends Error {}

const linesOf = (text) => text.split(/\r?\n/);
const versionLine = ({ name, version }) => `- \`${name}@${version}\``;
/** Whether a release lists this version. An entry that only mentions it does not count. */
const isListed = (changelog, pkg) => linesOf(changelog).includes(versionLine(pkg));

/** Lines without the blank ones at either end. */
function trimBlank(lines) {
  const filled = lines.map((line) => line.trim() !== '');
  return filled.includes(true) ? lines.slice(filled.indexOf(true), filled.lastIndexOf(true) + 1) : [];
}

/** The `### ` blocks of a section body, in order: [{ heading, lines }]. Text before the first one is an error. */
function parseBlocks(lines, where) {
  const blocks = [];
  for (const line of lines) {
    if (line.startsWith('### ')) blocks.push({ heading: line.slice(4).trim(), lines: [] });
    else if (blocks.length > 0) blocks.at(-1).lines.push(line);
    else if (line.trim()) throw new ChangelogError(`${where}: text before the first "### " heading: ${line.slice(0, 80)}`);
  }
  return blocks.map(({ heading, lines: body }) => ({ heading, lines: trimBlank(body) }));
}

/** What is wrong with an entry file, one message per problem; empty when it is fine. */
export function entryProblems(name, text) {
  const problems = [];
  const lines = linesOf(text);
  let heading = null;
  let bullets = 0;
  const closeHeading = () => {
    if (heading && bullets === 0) problems.push(`${name}:${heading.line}: no bullet under "${heading.text}"`);
  };
  lines.forEach((text, index) => {
    const at = `${name}:${index + 1}`;
    if (!text.trim()) return;
    if (text.startsWith('#')) {
      closeHeading();
      heading = { text, line: index + 1 };
      bullets = 0;
      if (!KINDS.some((kind) => text.trimEnd() === `### ${kind}`)) {
        problems.push(`${at}: unknown heading "${text}"; use ${KINDS.map((kind) => `"### ${kind}"`).join(', ')}`);
      }
    } else if (!heading) {
      problems.push(`${at}: text before the first heading`);
    } else if (/^- +\S/.test(text)) {
      bullets += 1;
    } else if (!/^ {2}/.test(text) || bullets === 0) {
      problems.push(`${at}: not part of a bullet; start it with "- ", or indent it by two spaces to continue the bullet above`);
    }
  });
  closeHeading();
  if (!heading && problems.length === 0) problems.push(`${name}: empty`);
  return problems;
}

/** The entry files in changelog.d/, by name: [{ name, text }]. Throws when one is not in the format. */
export function readEntries(repo = root) {
  const problems = [];
  const entries = [];
  const listing = readdirSync(join(repo, DIR), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const item of listing) {
    if (item.name === 'README.md' || item.name === '.DS_Store') continue;
    const name = `${DIR}/${item.name}`;
    if (!item.isFile() || !item.name.endsWith('.md')) {
      problems.push(`${name}: only .md files directly in ${DIR}/ are read; write the branch's slashes as dashes`);
      continue;
    }
    const text = readFileSync(join(repo, name), 'utf8');
    problems.push(...entryProblems(name, text));
    entries.push({ name, text });
  }
  if (problems.length > 0) throw new ChangelogError(problems.join('\n'));
  return entries;
}

/** Add blocks to a section's: to its first block with that heading, or as a new block in ORDER. */
function addBlocks(target, added) {
  for (const { heading, lines } of added) {
    if (lines.length === 0) continue;
    const same = target.find((block) => block.heading === heading);
    if (same) {
      same.lines.push(...lines);
      continue;
    }
    const next = target.findIndex((block) => rank(block.heading) > rank(heading));
    target.splice(next === -1 ? target.length : next, 0, { heading, lines: [...lines] });
  }
}

const renderSection = (title, blocks) => [title, '', ...blocks.flatMap(({ heading, lines }) => [`### ${heading}`, '', ...lines, ''])];

/** Every line with text, sorted, to compare what went into a cut with what came out. */
const contentLines = (lines) => lines.filter((line) => line.trim() && !/^###? /.test(line)).sort();

/**
 * The changelog with a release cut. `release` is { packages: [{ name, version }] } for npm or { desktop: version }.
 * `entries` is what readEntries returned.
 */
export function cutChangelog(changelog, entries, release, date) {
  const lines = linesOf(changelog);
  const start = lines.indexOf('## Unreleased');
  if (start === -1) throw new ChangelogError('CHANGELOG.md has no "## Unreleased" heading');
  const nextSection = (from) => {
    const index = lines.findIndex((line, i) => i >= from && line.startsWith('## '));
    return index === -1 ? lines.length : index;
  };
  const end = nextSection(start + 1);

  const moved = parseBlocks(lines.slice(start + 1, end), 'CHANGELOG.md, "## Unreleased"');
  for (const { name, text } of entries) moved.push(...parseBlocks(linesOf(text), name));

  let title;
  let blocks = [];
  let rest = end;
  let listed;
  if (release.desktop) {
    listed = [versionLine({ name: '@antseed/desktop', version: release.desktop })];
    const newest = lines[end] ?? '';
    const newestEnd = nextSection(end + 1);
    const newestBlocks = newest.startsWith(`## ${date} — `) ? parseBlocks(lines.slice(end + 1, newestEnd), `CHANGELOG.md, "${newest}"`) : null;
    if (newestBlocks && !newestBlocks.some((block) => block.heading === 'Desktop')) {
      title = `${newest}, Desktop ${release.desktop}`;
      blocks = newestBlocks;
      rest = newestEnd;
    } else {
      title = `## ${date} — Desktop ${release.desktop}`;
    }
    addBlocks(blocks, [{ heading: 'Desktop', lines: listed }]);
  } else {
    // The CLI and Node come first and name the release. One without them is named after all its packages.
    const lead = release.packages.filter(({ name }) => name in LEAD).sort((a, b) => (a.name < b.name ? -1 : 1));
    const others = release.packages.filter(({ name }) => !(name in LEAD));
    const named = lead.length > 0 ? lead : others;
    title = `## ${date} — ${named.map(({ name, version }) => `${LEAD[name] ?? name.replace('@antseed/', '')} ${version}`).join(', ')}`;
    listed = [...lead, ...others].map(versionLine);
    addBlocks(blocks, [{ heading: 'Packages', lines: listed }]);
  }
  addBlocks(blocks, moved);

  const result = [...lines.slice(0, start), '## Unreleased', '', ...renderSection(title, blocks), ...lines.slice(rest)];

  // The promise of a cut: nothing lost, nothing changed, nothing added but the version lines.
  const before = contentLines([...lines, ...entries.flatMap(({ text }) => linesOf(text)), ...listed]);
  const after = contentLines(result);
  if (before.length !== after.length || before.some((line, i) => line !== after[i])) {
    throw new ChangelogError('the cut would lose or change an entry; this is a bug in scripts/changelog.mjs');
  }
  return result.join('\n');
}

/** The packages this release publishes: their version is not in the changelog yet, nor on npm. */
export async function releasedPackages(changelog, packages, isOnNpm = onNpm) {
  const released = [];
  for (const { name, version } of packages) {
    if (isListed(changelog, { name, version }) || (await isOnNpm(name, version))) continue;
    released.push({ name, version });
  }
  return released;
}

const localDate = (now = new Date()) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

async function cut({ desktop, date = localDate(), keep }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ChangelogError(`--date must be YYYY-MM-DD, got "${date}"`);
  const path = join(root, 'CHANGELOG.md');
  const changelog = readFileSync(path, 'utf8');
  const all = readEntries();
  const kept = new Set(keep.map((file) => `${DIR}/${basename(file)}`));
  for (const name of kept) if (!all.some((entry) => entry.name === name)) throw new ChangelogError(`--keep: no entry file ${name}`);
  const entries = all.filter(({ name }) => !kept.has(name));

  let release;
  if (desktop) {
    const { version } = JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'), 'utf8'));
    if (isListed(changelog, { name: '@antseed/desktop', version })) {
      throw new ChangelogError(`CHANGELOG.md already lists desktop ${version}; bump apps/desktop/package.json first`);
    }
    release = { desktop: version };
  } else {
    const packages = await releasedPackages(changelog, publishablePackages());
    if (packages.length === 0) throw new ChangelogError('every package version is already in CHANGELOG.md or on npm; bump the versions first');
    release = { packages };
  }

  writeFileSync(path, cutChangelog(changelog, entries, release, date));
  for (const { name } of entries) rmSync(join(root, name));
  const versions = desktop ? `desktop ${release.desktop}` : release.packages.map(({ name, version }) => `${name}@${version}`).join(', ');
  console.log(`Cut ${versions}: moved "## Unreleased" and ${entries.length} file(s) from ${DIR}/.`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { desktop: { type: 'boolean' }, date: { type: 'string' }, keep: { type: 'string', multiple: true, default: [] } },
  });
  if (positionals.length === 1 && positionals[0] === 'check') {
    console.log(`${DIR}/: ${readEntries().length} entry file(s), all in the format.`);
  } else if (positionals.length === 1 && positionals[0] === 'cut') {
    await cut(values);
  } else {
    throw new ChangelogError('usage: changelog.mjs check | cut [--desktop] [--date YYYY-MM-DD] [--keep <file>]...');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof ChangelogError || error.code?.startsWith?.('ERR_PARSE_ARGS') ? error.message : error);
    process.exit(1);
  });
}
