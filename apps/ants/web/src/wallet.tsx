import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { WagmiProvider, useAccount, useWalletClient } from 'wagmi';
import { getDefaultConfig, RainbowKitProvider, ConnectButton, darkTheme } from '@rainbow-me/rainbowkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { defineChain, http } from 'viem';
import { ANTSEED_RAINBOWKIT_DARK, ANTSEED_WALLETCONNECT_PROJECT_ID } from '@antseed/wallet-config';
import { ApiError, post, request, type DashboardConfig } from './api';
import { describeError } from './format';
import { invalidateAll } from './data';
import { useJobs } from './jobs';
import { WalletReadinessContext, walletReadiness } from './wallet-readiness';
import { walletFailure } from '../../src/wallet-errors';
import { WalletPromptGate } from './wallet-prompt';
import { WalletResultDelivery } from './wallet-result';
import { ApprovalGuard } from './wallet-approval';
import { host } from './host';
import { Button } from './components/ui';
import type { BrowserTransaction } from '../../src/browser-signer';
import '@rainbow-me/rainbowkit/styles.css';

const queries = new QueryClient();
/** Match the dashboard's signal colour; the connect button sits on the dark top bar in both themes. */
const walletTheme = darkTheme(ANTSEED_RAINBOWKIT_DARK);
// The workspace also contains React 19; wagmi declarations resolve that peer. Runtime is deduped by Vite.
const WalletRoot = WagmiProvider as unknown as ComponentType<{ config: ReturnType<typeof getDefaultConfig>; children: ReactNode }>;
export function WalletProvider({ config, children }: { config: DashboardConfig; children: ReactNode }) {
  const wagmi = useMemo(() => getDefaultConfig({
    appName: 'Antseed Staking', projectId: ANTSEED_WALLETCONNECT_PROJECT_ID,
    chains: [defineChain({ id: config.evmChainId, name: config.chainId, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [config.walletRpcUrl ?? (config.evmChainId === 8453 ? 'https://mainnet.base.org' : config.evmChainId === 84532 ? 'https://sepolia.base.org' : 'http://127.0.0.1:8545')] } } })],
    transports: { [config.evmChainId]: http() },
  }), [config.chainId, config.evmChainId, config.walletRpcUrl]);
  if (!config.browserWallet) return <>{children}</>;
  // An embedding host already provides wagmi and RainbowKit for the same chain.
  if (host().embedded) return <WalletSession config={config}>{children}</WalletSession>;
  return <WalletRoot config={wagmi}><QueryClientProvider client={queries}><RainbowKitProvider theme={walletTheme}><WalletSession config={config}>{children}</WalletSession></RainbowKitProvider></QueryClientProvider></WalletRoot>;
}

function WalletSession({ config, children }: { config: DashboardConfig; children: ReactNode }) {
  const account = useAccount();
  const { data: wallet } = useWalletClient();
  const readiness = walletReadiness(config, { status: account.status, address: account.address, chainId: account.chainId, clientAddress: wallet?.account.address, clientChainId: wallet?.chain.id });
  const current = useRef(readiness);
  current.current = readiness;
  const assertReady = useCallback(() => { if (current.current.reason) throw new Error(current.current.reason); }, []);
  return <WalletReadinessContext.Provider value={{ ...readiness, assertReady }}>{children}</WalletReadinessContext.Provider>;
}

/** Where a wallet request stands; one phase drives both the notice copy and its deduplication. */
const PHASES = {
  awaiting: { title: 'Awaiting wallet approval', body: 'No transaction has been submitted yet.' },
  confirming: { title: 'Confirm in your wallet', body: 'If the wallet prompt closed or nothing happened, cancel this request and try again.' },
  submitted: { title: 'Submitted', body: 'Waiting for on-chain confirmation.' },
} as const;
type Phase = keyof typeof PHASES;
const phaseOf = (transaction: BrowserTransaction): Phase => transaction.submittedHash ? 'submitted' : transaction.approvalStarted ? 'confirming' : 'awaiting';
/** Unreported late hashes retry every 3 s and an active job or request polls every second; idle tabs check every 30 s for actions from another tab. */
function pollDelay(lateResults: boolean, active: boolean): number {
  if (lateResults) return 3000;
  if (active) return 1000;
  return 30_000;
}

/** Sync wallet identity before enabling jobs. Every transaction has an explicit wallet approval. */
export function WalletControls({ config }: { config: DashboardConfig }) {
  const account = useAccount();
  const { jobs, running, locallyStartedJobIds, pushToast, titleForJob, followJob } = useJobs();
  const { data: wallet } = useWalletClient();
  const [pending, setPending] = useState<BrowserTransaction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const approval = useRef(new ApprovalGuard());
  const promptGate = useRef(new WalletPromptGate());
  const announced = useRef(new Map<string, Phase>());
  const syncedIdentity = useRef<string | null>(null);
  const syncQueue = useRef<Promise<void>>(Promise.resolve());
  const delivery = useRef(new WalletResultDelivery(result => request('/api/wallet/result', { method: 'POST', body: result })));
  const transactionActive = useRef(false);
  transactionActive.current = running || busy || pending !== null;
  const wrongChain = !!account.address && account.chainId !== config.evmChainId;
  const settling = account.status === 'connecting' || account.status === 'reconnecting';
  useEffect(() => {
    if (error) pushToast({ tone: 'danger', title: 'Wallet request failed', body: error, sticky: true });
  }, [error, pushToast]);
  useEffect(() => {
    // Wait for wagmi to settle; a transient wallet-less state must not be reported as a disconnect.
    if (settling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const identity = `${account.address?.toLowerCase() ?? ''}:${account.chainId ?? ''}`;
    // Only a tab that previously synced a wallet may clear the server's signer.
    const hadWallet = !!syncedIdentity.current && !syncedIdentity.current.startsWith(':');
    let queued = false;
    function sync(refresh = false) {
      if (queued || stopped) return;
      queued = true;
      // Serialize account updates so a slow request for the previous wallet cannot win.
      syncQueue.current = syncQueue.current.catch(() => {}).then(async () => {
        if (stopped) return;
        try {
          const refreshAccount = refresh && !wrongChain;
          const disconnect = wrongChain || (!account.address && hadWallet);
          const result = await request<{ changed?: boolean }>('/api/wallet', { method: 'POST', body: { address: wrongChain ? undefined : account.address, chainId: account.chainId, refresh: refreshAccount, disconnect } });
          if (!stopped) {
            const changed = result.changed ?? (syncedIdentity.current !== identity);
            syncedIdentity.current = identity;
            setError(null);
            if (changed || refreshAccount) invalidateAll({ clear: changed });
          }
        } catch (e) {
          if (!stopped) {
            // 409: a wallet request is still open; its own notice offers the way out, so retry quietly.
            if (!(e instanceof ApiError && e.status === 409)) setError(describeError(e));
            if (config.selectedAddress && e instanceof ApiError && e.status === 400) invalidateAll();
            else timer = setTimeout(() => sync(refresh), 1500);
          }
        } finally { queued = false; }
      });
    }
    void sync();
    const onFocus = () => { if (!transactionActive.current) void sync(true); };
    window.addEventListener('focus', onFocus);
    return () => { stopped = true; clearTimeout(timer); window.removeEventListener('focus', onFocus); };
  }, [account.address, account.chainId, wrongChain, settling, config.selectedAddress]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await request<BrowserTransaction | null>('/api/wallet/request');
        if (!stopped) {
          setPending(next);
          // Gone without this tab's cancel (another tab cancelled it): stop waiting on a wallet call that
          // may never settle, never prompt for it, and watch its job for a late transaction.
          const held = approval.current.current;
          if (held && next?.id !== held) {
            approval.current.markCancelled(held);
            const jobId = approval.current.currentJob;
            if (jobId) followJob(jobId);
            if (approval.current.release(held)) setBusy(false);
          }
          // Any queued result that is not the active request's (even after its guard was released) goes late.
          delivery.current.retireInactive(next?.id ?? null);
          await delivery.current.deliver(next?.id ?? null);
          await delivery.current.deliverCancelled();
        }
      }
      catch { /* Normal API surfaces handle server errors. */ }
      finally {
        if (!stopped) timer = setTimeout(() => void poll(), pollDelay(delivery.current.hasCancelledResults, running || pending !== null));
      }
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [running, pending !== null, followJob]);
  /** Abandon a request that can no longer finish; this tab stops waiting on its wallet call. */
  const cancel = useCallback(async (id: string, jobId?: string) => {
    const outcome = await approval.current.cancel(id, () => post('/api/wallet/cancel', { id }));
    if (!outcome.ok) { setError(describeError(outcome.error)); return; }
    delivery.current.markCancelled(id);
    // The wallet may still send it; refresh when the server records that, even with Activity closed.
    if (jobId) followJob(jobId);
    if (outcome.released) setBusy(false);
  }, [followJob]);
  useEffect(() => {
    if (!pending?.jobId) return;
    const job = jobs.find(item => item.id === pending.jobId);
    if (!job || job.status !== 'running') return;
    const phase = phaseOf(pending);
    const previous = announced.current.get(pending.id);
    if (previous === phase || previous === 'submitted') return;
    announced.current.set(pending.id, phase);
    const id = pending.id;
    // Until a hash is reported, the request can always be abandoned so a lost prompt never blocks the session.
    const jobId = pending.jobId;
    const action = phase === 'submitted' ? undefined : { label: 'Cancel request', onClick: () => void cancel(id, jobId) };
    pushToast({ tone: 'info', jobId: pending.jobId, title: `${titleForJob(pending.jobId)} · ${PHASES[phase].title}`, body: PHASES[phase].body, hash: pending.submittedHash, sticky: true, ...(action ? { action } : {}) });
  }, [pending, jobs, pushToast, titleForJob, cancel]);
  const approve = useCallback(async () => {
    if (!pending || !wallet || pending.submittedHash) return;
    const id = pending.id;
    if (!approval.current.claim(id, pending.jobId)) return;
    setBusy(true); setError(null);
    let startedHere = false;
    try {
      if (wallet.account.address.toLowerCase() !== pending.from.toLowerCase() || account.address?.toLowerCase() !== pending.from.toLowerCase() || account.chainId !== pending.chainId || wallet.chain.id !== pending.chainId || config.evmChainId !== pending.chainId) throw new Error('Connect the wallet and network shown in this request.');
      await post('/api/wallet/begin', { id });
      startedHere = true;
      // A cancel racing `begin` settles first; then the server's own state decides whether the prompt opens.
      const isLive = async () => {
        const live = await request<BrowserTransaction | null>('/api/wallet/request');
        return live?.id === id && !live.submittedHash;
      };
      if (!(await approval.current.readyToPrompt(id, isLive))) return;
      const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to: pending.to as `0x${string}`, data: pending.data as `0x${string}`, value: BigInt(pending.value) });
      delivery.current.enqueue({ id, hash });
      announced.current.set(id, 'submitted');
      // A cancelled request the wallet sent anyway is still reported, so the server can record it.
      const late = approval.current.wasCancelled(id);
      const notice = late ? { title: 'Sent after cancelling', body: 'Your wallet sent the cancelled request. It appears in Activity once it confirms.' } : PHASES.submitted;
      pushToast({ tone: 'info', jobId: pending.jobId, title: `${titleForJob(pending.jobId ?? '')} · ${notice.title}`, body: notice.body, hash, sticky: !late });
      if (late) {
        delivery.current.markCancelled(id);
        await delivery.current.deliverCancelled();
      } else await delivery.current.deliver(id);
    } catch (e) {
      const message = walletFailure(e);
      if (startedHere) {
        delivery.current.enqueue({ id, error: message });
        await delivery.current.deliver(id);
      } else setError(message);
    } finally { if (approval.current.release(id)) setBusy(false); }
  }, [pending, wallet, account.address, account.chainId, config.evmChainId, pushToast, titleForJob]);
  const promptContext = useMemo(() => ({ transaction: pending, locallyStartedJobIds, accountAddress: account.address, accountChainId: account.chainId, walletAddress: wallet?.account.address, walletChainId: wallet?.chain.id, expectedChainId: config.evmChainId, busy, settling }), [pending, locallyStartedJobIds, account.address, account.chainId, wallet, config.evmChainId, busy, settling]);
  useEffect(() => {
    if (promptGate.current.claim(promptContext)) void approve();
  }, [promptContext, approve]);
  return <div className="browser-wallet">
    <ConnectButton accountStatus="address" chainStatus="icon" showBalance={false} />
    {wrongChain && <span className="hint">Switch to {config.chainId} to continue.</span>}
    {/* Stays reachable after the approval notice is dismissed. */}
    {pending && !pending.submittedHash && <Button variant="outline" size="sm" onClick={() => void cancel(pending.id, pending.jobId)}>Cancel wallet request</Button>}
  </div>;
}

/** Buyer reward setup uses the same wallet connection as the header. */
export function BuyerWalletAction() {
  return <ConnectButton.Custom>{({ account, chain, openConnectModal, openAccountModal, openChainModal, mounted }) => (
    <button className="btn" disabled={!mounted} onClick={!account ? openConnectModal : chain?.unsupported ? openChainModal : openAccountModal}>
      {!account ? 'Connect wallet' : chain?.unsupported ? 'Switch network' : 'Change wallet'}
    </button>
  )}</ConnectButton.Custom>;
}
