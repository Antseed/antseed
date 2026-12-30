/**
 * `antseed-rd-v2` exists twice: the enclave mints it here and
 * `packages/antseed-verifier/src/report-data.ts` checks it. Both packages pin these bytes.
 */
import { describe, expect, it } from 'vitest';
import { QUOTE_PURPOSE } from '../src/types.js';
import { buildAntseedRdV2, type ReportDataIngredients } from '../src/crypto/report-data.js';

const NONCE = Uint8Array.from({ length: 32 }, (_, i) => i);
const h32 = (byte: string): string => byte.repeat(32);
const base = { peerId: 'ab'.repeat(20), enclaveEncPubKey: h32('c1') };
const signing = { enclaveSignAlg: 'secp256k1', enclaveSignPubKey: `02${h32('d2')}`, runtimeConfigHash: h32('e3') } as const;

describe('antseed-rd-v2 vectors shared with @antseed/antseed-verifier', () => {
  it.each<[string, 1 | 2 | 3, ReportDataIngredients, string]>([
    ['interactive, secp256k1', QUOTE_PURPOSE.INTERACTIVE, { ...base, ...signing },
      '14ae2ac4edbe3ee13312a58e2827876341d99fe70fa9027ab501a3918dbe8431e40dc356b0a427f60d876da45e71e2a845324ebd1c20b7b0ff895f05c779f4f5'],
    ['interactive, ed25519 with a chain anchor', QUOTE_PURPOSE.INTERACTIVE,
      { ...base, ...signing, enclaveSignAlg: 'ed25519', enclaveSignPubKey: h32('d2'), chainAnchorHash: h32('f4') },
      '888945434620ebaf70e3c3c873ababf16524ca237078b4d5489a97d459d8d4081ea614c5a72a1d6ed85d8849f9d56ede7eaf2669f597abb415da1f489e9bc32d'],
    ['discovery', QUOTE_PURPOSE.DISCOVERY, { ...base, ...signing, chainAnchorHash: h32('f4') },
      'b33033f830a763c31ff4cd3a9576ac6cbe17fe46edd7f4807992906057a013f51b371a3de3795458b90f21286e1faaee1f6d21533975164bd70ef83eaf7dae72'],
    ['provision', QUOTE_PURPOSE.PROVISION, { ...base, tlsTrustBundleHash: h32('a5') },
      'dd5fac147f83e048d39a9fb01641465e60761e0481f79de9e99e1a7f91497c56e00b3da2295d17c43f3b1264b665c8eb49f314ee865e18dc10ee5e399c2b05a1'],
  ])('%s', (_name, purpose, ingredients, vector) => {
    expect(buildAntseedRdV2(purpose, NONCE, ingredients).toString('hex')).toBe(vector);
  });
});
