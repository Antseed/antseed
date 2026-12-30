/**
 * Why nobody answers under Sealed or Private, in plain words. It only explains:
 * the mode changes when the user presses a button, never on its own.
 */
import type { ChatModel, ChatRoutePreview, GatewayPrivacyMode, TeePolicyBlock } from '../../types/bridge';
import { teeTierSatisfies, type TeeTier } from '@antseed/node/tee-status';
import { PRIVACY_NAMES } from '../../../shared/privacy-mode.js';

/** A model none of whose sellers meets the mode in effect, the best one the policy would otherwise allow offers, and every host those sellers send prompts to. */
export type TeeGap = { level: 'sealed' | 'private'; available: TeeTier; upstreams: string[] };

/** The gap a route preview shows for the mode in effect, or null when some seller meets it. */
export function teeGapFromPreview(preview: ChatRoutePreview | null, mode: GatewayPrivacyMode): TeeGap | null {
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

export function teeGapFromBlock(block: TeePolicyBlock): TeeGap {
  return { level: block.teeLevel, available: block.availableTier, upstreams: block.upstreams };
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
  if (!sealedWouldAnswer(gap)) return `No seller offers ${model} with ${name} right now, so nothing ${sent ? 'more ' : ''}is sent. Pick another model or mode.`;
  const hosts = gap.upstreams.length > 0 ? gap.upstreams.join(' or ') : 'an approved provider';
  return `No seller offers ${model} with ${name} right now. Its verified ${PRIVACY_NAMES.sealed} sellers send prompts to ${hosts}, which receives them in plain text.`;
}

/** What became of a request its TEE level stopped, and why. */
export function teeNoticeText(block: TeePolicyBlock, model: string): string {
  const sent = block.promptSent === true;
  return `${sent ? 'Stopped partway. Your message may already have been sent in an earlier step.' : 'Not sent.'} ${teeGapText(teeGapFromBlock(block), model, sent)}`;
}
