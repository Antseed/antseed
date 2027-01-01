import { describe, expect, it, vi } from 'vitest';
import { ForgetKeyDialog } from './VprPreferencesView';

describe('ForgetKeyDialog', () => {
  it('names the saved key and the revoked one, and warns that the old key may still work', () => {
    const unreadable = { scope: 'app', id: 'key_1', label: 'Desktop · App', gatewayLabel: 'Desktop · Other', hint: 'antseed_abcd…wxyz' };
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const { props } = ForgetKeyDialog({ unreadable, onConfirm, onClose });
    expect(props.isOpen).toBe(true);
    expect(props.title).toContain('“Desktop · App” key you revoked?');
    for (const part of ['“Desktop · Other” (antseed_abcd…wxyz)', 'may still be active', 'without the old one’s limits and policy']) expect(props.body).toContain(part);
    expect([props.onConfirm, props.onClose]).toEqual([onConfirm, onClose]);
    expect(ForgetKeyDialog({ unreadable: undefined, onConfirm, onClose }).props.isOpen).toBe(false);
  });
});
