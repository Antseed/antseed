import { generateKeyPairSync } from 'node:crypto';
import { makeChannelsDomain, SPENDING_AUTH_TYPES } from '@antseed/protocol/signatures';
import { encodeWorkerTail } from '@antseed/protocol/worker-attribution';
import { concat, hexlify, keccak256, type Wallet } from 'ethers';
import type { ChannelsDomain, WorkerPayment } from './worker-payment.js';
import { certificate, der, extension, seq, toPem, type Issued } from './x509-testing.js';

/**
 * A stand-in for Apple's attestation CA, for tests only: issues chains shaped
 * like Managed Device Attestation (root → intermediate → leaf with Apple's
 * extensions) so verifiers can be exercised without a real Mac and MDM.
 */

export interface TestDeviceAttestationOptions {
  serialNumber: string;
  udid: string;
  /** The DeviceAttestationNonce: Apple's leaf carries it unhashed as its freshness code. */
  nonce: Uint8Array;
  /** Whether SIP is on (default true): a DER INTEGER, 0 on and 1 off, as Apple encodes it. */
  sip?: boolean;
  /** Secure Boot status as the leaf reports it (default `Full Security`); null leaves the extension out. */
  secureBoot?: string | null;
  /** Whether third-party kernel extensions are allowed (default false: a DER INTEGER 0); null leaves the extension out. */
  thirdPartyKexts?: boolean | null;
  notBefore?: Date;
}

/** `created`: when the root and intermediate start being valid (each for 365 days); an hour ago by default. */
export function createTestAppleCa(opts: { created?: Date } = {}): { rootPem: string; issue(opts: TestDeviceAttestationOptions): string[] } {
  const ca = [seq(der(0x01, Buffer.from([0xff])))].map((value) => extension('2.5.29.19', value, true));
  const newKey = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rootKeys = newKey();
  const created = opts.created ?? new Date(Date.now() - 3600_000);
  const root: Issued = { cert: certificate('Test Attestation Root', 'Test Attestation Root', rootKeys.publicKey, rootKeys.privateKey, ca, created, 1), key: rootKeys.privateKey };
  const subKeys = newKey();
  const sub: Issued = { cert: certificate('Test Attestation Sub CA', 'Test Attestation Root', subKeys.publicKey, root.key, ca, created, 2), key: subKeys.privateKey };
  return {
    rootPem: toPem(root.cert),
    issue(opts) {
      const leafKeys = newKey();
      const leaf = certificate('Test Device', 'Test Attestation Sub CA', leafKeys.publicKey, sub.key, [
        extension('1.2.840.113635.100.8.9.1', Buffer.from(opts.serialNumber)),
        extension('1.2.840.113635.100.8.9.2', Buffer.from(opts.udid)),
        extension('1.2.840.113635.100.8.10.1', Buffer.from('26.2')),
        extension('1.2.840.113635.100.8.11.1', Buffer.from(opts.nonce)),
        extension('1.2.840.113635.100.8.13.1', der(0x02, Buffer.from([opts.sip === false ? 1 : 0]))),
        ...(opts.secureBoot === null ? [] : [extension('1.2.840.113635.100.8.13.2', Buffer.from(opts.secureBoot ?? 'Full Security'))]),
        ...(opts.thirdPartyKexts === null ? [] : [extension('1.2.840.113635.100.8.13.3', der(0x02, Buffer.from([opts.thirdPartyKexts ? 1 : 0])))]),
      ], opts.notBefore ?? new Date(Date.now() - 1000), 3);
      return [leaf.toString('base64'), sub.cert.toString('base64')];
    },
  };
}

/**
 * A buyer's SpendingAuth on `channel` attributing `amount` to `worker`, as a
 * request envelope carries it (`pay`): an eight-word metadata head, then the
 * attribution tail. `cumulativeAmount` (default `amount`) is what it
 * authorizes, and `others` adds other workers' entries. For tests of workers'
 * payment checks.
 */
export async function signTestWorkerPayment(opts: {
  signer: { signTypedData: Wallet['signTypedData'] };
  channel: string;
  worker: string;
  amount: bigint;
  domain: ChannelsDomain;
  cumulativeAmount?: bigint;
  others?: Array<{ worker: string; cumulativeAmount: bigint }>;
}): Promise<WorkerPayment> {
  const cumulativeAmount = opts.cumulativeAmount ?? opts.amount;
  const tail = encodeWorkerTail([{ worker: opts.worker, cumulativeAmount: opts.amount }, ...(opts.others ?? [])]);
  const metadata = hexlify(concat([new Uint8Array(256), tail]));
  const signature = await opts.signer.signTypedData(
    makeChannelsDomain(opts.domain.chainId, opts.domain.channelsAddress),
    SPENDING_AUTH_TYPES,
    { channelId: opts.channel, cumulativeAmount, metadataHash: keccak256(metadata) },
  );
  return { cumulativeAmount: cumulativeAmount.toString(), metadata, signature };
}
