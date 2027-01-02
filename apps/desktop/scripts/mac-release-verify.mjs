// Checks the signed macOS apps and the dmgs and zips made from them, before release-mac.mjs uploads anything.
// electron-builder only warns when it finds no certificate or no notarization credentials, and then packs an app
// that macOS refuses to open. Every check here throws instead.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isArm64 } from './mac-update-channel.mjs';
import { notarizeCredentials, refusePasswordCredentials } from './notarize.mjs';

/**
 * What a build with this environment must come out as: { mustSign, notarized }. Throws, before anything is built, when
 * it must be signed and the notarization credentials are missing. Only a local build without a certificate may be unsigned.
 */
export function macReleasePlan(env, { publish }) {
  refusePasswordCredentials(env);
  // Set but empty counts: that is a missing CI secret, not a local build.
  const mustSign = publish || env.CSC_LINK !== undefined || env.CSC_NAME !== undefined;
  const notarized = env.ANTSEED_SKIP_NOTARIZE !== '1';
  if (publish && !notarized) throw new Error('[release-mac] ANTSEED_SKIP_NOTARIZE=1 is for local builds: use it with --no-publish.');
  if (mustSign) notarizeCredentials(env);
  return { mustSign, notarized };
}

/** Runs a command and returns { ok, output }; codesign and spctl print their reports on stderr. */
function runCommand(command, args) {
  const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: !error && status === 0, output: `${stdout ?? ''}${stderr ?? ''}${error ? error.message : ''}`.trim() };
}

function must(run, command, args, what) {
  const { ok, output } = run(command, args);
  if (!ok) throw new Error(`[release-mac] ${what} failed: ${output}`);
  return output;
}

/** The one .app in a directory. */
function appIn(directory) {
  const apps = readdirSync(directory).filter((name) => name.endsWith('.app'));
  if (apps.length !== 1) throw new Error(`[release-mac] Expected one app in ${directory}, found: ${apps.join(', ') || 'none'}`);
  return path.join(directory, apps[0]);
}

/** The unpacked apps electron-builder leaves in its output directory, by arch. */
export const unpackedApps = (releaseDir) => ({
  x64: appIn(path.join(releaseDir, 'mac')),
  arm64: appIn(path.join(releaseDir, 'mac-arm64')),
});

/** Who signed an app, from `codesign -d`: null fields for an unsigned or ad-hoc signed one. */
export function readSignature(app, run = runCommand) {
  const { output } = run('codesign', ['--display', '--verbose=4', app]);
  const field = (name) => output.match(new RegExp(`^${name}=(.+)$`, 'm'))?.[1] ?? null;
  const team = field('TeamIdentifier');
  return {
    developerId: field('Authority')?.startsWith('Developer ID Application: ') ?? false,
    teamId: team === 'not set' ? null : team,
    cdHash: field('CDHash'),
  };
}

/** Checks an app's signature and returns its CDHash, which covers its code, Info.plist and sealed resources. */
function verifySignature(app, { teamId, run }) {
  must(run, 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], `codesign --verify of ${app}`);
  const signature = readSignature(app, run);
  if (!signature.developerId) throw new Error(`[release-mac] ${app} is not signed with a Developer ID Application certificate.`);
  if (teamId && signature.teamId !== teamId) throw new Error(`[release-mac] ${app} is signed by team ${signature.teamId}, not ${teamId}.`);
  if (!signature.cdHash) throw new Error(`[release-mac] codesign shows no CDHash for ${app}.`);
  return signature.cdHash;
}

/** Checks that Gatekeeper opens an app because it is notarized. With Gatekeeper off, spctl accepts any app, so its
 * exit status alone proves nothing. */
function verifyNotarized(app, run) {
  const output = must(run, 'spctl', ['--assess', '-vvv', '--type', 'execute', app], `spctl --assess of ${app}`);
  if (!/^source=Notarized Developer ID$/m.test(output)) throw new Error(`[release-mac] Gatekeeper does not see ${app} as notarized: ${output}`);
}

/** Calls `check` with the app inside a dmg, mounted read-only, or a zip, unpacked to a temporary directory. */
function withPackedApp(artifact, run, check) {
  const directory = mkdtempSync(path.join(tmpdir(), 'antseed-release-verify-'));
  if (/\.zip$/i.test(artifact)) {
    try {
      must(run, 'ditto', ['-x', '-k', artifact, directory], `Unpacking ${artifact}`);
      check(appIn(directory));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    return;
  }
  let mounted = false;
  try {
    must(run, 'hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', directory, artifact], `Mounting ${artifact}`);
    mounted = true;
    check(appIn(directory));
  } finally {
    // Spotlight or a virus scanner can hold a new volume for a moment.
    const detached = !mounted || run('hdiutil', ['detach', directory]).ok || run('hdiutil', ['detach', '-force', directory]).ok;
    // Never a recursive delete here: the volume could still be mounted.
    if (detached) rmdirSync(directory);
    else console.warn(`[release-mac] Could not detach ${directory}`);
  }
}

/**
 * Checks the unpacked `apps` ({ x64, arm64 }), then that every dmg and zip in `artifacts` holds the same app as the
 * unpacked one of its arch. Throws on the first problem. `notarized: false` skips only the Gatekeeper check.
 */
export function verifyMacRelease({ apps, artifacts, teamId, notarized = true, run = runCommand }) {
  const packed = artifacts.filter((file) => /\.(dmg|zip)$/i.test(file));
  if (packed.length === 0) throw new Error('[release-mac] There is no dmg or zip to verify.');
  const cdHashes = {};
  for (const [arch, app] of Object.entries(apps)) {
    cdHashes[arch] = verifySignature(app, { teamId, run });
    if (notarized) verifyNotarized(app, run);
  }
  for (const artifact of packed) {
    const arch = isArm64({ url: path.basename(artifact) }) ? 'arm64' : 'x64';
    withPackedApp(artifact, run, (app) => {
      const cdHash = verifySignature(app, { teamId, run });
      if (cdHash !== cdHashes[arch]) throw new Error(`[release-mac] The app in ${artifact} is not the ${arch} app that was signed (CDHash ${cdHash}, expected ${cdHashes[arch]}).`);
    });
    console.log(`[release-mac] verified ${path.basename(artifact)}`);
  }
}

/** Verifies every build ({ apps, artifacts }). Only when none of them has a Developer ID signature, and none has to,
 * is there nothing to verify. */
export function verifyMacBuilds(builds, { mustSign, notarized, teamId, run = runCommand }) {
  const signed = builds.some(({ apps }) => Object.values(apps).some((app) => readSignature(app, run).developerId));
  if (!mustSign && !signed) {
    console.warn('[release-mac] This local build has no Developer ID signature; nothing to verify.');
    return;
  }
  for (const build of builds) verifyMacRelease({ ...build, teamId, notarized, run });
}
