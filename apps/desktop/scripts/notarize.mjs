// The notarization credentials of a macOS build, and an afterSign hook that notarizes with them.
//
// electron-builder.yml has `notarize: true`, so electron-builder notarizes the app itself, with the same variables. But
// it only logs a warning when it finds none. release-mac.mjs calls notarizeCredentials() first, so a release without
// credentials stops before it builds. The hook is not wired up: with `notarize: true` the app would be notarized twice.
//
// Credentials, from the environment or apps/desktop/.env, one of:
//   APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER   App Store Connect API key (the path of its .p8 file)
//   APPLE_KEYCHAIN_PROFILE                              profile saved with `xcrun notarytool store-credentials`
//                                                       (APPLE_KEYCHAIN: its keychain, if not the login one)

import { config } from 'dotenv';
import path from 'node:path';

config(); // loads .env from CWD (apps/desktop/)

const OPTIONS = 'Set APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER (App Store Connect API key), or APPLE_KEYCHAIN_PROFILE.';
// APPLE_APP_SPECIFIC_PASSWORD is the name electron-builder reads.
const PASSWORD_VARIABLES = ['APPLE_ID', 'APPLE_APP_PASSWORD', 'APPLE_APP_SPECIFIC_PASSWORD'];

/** Throws when an Apple ID password is in the environment: any process of the build could read it. */
export function refusePasswordCredentials(env) {
  const found = PASSWORD_VARIABLES.filter((name) => env[name]);
  if (found.length > 0) throw new Error(`[notarize] Refusing ${found.join(', ')}: an Apple ID password does not belong in the environment. ${OPTIONS}`);
}

/** The @electron/notarize credentials in `env`, or null when ANTSEED_SKIP_NOTARIZE=1 skips notarization. Throws when
 * they are missing or incomplete. */
export function notarizeCredentials(env) {
  refusePasswordCredentials(env);
  if (env.ANTSEED_SKIP_NOTARIZE === '1') return null;
  const { APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER, APPLE_KEYCHAIN, APPLE_KEYCHAIN_PROFILE } = env;
  if (APPLE_API_KEY && APPLE_API_KEY_ID && APPLE_API_ISSUER) {
    return { appleApiKey: APPLE_API_KEY, appleApiKeyId: APPLE_API_KEY_ID, appleApiIssuer: APPLE_API_ISSUER };
  }
  // electron-builder stops on a partial API key too, even with a keychain profile set.
  if (APPLE_API_KEY || APPLE_API_KEY_ID || APPLE_API_ISSUER) throw new Error(`[notarize] The App Store Connect API key is incomplete. ${OPTIONS}`);
  if (APPLE_KEYCHAIN_PROFILE) {
    return { keychainProfile: APPLE_KEYCHAIN_PROFILE, ...(APPLE_KEYCHAIN ? { keychain: APPLE_KEYCHAIN } : {}) };
  }
  throw new Error(`[notarize] No notarization credentials. ${OPTIONS} For a local build that is not released, set ANTSEED_SKIP_NOTARIZE=1.`);
}

export default async function notarizing(context, env = process.env) {
  if (context.electronPlatformName !== 'darwin') return;
  refusePasswordCredentials(env);
  if (env.ANTSEED_DEV_ADHOC === '1') {
    console.warn('[notarize] ANTSEED_DEV_ADHOC=1: an ad-hoc signed app is not notarized.');
    return;
  }

  const credentials = notarizeCredentials(env);
  if (!credentials) {
    console.warn('[notarize] ANTSEED_SKIP_NOTARIZE=1: the app is not notarized, so macOS will refuse to open it elsewhere.');
    return;
  }

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`
  );

  console.log(`[notarize] Submitting ${appPath} to Apple notary service...`);
  console.log(`[notarize] This typically takes 1-5 minutes.`);

  const { notarize } = await import('@electron/notarize');
  await notarize({ appPath, ...credentials });

  console.log('[notarize] Notarization complete.');
}
