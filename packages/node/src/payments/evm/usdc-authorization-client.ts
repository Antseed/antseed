import { Contract } from 'ethers';
import type { AbstractSigner } from 'ethers';
import { BaseEvmClient } from './base-evm-client.js';

export interface UsdcAuthorizationClientConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  usdcAddress: string;
  evmChainId?: number;
}

/** A signed EIP-3009 `transferWithAuthorization`, as anyone may submit it. */
export interface TransferAuthorizationParams {
  from: string;
  to: string;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: string; // bytes32 hex
  /** 65-byte ECDSA, or bytes the payer's contract approves (ERC-1271). */
  signature: string;
}

/**
 * USDC (FiatToken v2.2) `transferWithAuthorization` with a `bytes` signature,
 * which also accepts smart-account (ERC-1271) payers.
 */
const USDC_AUTHORIZATION_ABI = [
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature) external',
  'function authorizationState(address authorizer, bytes32 nonce) external view returns (bool)',
] as const;

/** Submits a third party's signed USDC transfer: the funding half of a funded sweep. */
export class UsdcAuthorizationClient extends BaseEvmClient {
  constructor(config: UsdcAuthorizationClientConfig) {
    super(config.rpcUrl, config.usdcAddress, config.fallbackRpcUrls, config.evmChainId);
  }

  /** Gas the transfer needs; throws when USDC would refuse it (bad signature, used nonce, low balance). */
  async estimateTransfer(signer: AbstractSigner, params: TransferAuthorizationParams): Promise<bigint> {
    const connected = this._ensureConnected(signer);
    const contract = new Contract(this._contractAddress, USDC_AUTHORIZATION_ABI, connected);
    const populated = await contract.getFunction('transferWithAuthorization').populateTransaction(...transferArgs(params));
    return connected.estimateGas(populated);
  }

  /** Send the transfer and wait until it mines; returns its transaction hash. */
  async transfer(signer: AbstractSigner, params: TransferAuthorizationParams, opts?: { maxFeePerGasWei?: bigint }): Promise<string> {
    return this._execWriteWithin(
      signer,
      opts?.maxFeePerGasWei ?? null,
      USDC_AUTHORIZATION_ABI,
      'transferWithAuthorization',
      ...transferArgs(params),
    );
  }

  /** Whether USDC has consumed `authorizer`'s EIP-3009 `nonce`. */
  async isAuthorizationUsed(authorizer: string, nonce: string): Promise<boolean> {
    const contract = new Contract(this._contractAddress, USDC_AUTHORIZATION_ABI, this._provider);
    return contract.getFunction('authorizationState')(authorizer, nonce) as Promise<boolean>;
  }
}

function transferArgs(params: TransferAuthorizationParams): unknown[] {
  return [params.from, params.to, params.value, params.validAfter, params.validBefore, params.nonce, params.signature];
}
