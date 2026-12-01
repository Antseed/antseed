import {useEffect, useRef, type JSX} from 'react';
import clsx from 'clsx';
import styles from './LinkField.module.css';

/** A link to copy by hand, for when neither sharing nor the clipboard worked (useShare's `manual`): shown selected, ready to copy. */
export function LinkField({url, className}: {url: string; className?: string}): JSX.Element {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [url]);
  return (
    <input
      ref={field}
      className={clsx(styles.field, className)}
      type="text"
      readOnly
      value={url}
      aria-label="Link to copy"
      onFocus={(e) => e.currentTarget.select()}
    />
  );
}
