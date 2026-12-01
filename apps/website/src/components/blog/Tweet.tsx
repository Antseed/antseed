import {useEffect, type CSSProperties, type ReactNode} from 'react';

const WIDGETS_SRC = 'https://platform.twitter.com/widgets.js';

type XWindow = Window & {twttr?: {widgets?: {load: () => void}}};

// One widgets.js per page. When it runs, it renders every embed already on the page,
// so an embed that mounts while the script is still loading waits for it instead of adding another.
function loadXWidgets(): void {
  const widgets = (window as XWindow).twttr?.widgets;
  if (widgets) {
    widgets.load();
    return;
  }
  if (document.querySelector(`script[src="${WIDGETS_SRC}"]`)) return;
  const script = document.createElement('script');
  script.src = WIDGETS_SRC;
  script.async = true;
  document.body.appendChild(script);
}

type TweetProps = {style?: CSSProperties} & (
  | {url: string; label: string; children?: never}
  | {children: ReactNode; url?: never; label?: never}
);

/**
 * A post on X. X's script swaps the blockquote for the live post. Until then, or where the script is
 * blocked, readers see a link to the post (`url`, `label`), or the post's own markup when `children` is given.
 */
export function Tweet({url, label, style, children}: TweetProps) {
  useEffect(loadXWidgets, []);
  return (
    <blockquote className="twitter-tweet" data-dnt="true" style={style}>
      {children ?? <a href={url}>{label}</a>}
    </blockquote>
  );
}
