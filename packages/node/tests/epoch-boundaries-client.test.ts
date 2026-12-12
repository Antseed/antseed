import { describe, expect, it } from 'vitest';
import { decodeRlp, encodeRlp, keccak256, toBeArray } from 'ethers';
import { encodeBlockHeader, type RpcBlockHeader } from '../src/payments/evm/verification/index.js';

const word = (byte: string) => '0x' + byte.repeat(32);
const base: Omit<RpcBlockHeader, 'hash'> = {
  parentHash: word('01'),
  sha3Uncles: word('02'),
  miner: '0x' + '03'.repeat(20),
  stateRoot: word('04'),
  transactionsRoot: word('05'),
  receiptsRoot: word('06'),
  logsBloom: '0x' + '00'.repeat(256),
  difficulty: '0x0',
  number: '0x1b4',
  gasLimit: '0x1c9c380',
  gasUsed: '0x0',
  timestamp: '0x6553f100',
  extraData: '0x',
  mixHash: word('07'),
  nonce: '0x0000000000000000',
  baseFeePerGas: '0x7',
  withdrawalsRoot: word('08'),
  blobGasUsed: '0x0',
  excessBlobGas: '0x0',
  parentBeaconBlockRoot: word('09'),
};

/** The header the way a node hashes it, built independently of the encoder under test. */
function expected(fields: Omit<RpcBlockHeader, 'hash'>, optional: number): string {
  const q = (hex: string) => (BigInt(hex) === 0n ? '0x' : '0x' + Buffer.from(toBeArray(BigInt(hex))).toString('hex'));
  const list = [
    fields.parentHash, fields.sha3Uncles, fields.miner, fields.stateRoot, fields.transactionsRoot, fields.receiptsRoot,
    fields.logsBloom, q(fields.difficulty), q(fields.number), q(fields.gasLimit), q(fields.gasUsed), q(fields.timestamp),
    fields.extraData, fields.mixHash, fields.nonce,
    q(fields.baseFeePerGas!), fields.withdrawalsRoot!, q(fields.blobGasUsed!), q(fields.excessBlobGas!), fields.parentBeaconBlockRoot!,
  ].slice(0, 15 + optional);
  return encodeRlp(list);
}

describe('encodeBlockHeader', () => {
  it('encodes a Cancun header in canonical field order with minimal integers', () => {
    const rlp = expected(base, 5);
    const encoded = encodeBlockHeader({ ...base, hash: keccak256(rlp) });
    expect(encoded).toBe(rlp);
    const items = decodeRlp(encoded) as string[];
    expect(items).toHaveLength(20);
    expect(items[7]).toBe('0x'); // difficulty 0 is the empty string
    expect(items[8]).toBe('0x01b4');
  });

  it('stops at the first absent optional field (a pre-Cancun header)', () => {
    const shanghai = { ...base, blobGasUsed: undefined, excessBlobGas: undefined, parentBeaconBlockRoot: null };
    const rlp = expected(base, 2);
    expect(encodeBlockHeader({ ...shanghai, hash: keccak256(rlp) })).toBe(rlp);
  });

  it('refuses a header whose encoding does not hash to the block hash', () => {
    expect(() => encodeBlockHeader({ ...base, hash: word('ff') })).toThrow(/does not hash to the block hash/);
  });
});
