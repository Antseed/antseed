import type {AnchorHTMLAttributes, JSX, ReactNode} from 'react';
import {useStatsLink, type StatsLink} from '@site/src/lib/statsFallback';

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'target' | 'rel' | 'children'> & {
  link: StatsLink;
  /** The link's text. A function gets the label `link` shows right now (its fallback's while AntSeedStats is down). */
  children: ReactNode | ((label: string | undefined) => ReactNode);
};

/** A link to AntSeedStats, opened in a new tab, that goes to its fallback while AntSeedStats is down (src/lib/statsFallback.ts). */
export default function StatsAnchor({link, children, ...rest}: Props): JSX.Element {
  const shown = useStatsLink(link);
  return (
    <a {...rest} href={shown.href} target="_blank" rel="noopener noreferrer">
      {typeof children === 'function' ? children(shown.label) : children}
    </a>
  );
}
