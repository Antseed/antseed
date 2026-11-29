import { useEffect, useRef, useState } from 'react';
import styles from './ChatBoxAnt.module.scss';

type AntFace = 'idle' | 'listen' | 'think' | 'route' | 'happy' | 'oops';

const antUrl = (file: string) => new URL(`../../../assets/v4/ant/${file}.png`, import.meta.url).href;

const FACES: Record<AntFace, { day: string; night: string }> = {
  idle: { day: antUrl('idle'), night: antUrl('priv-night') },
  listen: { day: antUrl('listen'), night: antUrl('priv-night') },
  think: { day: antUrl('think'), night: antUrl('privThink-night') },
  route: { day: antUrl('route'), night: antUrl('privThink-night') },
  happy: { day: antUrl('happy'), night: antUrl('privHappy-night') },
  oops: { day: antUrl('oops'), night: antUrl('privOops-night') },
};

const ALT: Record<AntFace, string> = {
  idle: 'peeks over the message box',
  listen: 'is listening',
  think: 'is thinking',
  route: 'is picking a provider',
  happy: 'is happy with the answer',
  oops: 'looks worried',
};

const SPOKEN: Partial<Record<AntFace, string>> = {
  think: 'Antseed is thinking',
  route: 'Antseed is picking a provider',
  happy: 'Answer ready',
  oops: 'Something went wrong. See the note in the chat.',
};

const FACE_NAMES = Object.keys(FACES) as AntFace[];
const THINK_TO_ROUTE_MS = 1000;
const HAPPY_MS = 2000;
const OOPS_MS = 3700;

/** What the ant watches to know when to look happy. */
export type HappyWatch = { answering: boolean; repliesFinished: number };

/**
 * Whether the move from `prev` to `next` brings the happy face. In the main
 * chat it is the reply starting. With `thinksUntilDone` the agent keeps
 * working after that, so it is the request finishing with a reply instead.
 */
export function turnsHappy(prev: HappyWatch, next: HappyWatch, thinksUntilDone: boolean): boolean {
  if (thinksUntilDone) return next.repliesFinished > prev.repliesFinished;
  return next.answering && !prev.answering;
}

/**
 * The ant peeking over the chat box, reacting to what the chat is already
 * doing. Purely presentational: it reads state and never changes it.
 */
export function ChatBoxAnt({
  typing,
  sending,
  answering,
  error,
  privateMode,
  hidden = false,
  thinksUntilDone = false,
  phaseLabel = null,
  repliesFinished = 0,
}: {
  typing: boolean;
  /** A request is in flight. */
  sending: boolean;
  /** Tokens have started to arrive. */
  answering: boolean;
  error: string | null;
  privateMode: boolean;
  /** Something sits where the ant peeks, like a tool approval's buttons, or a menu is open. */
  hidden?: boolean;
  /**
   * The ant is the only sign of work, as in Studio's project chat: the agent
   * keeps working after its reply starts (tools, more words), so the ant
   * thinks until the request ends and looks happy only when it finishes.
   */
  thinksUntilDone?: boolean;
  /** A real step of the request (paying, switching mode): shown beside the ant and announced while it thinks. */
  phaseLabel?: string | null;
  /** How many requests in the open chat have finished with a reply; it going up is what `thinksUntilDone` looks happy at. */
  repliesFinished?: number;
}) {
  const [routing, setRouting] = useState(false);
  const [happy, setHappy] = useState(false);
  const [oops, setOops] = useState(false);
  // Replies finished before the ant appeared are old news: only a new one makes it happy.
  const watched = useRef<HappyWatch>({ answering: false, repliesFinished });

  const waiting = sending && !answering;
  useEffect(() => {
    if (!waiting) {
      setRouting(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setRouting(true), THINK_TO_ROUTE_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);

  useEffect(() => {
    const next = { answering, repliesFinished };
    if (turnsHappy(watched.current, next, thinksUntilDone)) setHappy(true);
    watched.current = next;
  }, [answering, repliesFinished, thinksUntilDone]);

  // Its own effect: a reply can end (or be stopped) before the timer does.
  useEffect(() => {
    if (!happy) return undefined;
    const timer = window.setTimeout(() => setHappy(false), HAPPY_MS);
    return () => window.clearTimeout(timer);
  }, [happy]);

  useEffect(() => {
    if (!error) {
      setOops(false);
      return undefined;
    }
    setOops(true);
    const timer = window.setTimeout(() => setOops(false), OOPS_MS);
    return () => window.clearTimeout(timer);
  }, [error]);

  let face: AntFace = 'idle';
  if (oops) face = 'oops';
  else if (happy) face = 'happy';
  else if (waiting) face = routing ? 'route' : 'think';
  else if (thinksUntilDone && sending) face = 'think';
  else if (typing) face = 'listen';

  const who = privateMode ? 'The Antseed ant, in sunglasses,' : 'The Antseed ant';
  const thinking = face === 'think' || face === 'route';
  const phase = thinking && phaseLabel ? `${phaseLabel}...` : null;

  return (
    <>
      <div className={`${styles.ant}${hidden ? ` ${styles.antHidden}` : ''}`} role="img" aria-label={`${who} ${ALT[face]}`}>
        <div className={styles.rise}>
          <div className={`${styles.move} ${thinking ? styles.moveThink : styles.moveBreath}`}>
            {FACE_NAMES.map((name) => (
              <img
                key={name}
                src={privateMode ? FACES[name].night : FACES[name].day}
                alt=""
                className={`${styles.face}${name === face ? ` ${styles.faceShown}` : ''}`}
              />
            ))}
          </div>
        </div>
      </div>
      {phase ? <span className={`${styles.phase}${hidden ? ` ${styles.antHidden}` : ''}`} aria-hidden="true">{phase}</span> : null}
      <span className={styles.spoken} aria-live="polite">{phase ?? SPOKEN[face] ?? ''}</span>
    </>
  );
}
