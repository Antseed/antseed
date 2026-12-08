#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNpmCli } from '../../../packages/node/scripts/resolve-npm-cli.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..', '..');
const markerPath = path.resolve(desktopDir, '.runtime-native-meta.json');
const runtimeInfo = {
  nodeExec: process.execPath,
  nodeArch: process.arch,
  nodeVersion: process.version,
};

const moduleChecks = [
  {
    label: 'better-sqlite3',
    packageDir: path.resolve(repoRoot, 'packages', 'node'),
    packageJson: path.resolve(repoRoot, 'packages', 'node', 'package.json'),
    moduleName: 'better-sqlite3',
  },
  {
    label: 'keytar',
    packageDir: path.resolve(repoRoot, 'plugins', 'provider-anthropic'),
    packageJson: path.resolve(repoRoot, 'plugins', 'provider-anthropic', 'package.json'),
    moduleName: 'keytar',
  },
];

function readMarker() {
  if (!existsSync(markerPath)) return null;
  try {
    const raw = readFileSync(markerPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function markerMatches(marker) {
  return marker?.nodeExec === runtimeInfo.nodeExec
    && marker?.nodeArch === runtimeInfo.nodeArch
    && marker?.nodeVersion === runtimeInfo.nodeVersion;
}

function writeMarker() {
  writeFileSync(
    markerPath,
    JSON.stringify({ ...runtimeInfo, updatedAt: new Date().toISOString() }, null, 2),
    'utf8',
  );
}

function loadModule(check) {
  if (!existsSync(check.packageJson)) {
    return { ok: false, reason: 'package.json missing' };
  }

  try {
    const packageRequire = createRequire(check.packageJson);
    const loaded = packageRequire(check.moduleName);
    if (check.moduleName === 'better-sqlite3') {
      const db = new loaded(':memory:');
      db.close();
    }
    return { ok: true, reason: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: message };
  }
}

function rebuildModule(check) {
  // Try prebuild-install first — downloads a prebuilt binary matching the
  // current runtime. Both better-sqlite3 and keytar publish prebuilds via
  // prebuild-install; source compile is only needed when a prebuild isn't
  // available for this combo.
  //
  // Version-keyed prebuilds (better-sqlite3) match against the Node version,
  // so we pass --target explicitly. N-API prebuilds (keytar) match against
  // the napi abi version, not the Node version — passing --target would
  // cause prebuild-install to look for a non-existent Node-version-specific
  // asset and miss the napi prebuild entirely. Let prebuild-install
  // auto-detect in that case.
  const moduleDir = path.resolve(repoRoot, 'node_modules', check.moduleName);
  if (existsSync(moduleDir)) {
    const args = [];
    if (check.moduleName === 'better-sqlite3') {
      args.push('--runtime', 'node', '--target', process.version, '--arch', process.arch);
    }
    try {
      const prebuildInstallEntry = createRequire(
        path.join(moduleDir, 'package.json'),
      ).resolve('prebuild-install/bin.js');
      execFileSync(process.execPath, [prebuildInstallEntry, ...args], { cwd: moduleDir, stdio: 'inherit' });
      return;
    } catch {
      // prebuild-install failed — fall through to npm rebuild
    }
  }

  const npmCli = resolveNpmCli();
  if (!existsSync(npmCli)) {
    throw new Error(`Unable to locate npm-cli.js for runtime ${process.execPath}`);
  }

  execFileSync(
    process.execPath,
    [npmCli, 'rebuild', check.moduleName, '--build-from-source'],
    {
      cwd: check.packageDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        npm_config_arch: process.arch,
        npm_config_build_from_source: 'true',
      },
    },
  );
}

const marker = readMarker();
if (markerMatches(marker)) {
  const quickCheck = moduleChecks.every((check) => {
    const loaded = loadModule(check);
    return loaded.ok;
  });
  if (quickCheck) {
    console.log(`[runtime-native] already aligned for ${runtimeInfo.nodeVersion} (${runtimeInfo.nodeArch}).`);
    process.exit(0);
  }
}

for (const check of moduleChecks) {
  const initial = loadModule(check);
  if (initial.ok) {
    continue;
  }

  console.log(`[runtime-native] rebuilding ${check.label} for ${runtimeInfo.nodeVersion} (${runtimeInfo.nodeArch})...`);
  rebuildModule(check);
  const after = loadModule(check);
  if (!after.ok) {
    throw new Error(`[runtime-native] ${check.label} still failed to load after rebuild: ${after.reason}`);
  }
}

writeMarker();
console.log(`[runtime-native] runtime native modules aligned (${runtimeInfo.nodeVersion}, ${runtimeInfo.nodeArch}).`);
