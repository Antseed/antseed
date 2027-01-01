import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';
import { passPrivacyGate, privacyRequiredError, remotePrivacyError, requiredPrivacy } from './privacy-gate.js';

const gate = (mode: GatewayPrivacyMode | null) => ({ whenSettled: async () => undefined, mode: () => mode });
const SEALED = { meta: { privacy: 'private', teeLevel: 'sealed' } };
const PRIVATE = { meta: { privacy: 'private', teeLevel: 'private' } };
/** Saved before the modes were split: it went to any TEE seller. */
const LEGACY = { meta: { privacy: 'private' } };
const ANONYMOUS = { meta: { privacy: 'anonymous' } };

test('a request waits for a privacy switch before reading the mode it goes out under', async () => {
  let mode: GatewayPrivacyMode = 'anonymous';
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const passing = passPrivacyGate({ whenSettled: () => settled, mode: () => mode }, 'private');
  mode = 'private';
  settle();
  assert.equal(await passing, null);
});

test('a request goes out only in a mode at least as private as it needs', async () => {
  assert.equal(await passPrivacyGate(gate('anonymous'), 'private'), privacyRequiredError('private'));
  assert.equal(await passPrivacyGate(gate('anonymous'), 'sealed'), privacyRequiredError('sealed'));
  // Sealed sends the prompt to the lab, so it does not cover what needs Private.
  assert.equal(await passPrivacyGate(gate('sealed'), 'private'), privacyRequiredError('private'));
  assert.equal(await passPrivacyGate(gate('sealed'), 'sealed'), null);
  assert.equal(await passPrivacyGate(gate('private'), 'sealed'), null);
  assert.equal(await passPrivacyGate(gate('anonymous'), 'anonymous'), null);
  // A remote gateway can't be confirmed to honor the request's TEE level: protected requests fail closed.
  assert.equal(await passPrivacyGate(gate(null), 'sealed'), remotePrivacyError('sealed'));
  assert.equal(await passPrivacyGate(gate(null), 'anonymous'), null);
  assert.equal(await passPrivacyGate(undefined, 'private'), null);
});

test('a chat needs the strictest mode its replies went out under, whoever sends, unless the user chose to carry it on', async () => {
  // A caller that knows nothing of the history (the Telegram bridge) passes no options.
  assert.equal(requiredPrivacy({}, [PRIVATE, SEALED, ANONYMOUS]), 'private');
  assert.equal(requiredPrivacy({}, [ANONYMOUS, SEALED]), 'sealed');
  assert.equal(requiredPrivacy({}, [ANONYMOUS, { meta: null }]), 'anonymous');
  assert.equal(requiredPrivacy({ requirePrivacy: 'private' }, []), 'private');
  // The user's choice covers the mode it was made for, and nothing looser.
  const at = (message: object, createdAt: number) => ({ ...message, createdAt });
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'anonymous', until: 20 } }, [at(PRIVATE, 10)]), 'anonymous');
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'sealed', until: 20 } }, [at(PRIVATE, 10)]), 'sealed');
  // It never lowers what the request itself needs.
  assert.equal(requiredPrivacy({ requirePrivacy: 'private', historyAllowedIn: { mode: 'anonymous', until: 20 } }, [at(SEALED, 10)]), 'private');
  // So a Telegram turn on a Private chat is refused in Sealed and in Anonymous.
  assert.equal(await passPrivacyGate(gate('sealed'), requiredPrivacy({}, [PRIVATE])), privacyRequiredError('private'));
  assert.equal(await passPrivacyGate(gate('anonymous'), requiredPrivacy({}, [PRIVATE])), privacyRequiredError('private'));
});

test('the choice to carry a chat on covers the replies there were then: a later one keeps its own level', async () => {
  const agreed = { requirePrivacy: 'sealed' as const, historyAllowedIn: { mode: 'sealed' as const, until: 20 } };
  const chat = [{ ...PRIVATE, createdAt: 10 }, { ...SEALED, createdAt: 20 }];
  assert.equal(await passPrivacyGate(gate('sealed'), requiredPrivacy(agreed, chat)), null);
  // Private again for one turn the desktop's window knows nothing of, as one from Telegram: the chat needs asking again.
  const later = [...chat, { ...PRIVATE, createdAt: 21 }];
  assert.equal(requiredPrivacy(agreed, later), 'private');
  assert.equal(await passPrivacyGate(gate('sealed'), requiredPrivacy(agreed, later)), privacyRequiredError('private'));
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'sealed', until: 21 } }, later), 'sealed');
  // A later turn in a mode between the two asks for no more than that; one of an unknown time may be later.
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'anonymous', until: 20 } }, [...chat, { ...SEALED, createdAt: 21 }]), 'sealed');
  assert.equal(requiredPrivacy(agreed, [PRIVATE]), 'private');
});

test('a reply saved before the modes were split needs Sealed, never Private', () => {
  assert.equal(requiredPrivacy({}, [LEGACY]), 'sealed');
  assert.equal(requiredPrivacy({}, [LEGACY, PRIVATE]), 'private');
});

test('a Telegram turn on a protected chat is refused on a remote gateway, even one that would accept it', async () => {
  assert.equal(await passPrivacyGate(gate(null), requiredPrivacy({}, [PRIVATE])), remotePrivacyError('private'));
  assert.equal(await passPrivacyGate(gate(null), requiredPrivacy({}, [LEGACY])), remotePrivacyError('sealed'));
  assert.equal(await passPrivacyGate(gate(null), requiredPrivacy({}, [ANONYMOUS])), null);
});
