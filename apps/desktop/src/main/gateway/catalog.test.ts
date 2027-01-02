import test from 'node:test';
import assert from 'node:assert/strict';
import { entryListsSeller, findGatewayEntry, recommendAppModels, toChatModel, toTrustedChatModels, minVideoPrice } from './catalog.js';
import type { GatewayModelEntry } from './models.js';

const seller = (n: string, fields: Record<string, unknown>) => ({ peerId: n.repeat(40), ...fields });
const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
const paid = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };

const entries: GatewayModelEntry[] = [
  { id: 'trusted-paid', type: 'text', peers: [seller('a', { effectiveReputationScore: 82, ...paid })] },
  // Free, with the most sellers and tools, but only a low-trust seller and a failing one serve it.
  {
    id: 'untrusted-free',
    type: 'text',
    capabilities: { tool_use: true },
    peers: [seller('b', { effectiveReputationScore: 10, ...free }), seller('c', { effectiveReputationScore: 95, health: { status: 'failing' }, ...free })],
  },
];

test('the chat marks the models the connected apps leave out, and keeps them for a chat already on one', () => {
  const models = toTrustedChatModels(entries);
  assert.deepEqual(models.map((model) => [model.id, model.lowTrust === true]).sort(), [['trusted-paid', false], ['untrusted-free', true]]);
});

test('a default works without funds first: free and trusted, then free, then paid and trusted, then the rest', () => {
  // Every free text model is low-trust: an unfunded user still lands on one that answers.
  assert.deepEqual(recommendAppModels(toTrustedChatModels(entries)).map((model) => model.id), ['untrusted-free', 'trusted-paid']);
  const all: GatewayModelEntry[] = [
    ...entries,
    { id: 'trusted-free', type: 'text', peers: [seller('d', { effectiveReputationScore: 70, ...free })] },
    { id: 'untrusted-paid', type: 'text', capabilities: { tool_use: true }, peers: [seller('e', { effectiveReputationScore: 5, ...paid }), seller('f', { effectiveReputationScore: 5, ...paid })] },
  ];
  assert.deepEqual(recommendAppModels(toTrustedChatModels(all)).map((model) => model.id), ['trusted-free', 'untrusted-free', 'trusted-paid', 'untrusted-paid']);
});

test('a trusted image model alone does not mark every text model low-trust', () => {
  const mixed: GatewayModelEntry[] = [
    { id: 'image', type: 'image', peers: [seller('a', { effectiveReputationScore: 90 })] },
    { id: 'text', type: 'text', peers: [seller('b', { effectiveReputationScore: 10, ...free })] },
  ];
  assert.deepEqual(toTrustedChatModels(mixed).map((model) => [model.id, model.lowTrust === true]).sort(), [['image', false], ['text', false]]);
});

test('nothing is marked when no seller is trusted, or for a plain OpenAI-compatible list', () => {
  const untrusted = [{ id: 'x', type: 'text', peers: [seller('a', { effectiveReputationScore: 3 })] }];
  assert.equal(toTrustedChatModels(untrusted).some((model) => model.lowTrust), false);
  assert.equal(toTrustedChatModels([{ id: 'plain-a' }, { id: 'plain-b' }]).some((model) => model.lowTrust), false);
});

test('a chat on a model finds its entry after the listing names it by another of its ids', () => {
  const entries: GatewayModelEntry[] = [
    { id: 'qwen', type: 'text' },
    { id: 'z-ai/glm-5.3-flash', type: 'text', peers: [seller('a', { serviceId: 'z-ai/glm-5.3-flash' })] },
  ];
  assert.equal(findGatewayEntry(entries, 'glm-5.3-flash')?.id, 'z-ai/glm-5.3-flash');
  assert.equal(findGatewayEntry(entries, 'GLM-5.3-Flash')?.id, 'z-ai/glm-5.3-flash');
  assert.equal(findGatewayEntry(entries, `${'a'.repeat(40)}@GLM-5.3-FLASH`)?.id, 'z-ai/glm-5.3-flash');
  assert.equal(findGatewayEntry(entries, 'qwen')?.id, 'qwen');
  assert.equal(findGatewayEntry(entries, 'gone'), null);
});

test('an exact entry id beats a canonical match, and a dated variant is another model', () => {
  const entries: GatewayModelEntry[] = [
    { id: 'z-ai/glm-5.3-flash', type: 'text' },
    { id: 'glm-5.3-flash', type: 'text' },
    { id: 'deepseek-v4.1-flash', type: 'text' },
  ];
  assert.equal(findGatewayEntry(entries, 'glm-5.3-flash')?.id, 'glm-5.3-flash');
  assert.equal(findGatewayEntry(entries, 'z-ai/glm-5.3-flash')?.id, 'z-ai/glm-5.3-flash');
  assert.equal(findGatewayEntry(entries, 'deepseek-v4-1-flash-1017'), null);
});

test('an image model keeps each seller\'s price per image for the seller picker', () => {
  const model = toChatModel({
    id: 'flux-2-pro',
    type: 'image',
    peers: [
      { peerId: '0xAB12CD34', minImageUsdPerImage: 0.04, maxImageUsdPerImage: 0.04 },
      // An older gateway lists only the lowest price.
      { peerId: 'ef56ab78', minImageUsdPerImage: 0.05 },
      { peerId: 'cd90ef12' },
      { peerId: '12ab34cd', minImageUsdPerImage: 0, maxImageUsdPerImage: 0 },
      { peerId: '34cd12ab', minImageUsdPerImage: 0, maxImageUsdPerImage: 0.08 },
    ],
  } as unknown as GatewayModelEntry);
  // A free seller keeps its $0, next to the paid ones.
  assert.deepEqual(model.imageUsdBySeller, {
    ab12cd34: { min: 0.04, max: 0.04 },
    ef56ab78: { min: 0.05, max: 0.05 },
    '12ab34cd': { min: 0, max: 0 },
    '34cd12ab': { min: 0, max: 0.08 },
  });
  assert.equal(toChatModel({ id: 'glm-5.3-flash', peers: [{ peerId: 'ab12cd34', inputUsdPerMillion: 0.3 }] } as unknown as GatewayModelEntry).imageUsdBySeller, undefined);
});

test('an image seller with several prices is free only when all of them are $0', () => {
  const tokens = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  const listed = (...peers: Array<Record<string, unknown>>) => toChatModel({ id: 'qwen-image', type: 'image', peers } as unknown as GatewayModelEntry);
  const mixed = { peerId: 'ab12cd34', ...tokens, minImageUsdPerImage: 0, maxImageUsdPerImage: 0.08 };
  const paid = { peerId: 'ef56ab78', ...tokens, minImageUsdPerImage: 0.02, maxImageUsdPerImage: 0.05 };
  const free = { peerId: '12ab34cd', ...tokens, minImageUsdPerImage: 0, maxImageUsdPerImage: 0 };

  const alone = listed(mixed);
  assert.equal(alone.free, false);
  assert.equal(alone.freeSellerId, null);
  // Its $0 is one of several prices: neither that nor its highest price is where it starts.
  assert.equal(alone.imagePriceVaries, true);
  assert.equal(listed(mixed, paid).imagePriceVaries, true);
  assert.equal(listed(paid).imagePriceVaries, undefined);
  assert.equal(listed(paid).minImageUsd, 0.02);
  assert.equal(listed(free).imagePriceVaries, undefined);

  const withFree = listed(mixed, free);
  assert.equal(withFree.free, true);
  assert.equal(withFree.freeSellerId, '12ab34cd');
});

test('a text model that shares its id with an image offer shows no price per image', () => {
  const model = toChatModel({
    id: 'example-omni',
    type: 'text',
    peers: [
      { peerId: 'ab12cd34', inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 },
      { peerId: 'ef56ab78', inputUsdPerMillion: 0, outputUsdPerMillion: 0, minImageUsdPerImage: 0, maxImageUsdPerImage: 0.08 },
      { peerId: '12ab34cd', inputUsdPerMillion: 0, outputUsdPerMillion: 0, minImageUsdPerImage: 0.02, maxImageUsdPerImage: 0.02 },
    ],
  } as unknown as GatewayModelEntry);
  assert.equal(model.type, 'text');
  assert.equal(model.imagePriceVaries, undefined);
  assert.equal(model.minImageUsd, null);
  assert.equal(model.imageUsdBySeller, undefined);
});

test('a text model keeps the retail reference price the gateway lists; any other entry has none', () => {
  const peers = [{ peerId: 'ab12cd34', inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 }];
  const listed = (fields: Record<string, unknown>) => toChatModel({ id: 'kimi-k3', type: 'text', peers, ...fields } as unknown as GatewayModelEntry);
  assert.deepEqual(
    listed({ reference_price: { input_usd_per_million: 1, output_usd_per_million: 4, cached_input_usd_per_million: 0.1 } }).referencePrice,
    { inputUsdPerMillion: 1, outputUsdPerMillion: 4 },
  );
  assert.deepEqual(listed({ reference_price: { output_usd_per_million: 4 } }).referencePrice, { inputUsdPerMillion: null, outputUsdPerMillion: 4 });
  // An older gateway, a plain OpenAI-compatible list, or a malformed value.
  for (const fields of [{}, { reference_price: null }, { reference_price: { input_usd_per_million: '1' } }, { reference_price: { input_usd_per_million: 0, output_usd_per_million: -1 } }]) {
    assert.equal('referencePrice' in listed(fields), false);
  }
  // Image models charge per image.
  assert.equal('referencePrice' in listed({ type: 'image', reference_price: { input_usd_per_million: 1, output_usd_per_million: 4 } }), false);
});

test('a video model takes the cheapest video price its sellers list, with any fixed charge per video', () => {
  const peers = [
    { peerId: 'aaaa', videoUsdPerSecond: 0.3, videoUsdPerVideo: 0.05 },
    { peerId: 'bbbb', videoUsdPerSecond: 0.17 },
    { peerId: 'cccc' },
  ];
  assert.deepEqual(minVideoPrice(peers), { perSecondUsd: 0.17, perVideoUsd: 0 });
  assert.deepEqual(minVideoPrice([peers[0]!]), { perSecondUsd: 0.3, perVideoUsd: 0.05 });
  assert.equal(minVideoPrice([{ peerId: 'dddd' }]), null);
  assert.deepEqual(toChatModel({ id: 'example-video', type: 'video', peers }).videoPrice, { perSecondUsd: 0.17, perVideoUsd: 0 });
});

test('the chat speaks a protocol every seller of the model speaks natively', () => {
  const peers = [
    seller('a', { protocol: 'anthropic-messages', protocols: ['anthropic-messages'] }),
    seller('b', { protocol: 'openai-chat-completions', protocols: ['openai-chat-completions'] }),
    seller('c', { protocol: 'openai-chat-completions', protocols: ['openai-chat-completions', 'anthropic-messages'] }),
  ];
  const entry = { id: 'glm-5.3', type: 'text', supported_protocols: ['anthropic-messages', 'openai-chat-completions'], peers } as unknown as GatewayModelEntry;
  // Sellers a and c speak Anthropic, b and c chat completions: a tie, broken by preference.
  assert.equal(toChatModel(entry).protocol, 'anthropic-messages');

  const openAiMostly = { ...entry, peers: [peers[1], peers[2], seller('d', { protocol: 'openai-chat-completions' })] } as unknown as GatewayModelEntry;
  assert.equal(toChatModel(openAiMostly).protocol, 'openai-chat-completions');
});

test('a chat pinned to a seller speaks that seller\'s own protocol', () => {
  const entry = {
    id: 'glm-5.3',
    type: 'text',
    supported_protocols: ['anthropic-messages', 'openai-chat-completions'],
    peers: [
      seller('a', { protocol: 'anthropic-messages' }),
      seller('b', { protocol: 'openai-chat-completions' }),
    ],
  } as unknown as GatewayModelEntry;
  assert.equal(toChatModel(entry, { sellerPeerId: 'b'.repeat(40) }).protocol, 'openai-chat-completions');
  assert.equal(toChatModel(entry, { sellerPeerId: `0x${'A'.repeat(40)}` }).protocol, 'anthropic-messages');
  // A pin the list doesn't describe falls back to the unpinned choice.
  assert.equal(toChatModel(entry, { sellerPeerId: 'f'.repeat(40) }).protocol, 'anthropic-messages');
});

test('an entry whose sellers report no protocols falls back to its own list', () => {
  const entry = { id: 'm', type: 'text', supported_protocols: ['openai-responses'], peers: [seller('a', {})] } as unknown as GatewayModelEntry;
  assert.equal(toChatModel(entry).protocol, 'openai-responses');
  assert.equal(toChatModel({ id: 'm', type: 'text' } as unknown as GatewayModelEntry).protocol, 'openai-chat-completions');
});

test('an Auto chat speaks its preferred seller\'s protocol, not the majority\'s', () => {
  const entry = {
    id: 'glm-5.3',
    type: 'text',
    peers: [
      seller('a', { protocol: 'anthropic-messages' }),
      seller('b', { protocol: 'anthropic-messages' }),
      seller('c', { protocol: 'openai-chat-completions' }),
    ],
  } as unknown as GatewayModelEntry;
  assert.equal(toChatModel(entry).protocol, 'anthropic-messages');
  assert.equal(toChatModel(entry, { sellerPeerId: 'c'.repeat(40) }).protocol, 'openai-chat-completions');
  assert.equal(entryListsSeller(entry, `0x${'C'.repeat(40)}`), true);
  assert.equal(entryListsSeller(entry, 'd'.repeat(40)), false);
});
