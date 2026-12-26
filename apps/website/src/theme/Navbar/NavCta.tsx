import type {JSX} from 'react';
import clsx from 'clsx';
import NavLink from './NavLink';
import {GATEWAY} from '@site/src/lib/gateway';
import {START_WITH_SKILL} from '@site/src/lib/getStarted';
import styles from './NavCta.module.css';

/**
 * The bar's setup buttons: Set Up Gateway, and on a phone or tablet whose window is wide enough for the bar's links (from 1080px,
 * no burger to open the phone menu that carries it) Get Antseed Desktop in its place. CSS swaps them (html[data-mobile-device], set
 * by Root.tsx).
 */
export function NavSetupLinks(): JSX.Element {
  return (
    <>
      <NavLink item={START_WITH_SKILL} className={clsx(styles.cta, styles.getStarted)} />
      <NavLink item={GATEWAY} className={clsx(styles.cta, styles.gateway)} />
    </>
  );
}
