import type {JSX} from 'react';
import {SOCIAL_LINKS} from './links';

/** The social links as icons, each carrying `className`: the footer's row and the nav's actions lay them out. */
export default function SocialLinks({className}: {className?: string}): JSX.Element {
  return (
    <>
      {SOCIAL_LINKS.map(({label, href, viewBox, path}) => (
        <a key={href} href={href} aria-label={label} title={label} className={className} target="_blank" rel="noopener noreferrer">
          <svg width="18" height="18" viewBox={viewBox} fill="currentColor" aria-hidden="true"><path d={path} /></svg>
        </a>
      ))}
    </>
  );
}
