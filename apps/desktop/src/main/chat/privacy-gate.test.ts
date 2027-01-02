import assert from 'node:assert/strict';
import test from 'node:test';
import { outgoingPrivacyFrom } from './send-options.js';
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';
import { passPrivacyGate, privacyRequiredError, remotePrivacyError, requiredPrivacy } from './privacy-gate.js';

const gate = (mode: GatewayPrivacyMode | null) => ({ whenSettled: async () => undefined, mode: () => mode });
const SEALED = { meta: { privacy: 'private', teeLevel: 'sealed' } };
const PRIVATE = { meta: { privacy: 'private', teeLevel: 'private' } };
const named = (message: { meta: object }, replyId: string, createdAt = 1) => ({ createdAt, meta: { ...message.meta, replyId } });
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
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'anonymous', replies: ['r1'] } }, [named(PRIVATE, 'r1')]), 'anonymous');
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'sealed', replies: ['r1'] } }, [named(PRIVATE, 'r1')]), 'sealed');
  // It never lowers what the request itself needs.
  assert.equal(requiredPrivacy({ requirePrivacy: 'private', historyAllowedIn: { mode: 'anonymous', replies: ['r1'] } }, [named(SEALED, 'r1')]), 'private');
  // So a Telegram turn on a Private chat is refused in Sealed and in Anonymous.
  assert.equal(await passPrivacyGate(gate('sealed'), requiredPrivacy({}, [PRIVATE])), privacyRequiredError('private'));
  assert.equal(await passPrivacyGate(gate('anonymous'), requiredPrivacy({}, [PRIVATE])), privacyRequiredError('private'));
});

test('the choice to carry a chat on covers the replies on screen then: any other keeps its own level, however old', async () => {
  // As the window sends it, and read as the main process reads it.
  const agreed = outgoingPrivacyFrom({ requirePrivacy: 'sealed', historyAllowedIn: { mode: 'sealed', replies: ['r1', 'r2'] } });
  const chat = [named(PRIVATE, 'r1', 10), named(SEALED, 'r2', 20)];
  assert.equal(await passPrivacyGate(gate('sealed'), requiredPrivacy(agreed, chat)), null);
  // Private again for one turn the window had not shown, as one from Telegram: the chat needs asking again.
  for (const createdAt of [5, 20, 21]) {
    for (const saved of [[...chat, named(PRIVATE, 'r3', createdAt)], [named(PRIVATE, 'r3', createdAt), ...chat]]) {
      assert.equal(await passPrivacyGate(gate('sealed'), requiredPrivacy(agreed, saved)), privacyRequiredError('private'), String(createdAt));
    }
  }
  const more = [...chat, named(PRIVATE, 'r3', 15)];
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'sealed', replies: ['r1', 'r2', 'r3'] } }, more), 'sealed');
  // One in a mode between the two asks for no more than that; one that doesn't say which it is was not named.
  assert.equal(requiredPrivacy({ historyAllowedIn: { mode: 'anonymous', replies: ['r1', 'r2'] } }, [...chat, named(SEALED, 'r3')]), 'sealed');
  assert.equal(requiredPrivacy(agreed, [PRIVATE]), 'private');
  // A time says nothing of what was on screen, so a choice that names one covers nothing.
  assert.equal(requiredPrivacy(outgoingPrivacyFrom({ historyAllowedIn: { mode: 'sealed', until: 20 } }), chat), 'private');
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
