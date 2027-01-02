// Checks the signed macOS apps and the dmgs and zips made from them, before release-mac.mjs uploads anything.
// electron-builder only warns when it finds no certificate or no notarization credentials, and then packs an app
// that macOS refuses to open. Every check here throws instead.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isArm64 } from './mac-update-channel.mjs';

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

// codesign's names for the arches.
const MACH_ARCH = { x64: 'x86_64', arm64: 'arm64' };

/** Who signed an app, and for which arches, from `codesign -d`: null fields for an unsigned or ad-hoc signed one. */
export function readSignature(app, run = runCommand) {
  const { ok, output } = run('codesign', ['--display', '--verbose=4', app]);
  if (!ok && !output.includes('code object is not signed at all')) throw new Error(`[release-mac] codesign could not read ${app}: ${output}`);
  const field = (name) => output.match(new RegExp(`^${name}=(.+)$`, 'm'))?.[1] ?? null;
  const team = field('TeamIdentifier');
  return {
    developerId: field('Authority')?.startsWith('Developer ID Application: ') ?? false,
    teamId: team === 'not set' ? null : team,
    cdHash: field('CDHash'),
    arches: field('Format')?.match(/Mach-O \w+ \(([^)]+)\)/)?.[1].split(' ') ?? [],
  };
}

/** Checks an app's signature and returns its CDHash, which covers its code, Info.plist and sealed resources. */
function verifySignature(app, { arch, teamId, run }) {
  must(run, 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], `codesign --verify of ${app}`);
  const signature = readSignature(app, run);
  if (!signature.developerId) throw new Error(`[release-mac] ${app} is not signed with a Developer ID Application certificate.`);
  if (teamId && signature.teamId !== teamId) throw new Error(`[release-mac] ${app} is signed by team ${signature.teamId}, not ${teamId}.`);
  // Exactly one arch: codesign shows the CDHash of one slice, so in a universal app the other could differ unseen.
  if (signature.arches.join() !== MACH_ARCH[arch]) throw new Error(`[release-mac] ${app} is built for ${signature.arches.join(', ') || 'an unknown arch'}, not only ${MACH_ARCH[arch]}.`);
  if (!signature.cdHash) throw new Error(`[release-mac] codesign shows no CDHash for ${app}.`);
  return signature.cdHash;
}

/** Checks that Gatekeeper opens an app because it is notarized, also offline: the ticket is stapled to it, and the CDHash
 * does not cover the ticket. With Gatekeeper off, spctl accepts any app, so its exit status alone proves nothing. */
function verifyNotarized(app, run) {
  const output = must(run, 'spctl', ['--assess', '-vvv', '--type', 'execute', app], `spctl --assess of ${app}`);
  if (!/^source=Notarized Developer ID$/m.test(output)) throw new Error(`[release-mac] Gatekeeper does not see ${app} as notarized: ${output}`);
  must(run, 'xcrun', ['stapler', 'validate', app], `stapler validate of ${app}`);
}

/** Runs `work`, then always `cleanup`. Throws when either fails; when both do, the error of `work`, with the other added. */
function withCleanup(work, cleanup) {
  let failure = null;
  try {
    work();
  } catch (error) {
    failure = error;
  }
  try {
    cleanup();
  } catch (error) {
    failure = failure ? new Error(`${failure.message}\n${error.message}`, { cause: failure }) : error;
  }
  if (failure) throw failure;
}

/** The disk device in `hdiutil` property list output, such as /dev/disk4, without its partitions. */
const diskDevice = (plist) => plist.match(/<key>dev-entry<\/key>\s*<string>(\/dev\/disk\d+)(?:s\d+)*<\/string>/)?.[1] ?? null;

/** The device hdiutil attached an image to, from its list of images; null when it has none. */
function attachedDevice(image, run) {
  const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const real = (file) => { try { return realpathSync(file); } catch { return file; } };
  const images = must(run, 'hdiutil', ['info', '-plist'], 'Listing the attached images').split('<key>image-path</key>').slice(1);
  const entry = images.find((text) => real(unescape(text.match(/^\s*<string>([^<]*)<\/string>/)?.[1] ?? '')) === real(image));
  return entry ? diskDevice(entry) : null;
}

/** Calls `check` with the app inside a dmg, mounted read-only, or a zip, unpacked to a temporary directory. */
function withPackedApp(artifact, run, check) {
  const directory = mkdtempSync(path.join(tmpdir(), 'antseed-release-verify-'));
  if (/\.zip$/i.test(artifact)) {
    withCleanup(() => {
      must(run, 'ditto', ['-x', '-k', artifact, directory], `Unpacking ${artifact}`);
      check(appIn(directory));
    }, () => rmSync(directory, { recursive: true, force: true }));
    return;
  }
  let attached = null;
  withCleanup(() => {
    const { ok, output } = run('hdiutil', ['attach', '-plist', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', directory, artifact]);
    // Without a device in the output, a mounted volume can be detached by its directory.
    attached = diskDevice(output) ?? (ok ? directory : null);
    if (!ok) throw new Error(`[release-mac] Mounting ${artifact} failed: ${output}`);
    check(appIn(directory));
  }, () => {
    // A failed attach can leave the image on a device without mounting it.
    attached ??= attachedDevice(artifact, run);
    if (attached) {
      // Spotlight or a virus scanner can hold a new volume for a moment.
      const { ok } = run('hdiutil', ['detach', attached]);
      if (!ok) must(run, 'hdiutil', ['detach', attached, '-force'], `Detaching ${attached} (${artifact})`);
    }
    // Never a recursive delete here: after a failed detach the volume would still be in it.
    rmdirSync(directory);
  });
}

/**
 * Checks the unpacked `apps` ({ x64, arm64 }), then that every dmg and zip in `artifacts` holds the same app as the
 * unpacked one of its arch, and that Gatekeeper opens that copy too. Throws on the first problem. `notarized: false`
 * skips only the Gatekeeper and ticket checks.
 */
export function verifyMacRelease({ apps, artifacts, teamId, notarized = true, run = runCommand }) {
  const packed = artifacts.filter((file) => /\.(dmg|zip)$/i.test(file));
  if (packed.length === 0) throw new Error('[release-mac] There is no dmg or zip to verify.');
  const cdHashes = {};
  for (const [arch, app] of Object.entries(apps)) {
    cdHashes[arch] = verifySignature(app, { arch, teamId, run });
    if (notarized) verifyNotarized(app, run);
  }
  for (const artifact of packed) {
    const arch = isArm64({ url: path.basename(artifact) }) ? 'arm64' : 'x64';
    withPackedApp(artifact, run, (app) => {
      const cdHash = verifySignature(app, { arch, teamId, run });
      if (cdHash !== cdHashes[arch]) throw new Error(`[release-mac] The app in ${artifact} is not the ${arch} app that was signed (CDHash ${cdHash}, expected ${cdHashes[arch]}).`);
      if (notarized) verifyNotarized(app, run);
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
