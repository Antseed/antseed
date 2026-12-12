import type {JSX} from 'react';
import {useNetworkTotals} from '../../../lib/antscan';

/**
 * Registered providers, as Antscan's totals have them (the same figure as "Providers" under the hero): the build's snapshot on the
 * server and in the first client render, then this session's read once it lands. Plain text, not a Tally, so crawlers read the
 * number once. A count that has not arrived reads as "hundreds of", so the sentence never shows a zero.
 */
export function LiveProviderCount(): JSX.Element {
  const {providers} = useNetworkTotals();
  if (!Number.isFinite(providers) || providers <= 0) return <>hundreds of</>;
  return <>{providers.toLocaleString('en-US')}</>;
}
