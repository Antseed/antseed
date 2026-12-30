import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { constants, existsSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { homedir } from 'node:os'
import { hostPeerInstallSpecs } from './bundled-versions.js'

const execFileAsync = promisify(execFile)

/** Upper bound on a plugin install so an unreachable registry can't hang a caller forever. */
const INSTALL_TIMEOUT_MS = 120_000
/** A native rebuild may compile from source when no prebuilt binary fits this platform. */
const REBUILD_TIMEOUT_MS = 600_000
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
 * script builds. Plugins install with `--ignore-scripts`, so these are rebuilt
 * on their own afterwards: the CLI runs the same packages' scripts when it is
 * installed itself, and no other package's script ever runs.
 */
export const PLUGIN_NATIVE_MODULES: Readonly<Record<string, string>> = {
  'better-sqlite3': join('build', 'Release', 'better_sqlite3.node'),
  'node-datachannel': join('build', 'Release', 'node_datachannel.node'),
}

/** The plugins dir's package.json with the native modules' scripts allowed (npm 11 skips any not listed). */
export function pluginsPackageJson(existing: Record<string, unknown> | null): Record<string, unknown> {
  const base = existing ?? { name: 'antseed-plugins', version: '1.0.0', private: true, dependencies: {} }
  const current = base['allowScripts']
  const allowScripts: Record<string, unknown> = current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {}
  for (const name of Object.keys(PLUGIN_NATIVE_MODULES)) allowScripts[name] ??= true
  return { ...base, allowScripts }
}

async function ensurePluginsDir(pluginsDir = resolvePluginsDir()): Promise<void> {
  const pluginsPackageJsonPath = join(pluginsDir, 'package.json')
  await mkdir(pluginsDir, { recursive: true })
  let existing: Record<string, unknown> | null = null
  let raw = ''
  try {
    await access(pluginsPackageJsonPath, constants.R_OK)
    raw = await readFile(pluginsPackageJsonPath, 'utf-8')
    existing = JSON.parse(raw) as Record<string, unknown>
  } catch {
    existing = null
  }
  if (raw && existing === null) return // an unreadable package.json is npm's to report, not ours to replace
  const next = JSON.stringify(pluginsPackageJson(existing), null, 2)
  if (next !== raw) await writeFile(pluginsPackageJsonPath, next, 'utf-8')
}

/** The native modules installed in the plugins dir whose binding was never built. */
export function missingNativeBindings(pluginsDir = getPluginsDir()): string[] {
  return Object.entries(PLUGIN_NATIVE_MODULES)
    .filter(([name, binding]) => {
      const dir = join(pluginsDir, 'node_modules', name)
      return existsSync(join(dir, 'package.json')) && !existsSync(join(dir, binding))
    })
    .map(([name]) => name)
}

type NpmRunner = (args: string[], options: { cwd: string; timeout?: number }) => Promise<unknown>

/** Builds the binding of each native module a plugin installed without one, so the plugin loads. */
export async function ensurePluginNativeModules(
  pluginsDir = getPluginsDir(),
  run: NpmRunner = runNpm,
): Promise<void> {
  const missing = missingNativeBindings(pluginsDir)
  if (missing.length === 0) return
  await ensurePluginsDir(pluginsDir)
  await run(['rebuild', ...missing], { cwd: pluginsDir, timeout: REBUILD_TIMEOUT_MS })
  const still = missingNativeBindings(pluginsDir)
  if (still.length > 0) {
    throw new Error(
      `Could not build ${still.join(', ')} in ${pluginsDir}. Install a C++ toolchain (build-essential, python3) and retry: cd ${pluginsDir} && npm rebuild ${still.join(' ')}`,
    )
  }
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

function runNpm(args: string[], options: { cwd: string; timeout?: number }): Promise<unknown> {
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
  await ensurePluginNativeModules(pluginsDir, run)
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
