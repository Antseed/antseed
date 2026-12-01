import {useEffect, useState, type JSX, type ReactNode} from 'react';
import clsx from 'clsx';
import {Button, Heading} from '../../components';
import {isMobileDevice, observeDevice} from '../../lib/mobileDevice';
import {ALL_VERSIONS_URL} from '../../lib/useLatestDesktopDownload';
import {GET_STARTED} from '../../lib/getStarted';
import {useShare} from '../../lib/useShare';
import {DownloadButton} from '../../parts/DownloadButton/DownloadButton';
import {LinkField} from '../../parts/LinkField';
import styles from './GetStarted.module.css';

/** `action`: the step's one button, if it has one. */
type Step = {image: string; alt: string; width: number; height: number; text: string; flush?: boolean; action?: ReactNode};

/**
 * The last step's action. A computer that opened the shared link, in a window of any width, gets the download; anything else (a phone
 * or tablet, or a computer the device check takes for one, such as a touch-only Linux laptop) a plain link to every installer. It only
 * mounts in the browser (useStep opens on screen 1), so the device is known on its first render, and it follows the device check as
 * the primary input changes (a convertible folded into a tablet), as the download button does.
 */
function InstallAction(): JSX.Element {
  const [computer, setComputer] = useState(() => !isMobileDevice());
  useEffect(() => observeDevice(() => setComputer(!isMobileDevice())), []);
  return computer
    ? <DownloadButton label="os" className={styles.wide} direct />
    : <a className={styles.installers} href={ALL_VERSIONS_URL} target="_blank" rel="noopener noreferrer">View desktop installers&nbsp;↗</a>;
}

const STEPS: readonly Step[] = [
  {
    image: '/img/get-started/step-botfather.webp', width: 1930, height: 730,
    action: <Button href="https://t.me/BotFather" variant="ghost" className={styles.wide}>Open Telegram&nbsp;↗</Button>,
    alt: 'Telegram chat with @BotFather showing the /newbot command',
    text: 'In Telegram, message @BotFather, send /newbot, and pick any name.',
  },
  {
    image: '/img/get-started/step-token.webp', width: 1258, height: 270,
    alt: "BotFather's reply with the bot token",
    text: "You'll get a token back, keep it, you'll paste it into Antseed Desktop after installing.",
  },
  {
    image: '/img/get-started/step-vpr.webp', width: 684, height: 400, flush: true, action: <InstallAction />,
    alt: "Antseed Desktop's Telegram Bot settings with the token field",
    text: 'When you get to your computer, install Antseed Desktop and paste the token into it.',
  },
];

/** Screen 2: create the bot now, paste its token into Antseed Desktop later. */
export function Instructions({onBack}: {onBack: () => void}): JSX.Element {
  const {share, copied, manual} = useShare(GET_STARTED);
  return (
    <div className={styles.screen}>
      <header className={styles.bar}>
        <button type="button" className={styles.back} onClick={onBack}><span aria-hidden="true">←&nbsp;</span>Back</button>
        <button type="button" className={styles.share} onClick={share} aria-label="Share this page">{copied ? 'Copied' : 'Share'}</button>
      </header>
      {manual && <LinkField url={manual} />}
      <Heading as="h1" title="Do this before you leave" className={styles.title} />
      <ol className={styles.steps}>
        {STEPS.map((s, i) => (
          <li key={s.image} className={styles.step}>
            <img className={clsx(styles.shot, s.flush && styles.flush)} src={s.image} alt={s.alt} width={s.width} height={s.height} loading="lazy" decoding="async" />
            <div className={styles.stepText}>
              <span className={styles.number}>{i + 1}</span>
              <p>{s.text}</p>
            </div>
            {s.action}
          </li>
        ))}
      </ol>
    </div>
  );
}
