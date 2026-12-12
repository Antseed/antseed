import { useCallback, useEffect, useRef, useState } from 'react';
import { useAccount, useConfig, usePublicClient, useWriteContract } from 'wagmi';
import { getAccount } from 'wagmi/actions';
import { formatUnits, type Address, type Hex } from 'viem';
import { COLONY_POOL_ABI } from '@antseed/wallet-config/abis';
import type { PaymentConfig } from '../types';
import { getColony, signColonyLink, type ColonyState } from '../api';
import { getErrorMessage, usePaymentNetwork } from '../payment-network';
import { formatAntsAmount, formatUsd, truncateAddress } from '../utils/format';
import { ConnectWalletAction } from './ConnectWalletAction';
import { claimColonyRewards, colonyClaimable, colonyClaimComplete, colonyClaimIsPayout, type ColonyClaimCall } from './colony-claim';
import { colonyPoolProblem, linkColonyPayout } from './colony-link';
import { sendPoolTransaction, type ActiveWallet, type SentTransaction } from './pool-transaction';

/** Reads Antseed Colony again: with `minBlock`, at that block or later; with `account`, with what the pool owes that wallet. */
export type ColonyReload = (minBlock?: bigint, account?: string) => Promise<ColonyState | null>;

/**
 * What Antseed Colony says about its pool and payout wallet; reloads on demand, with `minBlock`
 * read at that block or later.
 */
export function useColony(enabled: boolean): { colony: ColonyState | null; error: string | null; reload: ColonyReload } {
  const [colony, setColony] = useState<ColonyState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback<ColonyReload>(async (minBlock, account) => {
    try {
      const next = await getColony({ minBlock, account });
      setColony(next);
      setError(null);
      return next;
    } catch (err) {
      setError(getErrorMessage(err, 'Could not reach Antseed Colony. Reopen this page from the app.'));
      return null;
    }
  }, []);
  useEffect(() => { if (enabled) void reload(); }, [enabled, reload]);
  return { colony, error, reload };
}

type PaymentNetwork = ReturnType<typeof usePaymentNetwork>;

/**
 * Sends one pool transaction from `account` on the component's payment network and returns the
 * transaction that landed (a gas speed-up's, say) with its block. A network switch or transaction
 * rejected in the wallet, or a cancel or a different transaction in its place, throws a WalletStepError.
 */
function usePoolTransaction({ expectedChainId, ensureCorrectNetwork }: Pick<PaymentNetwork, 'expectedChainId' | 'ensureCorrectNetwork'>) {
  const client = usePublicClient({ chainId: expectedChainId });
  const { writeContractAsync } = useWriteContract();
  return useCallback(async (
    pool: string,
    call: { functionName: 'setPayout'; args: readonly [Address, Address, bigint, Hex] } | ColonyClaimCall,
    account: Address,
  ): Promise<SentTransaction> => sendPoolTransaction(client!, {
    ensureNetwork: ensureCorrectNetwork,
    write: () => writeContractAsync({ account, address: pool as Address, abi: COLONY_POOL_ABI, chainId: expectedChainId, ...call } as Parameters<typeof writeContractAsync>[0]),
  }), [client, ensureCorrectNetwork, expectedChainId, writeContractAsync]);
}

/** The wallet the page sends from now: read at call time, so a switch mid-action shows. */
function useActiveWallet(): () => ActiveWallet {
  const config = useConfig();
  return useCallback(() => {
    const { address, connector } = getAccount(config);
    return { address, connector: connector?.uid };
  }, [config]);
}

/** Reads the link checks need from the component's payment network. */
function usePoolReads(expectedChainId: number | undefined) {
  const client = usePublicClient({ chainId: expectedChainId });
  return {
    hasCode: useCallback(async (pool: Address) => {
      const code = await client!.getCode({ address: pool });
      return Boolean(code && code !== '0x');
    }, [client]),
    payoutOf: useCallback(async (pool: Address, worker: Address, block?: bigint) =>
      client!.readContract({ address: pool, abi: COLONY_POOL_ABI, functionName: 'payoutOf', args: [worker], blockNumber: block }), [client]),
  };
}

interface PayColonyProps {
  config: PaymentConfig | null;
  colony: ColonyState | null;
  onDone: (txHash: string | null) => void;
}

/**
 * Links the Mac's earnings to the connected wallet: the Mac app signs the
 * link for this wallet, and the wallet submits it (AntseedColonyPool.setPayout).
 * setPayout moves only what the Mac's own key holds (its unclaimed USDC and its
 * recent epochs' ANTS): what the pool already credited to an earlier payout
 * wallet stays with that wallet.
 */
export function PayColonyLink({ config, colony, onDone }: PayColonyProps) {
  const { address, isConnected } = useAccount();
  const network = usePaymentNetwork(config);
  const { targetChainName, wrongChain, isSwitchingChain } = network;
  const send = usePoolTransaction(network);
  const { hasCode, payoutOf } = usePoolReads(network.expectedChainId);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isConnected || !address) {
    return (
      <div className="pc-pay">
        <ConnectWalletAction className="pc-pay-button" label="Connect wallet" />
        <p className="pc-pay-fineprint">Connect the wallet you want this Mac's earnings to go to.</p>
      </div>
    );
  }

  const alreadyLinked = Boolean(colony?.payout && colony.payout.toLowerCase() === address.toLowerCase());
  // Its transaction goes to the pool address: only a pool the Mac app recognized as an Antseed Colony pool.
  const poolProblem = colony ? colonyPoolProblem(colony) : null;
  const link = async () => {
    if (!colony?.pool || poolProblem) return;
    const { pool, poolCode, worker } = colony;
    setRunning(true);
    setError(null);
    try {
      if (!network.expectedChainId) throw new Error('Payments network is not configured.');
      // What the page shows: the authorization the Mac app signs must be for this pool, Mac, wallet and chain.
      const reviewed = { pool, poolCode, worker, payout: address, chainId: network.expectedChainId };
      const authorization = await signColonyLink(address);
      // Success only once the pool records this wallet: a call to a payee without code "succeeds" and links nothing.
      onDone(await linkColonyPayout(authorization, { reviewed, hasCode, payoutOf, send }));
    } catch (err) {
      setError(getErrorMessage(err, 'Linking failed.'));
    } finally {
      setRunning(false);
    }
  };

  const linkLabel = (): string => {
    if (isSwitchingChain) return `Switching to ${targetChainName}…`;
    if (wrongChain) return `Switch to ${targetChainName}`;
    if (running) return 'Confirm in your wallet…';
    return 'Link this wallet';
  };

  return (
    <div className="pc-pay">
      <div className="pc-pay-wallet">
        <span className="pc-pay-wallet-label">Earnings go to</span>
        <code className="pc-pay-wallet-addr">{truncateAddress(address)}</code>
      </div>
      {poolProblem && <div className="pc-pay-error" role="alert">{poolProblem}</div>}
      {alreadyLinked && !poolProblem && <div className="pc-pay-error" role="status">This Mac already pays to this wallet.</div>}
      {error && <div className="pc-pay-error" role="alert">{error}</div>}
      <button
        type="button"
        className="pc-pay-button"
        onClick={() => void link()}
        disabled={running || isSwitchingChain || !colony || Boolean(poolProblem) || alreadyLinked}
      >
        {running && <span className="pc-pay-spinner" aria-hidden="true" />}
        {linkLabel()}
      </button>
      {!alreadyLinked && !poolProblem && (
        <p className="pc-pay-fineprint">
          {colony?.payout
            // A change: setPayout moves only what the Mac's key holds, and the earlier wallet's credits are its own.
            ? <>You&apos;ll confirm one transaction. This Mac&apos;s earnings go to this wallet from then on. What the pool already credited to {truncateAddress(colony.payout)} stays there: claim it with that wallet.</>
            : <>You&apos;ll confirm one transaction. This Mac&apos;s unclaimed USDC and its ANTS from recent epochs move to this wallet; older ANTS stay with the Mac&apos;s key, and Claim sends them here too.</>}
        </p>
      )}
    </div>
  );
}

/**
 * Claims what the pool owes the connected wallet (claimColonyRewards): the payout
 * wallet, with what the Mac's key still holds, or an earlier payout wallet, which
 * keeps what the pool credited it before a relink and claims it itself. The Mac
 * app works out the epochs; this page only sends the transactions.
 */
export function PayColonyClaim({ config, colony, onDone, reload }: PayColonyProps & { reload: ColonyReload }) {
  const { address, isConnected } = useAccount();
  const network = usePaymentNetwork(config);
  const { targetChainName, wrongChain, isSwitchingChain } = network;
  const send = usePoolTransaction(network);
  const { payoutOf } = usePoolReads(network.expectedChainId);
  const wallet = useActiveWallet();
  const [running, setRunning] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [partial, setPartial] = useState<{ confirmed: string[]; notes: string[]; deferred: string[] } | null>(null);
  // What the pool owes the connected wallet: the Mac app answers for the payout until asked about another.
  const ownClaim = Boolean(address && colony && colony.account.toLowerCase() === address.toLowerCase());
  const asked = useRef<string | null>(null);
  useEffect(() => {
    // Once per wallet: a read that fails shows its error rather than retry in a loop.
    if (!address || !colony || ownClaim || asked.current === address) return;
    asked.current = address;
    void reload(undefined, address);
  }, [address, colony, ownClaim, reload]);
  const reloadClaim = useCallback((minBlock?: bigint) => reload(minBlock, address), [reload, address]);

  if (!isConnected || !address) {
    return (
      <div className="pc-pay">
        <ConnectWalletAction className="pc-pay-button" label="Connect wallet to claim" />
        <p className="pc-pay-fineprint">Connect the wallet this Mac pays to, or a wallet it paid to before that still has credits in this pool. The USDC and ANTS are sent to it.</p>
      </div>
    );
  }

  const payout = colony?.payout ?? null;
  // Its transactions go to the pool address: only a pool the Mac app recognized as an Antseed Colony pool.
  const poolProblem = colony ? colonyPoolProblem(colony) : null;
  const isPayout = ownClaim && colonyClaimIsPayout(colony);
  // Until ANTS transfers open, only the USDC can be claimed: the pool keeps the ANTS it owes.
  const { usdc, ants, antsOpen, antsError, unpulled, nothing } = colonyClaimable(ownClaim ? colony : null);

  const claim = async () => {
    if (!colony?.pool || poolProblem || !ownClaim) return;
    setRunning(true);
    setError(null);
    setPartial(null);
    try {
      const result = await claimColonyRewards(colony, { send, reload: reloadClaim, onStep: setStep, wallet, payoutOf });
      if (colonyClaimComplete(result)) {
        onDone(result.last);
      } else {
        // Some steps confirmed and some didn't (or can't yet): say which, and offer Claim again for the rest.
        setPartial(result);
        await reloadClaim();
      }
    } catch (err) {
      setError(getErrorMessage(err, 'Claim failed.'));
      // Some transactions may have gone through (the USDC, say): what is left to claim
      // is read again, so a retry never repeats one that already did.
      await reloadClaim();
    } finally {
      setRunning(false);
      setStep(null);
    }
  };

  const claimLabel = (): string => {
    if (isSwitchingChain) return `Switching to ${targetChainName}…`;
    if (wrongChain) return `Switch to ${targetChainName}`;
    if (running) return step ?? 'Confirm in your wallet…';
    if (!ownClaim && !poolProblem) return 'Reading what this wallet can claim…';
    if (nothing) return !antsOpen && ants > 0n ? 'ANTS claimable once ANTS transfers open' : 'Nothing to claim yet';
    const antsLabel = antsOpen && ants > 0n ? ` + ${formatAntsAmount(ants, 2)} ANTS` : '';
    return `Claim $${formatUsd(Number(formatUnits(usdc, 6)))} USDC${antsLabel}`;
  };

  return (
    <div className="pc-pay">
      <div className="pc-pay-wallet">
        <span className="pc-pay-wallet-label">Sending to</span>
        <code className="pc-pay-wallet-addr">{truncateAddress(address)}</code>
      </div>
      {poolProblem && <div className="pc-pay-error" role="alert">{poolProblem}</div>}
      {!poolProblem && ownClaim && !isPayout && (nothing
        ? (
          <div className="pc-pay-error" role="alert">
            {payout
              ? <>This Mac pays to <strong>{truncateAddress(payout)}</strong>, and this wallet has nothing to claim in its pool. Connect that wallet to claim.</>
              : 'Link a wallet to this Mac first.'}
          </div>
        )
        : (
          // An earlier payout wallet: what the pool credited it before a relink stays its own to claim.
          <div className="pc-pay-error" role="status">
            {payout
              ? <>This Mac now pays to <strong>{truncateAddress(payout)}</strong>. This wallet can still claim what the pool credited it before.</>
              : 'No wallet is linked to this Mac yet. This wallet can still claim what the pool owes it.'}
          </div>
        ))}
      {error && <div className="pc-pay-error" role="alert">{error}</div>}
      {antsError && !partial && (
        <div className="pc-pay-error" role="status">
          This Mac&apos;s ANTS couldn&apos;t be read just now, so Claim takes only the USDC. Reopen this page from the app to try the ANTS again.
        </div>
      )}
      {partial && (
        <div className="pc-pay-error" role="status">
          Not everything was claimed.
          {partial.confirmed.length > 0 && ` Confirmed: ${partial.confirmed.join(', ')}.`}
          {partial.notes.length > 0 && ` ${partial.notes.join(' ')} Choose Claim again for the rest.`}
          {partial.deferred.length > 0 && ` ${partial.deferred.join(' ')}`}
        </div>
      )}
      <button
        type="button"
        className="pc-pay-button"
        onClick={() => void claim()}
        disabled={running || isSwitchingChain || Boolean(poolProblem) || !ownClaim || nothing}
      >
        {running && <span className="pc-pay-spinner" aria-hidden="true" />}
        {claimLabel()}
      </button>
      <p className="pc-pay-fineprint">
        You&apos;ll confirm one transaction per step: USDC, then ANTS{unpulled > 0 ? ' (after pulling the pool’s ANTS for finished epochs)' : ''}.
      </p>
    </div>
  );
}
