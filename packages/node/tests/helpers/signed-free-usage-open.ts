import type { Wallet } from 'ethers';
import type { FreeUsageOpenPayload } from '../../src/types/protocol.js';
import {
  computeFreeUsageChannelId,
  FREE_USAGE_OPEN_TYPES,
  makeFreeUsageDomain,
} from '../../src/payments/evm/signatures.js';

export interface SignedFreeUsageOpenInput {
  buyerWallet: Pick<Wallet, 'address' | 'signTypedData'>;
  sellerAddress: string;
  chainId: number;
  freeUsageContractAddress: string;
  saltByte?: string;
}

export async function createSignedFreeUsageOpen({
  buyerWallet,
  sellerAddress,
  chainId,
  freeUsageContractAddress,
  saltByte = '44',
}: SignedFreeUsageOpenInput): Promise<FreeUsageOpenPayload> {
  const salt = '0x' + saltByte.repeat(32);
  const channelId = computeFreeUsageChannelId(buyerWallet.address, sellerAddress, salt);
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const openSig = await buyerWallet.signTypedData(
    makeFreeUsageDomain(chainId, freeUsageContractAddress),
    FREE_USAGE_OPEN_TYPES,
    { channelId, deadline: BigInt(deadline) },
  );
  return { channelId, salt, deadline, openSig };
}
