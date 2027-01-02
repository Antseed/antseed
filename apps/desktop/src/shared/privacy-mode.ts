/**
 * The three privacy modes, least private first, and how each one reads from a
 * key's routing policy, the saved settings and a saved reply. Anything written
 * before the modes were split says only "TEE sellers", which is Sealed: it is
 * never read as Private, since nothing checked the model provider then.
 */
import { effectiveTeeLevel, teeTierSatisfies, type TeeRequirement } from '@antseed/node/tee-status';
import type { HistoryConsent, TeePolicyBlock } from './chat-gateway-types.js';
import type { GatewayPrivacyMode } from './gateway-types.js';

export const PRIVACY_NAMES: Record<GatewayPrivacyMode, string> = {
  anonymous: 'Anonymous',
  sealed: 'Sealed (TEE)',
  private: 'Private (TEE)',
};

export function isPrivacyMode(value: unknown): value is GatewayPrivacyMode {
  return typeof value === 'string' && Object.hasOwn(PRIVACY_NAMES, value);
}

/** Whether what needs `needed` may go out under `mode`. */
export function privacyCovers(mode: GatewayPrivacyMode, needed: GatewayPrivacyMode): boolean {
  return teeTierSatisfies(teeRequirement(mode), teeRequirement(needed));
}

const stricter = (one: GatewayPrivacyMode, other: GatewayPrivacyMode): GatewayPrivacyMode => (privacyCovers(one, other) ? one : other);

export function strictestPrivacy(...modes: GatewayPrivacyMode[]): GatewayPrivacyMode {
  return modes.reduce(stricter, 'anonymous');
}

/** The TEE level a mode asks sellers for. */
export function teeRequirement(mode: GatewayPrivacyMode | null | undefined): TeeRequirement {
  return mode === 'private' || mode === 'sealed' ? mode : 'none';
}

/** The mode a routing policy amounts to. */
export function privacyFromPolicy(policy: Record<string, unknown> | null | undefined): GatewayPrivacyMode {
  const level = effectiveTeeLevel(policy);
  return level === 'none' ? 'anonymous' : level;
}

/** Marks a settings file saved since the modes were split; without it, a saved "private" meant any TEE seller. */
export const PRIVACY_SETTINGS_VERSION = 2;

export function savedPrivacyMode(raw: { privacy?: unknown; privacyVersion?: unknown }): GatewayPrivacyMode {
  if (raw.privacy === 'private') return raw.privacyVersion === PRIVACY_SETTINGS_VERSION ? 'private' : 'sealed';
  return raw.privacy === 'sealed' ? 'sealed' : 'anonymous';
}

/**
 * How a reply remembers the mode it went out under. `privacy` keeps its old two
 * values, so an older desktop still holds the chat back from Anonymous.
 */
export type ReplyPrivacy = { privacy?: 'anonymous' | 'private'; teeLevel?: 'sealed' | 'private' };

export function replyPrivacy(mode: GatewayPrivacyMode | null): ReplyPrivacy {
  if (mode === null) return {};
  return mode === 'anonymous' ? { privacy: 'anonymous' } : { privacy: 'private', teeLevel: mode };
}

/** The mode a saved reply went out under; null when it doesn't say (a remote gateway, or an older desktop). */
export function privacyOfReply(meta: unknown): GatewayPrivacyMode | null {
  const { privacy, teeLevel } = (meta ?? {}) as { privacy?: unknown; teeLevel?: unknown };
  if (privacy === 'private') return teeLevel === 'private' ? 'private' : 'sealed';
  return privacy === 'anonymous' ? 'anonymous' : null;
}

/** What tells each reply from any other of its chat, the same on screen and saved: one id, or one per turn for turns shown as one message. Empty when it doesn't say. */
export function replyIdsOf(meta: unknown): string[] {
  const { replyId, replyIds } = (meta ?? {}) as { replyId?: unknown; replyIds?: string[] };
  return replyIds ?? (typeof replyId === 'string' && replyId ? [replyId] : []);
}

/** The meta of a run's turns shown as one message: the latest turn's, with the ids of them all. */
export function mergeReplyMeta<T extends object>(shown: T | undefined, next: T | undefined): T {
  const replyIds = [...new Set([...replyIdsOf(shown), ...replyIdsOf(next)])];
  return { ...shown, ...next, ...(replyIds.length > 1 ? { replyIds } : {}) } as T;
}

/** The strictest mode any of a chat's replies went out under: what its history needs. */
export function historyPrivacy(messages: ReadonlyArray<{ meta?: unknown }>): GatewayPrivacyMode {
  return messages.reduce<GatewayPrivacyMode>((strictest, message) => stricter(strictest, privacyOfReply(message.meta) ?? 'anonymous'), 'anonymous');
}

/** Whether the prompt was refused under its TEE level before any of it went out, so the chat's history is no more private than before. */
export function refusedUnsent(stop: { teeBlock?: TeePolicyBlock } | undefined): boolean {
  return stop?.teeBlock !== undefined && stop.teeBlock.promptSent !== true;
}

/**
 * What a chat's history needs once the user has agreed to carry it on: the
 * mode they agreed to, and no less private one, for the replies they were
 * shown then; any other reply its own. `remembered`: the mode the chat
 * is known to have gone out in, whatever its replies say.
 */
export function historyNeeds(
  messages: ReadonlyArray<{ meta?: unknown }>,
  consent: HistoryConsent | undefined,
  remembered: GatewayPrivacyMode = 'anonymous',
): GatewayPrivacyMode {
  const agreed = new Set(consent?.replies);
  const covered = ({ meta }: { meta?: unknown }): boolean => replyIdsOf(meta).length > 0 && replyIdsOf(meta).every((id) => agreed.has(id));
  let shown = remembered;
  let others: GatewayPrivacyMode = 'anonymous';
  for (const message of messages) {
    const mode = privacyOfReply(message.meta) ?? 'anonymous';
    if (covered(message)) shown = stricter(shown, mode);
    else others = stricter(others, mode);
  }
  return strictestPrivacy(consent && privacyCovers(shown, consent.mode) ? consent.mode : shown, others);
}
