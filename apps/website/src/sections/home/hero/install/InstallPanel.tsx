import {useEffect, useRef, useState, type JSX, type KeyboardEvent, type ReactNode, type RefObject} from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import {OS_NAMES, useDesktopDownload, type Os} from '../../../../parts/DownloadButton/useDesktopDownload';
import {ASSETS, GATEWAY_COMMAND, SKILL_LINE, SKILL_PATH} from '../data';
import {UI_ATTR} from '../seed/hand';
import {OsIcon} from './OsIcon';
import {VersionsDialog} from './VersionsDialog';
import {GATEWAY} from '../../../../lib/gateway';
import {useCopy} from '../../../../lib/useCopy';
import {GET_STARTED} from '../../../../lib/getStarted';
import {useShare, type ShareDestination} from '../../../../lib/useShare';
import {CopyField} from '../../../../parts/CopyField';
import {useTabThumb} from './useTabThumb';
import styles from './InstallPanel.module.css';

const KEY_STEP: Record<string, (i: number, n: number) => number> = {
  ArrowRight: (i) => i + 1, ArrowLeft: (i) => i - 1, Home: () => 0, End: (_, n) => n - 1,
};
const CHECK_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2.9 7.4l2.7 2.7 5.5-5.9" stroke="#E9F1EC" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>')}`;

const others = (os: Os) => (Object.keys(OS_NAMES) as Os[]).filter((o) => o !== os).map((o) => OS_NAMES[o]).join(' and ');

/**
 * A panel's face on a phone, which can run neither the app nor the gateway: one full-width button into the way to start there, and a
 * line that sends that button's link on to the computer that will. `computer`: a way to the computer's own setup, shown wherever
 * the device may be a computer (InstallPanel.module.css): a computer's narrow window, or touch-only hardware as the only sign of a
 * phone (html[data-touch-only], Root.tsx), since that can be a touch-only Linux computer.
 */
function PhoneFace({destination, labelSuffix = '', runsOn, computer}: {
  destination: ShareDestination & {label: string}; labelSuffix?: string; runsOn: string; computer: ReactNode;
}): JSX.Element {
  const {share, copied, manual} = useShare(destination);
  return (
    <div className={styles.phone}>
      <Link className={styles.get} to={destination.href}>{destination.label}{labelSuffix}</Link>
      <p className={styles.foot}>
        <span>{runsOn}</span>{' '}
        <button type="button" onClick={share}>{copied ? 'Copied' : 'Send me the link →'}</button>
      </p>
      {manual && <CopyField value={manual} />}
      <div className={styles.computer}>{computer}</div>
    </div>
  );
}

/** What each copy row holds: the gateway's install command, typed in a terminal, or the skill's line, pasted into an agent. */
const COPY_ROWS = {
  gateway: {value: GATEWAY_COMMAND, label: 'Command to copy'},
  skill: {value: SKILL_LINE, label: 'Line to copy'},
};

/** A line to copy with its copy button: the gateway's install command by default. `focus`: the copy button takes the focus when it appears, in place of the
 *  button that revealed the command, so a keyboard or screen reader keeps its place. Where the browser blocks copying, the whole
 *  command shows under the row, selected to copy by hand, since a narrow row cuts it short. The skill's line wraps and has no `$`. */
function CommandRow({focus = false, mode = 'gateway'}: {focus?: boolean; mode?: keyof typeof COPY_ROWS}): JSX.Element {
  const {value, label} = COPY_ROWS[mode];
  const line = mode === 'skill';
  const {copied, copy} = useCopy();
  const [manual, setManual] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (focus) button.current?.focus(); }, [focus]);
  // cleared first, so a second failed try shows the field again, focused and selected
  const onCopy = async () => {
    setManual(false);
    setManual(!(await copy(value)));
  };
  return (
    <>
      <div className={clsx(styles.row, line && styles.lineRow)}>
        {!line && <em className={styles.prompt}>$</em>}<code className={clsx(styles.command, line && styles.wrap)}>{value}</code>
        <button ref={button} className={styles.copy} type="button" aria-label={copied ? 'Copied' : 'Copy'} onClick={onCopy}>
          <img src={copied ? CHECK_ICON : ASSETS.copy} width={14} height={14} alt="" />
        </button>
      </div>
      {manual && <CopyField value={value} label={label} />}
    </>
  );
}

/** The skill: the line to paste into a coding agent, the same on every screen, and a link to the skill itself. */
function SkillPanel(): JSX.Element {
  return (
    <>
      <CommandRow mode="skill" />
      {/* pathname:// keeps the router out of it: the skill is a static file */}
      <p className={styles.foot}>Paste it into your coding agent. No deposit needed for free models. <Link to={`pathname://${SKILL_PATH}`}>Read the skill →</Link></p>
    </>
  );
}

function GatewayPanel(): JSX.Element {
  const [command, setCommand] = useState(false);
  return (
    <>
      <div className={styles.wide}>
        <CommandRow />
        <p className={styles.foot}>Paste it into a terminal or your agent. <Link to={GATEWAY.href}>Gateway docs →</Link></p>
      </div>
      <PhoneFace
        destination={GATEWAY}
        labelSuffix=" →"
        runsOn="Runs on your computer or a server."
        computer={command
          ? <CommandRow focus />
          : <p className={styles.foot}>On a computer?{' '}<button type="button" onClick={() => setCommand(true)}>Show the command →</button></p>}
      />
    </>
  );
}

function AppPanel(): JSX.Element {
  const target = useDesktopDownload();
  const dialog = useRef<HTMLDialogElement>(null);
  const allVersions = <button type="button" onClick={() => dialog.current?.showModal()}>All versions →</button>;
  return (
    <>
      <div className={styles.wide}>
        <div className={clsx(styles.row, styles.appRow)}>
          <span className={styles.appName}>Antseed Desktop</span>
          <a className={styles.get} href={target.href} target="_blank" rel="noopener noreferrer" onClick={target.onClick} {...target.data}>
            {target.os && <OsIcon os={target.os} />}
            <span className={styles.long}>{target.os ? `Download for ${OS_NAMES[target.os]}` : 'Download'}</span>
            <span className={styles.short}>Download</span>
          </a>
        </div>
        <p className={styles.foot}>
          <span>{target.os ? `Also on ${others(target.os)}.` : 'For macOS, Windows and Linux.'}</span>{' '}
          {allVersions}
        </p>
      </div>
      <VersionsDialog dialogRef={dialog} detected={target.detected} />
      <PhoneFace
        destination={GET_STARTED}
        runsOn="Runs on your computer."
        computer={<p className={styles.foot}>On a computer?{' '}{allVersions}</p>}
      />
    </>
  );
}

/** The tabs in order, the skill first and open by default. `short`: the label on a phone's narrow bar, where the three full labels don't fit. */
const TABS = [
  {id: 'skill', label: 'Agent skill', short: 'Skill', Panel: SkillPanel},
  {id: 'app', label: 'Desktop app', short: 'Desktop', Panel: AppPanel},
  {id: 'gateway', label: 'Set Up Gateway', short: 'Gateway', Panel: GatewayPanel},
];

/** How to start: the line that sets Antseed up from the skill, the Desktop app's download, or the AI gateway's install command; on a
 *  phone, the app's and the gateway's way in (PhoneFace). */
export function InstallPanel({rootRef}: {rootRef?: RefObject<HTMLDivElement | null>}): JSX.Element {
  const [selected, setSelected] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const panels = useRef<(HTMLDivElement | null)[]>([]);
  useTabThumb(list, selected, panels, styles.ready);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = KEY_STEP[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (step(i, TABS.length) + TABS.length) % TABS.length;
    setSelected(next);
    list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div ref={rootRef} className={styles.install} {...{[UI_ATTR]: ''}}>
      <div ref={list} className={styles.tabs} role="tablist" aria-label="How to start">
        {TABS.map((t, i) => (
          <button key={t.id} type="button" role="tab" id={`hero-tab-${t.id}`} aria-selected={i === selected} aria-controls={`hero-panel-${t.id}`}
            tabIndex={i === selected ? 0 : -1} onClick={() => setSelected(i)} onKeyDown={(e) => onKey(e, i)}>
            <span className={styles.tabLong}>{t.label}</span><span className={styles.tabShort}>{t.short}</span>
          </button>
        ))}
      </div>
      <div className={styles.panels}>
        {TABS.map(({id, Panel}, i) => {
          return (
            <div key={id} ref={(el) => { panels.current[i] = el; }} className={styles.panel} id={`hero-panel-${id}`} role="tabpanel"
              aria-labelledby={`hero-tab-${id}`} inert={i !== selected}>
              <Panel />
            </div>
          );
        })}
      </div>
    </div>
  );
}
