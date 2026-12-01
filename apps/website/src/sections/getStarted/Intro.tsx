import type {JSX} from 'react';
import Link from '@docusaurus/Link';
import {Button, Heading, Wash} from '../../components';
import {useRoutesToGetStarted} from '../../lib/useMobileGetStarted';
import {DownloadButton} from '../../parts/DownloadButton/DownloadButton';
import {PixelIcon, type PixelIconName} from '../../parts/PixelIcon';
import {INSTRUCTIONS_HASH} from './useStep';
import styles from './GetStarted.module.css';

const CARDS: ReadonlyArray<{icon: PixelIconName; text: string}> = [
  {icon: 'laptop', text: 'For now, Antseed can only run on a server or local computer.'},
  {icon: 'message', text: "To use it from your mobile, you'll go through Telegram instead."},
  {icon: 'check-lg', text: "1 minute now. 30 seconds later on a laptop. Then you're on the network."},
];

/**
 * Screen 1: why the phone path goes through Telegram. A computer that opened a link sent from a phone (in a window of any width) can
 * download Antseed Desktop from here too, without going through the Telegram steps first; it shows once the device is known.
 */
export function Intro(): JSX.Element {
  const computer = useRoutesToGetStarted(true) === false;
  return (
    <div className={styles.screen}>
      <header className={styles.bar}>
        <Link to="/" className={styles.back}><span aria-hidden="true">←&nbsp;</span>Back to site</Link>
      </header>
      <Wash
        eager
        unveil
        className={styles.painting}
        day="/site/assets/get-started/almost-there-day.webp"
        night="/site/assets/get-started/almost-there-night.webp"
        label="An ant on a stone throws a paper plane from its phone to a second ant waiting by a computer on an anthill."
      />
      <Heading as="h1" title={['Almost there.', "Let's get you on the network."]} secondLine="break" className={styles.title} />
      <ul className={styles.cards}>
        {CARDS.map((c) => (
          <li key={c.icon} className={styles.card}>
            <span className={styles.badge}><PixelIcon name={c.icon} /></span>
            <p>{c.text}</p>
          </li>
        ))}
      </ul>
      <Button href={INSTRUCTIONS_HASH} size="large" className={styles.wide}>Continue&nbsp;→</Button>
      {computer && (
        <div className={styles.onComputer}>
          <p>On your computer already? Download Antseed Desktop now, and set up Telegram whenever you like.</p>
          <DownloadButton label="os" size="large" variant="ghost" className={styles.wide} direct />
        </div>
      )}
    </div>
  );
}
