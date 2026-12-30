/**
 * Plugins install with `--ignore-scripts`, so the native modules in the plugins
 * dir have no binding. A plugin's import of one is served the CLI's own copy,
 * which was built for this install: nothing is built, and no file is changed.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const NATIVE_MODULES = new Set(['better-sqlite3', 'node-datachannel'])

interface PackageManifest {
  name?: string
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

type ResolveContext = { parentURL?: string }
type NextResolve = (specifier: string, context?: ResolveContext) => { url: string }
type RegisterHooks = (hooks: {
  resolve: (specifier: string, context: ResolveContext, nextResolve: NextResolve) => { url: string }
}) => unknown

/** Missing before Node 22.15, where a plugin is left with its own copy. */
const nodeRegisterHooks = (nodeModule as unknown as { registerHooks?: RegisterHooks }).registerHooks

const hookedDirs = new Set<string>()
const loadResults = new Map<string, boolean>()
const warned = new Set<string>()

function readManifest(dir: string): PackageManifest | null {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as PackageManifest
  } catch {
    return null
  }
}

/** The directory of the package `file` belongs to. */
function packageDirOf(file: string): string | null {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return null
}

function findPackageDir(name: string, fromDir: string): string | null {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    if (dir === dirname(dir)) return null
  }
}

/** The copy the CLI itself runs: its own dependency, or one of `@antseed/node`'s. */
function cliCopyDir(name: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const own = findPackageDir(name, here)
  if (own) return own
  const node = findPackageDir('@antseed/node', here)
  return node && findPackageDir(name, node)
}

function declaredRange(packageDir: string, name: string): string | undefined {
  const manifest = readManifest(packageDir)
  return manifest?.dependencies?.[name] ?? manifest?.optionalDependencies?.[name] ?? manifest?.peerDependencies?.[name]
}

/** `^x.y.z` or an exact version, which is all Antseed packages declare. Anything else is not a match. */
export function satisfiesRange(version: string, range: string): boolean {
  const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1).map(Number)
  const caret = range.startsWith('^')
  const have = parse(version)
  const want = parse(caret ? range.slice(1) : range)
  if (!have || !want) return false
  if (!caret) return version === range
  const fixed = want[0] ? 1 : want[1] ? 2 : 3 // the leading parts a caret does not let change
  const differs = have.findIndex((part, i) => part !== want[i])
  return differs === -1 || (differs >= fixed && have[differs]! > want[differs]!)
}

/**
 * Whether the package has a binding this Node can use. node-datachannel is
 * Node-API, and a broken build of it can crash the process, so its file is only
 * looked for: `@antseed/node` probes it in a child process before loading it.
 * better-sqlite3 loads its binding only on opening a database.
 */
function usable(name: string, packageDir: string): boolean {
  if (name === 'node-datachannel') return existsSync(join(packageDir, 'build', 'Release', 'node_datachannel.node'))
  let result = loadResults.get(packageDir)
  if (result === undefined) {
    try {
      const Database = nodeModule.createRequire(join(packageDir, 'package.json'))(name)
      new Database(':memory:').close()
      result = true
    } catch {
      result = false
    }
    loadResults.set(packageDir, result)
  }
  return result
}

/** The CLI's copy of `name`, if it can stand in for the one `importerDir` declares. */
function reusableCopy(name: string, importerDir: string): string | null {
  const range = declaredRange(importerDir, name)
  const dir = range === undefined ? null : cliCopyDir(name)
  const version = dir === null ? undefined : readManifest(dir)?.version
  return dir && version && satisfiesRange(version, range!) && usable(name, dir) ? dir : null
}

function redirectImports(pluginsDir: string, registerHooks: RegisterHooks): void {
  if (hookedDirs.has(pluginsDir)) return
  hookedDirs.add(pluginsDir)
  const prefix = realpathSync(pluginsDir) + sep
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL
      const name = specifier.split('/')[0]! // also a subpath, as `node-datachannel/polyfill`
      if (NATIVE_MODULES.has(name) && parent?.startsWith('file:')) {
        const file = fileURLToPath(parent)
        const importerDir = file.startsWith(prefix) ? packageDirOf(file) : null
        const copy = importerDir && reusableCopy(name, importerDir)
        if (copy) return nextResolve(specifier, { ...context, parentURL: pathToFileURL(join(copy, 'package.json')).href })
      }
      return nextResolve(specifier, context)
    },
  })
}

/**
 * Call before importing a plugin. Where the CLI's copy cannot serve a native
 * module the plugin declares and the plugin's own does not load, says once what
 * to run.
 */
export function useCliNativeModules(
  pluginName: string,
  pluginsDir: string,
  registerHooks: RegisterHooks | null = nodeRegisterHooks ?? null,
): void {
  if (!existsSync(pluginsDir)) return
  if (registerHooks) redirectImports(pluginsDir, registerHooks)
  const pluginDir = findPackageDir(pluginName, pluginsDir)
  if (!pluginDir) return
  for (const name of NATIVE_MODULES) {
    if (declaredRange(pluginDir, name) === undefined) continue
    if (registerHooks && reusableCopy(name, pluginDir)) continue
    const own = findPackageDir(name, pluginDir)
    if ((own && usable(name, own)) || warned.has(`${pluginsDir} ${name}`)) continue
    warned.add(`${pluginsDir} ${name}`)
    console.warn(
      `${pluginName} needs ${name}, which has no working build for Node ${process.versions.node}. `
      + `Run: cd "${pluginsDir}" && npm rebuild ${name}`,
    )
  }
}
