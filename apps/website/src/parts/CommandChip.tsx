import type {JSX} from 'react';
import clsx from 'clsx';
import {useCopy} from '../lib/useCopy';
import {CopyMark} from './CopyMark';
import styles from './CommandChip.module.css';

/** The join-buyer skill: the one command that hands an agent Antseed. */
export const JOIN_BUYER_SKILL_COMMAND = 'gh skill install Antseed/antseed join-buyer';

type Props = {
  command: string;
  className?: string;
  /** false for text pasted into an agent rather than run in a shell: no `$` in front. */
  shell?: boolean;
};

/** Copies a shell command or agent prompt. The shell-only `$` prefix is display-only. A prompt wraps instead of being cut off. */
export function CommandChip({command, className, shell = true}: Props): JSX.Element {
  const {copied, copy} = useCopy();
  return (
    <button type="button" className={clsx(styles.chip, !shell && styles.wrap, className)} onClick={() => copy(command)} aria-label={`Copy ${shell ? 'command' : 'prompt'}: ${command}`} title="Copy to clipboard">
      {shell && <span className={styles.prompt} aria-hidden="true">$</span>}
      <code className={styles.command}>{command}</code>
      <CopyMark done={copied} size={16} className={styles.mark} />
      <span className={styles.status} aria-live="polite">{copied ? 'Copied' : ''}</span>
    </button>
  );
}
