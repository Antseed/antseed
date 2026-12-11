import { useState } from 'react';
import type { WorkerPayoutLinkRequest, ColonyPoolClaimRequest, ColonyPoolForgetRequest, ColonyPoolsView } from '../../../src/api-types';
import { api, post } from '../api';
import { useConfig } from '../app-context';
import { usePageData } from '../data';
import { formatAnts, formatUsdc, isZero } from '../format';
import { AddressLink } from './AddressLink';
import { ActionButton } from './Confirm';
import { Input } from './Field';
import { Card } from './ui';

/**
 * Earnings from Macs this wallet is the payout address for (Antseed Colony),
 * and linking a new Mac with the code the app copies.
 */
export function ColonyPoolsCard({ stale = false }: { stale?: boolean }) {
  const dashboard = useConfig();
  const page = usePageData('colony-pools', api.colonyPools, 5 * 60_000);
  const [code, setCode] = useState('');
  const [linking, setLinking] = useState(false);
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [forgetError, setForgetError] = useState<string | null>(null);
  // Local dashboard state, no transaction: drop a linked pool this wallet no longer wants shown.
  const forget = async (pool: string) => {
    setForgetting(pool);
    setForgetError(null);
    try {
      await post<{ pool: string }>('/api/colony-pools/forget', { pool } satisfies ColonyPoolForgetRequest);
      page.refresh();
    } catch (error) {
      setForgetError(error instanceof Error ? error.message : String(error));
    } finally {
      setForgetting(null);
    }
  };
  const pools: ColonyPoolsView['pools'] = page.data?.pools ?? [];
  const linkBody: WorkerPayoutLinkRequest = { code: code.trim() };
  // Same rule as the rest of the Rewards page: no actions while amounts refresh,
  // or while they may be out of date because the last refresh failed.
  const refreshing = stale || page.reconciling || !!page.error;
  const refreshReason = page.error ? 'Mac earnings could not be refreshed. Retry first.' : 'Wait for rewards to refresh before another action.';

  // Not read yet: no answer is not the same as no Macs.
  if (!page.data && !page.error) return null;
  // Never read: say so, rather than suggest this wallet has no Macs.
  if (!page.data) {
    return (
      <p className="notice-line" role="status">
        <span>Mac earnings could not be loaded. <button className="link-button" onClick={page.refresh}>Retry</button></span>
      </p>
    );
  }

  // Most wallets run no Mac: keep the page as it is until one does.
  if (pools.length === 0 && !linking) {
    // The last answer listed none, and the refresh since failed: this wallet may have Macs by now.
    if (page.error) {
      return (
        <p className="notice-line" role="status">
          <span>Mac earnings could not be refreshed. <button className="link-button" onClick={page.refresh}>Retry</button></span>
        </p>
      );
    }
    return <p className="hint">Running Antseed Colony? <button className="link-button" onClick={() => setLinking(true)}>Link a Mac</button> to receive its earnings here.</p>;
  }

  return (
    <Card className="hero" aria-label="Mac earnings">
      <div className="tile-label">Mac earnings</div>
      <p className="hint">USDC and ANTS that colony pools owe <AddressLink value={dashboard.address} /> for Macs that pay out here.</p>
      {page.error ? (
        <p className="notice-line" role="status">
          <span>Could not refresh these amounts; they may be out of date. <button className="link-button" onClick={page.refresh}>Retry</button></span>
        </p>
      ) : null}
      {pools.map((pool) => {
        if (pool.error) {
          // Unreadable (a bad link, or the RPC failed): its amounts are unknown, so no claim.
          return (
            <div className="bucket" key={pool.address}>
              <div className="bucket-main">
                <div className="bucket-name">Colony pool <AddressLink value={pool.address} /></div>
                <p className="notice-line" role="status">
                  <span>
                    This pool could not be read. <button className="link-button" onClick={page.refresh}>Retry</button>
                    {pool.forgettable ? <> · <button className="link-button" onClick={() => void forget(pool.address)} disabled={forgetting !== null}>{forgetting === pool.address ? 'Forgetting…' : 'Forget it'}</button></> : null}
                  </span>
                </p>
              </div>
            </div>
          );
        }
        // ANTS unreadable but USDC read: the USDC can still be claimed on its own.
        const antsUnknown = !!pool.antsError;
        const claim = (usdc: boolean, ants: boolean): ColonyPoolClaimRequest => ({ pool: pool.address, usdc, ants });
        // Unfunded epochs may still owe ANTS: claiming pulls their emissions into the pool first.
        const nothing = isZero(pool.usdcOwed) && (antsUnknown || (isZero(pool.antsOwed) && pool.pulls.length === 0));
        return (
          <div className="bucket" key={pool.address}>
            <div className="bucket-main">
              <div className="bucket-name">Colony pool <AddressLink value={pool.address} /></div>
              {antsUnknown ? (
                <p className="notice-line" role="status">
                  <span>Its ANTS could not be read; the USDC can still be claimed. <button className="link-button" onClick={page.refresh}>Retry</button></span>
                </p>
              ) : null}
            </div>
            <div className="bucket-amount mono bucket-amount--detailed">
              <span>{formatUsdc(pool.usdcOwed, 6)} <span className="unit">USDC</span></span>
              <span className="bucket-amount-detail">{antsUnknown ? 'ANTS unknown' : `${formatAnts(pool.antsOwed, 4)} ANTS${pool.pulls.length > 0 ? ' + unclaimed epochs' : ''}`}</span>
            </div>
            <div className="bucket-actions">
              <ActionButton
                label={antsUnknown ? 'Claim USDC' : 'Claim to wallet'}
                size="sm"
                title="Claim Mac earnings"
                path="/api/colony-pools/claim"
                body={claim(true, !antsUnknown)}
                disabled={refreshing || nothing}
                disabledReason={refreshing ? refreshReason : 'Nothing to claim.'}
              />
            </div>
          </div>
        );
      })}
      {forgetError ? <p className="error-text" role="alert">{forgetError}</p> : null}
      <div className="hero-actions">
        <Input label="Link a Mac" placeholder="antseed-link:…" value={code} onChange={(event) => setCode(event.target.value)} width="lg"
          hint="For a Mac running antseed-pool-worker: run it with --link-payout <this wallet> --pool-contract <pool> and paste the code it prints. Antseed Colony links from its own Link wallet button; to show a pool it already linked here, paste the code from its --link-payout option (no new transaction)." />
        <ActionButton
          label="Link Mac"
          size="sm"
          title="Pay this Mac's earnings to this wallet"
          path="/api/colony-pools/link"
          body={linkBody}
          disabled={refreshing}
          disabledReason={refreshReason}
          validate={() => (code.trim().startsWith('antseed-link:') ? null : 'Paste the code from Antseed Colony.')}
        />
      </div>
    </Card>
  );
}
