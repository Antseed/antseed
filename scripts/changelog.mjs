#!/usr/bin/env node
/**
 * The changelog entries of merged pull requests, one file each in changelog.d/
 * (its README has the format), and the release step that moves them into
 * CHANGELOG.md.
 *
 * Usage:
 *   node scripts/changelog.mjs check
 *     Fails when a file in changelog.d/ is not in the format. CI runs it.
 *   node scripts/changelog.mjs cut [--desktop] [--date YYYY-MM-DD]
 *     Run in the bump PR, after the version bumps.
 *     npm: moves everything under `## Unreleased` and every file in
 *     changelog.d/ into a new section, naming the packages whose version is
 *     neither listed in the changelog nor on npm, and deletes the files.
 *     --desktop: moves only the entries about the desktop alone
 *     (`- Desktop: ...`). The others also ship on npm, so they wait for the npm
 *     release that has them. They go into the newest section when it is from
 *     the same day and has no desktop version yet, otherwise into a new one.
 *
 * A cut that finds a problem changes nothing.
 */
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { onNpm } from './npm-registry.mjs';
import { publishablePackages, root } from './publishable-packages.mjs';

const DIR = 'changelog.d';
const KINDS = ['Added', 'Changed', 'Removed', 'Fixed'];
/** The order of subsections in a release. A heading not listed here goes last. */
const ORDER = ['Packages', 'Desktop', ...KINDS];
const rank = (heading) => (ORDER.includes(heading) ? ORDER.indexOf(heading) : ORDER.length);
/** The subsections that list a release's versions. Old releases used "Published". */
const VERSION_LISTS = ['### Packages', '### Desktop', '### Published'];
/** An entry whose label, the text before the first colon, names the desktop and nothing else. */
const DESKTOP_ONLY = /^- (?:Desktop|`@antseed\/desktop`)(?![^:]*(?: and |[,/]))[^:]*:/;
/** The packages that name a release, as its title spells them. */
const LEAD = { '@antseed/cli': 'CLI', '@antseed/node': 'Node' };

export class ChangelogError extends Error {}

const linesOf = (text) => text.split(/\r?\n/);
const versionLine = ({ name, version }) => `- \`${name}@${version}\``;
/** The version lines of all releases. The same line among a release's changes does not count. */
function listedVersions(changelog) {
  const listed = new Set();
  let heading = '';
  for (const line of linesOf(changelog)) {
    if (/^###? /.test(line)) heading = line;
    else if (VERSION_LISTS.includes(heading)) listed.add(line);
  }
  return listed;
}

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

/** Split blocks into the entries about the desktop alone and all the others. */
function splitDesktop(blocks) {
  const desktop = [];
  const others = [];
  for (const { heading, lines } of blocks) {
    const parts = { desktop: [], others: [] };
    let part = parts.others;
    for (const line of lines) {
      if (line.startsWith('- ')) part = DESKTOP_ONLY.test(line) ? parts.desktop : parts.others;
      part.push(line);
    }
    if (parts.desktop.length > 0) desktop.push({ heading, lines: trimBlank(parts.desktop) });
    if (parts.others.length > 0) others.push({ heading, lines: trimBlank(parts.others) });
  }
  return { desktop, others };
}

const renderBlocks = (blocks) => blocks.flatMap(({ heading, lines }) => [`### ${heading}`, '', ...lines, '']);

/** Every line with text, sorted, to compare what went into a cut with what came out. */
const contentLines = (lines) => lines.filter((line) => line.trim() && !/^###? /.test(line)).sort();

/**
 * Cut a release. `release` is { packages: [{ name, version }] } for npm or { desktop: version }, `entries` what
 * readEntries returned. Returns { changelog, files }: the new changelog, and each entry file with the text that stays
 * in it for a later release (null when all of it moved).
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

  const split = (blocks) => (release.desktop ? splitDesktop(blocks) : { desktop: blocks, others: [] });
  const unreleased = split(parseBlocks(lines.slice(start + 1, end), 'CHANGELOG.md, "## Unreleased"'));
  const moved = [...unreleased.desktop];
  const files = entries.map(({ name, text }) => {
    const { desktop, others } = split(parseBlocks(linesOf(text), name));
    moved.push(...desktop);
    if (desktop.length === 0) return { name, text };
    return { name, text: others.length > 0 ? renderBlocks(others).join('\n') : null };
  });

  let title;
  let blocks = [];
  let rest = end;
  let versions;
  if (release.desktop) {
    versions = { heading: 'Desktop', lines: [versionLine({ name: '@antseed/desktop', version: release.desktop })] };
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
  } else {
    // The CLI and Node come first and name the release. One without them is named after all its packages.
    const lead = release.packages.filter(({ name }) => name in LEAD).sort((a, b) => (a.name < b.name ? -1 : 1));
    const others = release.packages.filter(({ name }) => !(name in LEAD));
    const named = lead.length > 0 ? lead : others;
    title = `## ${date} — ${named.map(({ name, version }) => `${LEAD[name] ?? name.replace('@antseed/', '')} ${version}`).join(', ')}`;
    versions = { heading: 'Packages', lines: [...lead, ...others].map(versionLine) };
  }
  addBlocks(blocks, [versions, ...moved]);

  const result = [...lines.slice(0, start), '## Unreleased', '', ...renderBlocks(unreleased.others), title, '', ...renderBlocks(blocks), ...lines.slice(rest)];

  // The promise of a cut: nothing lost, nothing changed, nothing added but the version lines.
  const before = contentLines([...lines, ...entries.flatMap(({ text }) => linesOf(text)), ...versions.lines]);
  const after = contentLines([...result, ...files.flatMap(({ text }) => linesOf(text ?? ''))]);
  if (before.length !== after.length || before.some((line, i) => line !== after[i])) {
    throw new ChangelogError('the cut would lose or change an entry; this is a bug in scripts/changelog.mjs');
  }
  return { changelog: result.join('\n'), files };
}

/** The packages this release publishes: their version is not in the changelog yet, nor on npm. */
export async function releasedPackages(changelog, packages, isOnNpm = onNpm) {
  const listed = listedVersions(changelog);
  const released = [];
  for (const { name, version } of packages) {
    if (listed.has(versionLine({ name, version })) || (await isOnNpm(name, version))) continue;
    released.push({ name, version });
  }
  return released;
}

const localDate = (now = new Date()) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

async function cut({ desktop, date = localDate() }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ChangelogError(`--date must be YYYY-MM-DD, got "${date}"`);
  const path = join(root, 'CHANGELOG.md');
  const changelog = readFileSync(path, 'utf8');
  const entries = readEntries();

  let release;
  if (desktop) {
    const { version } = JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'), 'utf8'));
    if (listedVersions(changelog).has(versionLine({ name: '@antseed/desktop', version }))) {
      throw new ChangelogError(`CHANGELOG.md already lists desktop ${version}; bump apps/desktop/package.json first`);
    }
    release = { desktop: version };
  } else {
    const packages = await releasedPackages(changelog, publishablePackages());
    if (packages.length === 0) throw new ChangelogError('every package version is already in CHANGELOG.md or on npm; bump the versions first');
    release = { packages };
  }

  const result = cutChangelog(changelog, entries, release, date);
  writeFileSync(path, result.changelog);
  for (const { name, text } of result.files) {
    if (text === null) rmSync(join(root, name));
    else writeFileSync(join(root, name), text);
  }
  const versions = desktop ? `desktop ${release.desktop}` : release.packages.map(({ name, version }) => `${name}@${version}`).join(', ');
  console.log(`Cut ${versions}.`);
  const left = result.files.filter(({ text }) => text !== null).map(({ name }) => name);
  if (left.length > 0) console.log(`Entries that wait for the next npm release:\n${left.join('\n')}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { desktop: { type: 'boolean' }, date: { type: 'string' } },
  });
  if (positionals.length === 1 && positionals[0] === 'check') {
    console.log(`${DIR}/: ${readEntries().length} entry file(s), all in the format.`);
  } else if (positionals.length === 1 && positionals[0] === 'cut') {
    await cut(values);
  } else {
    throw new ChangelogError('usage: changelog.mjs check | cut [--desktop] [--date YYYY-MM-DD]');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof ChangelogError || error.code?.startsWith?.('ERR_PARSE_ARGS') ? error.message : error);
    process.exit(1);
  });
}
