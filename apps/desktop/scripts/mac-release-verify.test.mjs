import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { macReleasePlan, readSignature, unpackedApps, verifyMacBuilds, verifyMacRelease } from './mac-release-verify.mjs';

const TEAM = 'EXAMPLE123';
const X64 = 'a'.repeat(40);
const ARM64 = 'b'.repeat(40);
const apps = { x64: '/out/mac/Example.app', arm64: '/out/mac-arm64/Example.app' };
const artifacts = ['/out/desktop-mac.yml', '/out/E-1-mac.zip', '/out/E-1-mac.zip.blockmap', '/out/E-1-arm64-mac.zip', '/out/E-1.dmg', '/out/E-1-arm64.dmg'];
const apiKey = { APPLE_API_KEY: '/tmp/AuthKey.p8', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'issuer' };

/**
 * A `run` that stands in for the macOS tools. ditto and hdiutil put an app in the directory they are given; codesign
 * answers for it with the CDHash of the artifact it came from. `override(command, args, artifact)` replaces an answer.
 */
function fakeTools(override = () => undefined) {
  const calls = [];
  const directories = [];
  let current;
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
    if (args[0] === 'detach') rmSync(path.join(target, 'Example.app'), { recursive: true });
    if (args[0] === '--display') {
      const arm64 = (Object.values(apps).includes(target) ? target : current).includes('arm64');
      return { ok: true, output: signature({ cdHash: arm64 ? ARM64 : X64 }) };
    }
    if (command === 'spctl') return { ok: true, output: `${target}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Example (${TEAM})` };
    return { ok: true, output: '' };
  };
  return { run, calls, directories };
}
const signature = ({ cdHash = X64, team = TEAM, authority = `Developer ID Application: Example (${team})` } = {}) => [
  'Executable=/x', 'CandidateCDHash sha256=ffff', `CDHash=${cdHash}`, `Authority=${authority}`, 'Authority=Apple Root CA', `TeamIdentifier=${team}`,
].join('\n');

const verify = (tools, options) => verifyMacRelease({ apps, artifacts, teamId: TEAM, run: tools.run, ...options });

test('a good release passes, with every app and every dmg and zip checked', () => {
  const tools = fakeTools();
  verify(tools);
  const count = (...start) => tools.calls.filter((call) => start.every((part, i) => call[i] === part)).length;
  assert.equal(count('codesign', '--verify', '--deep', '--strict'), 6);
  assert.equal(count('spctl', '--assess', '-vvv', '--type', 'execute'), 2);
  assert.equal(count('ditto'), 2);
  assert.equal(count('hdiutil', 'attach', '-readonly'), 2);
  assert.equal(count('hdiutil', 'detach'), 2);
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
    ['the x64 app in the arm64 dmg', answer(display('arm64.dmg'), signature({ cdHash: X64 })), /E-1-arm64\.dmg is not the arm64 app/],
    ['a dmg that does not mount', answer((c, a) => a[0] === 'attach', 'image not recognized', false), /Mounting .*image not recognized/],
    ['a zip that does not unpack', answer((c) => c === 'ditto', 'bad zip', false), /Unpacking .*bad zip/],
    ['an empty zip', answer((c) => c === 'ditto', ''), /Expected one app in .*none/],
  ]) {
    const tools = fakeTools(override);
    assert.throws(() => verify(tools), expected, name);
    assert.ok(tools.directories.every((directory) => !existsSync(directory)), name);
  }
});

test('a busy volume is detached by force', () => {
  const tools = fakeTools((command, args) => (args[0] === 'detach' && args[1] !== '-force' ? { ok: false, output: 'Resource busy' } : undefined));
  verify(tools);
  assert.equal(tools.calls.filter((call) => call[2] === '-force').length, 2);
});

test('a release with nothing to verify fails', () => {
  assert.throws(() => verify(fakeTools(), { artifacts: ['/out/desktop-mac.yml'] }), /no dmg or zip/);
});

test('without notarization only the Gatekeeper check is skipped', () => {
  const tools = fakeTools();
  verify(tools, { notarized: false });
  assert.ok(!tools.calls.some(([command]) => command === 'spctl'));
  assert.equal(tools.calls.filter((call) => call[1] === '--verify').length, 6);
});

test('an unsigned build passes only when it does not have to be signed', () => {
  const unsigned = () => fakeTools((command, args) => (args[0] === '--display' ? { ok: false, output: 'code object is not signed at all' } : undefined));
  const builds = [{ apps, artifacts }];
  verifyMacBuilds(builds, { mustSign: false, notarized: true, run: unsigned().run });
  assert.throws(() => verifyMacBuilds(builds, { mustSign: true, notarized: true, run: unsigned().run }), /not signed with a Developer ID/);
  // One signed app is enough to check them all.
  const mixed = fakeTools((command, args) => (args[0] === '--display' && args.at(-1) === apps.arm64 ? { ok: false, output: 'not signed' } : undefined));
  assert.throws(() => verifyMacBuilds(builds, { mustSign: false, notarized: true, run: mixed.run }), /mac-arm64.* is not signed with a Developer ID/);
});

test('the plan stops a build without the credentials it needs', () => {
  const plan = (env, publish) => macReleasePlan(env, { publish });
  assert.deepEqual(plan(apiKey, true), { mustSign: true, notarized: true });
  assert.deepEqual(plan({}, false), { mustSign: false, notarized: true });
  assert.deepEqual(plan({ ...apiKey, CSC_LINK: 'x' }, false), { mustSign: true, notarized: true });
  assert.deepEqual(plan({ CSC_LINK: 'x', ANTSEED_SKIP_NOTARIZE: '1' }, false), { mustSign: true, notarized: false });
  assert.throws(() => plan({}, true), /No notarization credentials/);
  assert.throws(() => plan({ CSC_LINK: '' }, false), /No notarization credentials/, 'a missing CI secret');
  assert.throws(() => plan({ ...apiKey, ANTSEED_SKIP_NOTARIZE: '1' }, true), /use it with --no-publish/);
  for (const publish of [true, false]) assert.throws(() => plan({ ...apiKey, APPLE_APP_SPECIFIC_PASSWORD: 'x' }, publish), /Refusing APPLE_APP_SPECIFIC_PASSWORD/);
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

test('readSignature reads the leaf certificate, team and CDHash', () => {
  assert.deepEqual(readSignature('/x.app', () => ({ ok: true, output: signature() })), { developerId: true, teamId: TEAM, cdHash: X64 });
  assert.deepEqual(readSignature('/x.app', () => ({ ok: false, output: 'not signed' })), { developerId: false, teamId: null, cdHash: null });
});
