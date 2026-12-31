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
      { peerId: '0xAB12CD34', minImageUsdPerImage: 0.04 },
      { peerId: 'ef56ab78', minImageUsdPerImage: 0.05 },
      { peerId: 'cd90ef12' },
      { peerId: '12ab34cd', minImageUsdPerImage: 0 },
    ],
  } as unknown as GatewayModelEntry);
  // A free seller keeps its $0, next to the paid ones.
  assert.deepEqual(model.imageUsdBySeller, { ab12cd34: 0.04, ef56ab78: 0.05, '12ab34cd': 0 });
  assert.equal(toChatModel({ id: 'glm-5.3-flash', peers: [{ peerId: 'ab12cd34', inputUsdPerMillion: 0.3 }] } as unknown as GatewayModelEntry).imageUsdBySeller, undefined);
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

const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
const image = (peer: Record<string, unknown>) => toChatModel({ id: 'example-image', type: 'image', peers: [{ peerId: 'ab12', ...zero, ...peer }] } as unknown as GatewayModelEntry);

test('an image offer is free only when every rate it has per image is $0', () => {
  const free = image({ minImageUsdPerImage: 0, maxImageUsdPerImage: 0 });
  assert.deepEqual([free.free, free.freeSellerIds, free.imageUsdBySeller], [true, ['ab12'], { ab12: 0 }]);

  // One size is free, another isn't: it shows the charge.
  const mixed = image({ minImageUsdPerImage: 0, maxImageUsdPerImage: 0.04 });
  assert.deepEqual([mixed.free, mixed.freeSellerId, mixed.freeSellerIds, mixed.imageUsdBySeller, mixed.minImageUsd], [false, null, undefined, { ab12: 0.04 }, 0.04]);
});

test('an image offer without a price per image is not taken for free', () => {
  const unknown = image({});
  assert.deepEqual([unknown.free, unknown.freeSellerId, unknown.imageUsdBySeller], [false, null, undefined]);
  // A text model names none and stays free.
  assert.equal(toChatModel({ id: 'example-text', type: 'text', peers: [{ peerId: 'ab12', ...zero }] } as unknown as GatewayModelEntry).free, true);
});

test('an image seller with $0 token prices and no known price per image is listed apart from the free ones', () => {
  const ids = (peer: Record<string, unknown>) => { const model = image(peer); return [model.freeSellerIds, model.unpricedSellerIds]; };
  assert.deepEqual(ids({}), [undefined, ['ab12']]);
  assert.deepEqual(ids({ minImageUsdPerImage: 0, maxImageUsdPerImage: 0 }), [['ab12'], undefined]);
  // Known to charge, or free to stakers only.
  assert.deepEqual(ids({ minImageUsdPerImage: 0.04, maxImageUsdPerImage: 0.04 }), [undefined, undefined]);
  assert.deepEqual(ids({ inputUsdPerMillion: 5, outputUsdPerMillion: 5 }), [undefined, undefined]);
  assert.deepEqual(ids({ freeTier: { base: { stakersOnly: true } } }), [undefined, undefined]);
  assert.equal(toChatModel({ id: 'example-text', type: 'text', peers: [{ peerId: 'ab12', ...zero }] } as unknown as GatewayModelEntry).unpricedSellerIds, undefined);
});

test('an image offer for stakers is listed as free to them only when its price per image is known to be $0', () => {
  const stakers = (peer: Record<string, unknown>) => image({ freeTier: { base: { stakersOnly: true } }, ...peer }).stakersOnlyFreeSellerIds;
  assert.deepEqual(stakers({ minImageUsdPerImage: 0, maxImageUsdPerImage: 0 }), ['ab12']);
  assert.equal(stakers({ minImageUsdPerImage: 0.04, maxImageUsdPerImage: 0.04 }), undefined);
  assert.equal(stakers({}), undefined);
});

test('an image offer with another unit charge is not free, as the buyer counts it', () => {
  const components = (priceUsd: number) => ({ unitBillingModels: { 'openai-images': { version: 1, components: [{ unit: 'requests', priceUsd }] } } });
  assert.equal(image({ minImageUsdPerImage: 0, maxImageUsdPerImage: 0, ...components(0.01) }).free, false);
  assert.equal(image({ minImageUsdPerImage: 0, maxImageUsdPerImage: 0, ...components(0) }).free, true);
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

test('a model names the sellers that count under the TEE level, so a pin to another one is known not to', () => {
  const [sealedSeller, privateSeller, openSeller] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
  const attested = { advertisedVerifierIds: ['antseed-verifier'] };
  const entry = { id: 'example-model', peers: [
    { peerId: `0x${sealedSeller.toUpperCase()}`, teeTier: 'sealed', ...attested },
    { peerId: privateSeller, teeTier: 'private', ...attested },
    { peerId: openSeller },
  ] };
  assert.deepEqual(toChatModel(entry).sellerIds, [sealedSeller, privateSeller, openSeller]);
  assert.deepEqual(toChatModel(entry, { teeLevel: 'sealed' }).sellerIds, [sealedSeller, privateSeller]);
  assert.deepEqual(toChatModel(entry, { teeLevel: 'private' }).sellerIds, [privateSeller]);
});
