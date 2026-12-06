import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { parse } from 'yaml';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Bounding box of the pixels with alpha >= 200, and a reader for single pixels' alpha. */
function readIcon(pngPath) {
  const png = PNG.sync.read(readFileSync(pngPath));
  const alpha = (x, y) => png.data[(y * png.width + x) * 4 + 3];
  let minX = png.width;
  let minY = png.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      if (alpha(x, y) < 200) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return { width: png.width, height: png.height, minX, minY, maxX, maxY, alpha };
}

function assertNear(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) <= 2, `${label}: ${actual}, expected ${expected} ± 2`);
}

test('the macOS icon is an 824x824 rounded shape on a 1024x1024 canvas; Windows and Linux keep theirs', () => {
  const builderConfig = parse(readFileSync(path.join(desktopDir, 'electron-builder.yml'), 'utf8'));
  assert.equal(builderConfig.win?.icon, 'assets/antseed-dock-icon.png');
  assert.equal(builderConfig.linux?.icon, 'assets/antseed-dock-icon.png');
  assert.equal(builderConfig.mac?.icon, 'assets/antseed-mac-icon.png');

  const icon = readIcon(path.join(desktopDir, builderConfig.mac.icon));
  assert.equal(icon.width, 1024);
  assert.equal(icon.height, 1024);
  // Apple's macOS app icon template: the shape is 824x824, with a 100px margin on every side.
  assertNear(icon.minX, 100, 'left edge');
  assertNear(icon.minY, 100, 'top edge');
  assertNear(icon.maxX, 923, 'right edge');
  assertNear(icon.maxY, 923, 'bottom edge');
  // Rounded corners: the corners of the bounding box are transparent, the middle of each edge is not.
  for (const [x, y] of [[icon.minX, icon.minY], [icon.maxX, icon.minY], [icon.minX, icon.maxY], [icon.maxX, icon.maxY]]) {
    assert.equal(icon.alpha(x, y), 0, `corner ${x},${y} must be transparent`);
  }
  for (const [x, y] of [[512, icon.minY], [512, icon.maxY], [icon.minX, 512], [icon.maxX, 512]]) {
    assert.ok(icon.alpha(x, y) >= 200, `edge ${x},${y} must be solid`);
  }
});

test('only dock-icon.ts calls setIcon, so packaged macOS builds keep the bundle icon', () => {
  const mainDir = path.join(desktopDir, 'src/main');
  const callers = readdirSync(mainDir, { recursive: true })
    .filter((file) => /\.(ts|cts|mts)$/.test(file) && !/\.test\.ts$/.test(file))
    .filter((file) => /\bsetIcon\s*\(/.test(readFileSync(path.join(mainDir, file), 'utf8')));
  assert.deepEqual(callers, ['dock-icon.ts']);
});
