import {useEffect, useRef, type JSX} from 'react';
import styles from './CopyField.module.css';

/** A read-only field that focuses and selects text for copying by hand: a link (useShare's `manual`), or a command, named by `label`. `onCopy`: called when it is copied. */
export function CopyField({value, label = 'Link to copy', onCopy}: {value: string; label?: string; onCopy?: () => void}): JSX.Element {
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
      onCopy={onCopy}
      onFocus={(e) => e.currentTarget.select()}
    />
  );
}
