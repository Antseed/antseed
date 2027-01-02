// Re-sign the app bundle with ad-hoc signature after electron-builder packs it.
// Only for a local build without a Developer ID identity, asked for with
// ANTSEED_DEV_ADHOC=1: without it, a build that lost its identity fails here
// instead of shipping an ad-hoc signed app. electron-builder signs the app
// itself when an identity is set.

import { execFileSync } from 'node:child_process';
import { chmod } from 'node:fs/promises';
import path from 'node:path';

export default async function afterPack(context) {
  if (context.electronPlatformName === 'linux') {
    await chmod(path.join(context.appOutDir, 'chrome-sandbox'), 0o4755);
    return;
  }
  if (context.electronPlatformName !== 'darwin') return;

  const identity = context.packager.platformSpecificBuildOptions.identity;
  if (identity && identity !== null) {
    console.log('[after-pack] Real identity configured, skipping ad-hoc signing.');
    return;
  }

  if (process.env.ANTSEED_DEV_ADHOC !== '1') {
    throw new Error('[after-pack] No signing identity is configured (mac.identity in electron-builder.yml). For a local build with an ad-hoc signature, set ANTSEED_DEV_ADHOC=1.');
  }

  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  console.log(`[after-pack] Ad-hoc signing: ${appPath}`);

  execFileSync('codesign', [
    '--deep',
    '--force',
    '--sign',
    '-',
    appPath,
  ], { stdio: 'inherit' });

  console.log('[after-pack] Ad-hoc signing complete');
}
