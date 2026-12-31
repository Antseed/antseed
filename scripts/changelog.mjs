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
 *     Run in the bump PR, after the version bumps. Moves the release's entries
 *     from changelog.d/ and `## Unreleased` into a dated section, and deletes
 *     the files it emptied. An entry's label, the text before its first colon,
 *     decides which release takes it:
 *       Desktop alone           the desktop release (--desktop)
 *       names npm packages      the npm release that publishes one of them
 *       anything else, or none  the npm release that has the CLI
 *     What a cut leaves is listed and waits for a later release.
 *     Each entry from changelog.d/ is tagged with the pull request that added
 *     its file and that pull request's author, read with `gh`: `(#12, @name)`.
 *     An entry whose pull request can't be read is cut without the tag.
 *     An npm release always gets its own section. A desktop release joins the
 *     newest section of a CLI released the same day, unless that has a desktop
 *     version already, or gets its own.
 *
 * A cut that finds a problem in the entries changes nothing.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { onNpm } from './npm-registry.mjs';
import { DESKTOP_MANIFEST, publishablePackages, readDesktopVersion, root } from './publishable-packages.mjs';

const DIR = 'changelog.d';
const REPO = 'Antseed/antseed';
const UNRELEASED = '## Unreleased';
const KINDS = ['Added', 'Changed', 'Removed', 'Fixed'];
const PACKAGES = 'Packages';
const DESKTOP = 'Desktop';
/** The subsections that list a release's versions. Old releases used "Published". */
const VERSION_LISTS = [PACKAGES, DESKTOP, 'Published'];
/** The order of subsections in a release. A heading not listed here goes last. */
const ORDER = [PACKAGES, DESKTOP, ...KINDS];
const rank = (heading) => (ORDER.includes(heading) ? ORDER.indexOf(heading) : ORDER.length);
/** The packages that name a release, as its title and the labels of entries spell them. */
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

const linesOf = (text) => text.split(/\r\n|\r|\n/);
const versionLine = ({ name, version }) => `- \`${name}@${version}\``;

/** Lines without the blank ones at either end. */
function trimBlank(lines) {
  const hasText = (line) => line.trim() !== '';
  const first = lines.findIndex(hasText);
  return first === -1 ? [] : lines.slice(first, lines.findLastIndex(hasText) + 1);
}

/**
 * The entries under the `### ` headings of these lines: [{ heading, lines, at }], and what is wrong with them. An entry
 * is a `- ` bullet with everything indented under it. `at` says where it starts, counting from line `first` of `file`.
 */
function parseEntries(lines, file, first = 1) {
  const entries = [];
  const headings = [];
  const problems = [];
  let entry = null;
  lines.forEach((line, index) => {
    const at = `${file}:${first + index}`;
    if (line.startsWith('#')) {
      entry = null;
      if (line.startsWith('### ')) headings.push({ heading: line.slice(4).trim(), at, entries: 0 });
      else problems.push(`${at}: unknown heading "${line}"`);
    } else if (/^- +\S/.test(line)) {
      if (headings.length === 0) problems.push(`${at}: a bullet before the first "### " heading`);
      else {
        entry = { heading: headings.at(-1).heading, lines: [line], at };
        headings.at(-1).entries += 1;
        entries.push(entry);
      }
    } else if (!line.trim() || (entry && /^ {2}/.test(line))) {
      entry?.lines.push(line);
    } else {
      problems.push(`${at}: not part of a bullet; start it with "- ", or indent it by two spaces to continue the bullet above`);
    }
  });
  for (const { heading, at, entries: count } of headings) {
    // Such as an entry that lost its line break: a heading can end up in two releases, so its text must not be an entry.
    if (!/^[A-Za-z]+( [A-Za-z]+)*$/.test(heading)) problems.push(`${at}: a heading has only words, not "### ${heading}"`);
    else if (count === 0) problems.push(`${at}: no bullet under "### ${heading}"`);
  }
  for (const item of entries) item.lines = trimBlank(item.lines);
  return { entries, headings, problems };
}

/** The entries of a file in changelog.d/, and what is wrong with it, one message per problem. */
export function parseFile(name, text) {
  const { entries, headings, problems } = parseEntries(linesOf(text), name);
  const kinds = KINDS.map((kind) => `"### ${kind}"`).join(', ');
  for (const { heading, at } of headings) {
    if (!KINDS.includes(heading)) problems.push(`${at}: unknown heading "### ${heading}"; use ${kinds}`);
  }
  if (headings.length === 0 && problems.length === 0) problems.push(`${name}: empty`);
  return { entries, problems };
}

/** The files in changelog.d/, by name: [{ name, text, entries }]. Throws when one is not in the format. */
export function readFiles(repo = root) {
  const problems = [];
  const files = [];
  const listing = readdirSync(join(repo, DIR), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const item of listing) {
    if (item.name === 'README.md' || item.name === '.DS_Store') continue;
    const name = `${DIR}/${item.name}`;
    if (!item.isFile() || !item.name.endsWith('.md')) {
      problems.push(`${name}: only .md files directly in ${DIR}/ are read; write the branch's slashes as dashes`);
      continue;
    }
    const text = readText(repo, name);
    const parsed = parseFile(name, text);
    problems.push(...parsed.problems);
    files.push({ name, text, entries: parsed.entries });
  }
  if (problems.length > 0) throw new ChangelogError(problems.join('\n'));
  return files;
}

/**
 * CHANGELOG.md in parts: the lines before `## Unreleased`, its entries, and the releases as [{ title, blocks }], where
 * a block is a `### ` heading with its lines. Throws when an entry could get lost between them.
 */
function parseChangelog(text) {
  const lines = linesOf(text);
  const starts = lines.flatMap((line, index) => (line.startsWith('## ') ? [index] : []));
  const [start, ...releaseStarts] = starts;
  if (start === undefined || lines[start].trimEnd() !== UNRELEASED) throw new ChangelogError(`CHANGELOG.md: the first section must be "${UNRELEASED}"`);
  const stray = releaseStarts.find((index) => !/^## \d{4}-\d{2}-\d{2} — /.test(lines[index]));
  if (stray !== undefined) throw new ChangelogError(`CHANGELOG.md:${stray + 1}: not a dated release: "${lines[stray]}"`);

  const end = releaseStarts[0] ?? lines.length;
  const { entries, headings, problems } = parseEntries(lines.slice(start + 1, end), 'CHANGELOG.md', start + 2);
  for (const { heading, at } of headings) {
    if (VERSION_LISTS.includes(heading)) problems.push(`${at}: "### ${heading}" lists a release's versions; put entries under what changed`);
  }
  if (problems.length > 0) throw new ChangelogError(problems.join('\n'));

  const releases = releaseStarts.map((from, i) => ({ title: lines[from], lines: lines.slice(from + 1, releaseStarts[i + 1] ?? lines.length) }));
  return { lines, intro: lines.slice(0, start), unreleased: entries, releases };
}

/** The `### ` blocks of a release: [{ heading, lines }]. */
function blocksOf(release) {
  const blocks = [];
  for (const line of release.lines) {
    if (line.startsWith('### ')) blocks.push({ heading: line.slice(4).trim(), lines: [] });
    else if (blocks.length > 0) blocks.at(-1).lines.push(line);
    else if (line.trim()) throw new ChangelogError(`CHANGELOG.md, "${release.title}": text before its first "### " heading`);
  }
  return blocks.map(({ heading, lines }) => ({ heading, lines: trimBlank(lines) }));
}

/** What ends the paragraph an entry opens with: a blank line, a heading, a list item, a quote or a code fence. */
const PARAGRAPH_END = /^\s*(?:$|#{1,6}\s|[-*+]\s|\d+[.)]\s|>|`{3}|~{3})/;

/** The text before an entry's first colon, in the paragraph it opens with; null when it has none. */
function labelOf(entry) {
  const end = entry.lines.findIndex((line, i) => i > 0 && PARAGRAPH_END.test(line));
  const opening = entry.lines.slice(0, end === -1 ? undefined : end).map((line) => line.trim()).join(' ').slice(1);
  return opening.includes(':') ? opening.split(':')[0].replaceAll('`', '').trim() : null;
}

/** Whether a label names a package: by its full name, its short name, or CLI and Node. */
function names(label, { name }) {
  const short = name.replace('@antseed/', '');
  const parts = label.replace(/@antseed\/[\w-]+/g, '').split(/,|\/|\band\b/);
  if (parts.some((part) => part.trim().toLowerCase() === short)) return true;
  // Inside other words a short name like payments is too common to count without the scope.
  const spellings = [name, ...(short.includes('-') ? [short] : []), ...(name in LEAD ? [LEAD[name]] : [])];
  // The lookarounds tell provider-openai from provider-openai-responses.
  return spellings.some((spelling) => new RegExp(`(?<![\\w-])${spelling}(?![\\w-])`).test(label));
}

/** An entry's lines with `tag` at the end of the paragraph it opens with, so above any nested list. */
function tagged(entry, tag) {
  if (!tag) return entry.lines;
  const end = entry.lines.findIndex((line, i) => i > 0 && PARAGRAPH_END.test(line));
  const last = (end === -1 ? entry.lines.length : end) - 1;
  return entry.lines.map((line, i) => (i === last ? `${line.trimEnd()} ${tag}` : line));
}

const fileOf = (entry) => entry.at.slice(0, entry.at.lastIndexOf(':'));

/** Whether this release takes an entry (the rules are at the top of this file). */
function takes({ desktop, packages, skipped }, entry) {
  const label = labelOf(entry) ?? '';
  if (desktop || label === DESKTOP) return Boolean(desktop) && label === DESKTOP;
  if (packages.some((pkg) => names(label, pkg))) return true;
  return packages.some(({ name }) => name === '@antseed/cli') && !skipped.some((pkg) => names(label, pkg));
}

/** Add lines to a section's blocks: to the first one with that heading, or as a new one in ORDER. */
function addLines(blocks, heading, lines) {
  const same = blocks.find((block) => block.heading === heading);
  if (same) {
    same.lines.push(...lines);
    return;
  }
  const next = blocks.findIndex((block) => rank(block.heading) > rank(heading));
  blocks.splice(next === -1 ? blocks.length : next, 0, { heading, lines: [...lines] });
}

const renderBlocks = (blocks) => blocks.flatMap(({ heading, lines }) => [`### ${heading}`, '', ...lines, '']);

function renderEntries(entries) {
  const blocks = [];
  for (const { heading, lines } of entries) addLines(blocks, heading, lines);
  return renderBlocks(blocks);
}

/** The CLI and Node name a release. One without them is named after all its packages. */
function npmTitle(packages, date) {
  const lead = packages.filter(({ name }) => name in LEAD);
  const named = (lead.length > 0 ? lead : packages).map(({ name, version }) => `${LEAD[name] ?? name.replace('@antseed/', '')} ${version}`);
  return `## ${date} — ${named.join(', ')}`;
}

/** The release a desktop version joins, as { index, blocks }, or null when it gets its own section. */
function releaseToJoin(releases, date) {
  for (const [index, release] of releases.entries()) {
    if (!release.title.startsWith(`## ${date} — `)) continue;
    const blocks = blocksOf(release);
    const lists = (heading, start) => blocks.some((block) => block.heading === heading && block.lines.some((line) => line.startsWith(start)));
    if (lists(PACKAGES, '- `@antseed/cli@')) return lists(DESKTOP, '- ') ? null : { index, blocks };
  }
  return null;
}

/** Every line with text, other than a release or subsection heading, sorted. */
const contentLines = (lines) => lines.filter((line) => line.trim() && !/^###? /.test(line)).sort();

/**
 * Cut a release. `release` is { desktop: version }, or for npm { packages, skipped }: the packages it publishes and the
 * publishable ones it doesn't, each { name, version }. `files` is what readFiles returned. Returns the new changelog,
 * the files the cut changed with the text that stays in them (null when all of it moved), and the entries that wait,
 * where they are after the cut. `tags` maps a file's name to the tag its entries get.
 */
export function cutChangelog(changelog, files, release, date, tags = new Map()) {
  const { lines, intro, unreleased, releases } = parseChangelog(changelog);
  const all = [...unreleased, ...files.flatMap(({ entries }) => entries)];
  const moved = new Set(all.filter((entry) => takes(release, entry)));
  const stays = (entry) => !moved.has(entry);

  let versions;
  let section;
  if (release.desktop) {
    versions = [versionLine({ name: '@antseed/desktop', version: release.desktop })];
    const joined = releaseToJoin(releases, date);
    if (joined) {
      section = { title: `${releases[joined.index].title}, Desktop ${release.desktop}`, blocks: joined.blocks };
      releases[joined.index] = section;
    } else {
      section = { title: `## ${date} — Desktop ${release.desktop}`, blocks: [] };
      releases.unshift(section);
    }
    addLines(section.blocks, DESKTOP, versions);
  } else {
    const order = ({ name }) => (name in LEAD ? 0 : 1);
    const packages = [...release.packages].sort((a, b) => order(a) - order(b) || (a.name < b.name ? -1 : 1));
    versions = packages.map(versionLine);
    section = { title: npmTitle(packages, date), blocks: [] };
    releases.unshift(section);
    addLines(section.blocks, PACKAGES, versions);
  }
  for (const entry of moved) addLines(section.blocks, entry.heading, tagged(entry, tags.get(fileOf(entry))));
  section.lines = ['', ...renderBlocks(section.blocks)];

  const result = [...intro, UNRELEASED, '', ...renderEntries(unreleased.filter(stays)), ...releases.flatMap((item) => [item.title, ...item.lines])];
  const changed = files.filter(({ entries }) => !entries.every(stays)).map(({ name, entries }) => {
    const left = entries.filter(stays);
    return { name, text: left.length > 0 ? renderEntries(left).join('\n') : null };
  });

  // A safeguard: every line with text must be there as often as before, plus the version lines. It does not check order.
  const filesAfter = new Map([...files, ...changed].map(({ name, text }) => [name, text ?? '']));
  const before = contentLines([...lines, ...files.flatMap(({ text }) => linesOf(text)), ...versions]);
  // The tags are the only text the cut may add to an entry.
  for (const entry of moved) {
    const lines = tagged(entry, tags.get(fileOf(entry)));
    entry.lines.forEach((line, i) => {
      if (lines[i] !== line) before[before.indexOf(line)] = lines[i];
    });
  }
  before.sort();
  const after = contentLines([...result, ...[...filesAfter.values()].flatMap(linesOf)]);
  if (before.length !== after.length || before.some((line, i) => line !== after[i])) {
    throw new ChangelogError('the cut would lose or change an entry; this is a bug in scripts/changelog.mjs');
  }
  const waiting = [...parseChangelog(result.join('\n')).unreleased, ...[...filesAfter].flatMap(([name, text]) => parseFile(name, text).entries)];
  return { changelog: result.join('\n'), files: changed, waiting };
}

/** The version lines of all releases. */
function listedVersions(changelog) {
  const lists = parseChangelog(changelog).releases.flatMap(blocksOf).filter(({ heading }) => VERSION_LISTS.includes(heading));
  return new Set(lists.flatMap(({ lines }) => lines));
}

/**
 * Sort the publishable packages into those this npm release publishes, because npm doesn't have their version, and those
 * it skips. A version that a release already lists but npm doesn't have is an earlier publish that did not finish.
 */
export async function planPackages(changelog, publishable, isOnNpm = onNpm) {
  const checked = await Promise.all(publishable.map(async (pkg) => ({ pkg, published: await isOnNpm(pkg.name, pkg.version) })));
  const packages = checked.filter(({ published }) => !published).map(({ pkg }) => pkg);
  const skipped = checked.filter(({ published }) => published).map(({ pkg }) => pkg);
  const listed = listedVersions(changelog);
  const unfinished = packages.map(versionLine).filter((line) => listed.has(line));
  if (unfinished.length > 0) {
    throw new ChangelogError(`CHANGELOG.md already lists versions that npm does not have. Finish that publish first:\n${unfinished.join('\n')}`);
  }
  if (packages.length === 0) throw new ChangelogError('every package version is already on npm; bump the versions first');
  return { packages, skipped };
}

const run = (command, args) => execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/**
 * `(#number, @author)` of the merged pull request that added a file; a bot is not named. Empty when no merged pull
 * request added it, and null when `git` or `gh` can't be asked.
 */
export function pullTag(name, exec = run) {
  try {
    const commit = exec('git', ['--literal-pathspecs', 'log', '--diff-filter=A', '-1', '--format=%H', '--', name]);
    if (!commit) return '';
    const pull = exec('gh', ['api', `repos/${REPO}/commits/${commit}/pulls`, '-q',
      'map(select(.merged_at != null and .base.ref == "main")) | first | select(. != null) | "\\(.number) \\(.user.type) \\(.user.login)"']);
    if (!pull) return '';
    const [number, type, login] = pull.split(' ');
    return type === 'Bot' ? `(#${number})` : `(#${number}, @${login})`;
  } catch {
    return null;
  }
}

const localDate = (now = new Date()) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

async function cut({ desktop, date = localDate() }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ChangelogError(`--date must be YYYY-MM-DD, got "${date}"`);
  const changelog = readText(root, 'CHANGELOG.md');
  const files = readFiles();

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

  const tags = new Map(files.map(({ name }) => [name, pullTag(name)]));
  const result = cutChangelog(changelog, files, release, date, tags);
  writeFileSync(join(root, 'CHANGELOG.md'), result.changelog);
  for (const { name, text } of result.files) {
    if (text === null) rmSync(join(root, name));
    else writeFileSync(join(root, name), text);
  }
  for (const [reason, value] of [['No merged pull request added', ''], ['Could not ask git or gh about', null]]) {
    const untagged = [...tags].filter(([, tag]) => tag === value).map(([name]) => name);
    if (untagged.length > 0) console.log(`${reason}, so no tag: ${untagged.join(', ')}`);
  }
  console.log(`Cut ${desktop ? `desktop ${release.desktop}` : release.packages.map(({ name, version }) => `${name}@${version}`).join(', ')}.`);
  if (result.waiting.length > 0) {
    console.log('Left for a later release:');
    for (const { at, lines } of result.waiting) console.log(`  ${at}  ${lines[0].slice(0, 100)}`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { desktop: { type: 'boolean' }, date: { type: 'string' } },
  });
  if (positionals.length === 1 && positionals[0] === 'check') {
    console.log(`${DIR}/: ${readFiles().length} entry file(s), all in the format.`);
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
