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
 *     It moves the release's entries from `## Unreleased` and changelog.d/ into
 *     a dated section, and deletes the files it emptied. A `- Desktop: ...`
 *     entry ships only in the desktop app, so --desktop moves those. An npm cut
 *     moves the entries whose label names a package it releases, and one with
 *     the CLI also those that name no package. What a cut leaves waits for a
 *     later release.
 *     npm: always a new section, naming the packages whose version is not on
 *     npm yet.
 *     --desktop: the newest section when it is from the same day and has the
 *     CLI but no desktop version yet, otherwise a new one.
 *
 * A cut that finds a problem in the entries changes nothing.
 */
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { onNpm } from './npm-registry.mjs';
import { DESKTOP_MANIFEST, publishablePackages, readDesktopVersion, root } from './publishable-packages.mjs';

const DIR = 'changelog.d';
const KINDS = ['Added', 'Changed', 'Removed', 'Fixed'];
/** The order of subsections in a release. A heading not listed here goes last. */
const ORDER = ['Packages', 'Desktop', ...KINDS];
const rank = (heading) => (ORDER.includes(heading) ? ORDER.indexOf(heading) : ORDER.length);
/** The subsections that list a release's versions. Old releases used "Published". */
const VERSION_LISTS = ['### Packages', '### Desktop', '### Published'];
/** An entry that ships only in the desktop app. */
const DESKTOP_ONLY = /^- +Desktop:/;
/** The packages that name a release, as its title spells them. */
const LEAD = { '@antseed/cli': 'CLI', '@antseed/node': 'Node' };

export class ChangelogError extends Error {}

/** A file's text. Bytes that are not UTF-8 are an error, or a cut would write them back changed. */
function readText(repo, name) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(repo, name)));
  } catch (error) {
    if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    throw new ChangelogError(`${name}: not valid UTF-8`);
  }
}

const linesOf = (text) => text.split(/\r?\n/);
const versionLine = ({ name, version }) => `- \`${name}@${version}\``;
/** The version lines of all releases. The same line in an entry does not count. */
function listedVersions(changelog) {
  const listed = new Set();
  let released = false;
  let heading = '';
  for (const line of linesOf(changelog)) {
    if (line.startsWith('## ')) released = line !== '## Unreleased';
    if (/^###? /.test(line)) heading = line;
    else if (released && VERSION_LISTS.includes(heading)) listed.add(line);
  }
  return listed;
}

/** Lines without the blank ones at either end. */
function trimBlank(lines) {
  const hasText = (line) => line.trim() !== '';
  const first = lines.findIndex(hasText);
  return first === -1 ? [] : lines.slice(first, lines.findLastIndex(hasText) + 1);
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
    const text = readText(repo, name);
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

const isBulletStart = (line) => line.startsWith('- ');

/** Whether an entry's label (the text before its first colon) names one of these packages. */
function namesAny(packages) {
  const spellings = packages.flatMap(({ name }) => {
    const short = name.replace('@antseed/', '');
    // A single word, like payments, is too common to count without the scope.
    return [name, ...(short.includes('-') ? [short] : []), ...(name in LEAD ? [LEAD[name]] : [])];
  });
  // The lookarounds tell provider-openai from provider-openai-responses.
  const pattern = new RegExp(`(?<![\\w-])(?:${spellings.join('|')})(?![\\w-])`);
  return (line) => spellings.length > 0 && pattern.test(line.split(':')[0]);
}

/** Which entries a release takes, by their first line. */
function takenBy({ desktop, packages, skipped }) {
  if (desktop) return (line) => DESKTOP_ONLY.test(line);
  const namesReleased = namesAny(packages);
  const namesSkipped = namesAny(skipped);
  const withCli = packages.some(({ name }) => name === '@antseed/cli');
  return (line) => !DESKTOP_ONLY.test(line) && (namesReleased(line) || (withCli && !namesSkipped(line)));
}

/** Split blocks into the entries a release takes and those it leaves for a later one. */
function partition(blocks, takes, where) {
  const move = [];
  const keep = [];
  for (const { heading, lines } of blocks) {
    const moved = [];
    const kept = [];
    let part = null;
    for (const line of lines) {
      if (isBulletStart(line)) part = takes(line) ? moved : kept;
      else if (!part || /^\S/.test(line)) throw new ChangelogError(`${where}: not part of a "- " bullet: ${line.slice(0, 80)}`);
      part.push(line);
    }
    if (moved.length > 0) move.push({ heading, lines: trimBlank(moved) });
    if (kept.length > 0) keep.push({ heading, lines: trimBlank(kept) });
  }
  return { move, keep };
}

const bulletStarts = (blocks) => blocks.flatMap(({ lines }) => lines.filter(isBulletStart));
const renderBlocks = (blocks) => blocks.flatMap(({ heading, lines }) => [`### ${heading}`, '', ...lines, '']);

/** Every line with text, sorted, to compare what went into a cut with what came out. */
const contentLines = (lines) => lines.filter((line) => line.trim() && !/^###? /.test(line)).sort();

/** The index of the next `## ` heading from `from` on, or the end. */
function nextSection(lines, from) {
  const index = lines.findIndex((line, i) => i >= from && line.startsWith('## '));
  return index === -1 ? lines.length : index;
}

/** Where a desktop release goes: into the section of the CLI released the same day, if it is the newest, or into its own. */
function desktopSection(lines, end, version, date) {
  const versions = { heading: 'Desktop', lines: [versionLine({ name: '@antseed/desktop', version })] };
  const newest = lines[end] ?? '';
  if (newest.startsWith(`## ${date} — `)) {
    const rest = nextSection(lines, end + 1);
    const blocks = parseBlocks(lines.slice(end + 1, rest), `CHANGELOG.md, "${newest}"`);
    const hasCli = blocks.some((block) => block.heading === 'Packages' && block.lines.some((line) => line.startsWith('- `@antseed/cli@')));
    if (hasCli && !blocks.some((block) => block.heading === 'Desktop')) return { title: `${newest}, Desktop ${version}`, versions, blocks, rest };
  }
  return { title: `## ${date} — Desktop ${version}`, versions, blocks: [], rest: end };
}

/** An npm release always gets its own section. The CLI and Node come first and name it; without them, all its packages do. */
function npmSection(end, packages, date) {
  const sorted = [...packages].sort((a, b) => (a.name < b.name ? -1 : 1));
  const lead = sorted.filter(({ name }) => name in LEAD);
  const others = sorted.filter(({ name }) => !(name in LEAD));
  const named = lead.length > 0 ? lead : others;
  const title = `## ${date} — ${named.map(({ name, version }) => `${LEAD[name] ?? name.replace('@antseed/', '')} ${version}`).join(', ')}`;
  return { title, versions: { heading: 'Packages', lines: [...lead, ...others].map(versionLine) }, blocks: [], rest: end };
}

/**
 * Cut a release. `release` is { desktop: version }, or for npm { packages, skipped }: the packages it publishes
 * and the publishable ones it doesn't, each { name, version }. `entries` is what readEntries returned. Returns { changelog, files, waiting }: the new changelog, each entry file with the text that
 * stays in it (null when all of it moved), and the first line of every entry that waits for a later release.
 */
export function cutChangelog(changelog, entries, release, date) {
  const lines = linesOf(changelog);
  const start = lines.indexOf('## Unreleased');
  if (start === -1) throw new ChangelogError('CHANGELOG.md has no "## Unreleased" heading');
  const end = nextSection(lines, start + 1);

  const takes = takenBy(release);
  const split = (body, where) => partition(parseBlocks(body, where), takes, where);
  const unreleased = split(lines.slice(start + 1, end), 'CHANGELOG.md, "## Unreleased"');
  const moved = [...unreleased.move];
  const waiting = bulletStarts(unreleased.keep);
  const files = entries.map(({ name, text }) => {
    const { move, keep } = split(linesOf(text), name);
    moved.push(...move);
    waiting.push(...bulletStarts(keep));
    if (move.length === 0) return { name, text };
    return { name, text: keep.length > 0 ? renderBlocks(keep).join('\n') : null };
  });

  const { title, versions, blocks, rest } = release.desktop
    ? desktopSection(lines, end, release.desktop, date)
    : npmSection(end, release.packages, date);
  addBlocks(blocks, [versions, ...moved]);
  const result = [...lines.slice(0, start), '## Unreleased', '', ...renderBlocks(unreleased.keep), title, '', ...renderBlocks(blocks), ...lines.slice(rest)];

  // Every line with text, other than a release or subsection heading, must be there as often as before, plus the version
  // lines. This does not check order or placement.
  const before = contentLines([...lines, ...entries.flatMap(({ text }) => linesOf(text)), ...versions.lines]);
  const after = contentLines([...result, ...files.flatMap(({ text }) => linesOf(text ?? ''))]);
  if (before.length !== after.length || before.some((line, i) => line !== after[i])) {
    throw new ChangelogError('the cut would lose or change an entry; this is a bug in scripts/changelog.mjs');
  }
  return { changelog: result.join('\n'), files, waiting };
}

/**
 * Sort the publishable packages into those this npm release publishes, because npm doesn't have their version, and those
 * it skips. A version that a release already lists but npm doesn't have is an earlier publish that did not finish.
 */
export async function planPackages(changelog, publishable, isOnNpm = onNpm) {
  const listed = listedVersions(changelog);
  const onRegistry = await Promise.all(publishable.map(({ name, version }) => isOnNpm(name, version)));
  const packages = publishable.filter((_, i) => !onRegistry[i]);
  const unfinished = packages.map(versionLine).filter((line) => listed.has(line));
  if (unfinished.length > 0) {
    throw new ChangelogError(`CHANGELOG.md already lists versions that npm does not have. Finish that publish first:\n${unfinished.join('\n')}`);
  }
  if (packages.length === 0) throw new ChangelogError('every package version is already on npm; bump the versions first');
  return { packages, skipped: publishable.filter((_, i) => onRegistry[i]) };
}

const localDate = (now = new Date()) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

async function cut({ desktop, date = localDate() }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ChangelogError(`--date must be YYYY-MM-DD, got "${date}"`);
  const changelog = readText(root, 'CHANGELOG.md');
  const entries = readEntries();

  let release;
  if (desktop) {
    const version = readDesktopVersion();
    if (listedVersions(changelog).has(versionLine({ name: '@antseed/desktop', version }))) {
      throw new ChangelogError(`CHANGELOG.md already lists desktop ${version}; bump ${DESKTOP_MANIFEST} first`);
    }
    release = { desktop: version };
  } else {
    release = await planPackages(changelog, publishablePackages());
  }

  const result = cutChangelog(changelog, entries, release, date);
  writeFileSync(join(root, 'CHANGELOG.md'), result.changelog);
  const before = new Map(entries.map(({ name, text }) => [name, text]));
  for (const { name, text } of result.files) {
    if (text === null) rmSync(join(root, name));
    else if (text !== before.get(name)) writeFileSync(join(root, name), text);
  }
  const versions = desktop ? `desktop ${release.desktop}` : release.packages.map(({ name, version }) => `${name}@${version}`).join(', ');
  console.log(`Cut ${versions}.`);
  if (result.waiting.length > 0) {
    console.log('Left for a later release:');
    for (const line of result.waiting) console.log(`  ${line.slice(0, 100)}`);
  }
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof ChangelogError || error.code?.startsWith?.('ERR_PARSE_ARGS') ? error.message : error);
    process.exit(1);
  });
}
