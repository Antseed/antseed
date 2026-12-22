import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const requireFromHere = createRequire(import.meta.url)

/**
 * The package every trusted plugin declares as a peer dependency with an open
 * range (`>=0.1.0`). npm resolves an open peer range to the newest release, so
 * unless an install names a version, the plugins dir gets whatever was
 * published last, not the version this CLI runs.
 */
export const HOST_PEER_PACKAGE = '@antseed/node'

/**
 * Read the version of a package as bundled inside the CLI's own
 * `node_modules`. For `@antseed/*` packages, this is the version the CLI
 * was built against and the "source of truth" we want plugins to match.
 *
 * Resolution starts from this module's URL and walks up via Node's module
 * resolution, so it always finds the CLI's own bundled copy (not a hoisted
 * copy from elsewhere).
 *
 * Implementation note: many modern packages (e.g. chalk) declare `"exports"`
 * fields that block direct resolution of `<pkg>/package.json`. To handle
 * those, we first try `require.resolve('<pkg>/package.json')`, and on failure
 * fall back to resolving the package's main entry and walking up its parent
 * directories until we find a `package.json` whose `name` matches.
 *
 * Returns `null` if the package is not bundled with the CLI (which would be
 * a build-time error for `@antseed/*` deps, but we don't want to crash the
 * CLI over it at runtime).
 */
export function getCliBundledVersion(pkgName: string): string | null {
  // Fast path: works for any package whose `exports` allows reading
  // `package.json` directly (most packages, including all `@antseed/*` ones).
  try {
    const pkgJsonPath = requireFromHere.resolve(`${pkgName}/package.json`)
    return readVersionFromPackageJson(pkgJsonPath)
  } catch {
    // Fall through to the entry-point resolution path.
  }

  // Second fallback: search the standard Node `node_modules` lookup paths
  // directly for `<lookupPath>/<pkgName>/package.json`. This handles
  // workspace packages that have an `exports` field WITHOUT a default
  // resolvable entry (like @antseed/node, which only exposes named
  // subpaths) — those fail BOTH `resolve('<pkg>/package.json')` AND
  // `resolve('<pkg>')`, but the package.json is still on disk.
  const lookupPaths = (requireFromHere.resolve.paths(pkgName) ?? []) as string[]
  for (const dir of lookupPaths) {
    const candidate = join(dir, ...pkgName.split('/'), 'package.json')
    if (!existsSync(candidate)) continue
    const v = readVersionFromPackageJson(candidate)
    if (v) return v
  }

  // Third fallback: resolve the package's main entry and walk up to its
  // package.json. Last resort for unusual layouts.
  let entry: string
  try {
    entry = requireFromHere.resolve(pkgName)
  } catch {
    return null
  }
  let cur = entry
  for (let i = 0; i < 16; i += 1) {
    const parent = resolve(cur, '..')
    if (parent === cur) break
    cur = parent
    const candidate = join(cur, 'package.json')
    if (!existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf-8')) as { name?: unknown; version?: unknown }
      if (parsed.name === pkgName && typeof parsed.version === 'string') {
        return parsed.version
      }
    } catch {
      // try next ancestor
    }
  }
  return null
}

function readVersionFromPackageJson(pkgJsonPath: string): string | null {
  try {
    const raw = readFileSync(pkgJsonPath, 'utf-8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

/**
 * Extra package specs for every plugin install: the CLI's own version of the
 * package plugins peer-depend on, so the plugins dir matches what this CLI
 * runs instead of the newest release on npm. Empty when that version can't be
 * read (then npm resolves the peer range as before).
 */
export function hostPeerInstallSpecs(
  bundledVersion: string | null = getCliBundledVersion(HOST_PEER_PACKAGE),
): string[] {
  return bundledVersion ? [`${HOST_PEER_PACKAGE}@${bundledVersion}`] : []
}
