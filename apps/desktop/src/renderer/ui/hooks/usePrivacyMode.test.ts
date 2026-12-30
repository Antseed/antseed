import { expect, it } from 'vitest';
import type { ChatModel } from '../../types/bridge';
import { modelsForPrivacy } from './usePrivacyMode';

function row(id: string, extra: Partial<ChatModel> = {}): ChatModel {
  return {
    id, label: id, type: 'text', protocol: 'openai-chat-completions', supportsImages: false, sellers: 1, free: false,
    minImageUsd: null, freeSellerId: null, freeForStakers: false, tee: false, toolUse: false, reasoning: false,
    inputUsdPerMillion: null, outputUsdPerMillion: null, ...extra,
  };
}

it('Sealed lists models with a sealed or private seller, Private only those with a private one; routers stay', () => {
  const sealed = row('sealed-model', { tee: true, teeTier: 'sealed', teeHasSealed: true });
  const secret = row('private-model', { tee: true, teeTier: 'private', teeHasPrivate: true });
  const both = row('both-model', { tee: true, teeTier: 'private', teeHasSealed: true, teeHasPrivate: true });
  const relay = row('relay-model', { teeTier: 'none' });
  const plain = row('plain-model');
  const router = row('<peerId>@example-router', { router: { sellerName: null, priceUsdPerRequest: 0, models: 3 } });
  const all = [sealed, secret, both, relay, plain, router];
  // Home and Chat both narrow their picker rows here.
  expect(modelsForPrivacy(all, 'sealed')).toEqual([sealed, secret, both, router]);
  expect(modelsForPrivacy(all, 'private')).toEqual([secret, both, router]);
  expect(modelsForPrivacy(all, 'anonymous')).toEqual(all);
});
