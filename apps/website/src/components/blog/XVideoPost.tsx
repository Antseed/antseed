import {Tweet} from './Tweet';

type XVideoPostProps = {
  url: string;
  label: string;
  lines: readonly string[];
  date: string;
  video: string;
  poster: string;
};

/**
 * An X post with a video. X's script swaps this card for the live post. Until then, or where X's script
 * is blocked, readers see the same post with its video, linked to X.
 */
export function XVideoPost({url, label, lines, date, video, poster}: XVideoPostProps) {
  return (
    <Tweet style={{maxWidth: '550px', margin: '1.5rem 0', padding: '14px 16px 12px', border: '1px solid #cfd9de', borderRadius: '12px', background: '#fff', color: '#0f1419', font: '15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'}}>
      <div style={{display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px'}}>
        <img src="/social/x-avatar-antseed.png" alt="" width="40" height="40" style={{width: '40px', height: '40px', borderRadius: '50%', margin: 0}} />
        <div style={{lineHeight: 1.2}}>
          <div style={{fontWeight: 700}}>Antseed</div>
          <div style={{color: '#536471'}}>@AntSeed</div>
        </div>
      </div>
      {lines.map((line) => (
        <p key={line} style={{margin: '0 0 6px', color: '#0f1419'}}>{line}</p>
      ))}
      <video controls playsInline preload="none" poster={poster} width="1280" height="720" style={{display: 'block', width: '100%', height: 'auto', borderRadius: '12px', margin: '10px 0'}}>
        <source src={video} type="video/mp4" />
      </video>
      <a href={url} style={{color: '#536471', fontSize: '14px', textDecoration: 'none'}}>{date} · {label}</a>
    </Tweet>
  );
}
