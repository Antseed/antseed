import { useEffect, useRef, useState } from 'react';
import styles from './ChatBoxAnt.module.scss';
import { SLOW_AFTER_MS, SLOW_MESSAGE } from './WalkingAnt';

export type AntFace = 'idle' | 'listen' | 'think' | 'route' | 'happy' | 'oops';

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
export type HappyWatch = { answering: boolean; sending: boolean; replyCompletionVersion: number };

/**
 * How the move from `prev` to `next` changes the happy face: true brings it,
 * false ends it, null leaves it. In the main chat the reply starting brings
 * it. With `thinksUntilDone` the agent keeps working after that, so a reply
 * finishing brings it, and a new request (a queued message sent as soon as
 * the last one finished) ends it.
 */
export function happyChange(prev: HappyWatch, next: HappyWatch, thinksUntilDone: boolean): boolean | null {
  if (!thinksUntilDone) return next.answering && !prev.answering ? true : null;
  if (next.sending && !prev.sending) return false;
  return next.replyCompletionVersion > prev.replyCompletionVersion ? true : null;
}

/**
 * The face for what the chat is doing. With `thinksUntilDone` the ant is the
 * only sign of work, so a request in flight comes first: before the last
 * reply's happy face (the next turn shows its thinking at once) and before a
 * warning that doesn't stop it. A request that fails ends, so its worried face
 * still shows. The main chat's order is unchanged.
 */
export function pickFace({ oops, happy, sending, answering, routing, typing, thinksUntilDone }: {
  oops: boolean;
  happy: boolean;
  sending: boolean;
  answering: boolean;
  routing: boolean;
  typing: boolean;
  thinksUntilDone: boolean;
}): AntFace {
  const waiting = sending && !answering;
  const workingFace = waiting && routing ? 'route' : 'think';
  if (thinksUntilDone && sending) return workingFace;
  if (oops) return 'oops';
  if (happy) return 'happy';
  if (waiting) return workingFace;
  return typing ? 'listen' : 'idle';
}

/** Whether a wait on the provider that began at `waitStartedAt` has lasted long enough to say so. */
export function isProviderSlow(waitStartedAt: number | null, now: number): boolean {
  return waitStartedAt !== null && now - waitStartedAt >= SLOW_AFTER_MS;
}

/**
 * True once the request has waited `SLOW_AFTER_MS` on its provider with no
 * output (`waitStartedAt`, null when it isn't waiting), as the walking ant's
 * note does. A new wait, like the next agent turn's, starts over.
 */
export function useProviderSlow(waitStartedAt: number | null): boolean {
  const [slowWait, setSlowWait] = useState(() => (isProviderSlow(waitStartedAt, Date.now()) ? waitStartedAt : null));
  useEffect(() => {
    if (waitStartedAt === null) return undefined;
    const timer = window.setTimeout(() => setSlowWait(waitStartedAt), Math.max(0, waitStartedAt + SLOW_AFTER_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [waitStartedAt]);
  return waitStartedAt !== null && slowWait === waitStartedAt;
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
  providerSlow = false,
  replyCompletionVersion = 0,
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
  /** The provider has sent nothing for a while (`useProviderSlow`): while the ant thinks, it says so in place of the step. */
  providerSlow?: boolean;
  /** Advances when a request in the open chat finishes with a reply; with `thinksUntilDone` the ant looks happy when it does. */
  replyCompletionVersion?: number;
}) {
  const [routing, setRouting] = useState(false);
  const [happy, setHappy] = useState(false);
  const [oops, setOops] = useState(false);
  // Replies finished before the ant appeared are old news: only a new one makes it happy.
  const watched = useRef<HappyWatch>({ answering: false, sending: false, replyCompletionVersion });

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
    const next = { answering, sending, replyCompletionVersion };
    const change = happyChange(watched.current, next, thinksUntilDone);
    if (change !== null) setHappy(change);
    watched.current = next;
  }, [answering, sending, replyCompletionVersion, thinksUntilDone]);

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

  const face = pickFace({ oops, happy, sending, answering, routing, typing, thinksUntilDone });

  const who = privateMode ? 'The Antseed ant, in sunglasses,' : 'The Antseed ant';
  const thinking = face === 'think' || face === 'route';
  const phase = !thinking ? null : providerSlow ? SLOW_MESSAGE : phaseLabel ? `${phaseLabel}...` : null;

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
