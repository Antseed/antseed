/**
 * Plugins install with `--ignore-scripts`, so the native modules in the plugins
 * dir have no binding. A plugin's import or require of one is served the CLI's
 * own copy instead: nothing is built, and no file is changed.
 *
 * The CLI's copy of each module is judged once, in a child process, before
 * anything in the plugins dir is given it. One resolve hook then covers every
 * `import`, `import()` and `require` of the name and its subpaths: the CLI's
 * copy, or resolution as it was. Nothing from the plugins dir runs to decide.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { delimiter, dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readManifest } from './manifest.js'

/** Each native module, with what a child process does to show its binding works. */
const NATIVE_MODULES: Readonly<Record<string, { binding: string; probe: string }>> = {
  'better-sqlite3': {
    binding: join('build', 'Release', 'better_sqlite3.node'),
    probe: "new m(':memory:').close();",
  },
  'node-datachannel': {
    binding: join('build', 'Release', 'node_datachannel.node'),
    probe: "const pc = new m.PeerConnection('antseed-probe', { iceServers: [] });pc.createDataChannel('probe').close();pc.close();",
  },
}

type ResolveContext = { parentURL?: string; conditions?: string[] }
type Resolution = { url: string; shortCircuit?: boolean }
type NextResolve = (specifier: string, context?: ResolveContext) => Resolution
type RegisterHooks = (hooks: {
  resolve: (specifier: string, context: ResolveContext, nextResolve: NextResolve) => Resolution
}) => unknown

/** Missing before Node 22.15: nothing there intercepts both `import` and `require`, so plugins keep their own copies. */
const nodeRegisterHooks = (nodeModule as unknown as { registerHooks?: RegisterHooks }).registerHooks

interface Copy {
  dir: string
  version: string
}

/** Per plugins dir, the real paths its plugin code is loaded from. */
const scopes = new Map<string, Set<string>>()
const hostCopies = new Map<string, Copy | null>()
const warned = new Set<string>()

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

/**
 * The copy the CLI itself runs: its own dependency, one of `@antseed/node`'s,
 * or one on `NODE_PATH`, where the desktop app keeps the ones beside its bundle.
 */
function findHostDir(name: string, from: string): string | null {
  const own = findPackageDir(name, from)
  if (own) return own
  const node = findPackageDir('@antseed/node', from)
  const nested = node && findPackageDir(name, node)
  if (nested) return nested
  const onPath = (process.env['NODE_PATH'] ?? '').split(delimiter).filter(Boolean)
    .map((dir) => join(dir, name))
    .find((dir) => existsSync(join(dir, 'package.json')))
  return onPath ? realpathSync(onPath) : null
}

/**
 * The CLI's copy of `name` if it works, decided once. It is tried in a child
 * process, since a broken native build can take the process down with it.
 */
function hostCopy(name: string, from: string): Copy | null {
  const key = `${from} ${name}`
  let copy = hostCopies.get(key)
  if (copy !== undefined) return copy
  copy = null
  const dir = findHostDir(name, from)
  const version = dir === null ? undefined : readManifest(join(dir, 'package.json'))?.version
  if (dir && version) {
    const source = "const m = require('node:module').createRequire(process.argv[1])(process.argv[2]);"
      + `${NATIVE_MODULES[name]!.probe}process.exit(0);`
    const probe = spawnSync(process.execPath, ['-e', source, join(dir, 'package.json'), name], { stdio: 'ignore', timeout: 10_000 })
    if (probe.status === 0) copy = { dir, version }
  }
  hostCopies.set(key, copy)
  return copy
}

function declaredRange(packageDir: string, name: string): string | undefined {
  const manifest = readManifest(join(packageDir, 'package.json'))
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

/** The CLI's copy of `name`, if it can stand in for the one `importerDir` declares. */
function reusableCopy(name: string, importerDir: string, from: string): Copy | null {
  const range = declaredRange(importerDir, name)
  const copy = range === undefined ? null : hostCopy(name, from)
  return copy && satisfiesRange(copy.version, range!) ? copy : null
}

/** Whether there is a binding at `file` for this Node. Node-API bindings name no ABI. */
function hasBuild(file: string): boolean {
  let abi: string | undefined
  try {
    abi = /node_register_module_v(\d+)/.exec(readFileSync(file, 'latin1'))?.[1]
  } catch {
    return false // missing or unreadable: nothing shows it works
  }
  return abi === undefined || abi === process.versions.modules
}

/** `specifier` as the CLI's copy exports it, or null for a subpath it does not have. */
function resolveInCopy(copy: Copy, specifier: string, context: ResolveContext, nextResolve: NextResolve): Resolution | null {
  const manifest = join(copy.dir, 'package.json')
  try {
    // `require` ignores a changed parentURL, so it gets the file itself.
    const resolved = context.conditions?.includes('require')
      ? { url: pathToFileURL(nodeModule.createRequire(manifest).resolve(specifier)).href, shortCircuit: true }
      : nextResolve(specifier, { ...context, parentURL: pathToFileURL(manifest).href })
    // Without `exports`, a missing file is looked for further up, in some other copy.
    return fileURLToPath(resolved.url).startsWith(copy.dir + sep) ? resolved : null
  } catch {
    return null
  }
}

/** Redirects the imports of everything under `root`, one of the places `pluginsDir`'s code is loaded from. */
function redirectImports(pluginsDir: string, root: string, from: string, registerHooks: RegisterHooks): void {
  const known = scopes.get(pluginsDir)
  if (known) {
    known.add(root + sep)
    return
  }
  const prefixes = new Set([realpathSync(pluginsDir) + sep, root + sep])
  scopes.set(pluginsDir, prefixes)
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const name = specifier.split('/')[0]! // also a subpath, as `node-datachannel/polyfill`
      const parent = context.parentURL
      if (Object.hasOwn(NATIVE_MODULES, name) && parent?.startsWith('file:')) {
        const file = fileURLToPath(parent)
        const importerDir = [...prefixes].some((prefix) => file.startsWith(prefix)) ? packageDirOf(file) : null
        const copy = importerDir && reusableCopy(name, importerDir, from)
        const redirected = copy && resolveInCopy(copy, specifier, context, nextResolve)
        if (redirected) return redirected
      }
      // Node keeps the parentURL of an earlier `nextResolve` call, so it is given back.
      return nextResolve(specifier, { ...context, parentURL: parent })
    },
  })
}

/**
 * Call before importing anything from the plugins dir. Where the CLI's copy
 * cannot serve a native module the plugin declares and the plugin's own has no
 * binding for this Node, says once what to run.
 */
export function useCliNativeModules(
  pluginName: string,
  pluginsDir: string,
  {
    registerHooks = nodeRegisterHooks ?? null,
    from = dirname(fileURLToPath(import.meta.url)),
  }: { registerHooks?: RegisterHooks | null; from?: string } = {},
): void {
  if (!existsSync(pluginsDir)) return
  // The real path, which for a linked plugin is a checkout outside the plugins dir.
  const pluginDir = findPackageDir(pluginName, pluginsDir)
  if (!pluginDir) return
  if (registerHooks) redirectImports(pluginsDir, pluginDir, from, registerHooks)
  const linked = !pluginDir.startsWith(realpathSync(pluginsDir) + sep)
  for (const [name, { binding }] of Object.entries(NATIVE_MODULES)) {
    if (declaredRange(pluginDir, name) === undefined) continue
    if (registerHooks && reusableCopy(name, pluginDir, from)) continue
    const own = findPackageDir(name, pluginDir)
    const built = own !== null && hasBuild(join(own, binding))
    if (built || warned.has(`${pluginsDir} ${name}`)) continue
    warned.add(`${pluginsDir} ${name}`)
    console.warn(
      `${pluginName} needs ${name}, which has no build for Node ${process.versions.node}. `
      + `Run: cd "${linked ? pluginDir : pluginsDir}" && npm rebuild ${name}`,
    )
  }
}
