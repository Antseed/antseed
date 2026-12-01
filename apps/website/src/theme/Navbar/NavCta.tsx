import type {JSX} from 'react';
import clsx from 'clsx';
import NavLink from './NavLink';
import {GATEWAY} from '@site/src/lib/gateway';
import {GET_STARTED} from '@site/src/lib/getStarted';
import styles from './NavCta.module.css';

export function GatewayCta({className, onClick}: {className?: string; onClick?: () => void}): JSX.Element {
  return <NavLink item={GATEWAY} onClick={onClick} className={clsx(styles.gateway, className)} />;
}

/**
 * The bar's way into Antseed Desktop setup on a phone or tablet whose window is wide enough for the bar's links (1080px and up), where
 * there is no burger to open the phone menu that carries it. CSS shows it only then (html[data-mobile-device], Root.tsx), in the
 * Gateway button's place.
 */
export function GetStartedCta({className}: {className?: string}): JSX.Element {
  return <NavLink item={GET_STARTED} className={clsx(styles.gateway, styles.getStarted, className)} />;
}
