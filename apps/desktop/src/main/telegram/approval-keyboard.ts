// The Telegram side of a tool approval: the inline keyboard and the decision a
// button press makes. Like the desktop card, "Always allow" is offered only
// when the approval can be saved; a class that always asks gets two buttons.

import type { ToolApprovalDecision, ToolApprovalRequest } from '../chat/permissions.js';
import type { TgReplyMarkup } from './bot-api.js';

export function toolApprovalKeyboard(
  payload: Pick<ToolApprovalRequest, 'id' | 'canAlwaysAllow' | 'alwaysAllowLabel'>,
): TgReplyMarkup {
  const rows: TgReplyMarkup['inline_keyboard'] = [[
    { text: 'Allow once', callback_data: `apr:a1:${payload.id}` },
    { text: 'Deny', callback_data: `apr:d:${payload.id}` },
  ]];
  if (payload.canAlwaysAllow) {
    rows.push([{ text: payload.alwaysAllowLabel || 'Always allow', callback_data: `apr:ap:${payload.id}` }]);
  }
  return { inline_keyboard: rows };
}

/**
 * The decision a button code makes. An "always allow" press for an approval
 * that can't be saved (an old keyboard, a forged callback) counts as once,
 * which is what the chat engine does with it.
 */
export function toolApprovalDecision(code: 'a1' | 'ap' | 'd', canAlwaysAllow: boolean): ToolApprovalDecision {
  if (code === 'd') return 'deny';
  return code === 'ap' && canAlwaysAllow ? 'always_allow' : 'allow_once';
}

export function toolApprovalDecisionLabel(decision: ToolApprovalDecision): string {
  return decision === 'deny' ? 'denied' : decision === 'allow_once' ? 'allowed once' : 'always allowed';
}
