import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { constants, existsSync, readFileSync } from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { homedir } from 'node:os'
import { hostPeerInstallSpecs } from './bundled-versions.js'
import { isTruthyEnv } from './env.js'

const execFileAsync = promisify(execFile)

/** Upper bound on a plugin install so an unreachable registry can't hang a caller forever. */
const INSTALL_TIMEOUT_MS = 120_000
/** A native rebuild may compile from source when no prebuilt binary fits this platform. */
const REBUILD_TIMEOUT_MS = 600_000
/** A source build prints far more than execFile's 1 MiB default, which would kill it. */
const REBUILD_MAX_BUFFER = 64 * 1024 * 1024
/** Dedupe concurrent installs of the same package so first-requests can't race npm. */
const inflightInstalls = new Map<string, Promise<void>>()

export const PLUGINS_DIR = join(homedir(), '.antseed', 'plugins')

function resolvePluginsDir(): string {
  if (existsSync(PLUGINS_DIR)) return PLUGINS_DIR
  return PLUGINS_DIR
}

export function getPluginsDir(): string {
  return resolvePluginsDir()
}

export interface InstalledPlugin {
  name: string
  package: string
  version: string
}

/**
 * Native modules a plugin may depend on, each with the binding its install
 * script builds. Plugins install with `--ignore-scripts`, so these are built
 * afterwards, away from the plugins dir.
 */
const PLUGIN_NATIVE_MODULES: Readonly<Record<string, string>> = {
  'better-sqlite3': join('build', 'Release', 'better_sqlite3.node'),
  'node-datachannel': join('build', 'Release', 'node_datachannel.node'),
}

async function ensurePluginsDir(): Promise<void> {
  const pluginsDir = resolvePluginsDir()
  const pluginsPackageJson = join(pluginsDir, 'package.json')
  await mkdir(pluginsDir, { recursive: true })
  try {
    await access(pluginsPackageJson, constants.R_OK)
  } catch {
    await writeFile(
      pluginsPackageJson,
      JSON.stringify({ name: 'antseed-plugins', version: '1.0.0', private: true, dependencies: {} }, null, 2),
      'utf-8'
    )
  }
}

interface PackageManifest {
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as T
  } catch {
    return null
  }
}

/** Where Node finds `name` from the package in `fromDir`, looking no higher than the plugins dir. */
function resolveDependencyDir(name: string, fromDir: string, pluginsDir: string): string | null {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dir === pluginsDir || dir === dirname(dir)) return null
  }
}

export interface NativeInstance {
  name: string
  dir: string
  binding: string
}

/** The native modules this plugin resolves, itself or through its dependencies, that have no binding. */
export function missingNativeBindings(pluginName: string, pluginsDir = getPluginsDir()): NativeInstance[] {
  const root = resolveDependencyDir(pluginName, pluginsDir, pluginsDir)
  const pending = root ? [root] : []
  const seen = new Set(pending)
  const missing: NativeInstance[] = []
  for (const dir of pending) { // grows while it is walked
    const manifest = readJson<PackageManifest>(join(dir, 'package.json'))
    const dependencies = { ...manifest?.dependencies, ...manifest?.optionalDependencies, ...manifest?.peerDependencies }
    for (const name of Object.keys(dependencies)) {
      const found = resolveDependencyDir(name, dir, pluginsDir)
      if (!found || seen.has(found)) continue
      seen.add(found)
      pending.push(found)
      const binding = Object.hasOwn(PLUGIN_NATIVE_MODULES, name) ? PLUGIN_NATIVE_MODULES[name] : undefined
      if (binding && !existsSync(join(found, binding))) missing.push({ name, dir: found, binding })
    }
  }
  return missing
}

type NpmRunner = (args: string[], options: { cwd: string; timeout?: number; maxBuffer?: number }) => Promise<unknown>

/** Copies whose build failed in this process; a new process or version tries again. */
const failedBuilds = new Set<string>()

/**
 * Installs the registry's package of the same version in an empty folder beside
 * the plugins dir and copies its binding over. Nothing in the plugins dir runs:
 * npm would put its `node_modules/.bin`, where any plugin's dependency can name
 * a build helper, on the script's PATH.
 */
async function buildNativeModule(
  { name, dir, binding }: NativeInstance,
  version: string,
  pluginsDir: string,
  run: NpmRunner,
): Promise<void> {
  const staging = await mkdtemp(join(dirname(pluginsDir), 'native-build-'))
  try {
    await writeFile(join(staging, 'package.json'), JSON.stringify({ private: true, allowScripts: { [name]: true } }))
    await run(['install', '--ignore-scripts=false', `${name}@${version}`], { cwd: staging, timeout: REBUILD_TIMEOUT_MS, maxBuffer: REBUILD_MAX_BUFFER })
    await mkdir(dirname(join(dir, binding)), { recursive: true })
    await copyFile(join(staging, 'node_modules', name, binding), join(dir, binding))
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/**
 * Builds each native module the plugin resolves without a binding. A failure is
 * only reported: a plugin that needs the binding says so when it uses it, and
 * nothing else should stop loading.
 */
export async function ensurePluginNativeModules(
  pluginName: string,
  pluginsDir = getPluginsDir(),
  run: NpmRunner = runNpm,
): Promise<void> {
  for (const instance of missingNativeBindings(pluginName, pluginsDir)) {
    const { name, dir } = instance
    const version = readJson<PackageManifest>(join(dir, 'package.json'))?.version ?? ''
    // Only an exact version: a URL or path here would make npm install something else.
    if (!/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(version) || failedBuilds.has(`${dir}@${version}`)) continue
    try {
      await buildNativeModule(instance, version, pluginsDir, run)
    } catch (error) {
      failedBuilds.add(`${dir}@${version}`)
      console.warn(
        `Could not build ${name}@${version} for ${dir}: ${error instanceof Error ? error.message : String(error)}\n`
        + 'Install a C++ toolchain (build-essential, python3), then start again.',
      )
    }
  }
}

/** Repairs, at load, an install from before native builds. The plugin update opt-out skips it. */
export async function repairPluginNativeModules(
  pluginName: string,
  pluginsDir = getPluginsDir(),
  run: NpmRunner = runNpm,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (isTruthyEnv(env['ANTSEED_SKIP_PLUGIN_UPDATE_CHECK'])) return
  await ensurePluginNativeModules(pluginName, pluginsDir, run)
}

/**
 * How to run npm: the program and the arguments that come before npm's own.
 * On Windows `npm` is `npm.cmd`, which Node only starts through `cmd.exe`, and
 * the shell would rewrite a package spec (`%VAR%` expands even inside quotes).
 * So npm's own `npm-cli.js` runs on this Node instead: the one beside this
 * Node, beside an `npm.cmd` on PATH, or the user-wide one in %APPDATA%. With
 * none of those, setup stops and says how to fix it.
 */
export function npmInvocation(
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  exists: (file: string) => boolean = existsSync,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; leadingArgs: string[] } {
  if (platform !== 'win32') return { file: 'npm', leadingArgs: [] }
  const cliIn = (dir: string) => win32.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const pathDirs = (env['Path'] ?? env['PATH'] ?? '').split(';').map((dir) => dir.trim()).filter(Boolean)
  const candidates = [
    cliIn(win32.dirname(execPath)),
    ...pathDirs.filter((dir) => exists(win32.join(dir, 'npm.cmd'))).map(cliIn),
    ...(env['APPDATA'] ? [cliIn(win32.join(env['APPDATA'], 'npm'))] : []),
  ]
  const cli = candidates.find((candidate) => exists(candidate))
  if (!cli) {
    throw Object.assign(new Error('npm was not found: no npm-cli.js beside Node, beside npm.cmd on PATH, or in %APPDATA%\\npm. Install Node.js 20 or newer (which includes npm), then retry.'), { code: 'ENOENT' })
  }
  return { file: execPath, leadingArgs: [cli] }
}

/** The program and full argument list for an npm run: npm's arguments go through untouched. */
export function npmCommand(args: readonly string[], npm = npmInvocation()): { file: string; args: string[] } {
  return { file: npm.file, args: [...npm.leadingArgs, ...args] }
}

function runNpm(args: string[], options: { cwd: string; timeout?: number; maxBuffer?: number }): Promise<unknown> {
  const command = npmCommand(args)
  return execFileAsync(command.file, command.args, options)
}

export function normalizePluginInstallError(packageName: string, error: unknown): Error {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
    return new Error(
      `Cannot install ${packageName}: npm was not found. Install Node.js 20 or newer (which includes npm), then retry.`,
    )
  }
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * npm arguments for installing a plugin. `hostSpecs` (from
 * `hostPeerInstallSpecs`) go in the same install so npm resolves the plugin's
 * open `@antseed/node` peer range to the CLI's own version, not the newest.
 */
export function pluginInstallArgs(packageSpec: string, hostSpecs: readonly string[] = []): string[] {
  return ['install', '--ignore-scripts', packageSpec, ...hostSpecs]
}

/** `name` of a `name` or `name@version` spec, scoped or not. */
function pluginNameFromSpec(spec: string): string {
  const at = spec.lastIndexOf('@')
  return at > 0 ? spec.slice(0, at) : spec
}

/**
 * Installs one package spec into the plugins dir with `hostSpecs` alongside.
 * If that fails, it retries once without them: the CLI's own node version may
 * be missing from the registry (an unpublished dev build), and a plugin
 * installed with npm's own peer resolution beats no plugin at all.
 */
export async function installPluginSpec(
  packageSpec: string,
  hostSpecs: readonly string[],
  timeout: number = INSTALL_TIMEOUT_MS,
  { run = runNpm, pluginsDir = getPluginsDir() }: { run?: NpmRunner; pluginsDir?: string } = {},
): Promise<void> {
  const options = { cwd: pluginsDir, timeout }
  try {
    await run(pluginInstallArgs(packageSpec, hostSpecs), options)
  } catch (error) {
    if (hostSpecs.length === 0) throw error
    await run(pluginInstallArgs(packageSpec), options)
  }
  await ensurePluginNativeModules(pluginNameFromSpec(packageSpec), pluginsDir, run)
}

export async function installPlugin(
  packageName: string,
  hostSpecs: readonly string[] = hostPeerInstallSpecs(),
): Promise<void> {
  const existing = inflightInstalls.get(packageName)
  if (existing) return existing
  const run = (async () => {
    await ensurePluginsDir()
    try {
      await installPluginSpec(packageName, hostSpecs)
    } catch (error) {
      throw normalizePluginInstallError(packageName, error)
    }
  })()
  inflightInstalls.set(packageName, run)
  try {
    await run
  } finally {
    inflightInstalls.delete(packageName)
  }
}

export async function removePlugin(packageName: string): Promise<void> {
  await ensurePluginsDir()
  await runNpm(['uninstall', packageName], { cwd: getPluginsDir() })
}

export async function listInstalledPlugins(): Promise<InstalledPlugin[]> {
  await ensurePluginsDir()
  try {
    const raw = await readFile(join(getPluginsDir(), 'package.json'), 'utf-8')
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, string> }
    const deps = pkg.dependencies ?? {}
    return Object.entries(deps).map(([pkgName, version]) => ({
      name: pkgName,
      package: pkgName,
      version: version,
    }))
  } catch {
    return []
  }
}
