import assert from 'node:assert/strict';
import test from 'node:test';
import { appIconAssetCandidates, applyMacDockIcon, shouldSetMacDockIcon } from './dock-icon.js';

test('shouldSetMacDockIcon only overrides the Dock icon in unpackaged macOS runs', () => {
  assert.equal(shouldSetMacDockIcon('darwin', false), true);
  assert.equal(shouldSetMacDockIcon('darwin', true), false);
  assert.equal(shouldSetMacDockIcon('win32', false), false);
  assert.equal(shouldSetMacDockIcon('win32', true), false);
  assert.equal(shouldSetMacDockIcon('linux', false), false);
  assert.equal(shouldSetMacDockIcon('linux', true), false);
});

test('applyMacDockIcon sets the Dock icon only in unpackaged macOS runs with an icon', () => {
  const run = (platform: NodeJS.Platform, isPackaged: boolean, iconPath: string | undefined) => {
    const calls: string[] = [];
    const applied = applyMacDockIcon({ setIcon: (image) => calls.push(image) }, platform, isPackaged, iconPath);
    return { applied, calls };
  };
  assert.deepEqual(run('darwin', false, '/icon.png'), { applied: true, calls: ['/icon.png'] });
  assert.deepEqual(run('darwin', true, '/icon.png'), { applied: false, calls: [] });
  assert.deepEqual(run('darwin', false, undefined), { applied: false, calls: [] });
  assert.deepEqual(run('win32', false, '/icon.png'), { applied: false, calls: [] });
  assert.deepEqual(run('linux', false, '/icon.png'), { applied: false, calls: [] });
  assert.equal(applyMacDockIcon(undefined, 'darwin', false, '/icon.png'), false);
});

test('appIconAssetCandidates prefers the macOS icon only on darwin', () => {
  assert.deepEqual(appIconAssetCandidates('darwin'), [
    'antseed-mac-icon.png',
    'antseed-dock-icon.png',
    'antseed-mark.png',
  ]);
  assert.deepEqual(appIconAssetCandidates('win32'), [
    'antseed-dock-icon.png',
    'antseed-mark.png',
  ]);
  assert.deepEqual(appIconAssetCandidates('linux'), [
    'antseed-dock-icon.png',
    'antseed-mark.png',
  ]);
});
