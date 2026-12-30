import assert from 'node:assert/strict';
import { test } from 'node:test';
import { privacyCovers, privacyFromPolicy, privacyOfReply, replyPrivacy, savedPrivacyMode, strictestPrivacy, teeRequirement } from '../../shared/privacy-mode.js';
import { gatewayRequestHeaders, teeRequestLevel } from './request-headers.js';

const MODES = ['anonymous', 'sealed', 'private'] as const;

test('modes order from Anonymous through Sealed to Private', () => {
  assert.deepEqual(MODES.map((mode) => MODES.map((needed) => privacyCovers(mode, needed))), [
    [true, false, false],
    [true, true, false],
    [true, true, true],
  ]);
  assert.equal(strictestPrivacy('sealed', 'private', 'anonymous'), 'private');
  assert.equal(strictestPrivacy(), 'anonymous');
});

test('a policy reads as the mode it amounts to; one that only requires a TEE is Sealed, never Private', () => {
  assert.equal(privacyFromPolicy({ requireTee: true, teeLevel: 'private' }), 'private');
  assert.equal(privacyFromPolicy({ requireTee: true, teeLevel: 'sealed' }), 'sealed');
  assert.equal(privacyFromPolicy({ requireTee: true }), 'sealed');
  assert.equal(privacyFromPolicy({ requireTee: false }), 'anonymous');
  assert.equal(privacyFromPolicy(null), 'anonymous');
});

test('settings saved before the modes were split read as Sealed', () => {
  assert.equal(savedPrivacyMode({ privacy: 'private' }), 'sealed');
  assert.equal(savedPrivacyMode({ privacy: 'private', privacyVersion: 2 }), 'private');
  assert.equal(savedPrivacyMode({ privacy: 'sealed' }), 'sealed');
  assert.equal(savedPrivacyMode({ privacy: 'something-newer' }), 'anonymous');
  assert.equal(savedPrivacyMode({}), 'anonymous');
});

test('a reply remembers its mode, and an older one marked private reads as Sealed', () => {
  for (const mode of MODES) assert.equal(privacyOfReply(replyPrivacy(mode)), mode);
  assert.equal(privacyOfReply({ privacy: 'private' }), 'sealed');
  assert.equal(privacyOfReply(replyPrivacy(null)), null);
  assert.equal(privacyOfReply(null), null);
});

test('Sealed and Private requests carry both TEE headers, Anonymous ones neither', () => {
  const headers = (mode: Parameters<typeof teeRequestLevel>[0]) => gatewayRequestHeaders({ apiKey: 'k', ...teeRequestLevel(mode) });
  assert.deepEqual(headers('private'), { authorization: 'Bearer k', 'x-antseed-require-tee': '1', 'x-antseed-tee-level': 'private' });
  assert.deepEqual(headers('sealed'), { authorization: 'Bearer k', 'x-antseed-require-tee': '1', 'x-antseed-tee-level': 'sealed' });
  assert.deepEqual(headers('anonymous'), { authorization: 'Bearer k' });
  assert.deepEqual(headers(null), { authorization: 'Bearer k' });
  // An endpoint that only requires a TEE asks for Sealed.
  assert.deepEqual(gatewayRequestHeaders({ apiKey: 'k', requireTee: true }), headers('sealed'));
  assert.deepEqual([teeRequirement('private'), teeRequirement('anonymous'), teeRequirement(null)], ['private', 'none', 'none']);
});
