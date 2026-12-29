import {useEffect, useState, type JSX, type RefObject} from 'react';
import Link from '@docusaurus/Link';
import {ASSETS} from '../data';
import {agentPrompt, skillTag} from '../../../../lib/agentPrompt';
import {UI_ATTR} from '../seed/hand';
import {useCopy} from '../../../../lib/useCopy';
import {GET_STARTED} from '../../../../lib/getStarted';
import {CopyField} from '../../../../parts/CopyField';
import {track} from '../../../../lib/analytics';
import styles from './InstallPanel.module.css';

const CHECK_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2.9 7.4l2.7 2.7 5.5-5.9" stroke="#E9F1EC" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>')}`;

/** The skill the prompt points the agent at. */
const SKILL_HREF = '/skill.md';

/** The prompt for the agent with its copy button; on a phone the prompt wraps to show it whole and the button is only its icon.
 *  Where the browser blocks copying, the whole prompt shows under the row, selected
 *  to copy by hand, since a narrow row cuts it short. */
function PromptRow(): JSX.Element {
  const {copied, copy} = useCopy();
  const [manual, setManual] = useState(false);
  // An ad's tag, read after hydration: the static page renders the plain prompt
  const [tag, setTag] = useState<string | null>(null);
  useEffect(() => setTag(skillTag(window.location.search)), []);
  const prompt = agentPrompt(tag);
  // cleared first, so a second failed try shows the field again, focused and selected
  const onCopy = async () => {
    setManual(false);
    const ok = await copy(prompt);
    // copy_prompt: the homepage's main action, so ad and post traffic can be measured to it, not just to page views
    track('copy_prompt', {prompt: 'skill', location: 'home_hero', copy_method: ok ? 'clipboard' : 'manual', skill_tag: tag ?? undefined});
    setManual(!ok);
  };
  return (
    <>
      <div className={styles.row}>
        <code className={styles.command}>{prompt}</code>
        <button className={styles.copyLabel} type="button" onClick={onCopy} aria-label={copied ? 'Copied' : 'Copy the prompt'}>
          <img src={copied ? CHECK_ICON : ASSETS.copy} width={14} height={14} alt="" />
          <span className={styles.copyWord} aria-hidden>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      {manual && <CopyField value={prompt} label="Prompt to copy" />}
    </>
  );
}

/** How to start: a prompt to copy into an agent, which reads the setup skill and does the rest, on a computer or a phone. The
 *  skill checks where the agent runs: a phone chat with no computer behind it gets a guide to a small server. On a phone the
 *  line under it says so, and offers the Telegram guide into Antseed Desktop too. */
export function InstallPanel({rootRef}: {rootRef?: RefObject<HTMLDivElement | null>}): JSX.Element {
  return (
    <div ref={rootRef} className={styles.install} {...{[UI_ATTR]: ''}}>
      <p className={styles.label} id="hero-start">Copy to your agent</p>
      <div aria-labelledby="hero-start" role="group">
        <PromptRow />
        <p className={styles.foot}>
          <span className={styles.onWide}>Paste it into Claude Code, Codex or any agent. It starts you on free models.</span>
          <span className={styles.onPhone}>Paste it into your agent, on your phone too. With no computer, it guides you to a small server.</span>{' '}
          <a href={SKILL_HREF} target="_blank" rel="noopener">Read the skill →</a>
        </p>
        <p className={`${styles.foot} ${styles.onPhone}`}>
          Or <Link to={GET_STARTED.href}>get Antseed Desktop →</Link>
        </p>
      </div>
    </div>
  );
}
