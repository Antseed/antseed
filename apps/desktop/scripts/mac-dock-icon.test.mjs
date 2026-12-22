import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('macOS packages the macOS icon; Windows and Linux keep theirs', () => {
  const builderConfig = parse(readFileSync(path.join(desktopDir, 'electron-builder.yml'), 'utf8'));
  assert.equal(builderConfig.win?.icon, 'assets/antseed-dock-icon.png');
  assert.equal(builderConfig.linux?.icon, 'assets/antseed-dock-icon.png');
  assert.equal(builderConfig.mac?.icon, 'assets/antseed-mac-icon.png');
});

test('only dock-icon.ts calls setIcon, so packaged macOS builds keep the bundle icon', () => {
  const mainDir = path.join(desktopDir, 'src/main');
  const callers = readdirSync(mainDir, { recursive: true })
    .filter((file) => /\.(ts|cts|mts)$/.test(file) && !/\.test\.ts$/.test(file))
    .filter((file) => /\bsetIcon\s*\(/.test(readFileSync(path.join(mainDir, file), 'utf8')));
  assert.deepEqual(callers, ['dock-icon.ts']);
});
