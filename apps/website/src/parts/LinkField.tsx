import {useEffect, useRef, type JSX} from 'react';
import styles from './LinkField.module.css';

/** A read-only field that focuses and selects a link for manual copying (useShare's `manual`), or other text, named by `label`. */
export function LinkField({url, label = 'Link to copy'}: {url: string; label?: string}): JSX.Element {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [url]);
  return (
    <input
      ref={field}
      className={styles.field}
      type="text"
      readOnly
      value={url}
      aria-label={label}
      onFocus={(e) => e.currentTarget.select()}
    />
  );
}
