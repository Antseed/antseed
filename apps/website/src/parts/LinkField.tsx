import {useEffect, useRef, type JSX} from 'react';
import styles from './LinkField.module.css';

/** A read-only URL field that focuses and selects the link for manual copying (useShare's `manual`). */
export function LinkField({url}: {url: string}): JSX.Element {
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
      aria-label="Link to copy"
      onFocus={(e) => e.currentTarget.select()}
    />
  );
}
