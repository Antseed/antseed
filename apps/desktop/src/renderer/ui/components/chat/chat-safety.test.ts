import assert from 'node:assert/strict';
import { test } from 'vitest';
import { findSensitiveChatArtifacts } from './chat-safety';

const SHA1 = 'a94a8fe5ccb19ba61c4c1873d391e987982fbbd3';
const MD5 = '9e1c7d3b5a8f24e6b1d9c3a7f5e28b46';
const SHA256 = `abcde1${'9f3a07c2d5'.repeat(6).slice(0, 58)}`;

const found = (text: string) => findSensitiveChatArtifacts(text).map((artifact) => artifact.value);

test('git commits and hex checksums are shown', () => {
  for (const hash of [SHA1, MD5, `1${MD5.slice(1)}`, `3${MD5.slice(1)}`, SHA256]) {
    for (const text of [hash, hash.toUpperCase()]) assert.deepEqual(found(`git show ${text}`), [], text);
  }
  assert.deepEqual(found(`v1.2.0-14-g${SHA1} and v1.2.0-14-gab1${SHA1.slice(3)}`), []);
});

test('values that only look like a hash stay hidden', () => {
  for (const value of [
    '1'.repeat(32), // Solana's System Program
    `111${MD5.slice(3)}`, // the start of every Solana or Bitcoin address of this length
    `${'1'.repeat(7)}${SHA1.slice(7)}`,
    `${SHA1.slice(0, -1)}D`, // both cases
    `${SHA1.slice(0, -1)}k`, // not hex
    `g${MD5}`,
    ...[33, 39, 41, 42, 43, 44].map((length) => SHA1.repeat(2).slice(0, length)),
    `0x${SHA1}`,
  ]) assert.deepEqual(found(`Pay ${value} today`), [value], value);
});
