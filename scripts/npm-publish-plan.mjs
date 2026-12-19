#!/usr/bin/env node
/**
 * Compute and validate the npm publish plan.
 *
 * The decision of WHAT to release is made by version bumps (locally, via the
 * /publish flow): `pnpm -r publish` only publishes packages whose
 * package.json version is not on the registry yet. This script makes that
 * plan visible before publishing and enforces the release invariants that
 * are easy to get wrong:
 *
 *   1. Pin cascade — pnpm resolves `workspace:*` regular dependencies to
 *      EXACT versions at pack time, and `@antseed/cli` pins trusted verifier
 *      packages at runtime in `apps/cli/src/plugins/registry.ts`
 *      (`TRUSTED_VERIFIER_PLUGINS`). If a package is being published but a
 *      public dependent that pins it is not (or the runtime verifier pin does
 *      not match the verifier's version), npm users of the dependent keep
 *      resolving the old version and the fix silently never ships
 *      (e.g. a @antseed/node bump requires republishing @antseed/payments
 *      and @antseed/cli; peer-range dependents like provider-core do not
 *      need a rebump).
 *   2. Local-behind-registry — a local version older than the published
 *      one means version bumps from a previous release were never
 *      committed; publishing from this tree would ship stale code.
 *   3. Unbumped dependency — a package being published pins a dependency
 *      (via `workspace:*` or `TRUSTED_VERIFIER_PLUGINS`) whose source changed
 *      since its last version bump. The dependent is built against the new
 *      code, but npm installs resolve the old published dependency (e.g. cli
 *      0.1.221 imported an export that only the unreleased @antseed/fingerprints
 *      had, and failed at startup). Needs the full git history.
 *
 * Usage: node scripts/npm-publish-plan.mjs
 * Exits non-zero on invariant violations or registry errors.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { root, publishablePackages } from './publishable-packages.mjs';

export const CLI_PACKAGE = '@antseed/cli';
export const TRUSTED_VERIFIER_REGISTRY_PATH = 'apps/cli/src/plugins/registry.ts';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

async function publishedVersions(name) {
  const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' }, // abbreviated metadata
  });
  if (res.status === 404) return null; // never published
  if (!res.ok) throw new Error(`registry returned ${res.status} for ${name}`);
  const body = await res.json();
  return { versions: Object.keys(body.versions ?? {}), latest: body['dist-tags']?.latest ?? null };
}

export function compareSemver(a, b) {
  const pa = a.split('-')[0].split('.').map(Number);
  const pb = b.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

function scanString(source, start) {
  const quote = source[start];
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === quote) return i + 1;
  }
  return -1;
}

function skipTrivia(source, pos) {
  let i = pos;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return source.length;
      i = end + 2;
    } else {
      break;
    }
  }
  return i;
}

function readStringLiteral(source, start) {
  const quote = source[start];
  if (quote !== "'" && quote !== '"') return null;
  let value = '';
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      if (i + 1 >= source.length) return null;
      value += source[i + 1];
      i++;
      continue;
    }
    if (ch === quote) return { value, next: i + 1 };
    if (ch === '\n' || ch === '\r') return null;
    value += ch;
  }
  return null;
}

function parseObjectEntry(body) {
  let pkg;
  let version;
  let i = 0;
  while (i < body.length) {
    i = skipTrivia(body, i);
    if (i >= body.length) break;
    if (body[i] === ',') {
      i++;
      continue;
    }

    let key;
    if (body[i] === "'" || body[i] === '"') {
      const literal = readStringLiteral(body, i);
      if (!literal) throw new Error(`Unterminated property key in ${TRUSTED_VERIFIER_REGISTRY_PATH}`);
      key = literal.value;
      i = literal.next;
    } else {
      const keyMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(body.slice(i));
      if (!keyMatch) {
        throw new Error(`Unsupported entry syntax in TRUSTED_VERIFIER_PLUGINS (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
      }
      key = keyMatch[0];
      i += key.length;
    }

    i = skipTrivia(body, i);
    if (body[i] !== ':') {
      throw new Error(`Expected ':' after '${key}' in TRUSTED_VERIFIER_PLUGINS (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
    }
    i = skipTrivia(body, i + 1);

    const valStart = i;
    let depth = 0;
    while (i < body.length) {
      const ch = body[i];
      if (ch === "'" || ch === '"' || ch === '`') {
        const next = scanString(body, i);
        if (next === -1) throw new Error(`Unterminated string in TRUSTED_VERIFIER_PLUGINS (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
        i = next;
        continue;
      }
      if (ch === '/' && (body[i + 1] === '/' || body[i + 1] === '*')) {
        i = skipTrivia(body, i);
        continue;
      }
      if (ch === '{' || ch === '[' || ch === '(') {
        depth++;
      } else if (ch === '}' || ch === ']' || ch === ')') {
        if (depth === 0) throw new Error(`Unbalanced delimiter in TRUSTED_VERIFIER_PLUGINS (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
        depth--;
      } else if (ch === ',' && depth === 0) {
        break;
      }
      i++;
    }
    const valEnd = i;

    if (key === 'package' || key === 'version') {
      const literal = readStringLiteral(body, valStart);
      if (!literal || skipTrivia(body, literal.next) !== valEnd) {
        throw new Error(
          `TRUSTED_VERIFIER_PLUGINS '${key}' must be a static string literal (${TRUSTED_VERIFIER_REGISTRY_PATH})`,
        );
      }
      if (key === 'package') pkg = literal.value;
      else version = literal.value;
    }
  }

  if (!pkg) {
    throw new Error(`TRUSTED_VERIFIER_PLUGINS entry is missing 'package' (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
  }
  if (!version || !SEMVER_RE.test(version)) {
    throw new Error(
      `TRUSTED_VERIFIER_PLUGINS entry for ${pkg} must have an exact semver 'version' pin (${TRUSTED_VERIFIER_REGISTRY_PATH})`,
    );
  }
  return { package: pkg, version };
}

/**
 * Parse runtime verifier package pins from `apps/cli/src/plugins/registry.ts`.
 * Fails closed if `TRUSTED_VERIFIER_PLUGINS` cannot be parsed or any entry lacks
 * a static exact semver `version`.
 */
export function parseTrustedVerifierPins(source) {
  const match = /export\s+const\s+TRUSTED_VERIFIER_PLUGINS\b[^=]*=\s*\[/m.exec(source);
  if (!match) {
    throw new Error(`Could not find TRUSTED_VERIFIER_PLUGINS in ${TRUSTED_VERIFIER_REGISTRY_PATH}`);
  }

  const entries = [];
  const seen = new Set();
  let i = match.index + match[0].length;
  let closed = false;

  while (i < source.length) {
    i = skipTrivia(source, i);
    if (i >= source.length) break;
    const ch = source[i];
    if (ch === ']') {
      closed = true;
      break;
    }
    if (ch === ',') {
      i++;
      continue;
    }
    if (ch !== '{') {
      throw new Error(`Expected object literal in TRUSTED_VERIFIER_PLUGINS (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
    }

    const objStart = i;
    let depth = 0;
    let objEnd = -1;
    while (i < source.length) {
      const c = source[i];
      if (c === "'" || c === '"' || c === '`') {
        const next = scanString(source, i);
        if (next === -1) throw new Error(`Unterminated string in TRUSTED_VERIFIER_PLUGINS (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
        i = next;
        continue;
      }
      if (c === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
        i = skipTrivia(source, i);
        continue;
      }
      if (c === '{') {
        depth++;
      } else if (c === '}') {
        depth--;
        if (depth === 0) {
          objEnd = i + 1;
          i++;
          break;
        }
      }
      i++;
    }
    if (objEnd === -1) {
      throw new Error(`Unterminated object literal in TRUSTED_VERIFIER_PLUGINS (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
    }

    const entry = parseObjectEntry(source.slice(objStart + 1, objEnd - 1));
    if (seen.has(entry.package)) {
      throw new Error(`Duplicate TRUSTED_VERIFIER_PLUGINS entry for ${entry.package} (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
    }
    seen.add(entry.package);
    entries.push(entry);
  }

  if (!closed) {
    throw new Error(`Unterminated TRUSTED_VERIFIER_PLUGINS array (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
  }
  if (entries.length === 0) {
    throw new Error(`TRUSTED_VERIFIER_PLUGINS has no entries (${TRUSTED_VERIFIER_REGISTRY_PATH})`);
  }
  return entries;
}

export function readTrustedVerifierPins(repoRoot = root) {
  const source = readFileSync(join(repoRoot, TRUSTED_VERIFIER_REGISTRY_PATH), 'utf8');
  return parseTrustedVerifierPins(source);
}

// Files changed since the commit that set the package's current version,
// ignoring tests and docs (they never reach the published package).
export function unreleasedChanges(dir, repoRoot = root) {
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  const bump = git('log', '-1', '--format=%H', '-G"version": ', '--', join(dir, 'package.json'));
  if (!bump) return [];
  return git('diff', '--name-only', bump, 'HEAD', '--', dir)
    .split('\n')
    .filter((file) => file && !/(^|\/)tests?\/|\.(test|spec)\.[cm]?[jt]sx?$|\.md$/.test(file));
}

/**
 * Check workspace-dependency and runtime-verifier-pin release invariants.
 * Returns a list of human-readable violation strings (empty when valid).
 */
export function checkPublishInvariants({
  packages,
  toPublish,
  trustedVerifierPins = [],
  isShallow = false,
  getUnreleasedChanges = (dir) => unreleasedChanges(dir),
}) {
  const problems = [];
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));

  // Pin-cascade check: every public dependent that exact-pins a to-be-published
  // package (regular `workspace:` dependency) must itself be in the publish set.
  for (const dependent of packages) {
    for (const [depName, spec] of Object.entries(dependent.dependencies ?? {})) {
      if (!String(spec).startsWith('workspace:')) continue;
      if (!byName.has(depName)) continue;
      if (toPublish.has(depName) && !toPublish.has(dependent.name)) {
        problems.push(
          `${depName} is being published, but ${dependent.name} pins it exactly (workspace dependency) ` +
          `and has no version bump — npm installs of ${dependent.name} would keep the old ${depName}. ` +
          `Bump ${dependent.name} too.`,
        );
      }
    }
  }

  // Runtime-pinned verifier checks (`TRUSTED_VERIFIER_PLUGINS` in apps/cli/src/plugins/registry.ts).
  const cliPkg = byName.get(CLI_PACKAGE);
  const cliPublishing = cliPkg ? toPublish.has(CLI_PACKAGE) : false;
  for (const pin of trustedVerifierPins) {
    const dep = byName.get(pin.package);
    if (!dep) continue;
    const depPublishing = toPublish.has(pin.package);
    if (depPublishing && cliPkg && !cliPublishing) {
      problems.push(
        `${pin.package} is being published, but ${CLI_PACKAGE} pins it at runtime in ${TRUSTED_VERIFIER_REGISTRY_PATH} ` +
        `and has no version bump — npm installs of ${CLI_PACKAGE} would keep loading ${pin.package}@${pin.version}. ` +
        `Bump ${CLI_PACKAGE} and update its pin in ${TRUSTED_VERIFIER_REGISTRY_PATH}.`,
      );
    }
    if ((depPublishing || cliPublishing) && pin.version !== dep.version) {
      problems.push(
        `${TRUSTED_VERIFIER_REGISTRY_PATH} pins ${pin.package} at ${pin.version}, but workspace version is ${dep.version}. ` +
        `Update the pin in ${TRUSTED_VERIFIER_REGISTRY_PATH} to ${dep.version}.`,
      );
    }
  }

  if (isShallow) {
    problems.push('the git checkout is shallow, so unbumped dependencies cannot be checked; fetch the full history.');
  } else {
    const unreleased = new Map();
    const recordUnreleased = (dep) => {
      if (!unreleased.has(dep.name)) unreleased.set(dep.name, getUnreleasedChanges(dep.dir));
      return unreleased.get(dep.name);
    };

    for (const dependent of packages) {
      if (!toPublish.has(dependent.name)) continue;
      for (const [depName, spec] of Object.entries(dependent.dependencies ?? {})) {
        if (!String(spec).startsWith('workspace:')) continue;
        const dep = byName.get(depName);
        if (!dep || toPublish.has(depName)) continue;
        const files = recordUnreleased(dep);
        if (files.length === 0) continue;
        problems.push(
          `${dependent.name} is being published and pins ${depName}, but ${depName} changed since its last ` +
          `version bump (${files.slice(0, 3).join(', ')}${files.length > 3 ? `, +${files.length - 3} more` : ''}) ` +
          `— npm installs of ${dependent.name} would get the old ${depName}. Bump ${depName} too.`,
        );
      }
    }

    if (cliPublishing) {
      for (const pin of trustedVerifierPins) {
        const dep = byName.get(pin.package);
        if (!dep || toPublish.has(pin.package)) continue;
        const files = recordUnreleased(dep);
        if (files.length === 0) continue;
        problems.push(
          `${CLI_PACKAGE} is being published and pins ${pin.package} at runtime in ${TRUSTED_VERIFIER_REGISTRY_PATH}, ` +
          `but ${pin.package} changed since its last version bump (${files.slice(0, 3).join(', ')}` +
          `${files.length > 3 ? `, +${files.length - 3} more` : ''}) — npm installs of ${CLI_PACKAGE} ` +
          `would keep loading the old ${pin.package}. Bump ${pin.package} and update its pin in ${TRUSTED_VERIFIER_REGISTRY_PATH}.`,
        );
      }
    }
  }

  return problems;
}

async function main() {
  const packages = publishablePackages();
  const toPublish = new Set();
  const problems = [];
  const rows = [];

  for (const pkg of packages) {
    const registry = await publishedVersions(pkg.name);
    if (registry === null) {
      toPublish.add(pkg.name);
      rows.push([pkg.name, pkg.version, '(never published)', 'PUBLISH (first release)']);
      continue;
    }
    if (registry.versions.includes(pkg.version)) {
      rows.push([pkg.name, pkg.version, registry.latest, 'skip (already on npm)']);
    } else if (registry.latest && compareSemver(pkg.version, registry.latest) < 0) {
      rows.push([pkg.name, pkg.version, registry.latest, 'ERROR (local behind npm)']);
      problems.push(
        `${pkg.name}: local version ${pkg.version} is BEHIND npm latest ${registry.latest} — ` +
        'a previous release probably never committed its version bumps.',
      );
    } else {
      toPublish.add(pkg.name);
      rows.push([pkg.name, pkg.version, registry.latest, 'PUBLISH']);
    }
  }

  const trustedVerifierPins = readTrustedVerifierPins(root);
  const isShallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
    cwd: root,
    encoding: 'utf8',
  }).trim() === 'true';

  problems.push(
    ...checkPublishInvariants({
      packages,
      toPublish,
      trustedVerifierPins,
      isShallow,
    }),
  );

  const widths = [0, 0, 0];
  for (const row of rows) {
    for (let i = 0; i < 3; i++) widths[i] = Math.max(widths[i], String(row[i]).length);
  }
  console.log('npm publish plan (packages with a version not on the registry):\n');
  for (const row of rows) {
    console.log(`  ${String(row[0]).padEnd(widths[0])}  ${String(row[1]).padEnd(widths[1])}  ${String(row[2]).padEnd(widths[2])}  ${row[3]}`);
  }
  console.log(`\n${toPublish.size} package(s) will be published.`);

  if (problems.length > 0) {
    console.error('\nRelease invariant violations:');
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    process.exit(1);
  }
}

const isMain = process.argv[1]
  && pathToFileURL(realpathSync(resolve(process.argv[1]))).href
    === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;

if (isMain) {
  await main();
}
