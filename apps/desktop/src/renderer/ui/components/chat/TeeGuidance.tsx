import type { GatewayPrivacyMode } from '../../../types/bridge';
import { sealedWouldAnswer, teeGapText, type TeeGap } from '../../../modules/chat/tee-guidance';
import { PRIVACY_NAMES, privacyCovers } from '../../../../shared/privacy-mode.js';
import type { PrivacyControl } from '../vpr/PrivacyToggle';
import styles from './ChatModelDropdown.module.scss';

export type TeeGuidanceProps = {
  gap: TeeGap;
  /** The model's name as the picker shows it. */
  model: string;
  /** What the user can do, each behind its own button; leave one out where it can't be done. */
  onSwitchToSealed?: () => void;
  onBrowse?: () => void;
};

export const SWITCH_TO_SEALED = `Switch to ${PRIVACY_NAMES.sealed}`;

export function browseLabel(level: 'sealed' | 'private'): string {
  return `Browse ${PRIVACY_NAMES[level]} models`;
}

/** Switches to Sealed the way the toggle does, its questions included; undefined when the gateway's owner rules it out. */
export function switchToSealed(control: PrivacyControl): (() => void) | undefined {
  const mode: GatewayPrivacyMode = 'sealed';
  if (control.disabled || control.current === mode || !privacyCovers(mode, control.floor)) return undefined;
  return () => control.select(mode);
}

/** Why the model doesn't answer in the mode that is on, and the ways on. Nothing changes until one is pressed. */
export function TeeGuidance({ gap, model, onSwitchToSealed, onBrowse }: TeeGuidanceProps) {
  return (
    <div className={styles.teeGuidance} role="note">
      <span className={styles.teeGuidanceDot} aria-hidden="true" />
      <div>
        <p>{teeGapText(gap, model)}</p>
        <div className={styles.teeGuidanceActions}>
          {sealedWouldAnswer(gap) && onSwitchToSealed ? <button type="button" onClick={onSwitchToSealed}>{SWITCH_TO_SEALED}</button> : null}
          {onBrowse ? <button type="button" onClick={onBrowse}>{browseLabel(gap.level)}</button> : null}
        </div>
      </div>
    </div>
  );
}
