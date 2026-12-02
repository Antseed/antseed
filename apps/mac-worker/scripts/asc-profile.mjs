#!/usr/bin/env node
// Creates (or reuses) the Developer ID provisioning profile for Antseed Colony through the
// App Store Connect API, with App Attest enabled on its bundle ID, and writes it to PROFILE_OUT.
//
//   ASC_KEY_PATH   App Store Connect API key (.p8)        ASC_KEY_ID, ASC_ISSUER: its key id and issuer
//   CERT_PEM       the Developer ID Application certificate the app is signed with (PEM)
//   BUNDLE_ID      default com.antseed.colony              PROFILE_NAME: name for a new profile
//   PROFILE_OUT    where to write the profile
//
// The key needs the Admin or App Manager role. Logs no secrets.
import { createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const API = 'https://api.appstoreconnect.apple.com';
const ATTEST_ENTITLEMENT = 'com.apple.developer.devicecheck.appattest-environment';

function env(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (!value) fail(`${name} is not set`);
  return value;
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

const keyId = env('ASC_KEY_ID');
const issuer = env('ASC_ISSUER');
const privateKey = createPrivateKey(readFileSync(env('ASC_KEY_PATH')));
const bundleIdentifier = env('BUNDLE_ID', 'com.antseed.colony');
const profileName = env('PROFILE_NAME', 'Antseed Colony Developer ID');
const profileOut = env('PROFILE_OUT');
const cert = new X509Certificate(readFileSync(env('CERT_PEM')));
const certSerial = normalizeSerial(cert.serialNumber);
const certContent = cert.raw.toString('base64');

function normalizeSerial(serial) {
  return String(serial).replace(/[^0-9a-f]/gi, '').toUpperCase().replace(/^0+/, '');
}

function token() {
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${b64({ iss: issuer, iat: now, exp: now + 20 * 60, aud: 'appstoreconnect-v1' })}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${signature.toString('base64url')}`;
}

class ApiError extends Error {
  constructor(method, path, status, body) {
    const errors = body?.errors ?? [];
    const detail = errors.map((e) => `${e.code ?? ''} ${e.title ?? ''}: ${e.detail ?? ''}`.trim()).join('; ') || JSON.stringify(body);
    super(`${method} ${path} -> ${status}: ${detail}`);
    this.status = status;
    this.errors = errors;
  }
}

async function api(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : {};
  if (!response.ok) throw new ApiError(method, path, response.status, json);
  return json;
}

async function all(path) {
  const items = [];
  let next = path;
  while (next) {
    const page = await api('GET', next);
    items.push(...page.data);
    next = page.links?.next ? page.links.next.replace(API, '') : null;
  }
  return items;
}

function roleHint(error) {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
    return `${error.message}\nThe App Store Connect API key was refused: its role is too low (creating bundle IDs, capabilities and profiles needs Admin or App Manager), or the key id/issuer don't match the .p8.`;
  }
  return error.message;
}

async function findOrCreateBundleId() {
  const found = (await all(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(bundleIdentifier)}&limit=200`))
    .find((b) => b.attributes.identifier === bundleIdentifier);
  if (found) {
    console.log(`bundle ID ${bundleIdentifier}: found (${found.id}, platform ${found.attributes.platform})`);
    return found;
  }
  const created = await api('POST', '/v1/bundleIds', {
    data: { type: 'bundleIds', attributes: { identifier: bundleIdentifier, name: 'Antseed Colony', platform: 'MAC_OS' } },
  });
  console.log(`bundle ID ${bundleIdentifier}: created (${created.data.id}, platform MAC_OS)`);
  return created.data;
}

async function hasAppAttest(bundle) {
  const capabilities = await all(`/v1/bundleIds/${bundle.id}/bundleIdCapabilities`);
  return capabilities.some((c) => c.attributes.capabilityType === 'APP_ATTEST');
}

async function enableAppAttest(bundle) {
  if (await hasAppAttest(bundle)) {
    console.log('capability APP_ATTEST: already enabled');
    return;
  }
  try {
    await api('POST', '/v1/bundleIdCapabilities', {
      data: {
        type: 'bundleIdCapabilities',
        attributes: { capabilityType: 'APP_ATTEST' },
        relationships: { bundleId: { data: { type: 'bundleIds', id: bundle.id } } },
      },
    });
    console.log('capability APP_ATTEST: enabled');
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && (await hasAppAttest(bundle))) {
      console.log('capability APP_ATTEST: already enabled');
      return;
    }
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) fail(roleHint(error));
    fail(`${error.message}\nApple refused the APP_ATTEST capability on the ${bundle.attributes.platform} bundle ID ${bundleIdentifier}: App Attest can't be enabled for this macOS bundle ID through the API (the key's role is not the cause unless the status is 403).`);
  }
}

async function findCertificate() {
  const certificates = [];
  for (const type of ['DEVELOPER_ID_APPLICATION', 'DEVELOPER_ID_APPLICATION_G2']) {
    try {
      certificates.push(...(await all(`/v1/certificates?filter[certificateType]=${type}&limit=200`)));
    } catch (error) {
      // An enum value this API version doesn't know: the other type still lists.
      if (!(error instanceof ApiError && error.status === 400)) throw error;
    }
  }
  const match = certificates.find((c) => normalizeSerial(c.attributes.serialNumber) === certSerial || c.attributes.certificateContent === certContent);
  if (!match) {
    fail(`no Developer ID Application certificate in the account matches the imported one (serial ${certSerial}); the account has ${certificates.length}: ${certificates.map((c) => normalizeSerial(c.attributes.serialNumber)).join(', ')}`);
  }
  console.log(`certificate: ${match.id} (${match.attributes.certificateType}, serial ${certSerial}, expires ${match.attributes.expirationDate})`);
  return match;
}

function grantsAppAttest(profile) {
  return Buffer.from(profile.attributes.profileContent, 'base64').includes(ATTEST_ENTITLEMENT);
}

async function findOrCreateProfile(bundle, certificate) {
  const profiles = (await all(`/v1/bundleIds/${bundle.id}/profiles?limit=200`)).filter((p) =>
    p.attributes.profileType === 'MAC_APP_DIRECT'
    && p.attributes.profileState === 'ACTIVE'
    && Date.parse(p.attributes.expirationDate) > Date.now() + 7 * 24 * 3600 * 1000
    && grantsAppAttest(p));
  for (const profile of profiles) {
    const certificates = await all(`/v1/profiles/${profile.id}/certificates`);
    if (certificates.some((c) => c.id === certificate.id)) {
      console.log(`profile: reused ${profile.id} "${profile.attributes.name}" (expires ${profile.attributes.expirationDate})`);
      return profile;
    }
  }
  const created = await api('POST', '/v1/profiles', {
    data: {
      type: 'profiles',
      attributes: { name: profileName, profileType: 'MAC_APP_DIRECT' },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: bundle.id } },
        certificates: { data: [{ type: 'certificates', id: certificate.id }] },
      },
    },
  });
  const profile = created.data;
  console.log(`profile: created ${profile.id} "${profile.attributes.name}" (expires ${profile.attributes.expirationDate})`);
  if (!grantsAppAttest(profile)) {
    fail(`the new profile does not grant ${ATTEST_ENTITLEMENT}: Apple did not put App Attest in a Developer ID profile for this macOS bundle ID`);
  }
  return profile;
}

try {
  const bundle = await findOrCreateBundleId();
  await enableAppAttest(bundle);
  const certificate = await findCertificate();
  const profile = await findOrCreateProfile(bundle, certificate);
  writeFileSync(profileOut, Buffer.from(profile.attributes.profileContent, 'base64'), { mode: 0o600 });
  console.log(`profile written (${profile.attributes.uuid})`);
} catch (error) {
  fail(roleHint(error));
}
