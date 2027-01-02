import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readSignature, unpackedApps, verifyMacBuilds, verifyMacRelease } from './mac-release-verify.mjs';

const TEAM = 'EXAMPLE123';
const X64 = 'a'.repeat(40);
const ARM64 = 'b'.repeat(40);
const apps = { x64: '/out/mac/Example.app', arm64: '/out/mac-arm64/Example.app' };
const artifacts = ['/out/desktop-mac.yml', '/out/E-1-mac.zip', '/out/E-1-mac.zip.blockmap', '/out/E-1-arm64-mac.zip', '/out/E-1.dmg', '/out/E-1-arm64.dmg'];

/**
 * A `run` that stands in for the macOS tools. ditto and hdiutil put an app in the directory they are given; codesign
 * answers for it with the CDHash of the artifact it came from. `override(command, args, artifact)` replaces an answer.
 */
function fakeTools(override = () => undefined) {
  const calls = [];
  const directories = [];
  let current;
  // `hdiutil attach` prints the partition map, the partitions and the volume.
  const plist = '<key>dev-entry</key>\n<string>/dev/disk9s1</string><key>dev-entry</key><string>/dev/disk9</string>';
  const run = (command, args) => {
    calls.push([command, ...args]);
    const target = args.at(-1);
    if (command === 'ditto' || args[0] === 'attach') {
      const directory = command === 'ditto' ? args.at(-1) : args[args.indexOf('-mountpoint') + 1];
      current = command === 'ditto' ? args.at(-2) : target;
      directories.push(directory);
    }
    const changed = override(command, args, Object.values(apps).includes(target) ? undefined : current);
    if (changed) return changed;
    if (command === 'ditto' || args[0] === 'attach') mkdirSync(path.join(directories.at(-1), 'Example.app'));
    if (args[0] === 'attach') return { ok: true, output: plist };
    if (args[0] === 'info') return { ok: true, output: '<key>images</key><array/>' };
    if (args[0] === 'detach') rmSync(path.join(directories.at(-1), 'Example.app'), { recursive: true, force: true });
    if (args[0] === '--display') {
      const arm64 = (Object.values(apps).includes(target) ? target : current).includes('arm64');
      return { ok: true, output: signature(arm64 ? { cdHash: ARM64, arches: 'thin (arm64)' } : {}) };
    }
    if (command === 'spctl') return { ok: true, output: `${target}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Example (${TEAM})` };
    return { ok: true, output: '' };
  };
  return { run, calls, directories };
}
const signature = ({ cdHash = X64, team = TEAM, authority = `Developer ID Application: Example (${team})`, arches = 'thin (x86_64)' } = {}) => [
  'Executable=/x', `Format=app bundle with Mach-O ${arches}`, 'CandidateCDHash sha256=ffff', `CDHash=${cdHash}`, `Authority=${authority}`, 'Authority=Apple Root CA', `TeamIdentifier=${team}`,
].join('\n');

const verify = (tools, options) => verifyMacRelease({ apps, artifacts, teamId: TEAM, run: tools.run, ...options });

test('a good release passes, with every app and every dmg and zip checked', () => {
  const tools = fakeTools();
  verify(tools);
  const count = (...start) => tools.calls.filter((call) => start.every((part, i) => call[i] === part)).length;
  assert.equal(count('codesign', '--verify', '--deep', '--strict'), 6);
  assert.equal(count('spctl', '--assess', '-vvv', '--type', 'execute'), 6);
  assert.equal(count('xcrun', 'stapler', 'validate'), 6);
  assert.equal(count('ditto'), 2);
  assert.equal(count('hdiutil', 'attach', '-plist', '-readonly'), 2);
  assert.equal(count('hdiutil', 'detach', '/dev/disk9'), 2);
  assert.ok(tools.directories.length === 4 && tools.directories.every((directory) => !existsSync(directory)));
});

test('each failed check stops the release, and mounts and temporary directories are still removed', () => {
  const answer = (match, output, ok = true) => (command, args, artifact) => (match(command, args, artifact) ? { ok, output } : undefined);
  const display = (artifactPart) => (command, args, artifact) => args[0] === '--display' && (artifactPart ? artifact?.includes(artifactPart) : true);
  for (const [name, override, expected] of [
    ['broken seal', answer((c, a) => a[0] === '--verify', 'a sealed resource is missing', false), /codesign --verify of .*sealed resource/],
    ['broken seal inside the zip', answer((c, a, artifact) => a[0] === '--verify' && artifact?.endsWith('.zip'), 'invalid', false), /codesign --verify of .*invalid/],
    ['unsigned', answer(display(), 'code object is not signed at all', false), /not signed with a Developer ID/],
    ['ad-hoc', answer(display(), `Signature=adhoc\nCDHash=${X64}\nTeamIdentifier=not set`), /not signed with a Developer ID/],
    ['development certificate', answer(display(), signature({ authority: 'Apple Development: Example' })), /not signed with a Developer ID/],
    ['another team', answer(display(), signature({ team: 'OTHER12345' })), /signed by team OTHER12345, not EXAMPLE123/],
    ['no CDHash', answer(display(), signature().replace(/^CDHash=.*$/m, '')), /no CDHash/],
    ['not notarized', answer((c) => c === 'spctl', 'rejected\nsource=Unnotarized Developer ID', false), /spctl --assess .*Unnotarized/s],
    ['Gatekeeper off', answer((c) => c === 'spctl', 'accepted\noverride=security disabled'), /does not see .* as notarized/],
    ['another app in the zip', answer(display('1-mac.zip'), signature({ cdHash: 'c'.repeat(40) })), /E-1-mac\.zip is not the x64 app/],
    ['another app in the arm64 dmg', answer(display('arm64.dmg'), signature({ cdHash: X64, arches: 'thin (arm64)' })), /E-1-arm64\.dmg is not the arm64 app/],
    ['the x64 app in the arm64 dmg', answer(display('arm64.dmg'), signature()), /built for x86_64, not only arm64/],
    ['a universal app', answer(display(), signature({ arches: 'universal (x86_64 arm64)' })), /built for x86_64, arm64, not only x86_64/],
    ['no arch', answer(display(), signature({ arches: '' })), /an unknown arch/],
    ['a display that fails', answer(display(), `${signature()}\nerror`, false), /codesign could not read/],
    ['no stapled ticket', answer((c, a) => a[0] === 'stapler', 'does not have a ticket stapled', false), /stapler validate .*ticket/],
    ['a ticket lost in the zip', answer((c, a, artifact) => a[0] === 'stapler' && artifact?.endsWith('1-mac.zip'), 'no ticket', false), /stapler validate .*no ticket/],
    ['a dmg copy Gatekeeper refuses', answer((c, a, artifact) => c === 'spctl' && artifact?.endsWith('.dmg'), 'rejected', false), /spctl --assess .*rejected/],
    ['a dmg that does not mount', answer((c, a) => a[0] === 'attach', 'image not recognized', false), /Mounting .*image not recognized/],
    ['a zip that does not unpack', answer((c) => c === 'ditto', 'bad zip', false), /Unpacking .*bad zip/],
    ['an empty zip', answer((c) => c === 'ditto', ''), /Expected one app in .*none/],
  ]) {
    const tools = fakeTools(override);
    assert.throws(() => verify(tools), expected, name);
    assert.ok(tools.directories.every((directory) => !existsSync(directory)), name);
  }
});

const only = (dmg) => ({ artifacts: [dmg] });
const detaches = (tools) => tools.calls.filter((call) => call[1] === 'detach').map((call) => call.slice(2));

test('a busy volume is detached by force', () => {
  const tools = fakeTools((command, args) => (args[0] === 'detach' && !args.includes('-force') ? { ok: false, output: 'Resource busy' } : undefined));
  verify(tools, only('/out/E-1.dmg'));
  assert.deepEqual(detaches(tools), [['/dev/disk9'], ['/dev/disk9', '-force']]);
});

test('a volume that stays attached fails the release, and keeps the error that came before', (t) => {
  const stuck = (command, args) => (args[0] === 'detach' ? { ok: false, output: 'Resource busy' } : undefined);
  const failed = [fakeTools(stuck), fakeTools((command, args, artifact) => stuck(command, args)
    ?? (args[0] === '--verify' && artifact ? { ok: false, output: 'a sealed resource is missing' } : undefined))];
  t.after(() => { for (const { directories } of failed) for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });
  assert.throws(() => verify(failed[0], only('/out/E-1.dmg')), /Detaching \/dev\/disk9 .*E-1\.dmg.* failed: Resource busy/);
  assert.throws(() => verify(failed[1], only('/out/E-1.dmg')), (error) => (
    /sealed resource[\s\S]*Detaching \/dev\/disk9/.test(error.message) && /sealed resource/.test(error.cause.message) && !/Detaching/.test(error.cause.message)
  ));
});

test('an attach that fails halfway leaves no device behind', () => {
  const info = (image) => `<dict><key>image-path</key>\n<string>/other.dmg</string><key>dev-entry</key><string>/dev/disk3</string></dict>
    <dict><key>image-path</key><string>${image}</string><key>dev-entry</key><string>/dev/disk7s2</string></dict>`;
  for (const [name, attach, image, expected] of [
    ['the device is in its output', '<key>dev-entry</key><string>/dev/disk5</string>\nno mountable file systems', '/x.dmg', [['/dev/disk5']]],
    ['the device is only in the list of images', 'no mountable file systems', '/out/A &amp; B.dmg', [['/dev/disk7']]],
    ['nothing was attached', 'image not recognized', '/x.dmg', []],
  ]) {
    const tools = fakeTools((command, args) => ({ attach: { ok: false, output: attach }, info: { ok: true, output: info(image) } })[args[0]]);
    assert.throws(() => verify(tools, only('/out/A & B.dmg')), /Mounting .* failed: /, name);
    assert.deepEqual(detaches(tools), expected, name);
    assert.ok(!existsSync(tools.directories[0]), name);
  }
});

test('an attach without a device in its output is detached by its directory', () => {
  const tools = fakeTools();
  const run = (command, args) => { const result = tools.run(command, args); return args[0] === 'attach' ? { ok: true, output: '' } : result; };
  verify({ run }, only('/out/E-1.dmg'));
  assert.deepEqual(detaches(tools), [[tools.directories[0]]]);
});

test('a release with nothing to verify fails', () => {
  assert.throws(() => verify(fakeTools(), { artifacts: ['/out/desktop-mac.yml'] }), /no dmg or zip/);
});

test('without notarization only the Gatekeeper and ticket checks are skipped', () => {
  const tools = fakeTools();
  verify(tools, { notarized: false });
  assert.ok(!tools.calls.some(([command]) => ['spctl', 'xcrun'].includes(command)));
  assert.equal(tools.calls.filter((call) => call[1] === '--verify').length, 6);
});

test('an unsigned build passes only when it does not have to be signed', () => {
  const unsigned = () => fakeTools((command, args) => (args[0] === '--display' ? { ok: false, output: 'code object is not signed at all' } : undefined));
  const builds = [{ apps, artifacts }];
  verifyMacBuilds(builds, { mustSign: false, notarized: true, run: unsigned().run });
  assert.throws(() => verifyMacBuilds(builds, { mustSign: true, notarized: true, run: unsigned().run }), /not signed with a Developer ID/);
  // One signed app is enough to check them all.
  const mixed = fakeTools((command, args) => (args[0] === '--display' && args.at(-1) === apps.arm64 ? { ok: false, output: 'code object is not signed at all' } : undefined));
  assert.throws(() => verifyMacBuilds(builds, { mustSign: false, notarized: true, run: mixed.run }), /mac-arm64.* is not signed with a Developer ID/);
});

test('the unpacked apps are found by arch, whatever the executable is called', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'antseed-unpacked-'));
  try {
    for (const arch of ['mac', 'mac-arm64']) mkdirSync(path.join(directory, arch, 'Example Old.app'), { recursive: true });
    assert.deepEqual(unpackedApps(directory), { x64: path.join(directory, 'mac/Example Old.app'), arm64: path.join(directory, 'mac-arm64/Example Old.app') });
    mkdirSync(path.join(directory, 'mac', 'Other.app'));
    assert.throws(() => unpackedApps(directory), /Expected one app/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('readSignature reads the leaf certificate, team, CDHash and arches, and fails when codesign does', () => {
  assert.deepEqual(readSignature('/x.app', () => ({ ok: true, output: signature() })), { developerId: true, teamId: TEAM, cdHash: X64, arches: ['x86_64'] });
  assert.deepEqual(readSignature('/x.app', () => ({ ok: false, output: '/x.app: code object is not signed at all' })), { developerId: false, teamId: null, cdHash: null, arches: [] });
  assert.throws(() => readSignature('/x.app', () => ({ ok: false, output: 'No such file or directory' })), /could not read \/x\.app: No such file/);
});
