// The Telegram side of a tool approval: the inline keyboard, its callback data
// and the decision a button press makes. Like the desktop card, "Always allow"
// is offered only when the approval can be saved; a class that always asks
// gets two buttons.

import type { ToolApprovalDecision, ToolApprovalRequest } from '../chat/permissions.js';
import { effectiveToolApprovalDecision } from '../chat/tool-policy.js';
import type { TgReplyMarkup } from './bot-api.js';

type ToolApprovalButton = 'a1' | 'ap' | 'd';

// The button codes and the decision each makes; the only codes accepted back.
const BUTTON_DECISIONS: ReadonlyMap<string, ToolApprovalDecision> = new Map<ToolApprovalButton, ToolApprovalDecision>([
  ['a1', 'allow_once'],
  ['ap', 'always_allow'],
  ['d', 'deny'],
]);

// `apr:<code>:<approval id>`; the code is checked against the table above.
const CALLBACK_PATTERN = /^apr:([^:]+):(.+)$/;

function callbackData(button: ToolApprovalButton, approvalId: string): string {
  return `apr:${button}:${approvalId}`;
}

export function toolApprovalKeyboard(
  payload: Pick<ToolApprovalRequest, 'id' | 'canAlwaysAllow' | 'alwaysAllowLabel'>,
): TgReplyMarkup {
  const rows: TgReplyMarkup['inline_keyboard'] = [[
    { text: 'Allow once', callback_data: callbackData('a1', payload.id) },
    { text: 'Deny', callback_data: callbackData('d', payload.id) },
  ]];
  if (payload.canAlwaysAllow) {
    rows.push([{ text: payload.alwaysAllowLabel || 'Always allow', callback_data: callbackData('ap', payload.id) }]);
  }
  return { inline_keyboard: rows };
}

/**
 * The approval and decision a button press stands for, or null when the data
 * isn't an approval button. An "always allow" press for an approval that can't
 * be saved (an old keyboard, a forged callback) counts as once, which is what
 * the chat engine does with it.
 */
export function parseToolApprovalCallback(
  data: string | undefined,
  canAlwaysAllow: (approvalId: string) => boolean,
): { approvalId: string; decision: ToolApprovalDecision } | null {
  const match = CALLBACK_PATTERN.exec(data ?? '');
  const decision = BUTTON_DECISIONS.get(match?.[1] ?? '');
  const approvalId = match?.[2];
  if (!decision || !approvalId) return null;
  return { approvalId, decision: effectiveToolApprovalDecision(decision, canAlwaysAllow(approvalId)) };
}

const DECISION_LABELS: Record<ToolApprovalDecision, string> = {
  allow_once: 'allowed once',
  always_allow: 'always allowed',
  deny: 'denied',
};

export function toolApprovalDecisionLabel(decision: ToolApprovalDecision): string {
  return DECISION_LABELS[decision];
}
