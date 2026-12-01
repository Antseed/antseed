import {Tweet} from './Tweet';
import styles from './XVideoPost.module.css';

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
    <Tweet className={styles.card}>
      <div className={styles.author}>
        <img className={styles.avatar} src="/social/x-avatar-antseed.png" alt="" width="40" height="40" />
        <div className={styles.names}>
          <div className={styles.name}>Antseed</div>
          <div className={styles.handle}>@AntSeed</div>
        </div>
      </div>
      {lines.map((line) => (
        <p key={line} className={styles.line}>{line}</p>
      ))}
      <video className={styles.video} controls playsInline preload="none" poster={poster} width="1280" height="720">
        <source src={video} type="video/mp4" />
      </video>
      {/* Inline, so the blog's link and hover colours don't restyle the date line. */}
      <a href={url} style={{color: '#536471', fontSize: '14px', textDecoration: 'none'}}>{date} · {label}</a>
    </Tweet>
  );
}
