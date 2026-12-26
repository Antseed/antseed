import {useEffect, useRef, type JSX} from 'react';
import {trackSkillCopy} from '../lib/analytics';
import styles from './CopyField.module.css';

/** A read-only field that focuses and selects text for copying by hand: a link (useShare's `manual`), or a command, named by `label`.
 *  A copy of the whole setup prompt is counted, as the copy buttons' are (useCopy). */
export function CopyField({value, label = 'Link to copy'}: {value: string; label?: string}): JSX.Element {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [value]);
  return (
    <input
      ref={field}
      className={styles.field}
      type="text"
      readOnly
      value={value}
      aria-label={label}
      onCopy={({currentTarget: f}) => {
        // a part of it is not the prompt
        if (f.selectionStart === 0 && f.selectionEnd === value.length) trackSkillCopy(value);
      }}
      onFocus={(e) => e.currentTarget.select()}
    />
  );
}
