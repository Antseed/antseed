/**
 * The last check before a chat or image request leaves the desktop. The
 * renderer decides which mode a request needs when it dispatches it, but a
 * privacy switch can still be reaching the gateway, or land after that
 * decision. The request waits for the switch, then goes out only if the mode in
 * effect is at least as private as it needs.
 */
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';
import type { OutgoingPrivacy } from '../../shared/chat-gateway-types.js';
import { historyNeeds, historyPrivacy, PRIVACY_NAMES, privacyCovers, strictestPrivacy } from '../../shared/privacy-mode.js';

export type PrivacyGate = {
  /** Settles once no privacy switch is being applied. */
  whenSettled: () => Promise<void>;
  /** The mode routing follows now; null when the app doesn't own the policy (a remote gateway). */
  mode: () => GatewayPrivacyMode | null;
};

export function privacyRequiredError(needed: GatewayPrivacyMode): string {
  const name = PRIVACY_NAMES[needed];
  return `${name} turned off before this was sent, and this chat went out in ${name}. Switch back to ${name}, or start a new chat.`;
}

export function remotePrivacyError(needed: GatewayPrivacyMode): string {
  return `This chat went out in ${PRIVACY_NAMES[needed]}, and a remote gateway can't be confirmed to keep it there. Start a new chat.`;
}

/**
 * Null when the request may go out; otherwise why it may not. A request that
 * needs a TEE level fails closed on a remote gateway (mode null): the app can't
 * confirm that gateway honors it, and an older one ignores it.
 */
export async function passPrivacyGate(gate: PrivacyGate | undefined, needed: GatewayPrivacyMode): Promise<string | null> {
  if (!gate) return null;
  await gate.whenSettled();
  if (needed === 'anonymous') return null;
  const mode = gate.mode();
  if (mode === null) return remotePrivacyError(needed);
  return privacyCovers(mode, needed) ? null : privacyRequiredError(needed);
}

/**
 * The least private mode a request on this chat may go out in: what the caller
 * asks for, or what the chat's replies went out under unless the user chose to
 * carry them into a looser mode. Read from the saved chat, so a caller that
 * knows nothing of its history (the Telegram bridge) can't loosen it.
 */
export function requiredPrivacy(options: OutgoingPrivacy, messages: ReadonlyArray<{ meta?: unknown }>): GatewayPrivacyMode {
  return strictestPrivacy(options.requirePrivacy ?? 'anonymous', historyNeeds(historyPrivacy(messages), options.historyAllowedIn));
}
