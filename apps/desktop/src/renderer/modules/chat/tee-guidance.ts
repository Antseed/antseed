/**
 * Why nobody answers under Sealed or Private, in plain words. It only explains:
 * the mode changes when the user presses a button, never on its own.
 */
import type { ChatModel, ChatRoutePreview, GatewayPrivacyMode, TeePolicyBlock } from '../../types/bridge';
import { teeTierSatisfies, type TeeTier } from '@antseed/node/tee-status';
import { PRIVACY_NAMES } from '../../../shared/privacy-mode.js';

/**
 * A model none of whose sellers meets the mode in effect, the best one the policy would otherwise allow offers, and every host those sellers send prompts to.
 * `pinned`: it is about the seller the chat is pinned to alone; `othersAnswer` when the policy allows another one in this mode.
 */
export type TeeGap = { level: 'sealed' | 'private'; available: TeeTier; upstreams: string[]; pinned?: { othersAnswer: boolean } };

/** The gap a route preview shows for the mode in effect, or null when some seller (the pinned one, with a pin) meets it. */
export function teeGapFromPreview(preview: ChatRoutePreview | null, mode: GatewayPrivacyMode, pinnedPeerId: string | null = null): TeeGap | null {
  if (preview && pinnedPeerId) {
    // The gateway refuses a pin that misses the level, whatever the model's other sellers offer.
    const gap = teeGapFromPreview({ ...preview, candidates: preview.candidates.filter((candidate) => candidate.peerId === pinnedPeerId) }, mode);
    return gap && { ...gap, pinned: { othersAnswer: preview.candidates.some((candidate) => candidate.eligible) } };
  }
  if (mode === 'anonymous' || !preview || !preview.modelAllowed || preview.candidates.length === 0) return null;
  const tierOf = (candidate: ChatRoutePreview['candidates'][number]): TeeTier => candidate.teeTier ?? 'none';
  // One that meets the level but is left out for another reason isn't a TEE gap.
  if (preview.candidates.some((candidate) => candidate.eligible || teeTierSatisfies(tierOf(candidate), mode))) return null;
  // A Sealed seller another rule leaves out as well wouldn't answer under Sealed either.
  const sealed = preview.candidates.filter((candidate) => tierOf(candidate) === 'sealed' && candidate.teeOnly === true);
  const available: TeeTier = sealed.length > 0 ? 'sealed' : 'none';
  const upstreams = sealed.flatMap((candidate) => candidate.teeUpstreams ?? []);
  return { level: mode, available, upstreams: [...new Set(upstreams)] };
}

/** `pinned`: the request went to one seller alone (see `TeeGap`). */
export function teeGapFromBlock(block: TeePolicyBlock, pinned?: TeeGap['pinned']): TeeGap {
  return { level: block.teeLevel, available: block.availableTier, upstreams: block.upstreams, ...(pinned ? { pinned } : {}) };
}

/** Whether every TEE seller of a model stops at Sealed: none has a verified TEE behind it. */
export function sealedOnly(model: Pick<ChatModel, 'teeHasSealed' | 'teeHasPrivate'> | null | undefined): boolean {
  return model?.teeHasSealed === true && model.teeHasPrivate !== true;
}

/** Whether loosening Private to Sealed would let the model answer. */
export function sealedWouldAnswer(gap: TeeGap): boolean {
  return gap.level === 'private' && gap.available === 'sealed';
}

/** `sent`: part of the request may have gone out before the gap stopped it. */
export function teeGapText(gap: TeeGap, model: string, sent = false): string {
  const name = PRIVACY_NAMES[gap.level];
  const hosts = gap.upstreams.length > 0 ? gap.upstreams.join(' or ') : 'an approved provider';
  if (gap.pinned) {
    const { othersAnswer } = gap.pinned;
    const sealed = sealedWouldAnswer(gap) ? ` In ${PRIVACY_NAMES.sealed} it sends prompts to ${hosts}, which receives them in plain text.` : '';
    return `The pinned seller doesn't offer ${model} with ${name} right now, so nothing ${sent ? 'more ' : ''}is sent.${sealed} `
      + (othersAnswer ? `Another seller offers it with ${name}: pick that one or Auto.` : 'Pick another model or mode.');
  }
  if (!sealedWouldAnswer(gap)) return `No seller offers ${model} with ${name} right now, so nothing ${sent ? 'more ' : ''}is sent. Pick another model or mode.`;
  return `No seller offers ${model} with ${name} right now. Its verified ${PRIVACY_NAMES.sealed} sellers send prompts to ${hosts}, which receives them in plain text.`;
}

/** What became of a request its TEE level stopped, and why. */
export function teeNoticeText(block: TeePolicyBlock, model: string, pinned?: TeeGap['pinned']): string {
  const sent = block.promptSent === true;
  return `${sent ? 'Stopped partway. Your message may already have been sent in an earlier step.' : 'Not sent.'} ${teeGapText(teeGapFromBlock(block, pinned), model, sent)}`;
}
