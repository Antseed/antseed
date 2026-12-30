import { useEffect, useState, useSyncExternalStore } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Tick02Icon } from '@hugeicons/core-free-icons';
import { Button, Modal, Segmented } from '@antseed/ui';
import type { ChatModel, GatewayPrivacyMode } from '../../../types/bridge';
import type { PrivacySwitchChoice } from '../../../modules/chat/controller';
import { defaultStorage } from '../../../modules/app/local-storage-flag';
import { appsResource, privacyResource, requestPrivacyMode, usePrivacySwitch } from '../../../modules/app/vpr-resources';
import { useCachedResource } from '../../../modules/app/cached-resource';
import { useUiSelector } from '../../hooks/useUiSelector';
import { chatHistoryPrivacy, openChatLoaded } from '../../../modules/chat/private-history';
import { PRIVACY_NAMES, privacyCovers } from '../../../../shared/privacy-mode.js';
import styles from './PrivacyToggle.module.scss';


const PRIVACY_SCOPE_HINT = 'This applies to the chat and every app connected through Antseed.';

/** The mode's look: its toggle icon, its style while in effect and its badge. */
const LOOK: Record<GatewayPrivacyMode, { icon: string; active: string; badge: string }> = {
  anonymous: { icon: styles.iconAnonymous, active: styles.activeAnonymous, badge: styles.badgeAnonymous },
  sealed: { icon: styles.iconSealed, active: styles.activeSealed, badge: styles.badgeSealed },
  private: { icon: styles.iconPrivate, active: styles.activePrivate, badge: styles.badgePrivate },
};

type PrivacyOption = { mode: GatewayPrivacyMode; description: string };

const OPTIONS: PrivacyOption[] = [
  {
    mode: 'anonymous',
    description: 'Providers never see your name or email, only an anonymous address. Every model is open to you.',
  },
  {
    mode: 'sealed',
    description: 'The seller runs on sealed hardware (a TEE), checked before anything is sent, and forwards your chat straight to an approved model provider, such as the model’s own lab. That provider receives it in plain text, under its own terms.',
  },
  {
    mode: 'private',
    description: 'The seller and the model provider behind it both run on sealed hardware (TEEs), checked before anything is sent. Fewer models for now, mostly open ones.',
  },
];

function optionFor(mode: GatewayPrivacyMode): PrivacyOption {
  return OPTIONS.find((option) => option.mode === mode)!;
}

function optionHint(option: PrivacyOption): string {
  return `${option.description} ${PRIVACY_SCOPE_HINT}`;
}

/** While a switch reaches the chat's key and each connected app's, it isn't in effect yet. */
export function pendingHint(mode: GatewayPrivacyMode): string {
  return mode === 'anonymous'
    ? 'Switching to Anonymous for the chat and every connected app…'
    : `Turning on ${PRIVACY_NAMES[mode]} for the chat and every connected app… Until it’s on, apps may still reach other sellers.`;
}

export type PrivacyControl = {
  current: GatewayPrivacyMode;
  /**
   * The mode being applied to the chat's key and every connected app's, not
   * yet in effect everywhere; null once the gateway has confirmed it.
   */
  pending: GatewayPrivacyMode | null;
  /** Nothing can be chosen: the mode or the open chat's history isn't known yet, or a remote gateway sets it. */
  disabled: boolean;
  /** The least private mode the gateway's owner allows: anything looser can't be chosen. */
  floor: GatewayPrivacyMode;
  error: string | null;
  hint: string | undefined;
  select: (mode: GatewayPrivacyMode) => void;
};

// ---------------------------------------------------------------------------
// A switch that needs the user's say first: the one-time explainer, or a chat
// whose history would go out in a less private mode than before. One dialog, shown by
// <PrivacySwitchDialog /> in the shell, whichever toggle asked.

type PendingSwitch = {
  mode: GatewayPrivacyMode;
  explain: boolean;
  /** The stricter mode the open chat went out in, when the switch would loosen it. */
  history: GatewayPrivacyMode | null;
  /** The chat open when the warning was raised. */
  conversationId: string | null;
  apply: (choice: PrivacySwitchChoice) => void;
};

let pendingSwitch: PendingSwitch | null = null;
const pendingListeners = new Set<() => void>();

function setPendingSwitch(next: PendingSwitch | null): void {
  pendingSwitch = next;
  for (const listener of pendingListeners) listener();
}

function usePendingSwitch(): PendingSwitch | null {
  return useSyncExternalStore(
    (listener) => { pendingListeners.add(listener); return () => { pendingListeners.delete(listener); }; },
    () => pendingSwitch,
    () => pendingSwitch,
  );
}

/** Which modes were explained. A new key: the old one was set before Private was split in two. */
const SWITCH_EXPLAINED_KEY = 'antseed:privacyModesExplained';

function explainedModes(): string[] {
  try {
    const parsed: unknown = JSON.parse(defaultStorage()?.getItem(SWITCH_EXPLAINED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((mode): mode is string => typeof mode === 'string') : [];
  } catch {
    return [];
  }
}

function markSwitchExplained(mode: GatewayPrivacyMode): void {
  try {
    defaultStorage()?.setItem(SWITCH_EXPLAINED_KEY, JSON.stringify([...new Set([...explainedModes(), mode])]));
  } catch {
    // Storage unavailable; the explainer shows again next time.
  }
}

/** The strictest mode a prompt in the open chat went out under (whether or not it got an answer). Only holds once that chat is loaded. */
function useOpenChatHistory(): GatewayPrivacyMode {
  return useUiSelector((state) => (state.chatActiveConversation === null
    ? 'anonymous'
    : chatHistoryPrivacy(state.chatActiveConversation, state.chatPrivacyByConversation, state.chatMessages as Array<{ meta?: unknown }>)));
}

/** What a switch to `mode` must ask first; null when it can just happen. */
export function switchQuestion(
  mode: GatewayPrivacyMode,
  history: GatewayPrivacyMode,
  explained: readonly string[],
): { explain: boolean; history: GatewayPrivacyMode | null } | null {
  const explain = !explained.includes(mode);
  const loosens = !privacyCovers(mode, history);
  return explain || loosens ? { explain, history: loosens ? history : null } : null;
}

/**
 * Anonymous / Sealed / Private: the last two add a TEE level to the desktop
 * key's routing policy, so the chat and every app on that key route only to
 * sellers that meet it. The open chat stays open. The first switch to a mode
 * explains it, and one that would loosen what the open chat went out in asks
 * first.
 */
export function usePrivacyControl(onChange?: (mode: GatewayPrivacyMode, choice: PrivacySwitchChoice) => void): PrivacyControl {
  const privacy = useCachedResource(privacyResource);
  const { error, switching, target } = usePrivacySwitch();
  const history = useOpenChatHistory();
  const openChat = useUiSelector((state) => state.chatActiveConversation);
  // Until the open chat is loaded, the messages on screen are another chat's, and so would be the warning.
  const chatLoaded = useUiSelector(openChatLoaded);
  const current = privacy.data?.mode ?? 'anonymous';
  const editable = privacy.data?.editable !== false;
  const floor = privacy.data?.requiredAbove ? privacy.data.requiredMode ?? 'sealed' : 'anonymous';

  function select(mode: GatewayPrivacyMode): void {
    if (mode === current || !editable || !chatLoaded || !privacyCovers(mode, floor)) return;
    const apply = (choice: PrivacySwitchChoice): void => {
      onChange?.(mode, choice);
      void requestPrivacyMode(mode);
    };
    const question = switchQuestion(mode, history, explainedModes());
    if (!question) {
      apply({});
      return;
    }
    setPendingSwitch({ mode, ...question, conversationId: openChat, apply });
  }

  // Pending until the gateway confirms, error or not: a failed write whose
  // readback also failed leaves the mode unknown, never in effect.
  const pending = switching && target ? target : null;
  const hint = error
    ?? (pending ? pendingHint(pending)
      : !editable ? 'Your remote gateway sets its routing policy in its console.'
      : `${optionHint(optionFor(current))}${floor === 'anonymous' ? '' : ` ${floorHint(floor)}`}`);

  // Until the gateway has said which mode it is in, there is nothing to switch.
  return { current, pending, disabled: !privacy.data || !editable || !chatLoaded, floor, error, hint, select };
}

function floorHint(floor: GatewayPrivacyMode): string {
  return `Your gateway requires ${PRIVACY_NAMES[floor]}${floor === 'private' ? '' : ' or stricter'} for this key.`;
}

export function PrivacyToggle({ control, size = 'regular' }: { control: PrivacyControl; size?: 'regular' | 'small' }) {
  return (
    <Segmented<GatewayPrivacyMode>
      bare
      label="Privacy"
      value={control.current}
      onChange={control.select}
      className={`${styles.segment}${size === 'small' ? ` ${styles.segmentSmall}` : ''}`}
      // A mode still being applied shows as pending, not in effect.
      itemClassName={(mode, selected) => `${styles.option}${selected
        ? ` ${control.pending === mode ? styles.pending : LOOK[mode].active}`
        : ''}${privacyCovers(mode, control.floor) ? '' : ` ${styles.ruledOut}`}`}
      options={OPTIONS.map((option) => {
        const belowFloor = !privacyCovers(option.mode, control.floor);
        return {
          value: option.mode,
          disabled: control.disabled || belowFloor,
          title: belowFloor ? floorHint(control.floor) : optionHint(option),
          label: (
            <>
              <span className={`${styles.icon} ${LOOK[option.mode].icon}`} aria-hidden="true" />
              {PRIVACY_NAMES[option.mode]}
            </>
          ),
        };
      })}
    />
  );
}

const NOTE_SEEN_KEY = 'antseed:privacyNoteSeen';
const REMINDER_MS = 6_000;

type NoteSeen = Partial<Record<GatewayPrivacyMode, boolean>>;

function readNoteSeen(): NoteSeen {
  try {
    const raw = defaultStorage()?.getItem(NOTE_SEEN_KEY);
    return raw ? JSON.parse(raw) as NoteSeen : {};
  } catch {
    return {};
  }
}

function saveNoteSeen(seen: NoteSeen): void {
  try {
    defaultStorage()?.setItem(NOTE_SEEN_KEY, JSON.stringify(seen));
  } catch {
    // Storage unavailable; the note shows again next launch.
  }
}

/**
 * The mode's explanation (or a save error) as a glass note with the mode's
 * badge. "Got it" hides it per mode; after that it comes back for a few
 * seconds whenever `switches` counts a new switch.
 */
export function PrivacyNote({ control, className, switches = 0, plain = false }: {
  control: PrivacyControl;
  className?: string;
  /** Bumped by the caller on each switch the user makes. */
  switches?: number;
  /** No badge or mode name: for a spot that already shows the toggle. */
  plain?: boolean;
}) {
  const [seen, setSeen] = useState(readNoteSeen);
  const [reminding, setReminding] = useState(false);
  useEffect(() => {
    if (switches === 0) return;
    setReminding(true);
    const timer = window.setTimeout(() => setReminding(false), REMINDER_MS);
    return () => window.clearTimeout(timer);
  }, [switches]);

  if (!control.hint) return null;
  // A mode still being applied isn't in effect: no TEE styling until it is,
  // and the note stays up so the user knows apps aren't covered yet.
  const pending = control.pending !== null;
  const inEffect = pending ? 'anonymous' : control.current;
  const dismissed = seen[control.current] === true;
  if (dismissed && !reminding && !control.error && !pending) return null;

  function dismiss(): void {
    const next = { ...seen, [control.current]: true };
    setSeen(next);
    setReminding(false);
    saveNoteSeen(next);
  }

  return (
    <div
      aria-busy={pending || undefined}
      className={`${styles.note}${inEffect === 'anonymous' ? '' : ` ${styles.notePrivate}`}${plain ? ` ${styles.notePlain}` : ''}${dismissed && !control.error && !pending ? ` ${styles.noteReminder}` : ''}${className ? ` ${className}` : ''}`}
    >
      {plain ? null : <span className={`${styles.badge} ${LOOK[inEffect].badge}`} aria-hidden="true" />}
      <p className={styles.noteText} role={control.error ? 'alert' : undefined}>
        {plain || pending ? null : <><b>{PRIVACY_NAMES[inEffect]}.</b>{' '}</>}
        {control.hint}
      </p>
      {!control.error && !dismissed && !pending ? (
        <button
          type="button"
          className={styles.noteDismiss}
          onClick={dismiss}
          title="Hide this note. It comes back for a moment when you switch."
        >
          <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={2.2} />
          Got it
        </button>
      ) : null}
    </div>
  );
}

/** Names of the apps connected through the gateway, for saying what a switch reaches. */
function useConnectedAppNames(): string[] {
  const apps = useCachedResource(appsResource).data ?? [];
  return apps.filter((app) => app.connected).map((app) => app.displayName);
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** What happens to a chat's history when it carries on in a less private mode. */
export function looserHistoryText(mode: GatewayPrivacyMode): string {
  return mode === 'sealed'
    ? `Carrying on here in ${PRIVACY_NAMES.sealed} sends its history to a model provider that isn’t attested, in plain text.`
    : `Carrying on here in ${PRIVACY_NAMES[mode]} sends its history to providers that don’t run in a TEE.`;
}

/** The dialog a switch waits on; rendered once, in the shell. */
export function PrivacySwitchDialog() {
  const pending = usePendingSwitch();
  const apps = useConnectedAppNames();
  const openChat = useUiSelector((state) => state.chatActiveConversation);
  const chatLoaded = useUiSelector(openChatLoaded);
  if (!pending) return null;
  // The warning was about one chat: once another is open, or this one is being read again, it no longer applies.
  const chatChanged = pending.history !== null && (pending.conversationId !== openChat || !chatLoaded);
  const label = PRIVACY_NAMES[pending.mode];

  function finish(choice: PrivacySwitchChoice | null): void {
    const current = pending;
    setPendingSwitch(null);
    if (!current || !choice) return;
    if (current.explain) markSwitchExplained(current.mode);
    if (chatChanged) return;
    current.apply(current.history ? { ...choice, conversationId: current.conversationId } : choice);
  }

  const reach = apps.length > 0
    ? `the chat and ${listNames(apps)}`
    : 'the chat and every app you connect through Antseed';

  // Three buttons need the wider dialog to stay on one row.
  const footer = pending.history ? (
    <>
      <Button variant="ghost" onClick={() => finish(null)}>Cancel</Button>
      <Button variant="outline" disabled={chatChanged} onClick={() => finish({ keepPrivateHistory: true })}>Keep this chat</Button>
      <Button variant="primary" disabled={chatChanged} onClick={() => finish({ newChat: true })}>Start a new chat</Button>
    </>
  ) : (
    <>
      <Button variant="ghost" onClick={() => finish(null)}>Cancel</Button>
      <Button variant="primary" onClick={() => finish({})}>Switch to {label}</Button>
    </>
  );

  return (
    <Modal isOpen onClose={() => finish(null)} title={`Switch to ${label}?`} size={pending.history ? 'md' : 'sm'} footer={footer}>
      <div className={styles.switchDialog}>
        {pending.explain ? (
          <>
            <p>{optionFor(pending.mode).description}</p>
            <p>Applies to {reach}.</p>
          </>
        ) : null}
        {pending.history ? (
          <p>
            <b>This chat was sent in {PRIVACY_NAMES[pending.history]}.</b> {looserHistoryText(pending.mode)}
            {' '}Start a new chat to keep it as it is.
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

const DIVIDER_TEXT: Record<GatewayPrivacyMode, string> = {
  anonymous: 'any seller can answer; they see an anonymous address',
  sealed: 'only sellers on sealed hardware (TEE) answer; their model provider receives plain text',
  private: 'only sellers whose model provider runs on sealed hardware (TEE) too answer',
};

/**
 * A line in the conversation where its replies changed from one privacy mode
 * to another, or where the next one will, after a switch.
 */
export function PrivacyDivider({ mode, model, pending = false }: { mode: GatewayPrivacyMode; model?: string | null; pending?: boolean }) {
  return (
    <div className={styles.divider} role="note">
      <span className={styles.dividerRule} aria-hidden="true" />
      <span className={styles.dividerText}>
        <span className={`${styles.badge} ${LOOK[mode].badge}`} aria-hidden="true" />
        {pending ? `Switched to ${PRIVACY_NAMES[mode]}` : `${PRIVACY_NAMES[mode]} from here`}
        {` · ${DIVIDER_TEXT[mode]}`}
        {pending && model ? ` · now ${model}` : ''}
        {pending ? ' · your connected apps too' : ''}
      </span>
      <span className={styles.dividerRule} aria-hidden="true" />
    </div>
  );
}
