import {useRef, type JSX} from 'react';
import {OS_NAMES, useDesktopDownload, type Os} from '../../../parts/DownloadButton/useDesktopDownload';
import {VersionsDialog} from './VersionsDialog';
import styles from './Versions.module.css';

const others = (os: Os) => (Object.keys(OS_NAMES) as Os[]).filter((o) => o !== os).map((o) => OS_NAMES[o]).join(' and ');

/** The line under Antseed Desktop's download: the other systems it runs on, and every build in a dialog. */
export function AllVersions(): JSX.Element {
  const {os, detected} = useDesktopDownload();
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <p className={styles.line}>
      <span>{os ? `Also on ${others(os)}.` : 'For macOS, Windows and Linux.'}</span>{' '}
      <button type="button" onClick={() => dialog.current?.showModal()}>All versions →</button>
      <VersionsDialog dialogRef={dialog} detected={detected} />
    </p>
  );
}
