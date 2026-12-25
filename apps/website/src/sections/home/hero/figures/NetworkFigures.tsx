import type {JSX} from 'react';
import {Tally} from '../../../../components';
import {useModelCount, useNetworkTotals} from '../../../../lib/antscan';
import {formatFigure, formatUsd, type Figure} from '../data';
import styles from './NetworkFigures.module.css';

/** What buyers saved against OpenRouter's prices (lifetime buyers while Antscan has no such figure), tokens served (paid and free)
 *  and the registered sellers, live from Antscan's totals, and the models on sale now, live from AntSeedStats' small total, which
 *  spares the first screen the heavy market read. */
function useFigures(): Figure[] {
  const totals = useNetworkTotals();
  const models = useModelCount();
  return [
    totals.savedUsd === null
      ? {label: 'Active users', value: formatFigure(totals.users)}
      : {label: 'Saved vs OpenRouter', value: formatUsd(totals.savedUsd)},
    {label: 'Tokens consumed', value: formatFigure(totals.tokens)},
    {label: 'Models', value: formatFigure(models)},
    {label: 'Providers', value: formatFigure(totals.providers)},
  ];
}

/** The band under the hero: the network's figures, each a small label over its value. */
export function NetworkFigures(): JSX.Element {
  const figures = useFigures();
  return (
    <div className={styles.band} data-cmp="home/backers">
      {figures.map((f) => (
        <div key={f.label} className={styles.figure}>
          <p className={styles.label}>{f.label}</p>
          <Tally value={f.value} className={styles.value} />
        </div>
      ))}
    </div>
  );
}
