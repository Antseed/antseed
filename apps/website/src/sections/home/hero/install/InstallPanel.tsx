import {useEffect, useRef, useState, type JSX, type ReactNode, type RefObject} from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import {agentPrompt, ASSETS} from '../data';
import {UI_ATTR} from '../seed/hand';
import {track} from '../../../../lib/analytics';
import {useAdCode} from '../../../../lib/useAdCode';
import {useCopy} from '../../../../lib/useCopy';
import {GET_STARTED} from '../../../../lib/getStarted';
import {useShare, type ShareDestination} from '../../../../lib/useShare';
import {CopyField} from '../../../../parts/CopyField';
import styles from './InstallPanel.module.css';

const CHECK_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2.9 7.4l2.7 2.7 5.5-5.9" stroke="#E9F1EC" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>')}`;

/** The skill the prompt points the agent at. */
const SKILL_HREF = '/skill.md';

/**
 * The panel's face on a phone, which can't run a coding agent: one full-width button into the phone's own way in (GET_STARTED, a
 * Telegram bot now and Antseed Desktop later), and a line that sends that link on to a computer. `computer`: a way to the computer's own setup, shown wherever the device may be a computer
 * (InstallPanel.module.css): a computer's narrow window, or touch-only hardware as the only sign of a phone (html[data-touch-only],
 * Root.tsx), since that can be a touch-only Linux computer.
 */
function PhoneFace({destination, runsOn, computer}: {
  destination: ShareDestination & {label: string}; runsOn: string; computer: ReactNode;
}): JSX.Element {
  const {share, copied, manual} = useShare(destination);
  return (
    <div className={styles.phone}>
      <Link className={styles.get} to={destination.href}>{destination.label}</Link>
      <p className={styles.foot}>
        <span>{runsOn}</span>{' '}
        <button type="button" onClick={share}>{copied ? 'Copied' : 'Send me the link →'}</button>
      </p>
      {manual && <CopyField value={manual} />}
      <div className={styles.computer}>{computer}</div>
    </div>
  );
}

/** The prompt for the agent with its copy button. `focus`: the copy button takes the focus when it appears, in place of the button
 *  that revealed it, so a keyboard or screen reader keeps its place. Where the browser blocks copying, the whole prompt shows under
 *  the row, selected to copy by hand, since a narrow row cuts it short. Each copy that succeeds, by the button or by hand, is counted
 *  as `copy_prompt`; `section` says which face of the panel it was on, and `ad_code` which ad the visit came from, if any. */
function PromptRow({section, focus = false}: {section: 'hero-wide' | 'hero-phone'; focus?: boolean}): JSX.Element {
  const {copied, copy} = useCopy();
  const [manual, setManual] = useState(false);
  const adCode = useAdCode();
  const text = agentPrompt(adCode);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (focus) button.current?.focus(); }, [focus]);
  const onCopied = () => track('copy_prompt', {link_text: 'Copy', link_section: section, page_path: window.location.pathname, ...(adCode && {ad_code: adCode})});
  // cleared first, so a second failed try shows the field again, focused and selected
  const onCopy = async () => {
    setManual(false);
    const ok = await copy(text);
    setManual(!ok);
    if (ok) onCopied();
  };
  return (
    <>
      <div className={styles.row}>
        <code className={clsx(styles.command, adCode && styles.coded)}>{text}</code>
        <button ref={button} className={styles.copyLabel} type="button" onClick={onCopy}>
          <img src={copied ? CHECK_ICON : ASSETS.copy} width={14} height={14} alt="" />
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      {manual && <CopyField value={text} label="Prompt to copy" onCopy={onCopied} />}
    </>
  );
}

/** How to start: a prompt to copy into a coding agent, which reads the setup skill and does the rest; on a phone, the Telegram guide into Antseed Desktop (PhoneFace). */
export function InstallPanel({rootRef}: {rootRef?: RefObject<HTMLDivElement | null>}): JSX.Element {
  const [prompt, setPrompt] = useState(false);
  return (
    <div ref={rootRef} className={styles.install} {...{[UI_ATTR]: ''}}>
      <p className={styles.label} id="hero-start">
        <span className={styles.onWide}>Copy to your agent</span><span className={styles.onPhone}>Get started</span>
      </p>
      <div className={styles.wide} aria-labelledby="hero-start" role="group">
        <PromptRow section="hero-wide" />
        <p className={styles.foot}>
          Paste it into Claude Code, Codex or any agent. It starts you on free models.{' '}
          <a href={SKILL_HREF} target="_blank" rel="noopener">Read the skill →</a>
        </p>
      </div>
      <PhoneFace
        destination={GET_STARTED}
        runsOn="Runs on your computer."
        computer={prompt
          ? <PromptRow section="hero-phone" focus />
          : <p className={styles.foot}>On a computer?{' '}<button type="button" onClick={() => setPrompt(true)}>Show the prompt →</button></p>}
      />
    </div>
  );
}
