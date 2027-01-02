// What release-mac.mjs builds: whether the app must be signed and notarized, and the electron-builder arguments.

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

/**
 * The electron-builder arguments of one build of both arches: dmgs and zips, or with `bridge` ({ executableName,
 * output }) only zips of the same code under that executable name.
 */
export function macBuilderArguments({ notarized, bridge }) {
  return [
    '--mac', ...(bridge ? ['zip'] : []), '--x64', '--arm64', '--publish', 'never',
    ...(bridge ? [
      `-c.executableName=${bridge.executableName}`,
      `-c.directories.output=${bridge.output}`,
      '-c.mac.artifactName=Antseed-Desktop-Bridge-${version}-${arch}-mac.${ext}',
    ] : []),
    // electron-builder.yml turns notarization on, and electron-builder doesn't know ANTSEED_SKIP_NOTARIZE. Not
    // `-c.mac.notarize=false`: it reads that as the text "false", and notarizes.
    ...(notarized ? [] : ['--no-config.mac.notarize']),
  ];
}
