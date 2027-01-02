import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, SettingsManager } from '@mariozechner/pi-coding-agent';
import { ANTSEED_MODEL_CONTEXT_WINDOW } from '@antseed/node/types';

import { chatCompaction, chatTokenLimits, GATEWAY_PROVIDER_ID, makeGatewayModel, setChatModel } from './gateway-model.js';
import { registerGatewayProvider } from './gateway-provider.js';
import type { AnthropicGatewayModel } from './anthropic-thinking.js';
import { recommendAppModels, resolveEntryProtocol, toChatModel, toChatModels } from '../gateway/catalog.js';

const ENDPOINT = { mode: 'local' as const, origin: 'http://127.0.0.1:8379', apiKey: 'antseed_key' };

test('a plain OpenAI-compatible entry is a text model over chat completions', () => {
  assert.deepEqual(toChatModel({ id: 'gpt-x' }), {
    id: 'gpt-x',
    label: 'gpt-x',
    type: 'text',
    protocol: 'openai-chat-completions',
    supportsImages: false,
    sellers: 0,
    free: false,
    minImageUsd: null,
    freeSellerId: null,
    freeForStakers: false,
    tee: false,
    toolUse: false,
    reasoning: false,
    inputUsdPerMillion: null,
    outputUsdPerMillion: null,
  });
});

test('the offer summary has the cheapest prices, free and stakers-only offers, TEE and capabilities', () => {
  const model = toChatModel({
    id: 'deepseek-v4-flash',
    capabilities: { tool_use: true },
    peers: [
      { peerId: 'a', inputUsdPerMillion: 0.3, outputUsdPerMillion: 0.9, advertisedVerifierIds: ['antseed-verifier'], teeTier: 'sealed' },
      { peerId: 'b', inputUsdPerMillion: 0.1, outputUsdPerMillion: 1.2, capabilities: { reasoning: true } },
      { peerId: 'c', inputUsdPerMillion: 0, outputUsdPerMillion: 0, freeTier: { base: { stakersOnly: true } } },
    ],
  });
  assert.deepEqual(
    [model.sellers, model.free, model.freeForStakers, model.tee, model.toolUse, model.reasoning, model.inputUsdPerMillion, model.outputUsdPerMillion],
    // The stakers-only $0 seller is not the price anyone else pays.
    [3, false, true, true, true, true, 0.1, 0.9],
  );
  assert.deepEqual(model.stakersOnlyFreeSellerIds, ['c']);
  const open = toChatModel({ id: 'm', peers: [{ peerId: 'd', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }] });
  assert.equal(open.free, true);
  assert.equal(open.stakersOnlyFreeSellerIds, undefined);
  // Only stakers-only $0 sellers: the $0 price stays, and the picker says it is for stakers.
  const stakersOnly = toChatModel({ id: 's', peers: [{ peerId: '0xAB', inputUsdPerMillion: 0, outputUsdPerMillion: 0, freeTier: { base: { stakersOnly: true } } }] });
  assert.deepEqual([stakersOnly.free, stakersOnly.inputUsdPerMillion, stakersOnly.stakersOnlyFreeSellerIds], [false, 0, ['ab']]);
});

test('protocol preference: anthropic-messages, then responses, then chat completions', () => {
  assert.equal(resolveEntryProtocol({ id: 'a', supported_protocols: ['openai-chat-completions', 'anthropic-messages'] }), 'anthropic-messages');
  assert.equal(resolveEntryProtocol({ id: 'b', supported_protocols: ['openai-chat-completions', 'openai-responses'] }), 'openai-responses');
  assert.equal(resolveEntryProtocol({ id: 'c', peers: [{ protocol: 'openai-chat-completions', protocols: [] }] }), 'openai-chat-completions');
  assert.equal(resolveEntryProtocol({ id: 'd', supported_protocols: ['openai-images'] }), null);
});

test('Antseed entries carry name, type, vision and context window', () => {
  const model = toChatModel({
    id: 'qwen-vl',
    name: 'Qwen VL',
    type: 'text',
    supported_protocols: ['openai-chat-completions'],
    context_length: 131072,
    peers: [
      { peerId: 'a', protocol: 'openai-chat-completions', protocols: [], categories: ['multimodal'] },
      { peerId: 'b', protocol: 'openai-chat-completions', protocols: [], capabilities: { inputs: ['text', 'image'] } },
    ],
  });
  assert.equal(model.label, 'Qwen VL');
  assert.equal(model.supportsImages, true);
  assert.equal(model.contextWindow, 131072);
});

test('a chat reply may be as long as the seller announces, up to 32,000 tokens and half the context window, and 16,384 when none announces', () => {
  // As the chat run builds it: the listing's context window and output limit.
  const maxTokens = (entry: Parameters<typeof toChatModel>[0], serviceId = entry.id): number => {
    const model = toChatModel(entry);
    return makeGatewayModel({
      modelId: serviceId,
      endpoint: ENDPOINT,
      protocol: 'openai-chat-completions',
      supportsImages: false,
      ...chatTokenLimits(model, serviceId),
    }).maxTokens;
  };
  const [roomy, tight, quiet] = ['a', 'b', 'c'].map((digit) => digit.repeat(40));
  const announcing = [
    { peerId: `0x${roomy!.toUpperCase()}`, capabilities: { maxOutputTokens: 65_536 } },
    { peerId: tight!, capabilities: { maxOutputTokens: 20_000 } },
  ];
  // Auto: the lowest limit any of the model's sellers announces, so whichever one answers accepts it.
  assert.equal(maxTokens({ id: 'qwen3-coder', max_output_tokens: 20_000, peers: announcing }), 20_000);
  // A seller that announces none counts as 16,384.
  const mixed = { id: 'qwen3-coder', peers: [...announcing, { peerId: quiet! }] };
  assert.equal(maxTokens(mixed), 16_384);
  // Pinned: that seller's own limit, capped at 32,000; a seller that announces none gets 16,384.
  assert.equal(maxTokens(mixed, `${roomy!}@qwen3-coder`), 32_000);
  assert.equal(maxTokens(mixed, `${tight!}@qwen3-coder`), 20_000);
  assert.equal(maxTokens(mixed, `${quiet!}@qwen3-coder`), 16_384);
  // Above the ceiling: capped.
  assert.equal(maxTokens({ id: 'big', max_output_tokens: 128_000, peers: [{ peerId: 'dd', capabilities: { maxOutputTokens: 128_000 } }] }), 32_000);
  // A low limit is what Auto asks for, so the seller that announced it accepts the request too.
  assert.equal(maxTokens({ id: 'small', max_output_tokens: 4_096, peers: [{ peerId: 'ee', capabilities: { maxOutputTokens: 4_096 } }, { peerId: 'ff', capabilities: { maxOutputTokens: 16_384 } }] }), 4_096);
  assert.equal(maxTokens({ id: 'small-and-quiet', peers: [{ peerId: 'hh', capabilities: { maxOutputTokens: 4_096 } }, { peerId: 'ii' }] }), 4_096);
  // None announced: the fallback, for a plain OpenAI-compatible gateway too.
  assert.equal(maxTokens({ id: 'quiet', peers: [{ peerId: 'gg' }] }), 16_384);
  assert.equal(maxTokens({ id: 'gpt-x' }), 16_384);
  assert.deepEqual(chatTokenLimits(null, 'unlisted'), { maxTokens: 16_384 });
  // Auto with one seller announcing 12,000 and one announcing none: the lower of the two.
  assert.equal(maxTokens({ id: 'twelve-and-quiet', peers: [{ peerId: 'll', capabilities: { maxOutputTokens: 12_000 } }, { peerId: 'mm' }] }), 12_000);
  const fallbackModel = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'anthropic-messages', supportsImages: false });
  assert.equal(fallbackModel.maxTokens, 16_384);
  // No window announced: the shared default window.
  assert.equal(fallbackModel.contextWindow, ANTSEED_MODEL_CONTEXT_WINDOW);
  // At most half the context window, so the prompt keeps the other half: a small model announcing its whole window.
  assert.equal(maxTokens({ id: 'small-window', context_length: 32_768, max_output_tokens: 32_000, peers: [{ peerId: 'jj', capabilities: { maxOutputTokens: 32_000 } }] }), 16_384);
  assert.equal(maxTokens({ id: 'tiny-window', context_length: 8_192, peers: [{ peerId: 'kk' }] }), 4_096);
  // The window is the sellers' own: pinned, that seller's; in Auto, the smallest any seller announces.
  const [wide, narrow] = ['d', 'e'].map((digit) => digit.repeat(40));
  const windows = { id: 'windows', peers: [
    { peerId: wide!, capabilities: { contextWindow: 65_536, maxOutputTokens: 32_000 } },
    { peerId: narrow!, capabilities: { contextWindow: 16_384, maxOutputTokens: 32_000 } },
  ] };
  assert.equal(maxTokens(windows, `${wide!}@windows`), 32_000);
  assert.equal(maxTokens(windows, `${narrow!}@windows`), 8_192);
  assert.equal(maxTokens(windows), 8_192);
  // A seller that announces its whole window as its output limit, beside one that announces no window.
  const whole = { id: 'whole', peers: [{ peerId: wide!, capabilities: { contextWindow: 32_000, maxOutputTokens: 32_000 } }, { peerId: narrow! }] };
  assert.equal(maxTokens(whole, `${wide!}@whole`), 16_000);
  assert.equal(maxTokens(whole), 16_000);
});

test('vision needs every peer to accept images unless the gateway guarantees it', () => {
  const mixed = toChatModel({
    id: 'm',
    type: 'text',
    peers: [{ peerId: 'a', categories: ['multimodal'] }, { peerId: 'b', categories: [] }],
  });
  assert.equal(mixed.supportsImages, false);
  const guaranteed = toChatModel({ id: 'g', type: 'text', architecture: { input_modalities: ['text', 'image'] } });
  assert.equal(guaranteed.supportsImages, true);
});

test('image models have no chat protocol', () => {
  const model = toChatModel({ id: 'flux', type: 'image', supported_protocols: ['openai-images'] });
  assert.equal(model.type, 'image');
  assert.equal(model.protocol, null);
  assert.equal(toChatModel({ id: 'img', supported_protocols: ['openai-images'] }).type, 'image');
});

test('the picker lists each model id once: tool-capable first, then most sellers, then by name', () => {
  const models = toChatModels([
    { id: 'b', name: 'Beta' },
    { id: 'a', name: 'alpha' },
    { id: 'b', name: 'Duplicate' },
    { id: 'c', name: 'Crowded', peers: [{ peerId: '1' }, { peerId: '2' }] },
    { id: 'd', name: 'Delta', capabilities: { tool_use: true } },
  ]);
  assert.deepEqual(models.map((model) => model.label), ['Delta', 'Crowded', 'alpha', 'Beta']);
});

test('thinking needs every seller to declare reasoning, or the pinned one', () => {
  const peers = [
    { peerId: 'AA', capabilities: { reasoning: true } },
    { peerId: 'bb', capabilities: { reasoning: false } },
  ];
  const mixed = toChatModel({ id: 'claude-haiku-5-5', peers });
  assert.deepEqual([mixed.reasoning, mixed.reasoningEverySeller, mixed.reasoningSellerIds], [true, undefined, ['aa']]);
  // The gateway's guarantee: every seller reported reasoning.
  const guaranteed = toChatModel({ id: 'm', capabilities: { reasoning: true }, peers: [{ peerId: 'cc' }] });
  assert.equal(guaranteed.reasoningEverySeller, true);
  const all = toChatModel({ id: 'm', peers: [{ peerId: 'dd', capabilities: { reasoning: true } }] });
  assert.equal(all.reasoningEverySeller, true);
  assert.equal(toChatModel({ id: 'm' }).reasoningEverySeller, undefined);
});

test('an Anthropic model carries its sellers\' reasoning flag, and stays reasoning for pi so a saved thinking level is never lowered', () => {
  const anthropic = (reasoning?: boolean) => makeGatewayModel({ modelId: 'claude-haiku-5-5', endpoint: ENDPOINT, protocol: 'anthropic-messages', supportsImages: false, ...(reasoning === undefined ? {} : { reasoning }) }) as AnthropicGatewayModel;
  assert.deepEqual([anthropic(true).sellersReason, anthropic(false).sellersReason, anthropic().sellersReason], [true, false, false]);
  // pi lowers a session's level to `off`, and saves that, for a model whose `reasoning` is false.
  assert.deepEqual([anthropic(true).reasoning, anthropic(false).reasoning], [true, true]);
  // The OpenAI protocols keep their own reasoning handling.
  assert.equal(makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-responses', supportsImages: false }).reasoning, true);
});

test('gateway models use the origin for Anthropic and /v1 for OpenAI, with a bearer key', () => {
  const anthropic = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'anthropic-messages', supportsImages: false });
  assert.equal(anthropic.baseUrl, 'http://127.0.0.1:8379');
  assert.equal(anthropic.api, 'anthropic-messages');
  assert.deepEqual(anthropic.headers, { authorization: 'Bearer antseed_key' });
  assert.deepEqual(anthropic.input, ['text']);
  // A protected run's every turn asks for its TEE level itself.
  const sealed = makeGatewayModel({ modelId: 'm', endpoint: { ...ENDPOINT, requireTee: true, teeLevel: 'sealed' }, protocol: 'anthropic-messages', supportsImages: false });
  assert.deepEqual(sealed.headers, { authorization: 'Bearer antseed_key', 'x-antseed-require-tee': '1', 'x-antseed-tee-level': 'sealed' });

  const openai = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: true, contextWindow: 1000 });
  assert.equal(openai.baseUrl, 'http://127.0.0.1:8379/v1');
  assert.equal(openai.api, 'openai-completions');
  assert.deepEqual(openai.input, ['text', 'image']);
  assert.equal(openai.contextWindow, 1000);
  assert.equal(makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-responses', supportsImages: false }).api, 'openai-responses');
});

test('apps default to free models first, then tool use, then the most sellers; never image models', () => {
  const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  const paid = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  const models = toChatModels([
    { id: 'paid-tools', capabilities: { tool_use: true }, peers: [{ peerId: '1', ...paid }, { peerId: '2', ...paid }, { peerId: '3', ...paid }] },
    { id: 'free-plain', peers: [{ peerId: '1', ...free }, { peerId: '2', ...free }] },
    { id: 'free-tools', capabilities: { tool_use: true }, peers: [{ peerId: '1', ...free }] },
    { id: 'free-image', type: 'image', peers: [{ peerId: '1', ...free }] },
  ]);
  assert.deepEqual(recommendAppModels(models).map((model) => model.id), ['free-tools', 'free-plain', 'paid-tools']);
});

test('an image model charging per image is not free, though its token prices are $0', () => {
  const models = toChatModels([
    { id: 'flux', type: 'image', peers: [{ peerId: 'a', inputUsdPerMillion: 0, outputUsdPerMillion: 0, minImageUsdPerImage: 0.005 }] },
    { id: 'chroma', type: 'image', peers: [{ peerId: 'b', inputUsdPerMillion: 0, outputUsdPerMillion: 0, minImageUsdPerImage: 0, maxImageUsdPerImage: 0 }] },
  ]);
  const paid = models.find((model) => model.id === 'flux');
  const free = models.find((model) => model.id === 'chroma');
  assert.equal(paid?.free, false);
  assert.equal(paid?.freeSellerId, null);
  assert.equal(paid?.minImageUsd, 0.005);
  assert.equal(free?.free, true);
});

test('a seller charging only for cached input is not free, as the buyer decides it', () => {
  const models = toChatModels([
    { id: 'cached-paid', peers: [{ peerId: 'a', inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.1 }] },
    { id: 'all-zero', peers: [{ peerId: 'b', inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 }] },
  ]);
  const paid = models.find((model) => model.id === 'cached-paid');
  assert.equal(paid?.free, false);
  assert.equal(paid?.freeSellerId, null);
  assert.equal(models.find((model) => model.id === 'all-zero')?.free, true);
});

test('sellers that take images are listed, for a chat pinned to one when not all of them do', () => {
  const model = toChatModel({
    id: 'mixed',
    peers: [
      { peerId: `0x${'A'.repeat(40)}`, capabilities: { inputs: ['text', 'image'] } },
      { peerId: 'b'.repeat(40), capabilities: { inputs: ['text'] } },
    ],
  } as never);
  assert.equal(model.supportsImages, false);
  assert.deepEqual(model.imageInputSellerIds, ['a'.repeat(40)]);
});

test('a seller reporting a capability as false does not count as having it', () => {
  const model = toChatModel({
    id: 'plain',
    capability_coverage: { tool_use: 1, reasoning: 1 },
    capabilities: { tool_use: false, reasoning: false },
    peers: [{ peerId: 'a', capabilities: { toolUse: false, reasoning: false } }],
  });
  assert.equal(model.toolUse, false);
  assert.equal(model.reasoning, false);
});

test('one seller declaring a capability is enough, even if another does not', () => {
  const model = toChatModel({
    id: 'mixed',
    capabilities: { tool_use: false },
    peers: [{ peerId: 'a', capabilities: { toolUse: true } }, { peerId: 'b', capabilities: { toolUse: false } }],
  });
  assert.equal(model.toolUse, true);
});

const teePeer = (peerId: string, teeTier: string, price: number, extra: Record<string, unknown> = {}) => ({
  peerId, inputUsdPerMillion: price, outputUsdPerMillion: price * 2, advertisedVerifierIds: ['antseed-verifier'], teeTier, ...extra,
});

test('free offers and prices count only sellers that meet the TEE level in effect', () => {
  const entry = {
    id: 'm',
    peers: [
      { peerId: 'open-free', inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      teePeer('relay-free', 'none', 0),
      teePeer('sealed-free', 'sealed', 0),
      teePeer('private-paid', 'private', 3),
    ],
  };
  const read = (teeLevel?: 'none' | 'sealed' | 'private') => {
    const model = toChatModel(entry, teeLevel ? { teeLevel } : {});
    return [model.free, model.freeSellerId, model.inputUsdPerMillion, model.outputUsdPerMillion, model.sellers];
  };
  assert.deepEqual(read(), [true, 'open-free', 0, 0, 4]);
  assert.deepEqual(read('none'), [true, 'open-free', 0, 0, 4]);
  // Behind an unapproved relay, a free seller in a TEE isn't Sealed either.
  assert.deepEqual(read('sealed'), [true, 'sealed-free', 0, 0, 2]);
  // In Private the free Sealed seller never answers: the model costs what the Private one asks.
  assert.deepEqual(read('private'), [false, null, 3, 6, 1]);
  // With no seller that meets the level there is no price to show.
  const sealedOnly = toChatModel({ id: 'c', peers: [teePeer('lab', 'sealed', 0)] }, { teeLevel: 'private' });
  assert.deepEqual([sealedOnly.free, sealedOnly.freeSellerId, sealedOnly.inputUsdPerMillion, sealedOnly.teeHasSealed, sealedOnly.teeHasPrivate], [false, null, null, true, undefined]);
});

test('a seller\'s stronger TEE offer counts for the level it meets, and leaves its cheaper one the price without a level', () => {
  const entry = { id: 'm', peers: [teePeer('aa', 'none', 0, { teeOffer: teePeer('aa', 'private', 3, { teeUpstreams: ['tee.example'] }) })] };
  const read = (teeLevel: 'none' | 'sealed' | 'private') => {
    const model = toChatModel(entry, { teeLevel });
    return [model.free, model.inputUsdPerMillion, model.sellers, model.teeTier, model.teeHasPrivate, model.teeUpstreams];
  };
  assert.deepEqual(read('none'), [true, 0, 1, 'private', true, ['tee.example']]);
  for (const level of ['sealed', 'private'] as const) assert.deepEqual(read(level), [false, 3, 1, 'private', true, ['tee.example']]);
});

test('a seller with an offer of every TEE tier counts with the cheapest one that meets the level', () => {
  const entry = { id: 'm', peers: [teePeer('aa', 'none', 0, { teeOffer: teePeer('aa', 'sealed', 3, { teeOffer: teePeer('aa', 'private', 7) }) })] };
  const read = (teeLevel: 'none' | 'sealed' | 'private') => {
    const model = toChatModel(entry, { teeLevel });
    return [model.inputUsdPerMillion, model.sellers, model.teeTier, model.teeHasSealed, model.teeHasPrivate];
  };
  assert.deepEqual([read('none'), read('sealed'), read('private')], [[0, 1, 'private', true, true], [3, 1, 'private', true, true], [7, 1, 'private', true, true]]);
});

test('offers nested without end, or not each of a stronger TEE tier, are read no further than that', () => {
  const nested = (tiers: string[]) => tiers.reduceRight<Record<string, unknown> | undefined>((teeOffer, tier, index) => teePeer('aa', tier, index, teeOffer ? { teeOffer } : {}), undefined)!;
  const read = (tiers: string[], teeLevel: 'sealed' | 'private') => {
    const model = toChatModel({ id: 'm', peers: [nested(tiers)] }, { teeLevel });
    return [model.sellers, model.inputUsdPerMillion, model.teeTier, model.teeHasPrivate ?? false];
  };
  const endless = Array<string>(5_000);
  assert.deepEqual(read(['none', ...endless.fill('sealed')], 'sealed'), [1, 1, 'sealed', false]);
  assert.deepEqual(read(['none', 'sealed', ...endless.fill('private')], 'private'), [1, 2, 'private', true]);
  assert.deepEqual(read(['none', 'sealed', 'none', 'private'], 'sealed'), [1, 1, 'sealed', false]);
});

test('a stronger TEE offer in a seller\'s place is shown with what it can do itself, not with the gateway\'s sum of the others', () => {
  const cheap = teePeer('aa', 'none', 0, { protocol: 'openai-chat-completions', capabilities: { inputs: ['image'], toolUse: true, reasoning: true, contextWindow: 4096, maxOutputTokens: 1024 } });
  const entry = {
    id: 'm', name: 'Model M', type: 'text', context_length: 4096, max_output_tokens: 1024, supported_protocols: ['openai-chat-completions'],
    architecture: { input_modalities: ['text', 'image'] }, capabilities: { tool_use: true, reasoning: true },
    peers: [{ ...cheap, teeOffer: teePeer('aa', 'private', 3, { protocol: 'openai-responses' }) }],
  };
  const read = (teeLevel: 'none' | 'private') => {
    const model = toChatModel(entry, { teeLevel });
    return [model.label, model.protocol, model.supportsImages, model.toolUse, model.reasoning, model.reasoningEverySeller, model.contextWindow, model.maxOutputTokens];
  };
  assert.deepEqual(read('none'), ['Model M', 'openai-chat-completions', true, true, true, true, 4096, 1024]);
  assert.deepEqual(read('private'), ['Model M', 'openai-responses', false, false, false, undefined, undefined, undefined]);
});

test('once a seller below the TEE level drops out, a model is shown with what the sellers left can do', () => {
  const chat = { protocol: 'openai-chat-completions' };
  const entry = {
    id: 'm', name: 'Model M', type: 'text', context_length: 4096, max_output_tokens: 1024, supported_protocols: ['openai-chat-completions'],
    architecture: { input_modalities: ['text', 'image'] }, capabilities: { tool_use: true, reasoning: true },
    peers: [
      teePeer('aa', 'none', 0, { ...chat, capabilities: { inputs: ['image'], toolUse: true, reasoning: true, contextWindow: 4096, maxOutputTokens: 1024 } }),
      teePeer('bb', 'private', 3, { ...chat, capabilities: { inputs: ['text'], toolUse: false, reasoning: false, contextWindow: 65536, maxOutputTokens: 8192 } }),
    ],
  };
  const read = (teeLevel: 'none' | 'sealed' | 'private') => {
    const model = toChatModel(entry, { teeLevel });
    return [model.label, model.sellers, model.supportsImages, model.toolUse, model.reasoning, model.contextWindow, model.maxOutputTokens];
  };
  assert.deepEqual(read('none'), ['Model M', 2, true, true, true, 4096, 1024]);
  for (const level of ['sealed', 'private'] as const) assert.deepEqual(read(level), ['Model M', 1, false, false, false, 65536, 8192]);
});

test('every seller free to anyone at the TEE level in effect is listed as free', () => {
  const entry = {
    id: 'm',
    peers: [
      { peerId: 'open-free', inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      teePeer('0xBB', 'sealed', 0, { cachedInputUsdPerMillion: 0 }),
      teePeer('aa', 'sealed', 0, { cachedInputUsdPerMillion: 0 }),
      teePeer('cached-paid', 'sealed', 0, { cachedInputUsdPerMillion: 0.1 }),
      teePeer('stakers', 'sealed', 0, { freeTier: { base: { stakersOnly: true } } }),
    ],
  };
  const sealed = toChatModel(entry, { teeLevel: 'sealed' });
  assert.deepEqual([sealed.freeSellerId, sealed.freeSellerIds], ['0xBB', ['bb', 'aa']]);
  assert.equal(toChatModel(entry, { teeLevel: 'private' }).freeSellerIds, undefined);
});

test('image prices and what a model can do count only sellers that meet the level too', () => {
  const entry = {
    id: 'img', type: 'image',
    peers: [
      { peerId: 'open', minImageUsdPerImage: 0.01, capabilities: { inputs: ['image'] } },
      teePeer('private', 'private', 0, { minImageUsdPerImage: 0.05 }),
    ],
  };
  const model = toChatModel(entry, { teeLevel: 'private' });
  assert.equal(model.minImageUsd, 0.05);
  assert.deepEqual(model.imageUsdBySeller, { private: 0.05 });
  assert.equal(model.imageInputSellerIds, undefined);
});

test('a model shows its best tier with that tier\'s upstreams, and none for sellers behind an unapproved relay', () => {
  const tee = (...peers: unknown[]) => {
    const { tee: badge, teeTier, teeUpstreams, teeHasSealed, teeHasPrivate } = toChatModel({ id: 'm', peers });
    return { badge, teeTier, teeUpstreams, teeHasSealed, teeHasPrivate };
  };
  const relay = teePeer('relay', 'none', 1, { teeUpstreams: ['relay.example.com'] });
  const lab = teePeer('lab', 'sealed', 1, { teeUpstreams: ['api.anthropic.com'] });
  const sealed = teePeer('end-to-end', 'private', 1, { teeUpstreams: ['inference.example'] });
  assert.deepEqual(tee(relay), { badge: false, teeTier: 'none', teeUpstreams: ['relay.example.com'], teeHasSealed: undefined, teeHasPrivate: undefined });
  assert.deepEqual(tee(relay, lab), { badge: true, teeTier: 'sealed', teeUpstreams: ['api.anthropic.com'], teeHasSealed: true, teeHasPrivate: undefined });
  assert.deepEqual(tee(lab, sealed), { badge: true, teeTier: 'private', teeUpstreams: ['inference.example'], teeHasSealed: true, teeHasPrivate: true });
  // A tier on a seller that doesn't list the TEE verifier, or one this app doesn't know, says nothing.
  assert.equal(tee({ peerId: 'c', teeTier: 'private' }).badge, false);
  assert.equal(tee(teePeer('d', 'platinum', 1)).badge, false);
});

test('each desktop chat sends its own session id, so chats that open alike stay apart', () => {
  const one = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, conversationId: 'conv-1' });
  const two = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, conversationId: 'conv-2' });
  assert.equal(one.headers?.['x-vpr-session-id'], 'conv-1');
  assert.equal(two.headers?.['x-vpr-session-id'], 'conv-2');
});

test('a seller that only advertises the TEE verifier, unchecked, doesn\'t make a model TEE', () => {
  const advertised = { peerId: 'a', inputUsdPerMillion: 1, outputUsdPerMillion: 2, advertisedVerifierIds: ['antseed-verifier'] };
  assert.equal(toChatModel({ id: 'm', peers: [advertised] }).tee, false);
  // An older buyer says how far the attestation reaches, but not where prompts go: no badge.
  assert.equal(toChatModel({ id: 'm', peers: [{ ...advertised, teeScope: 'end-to-end' }] }).tee, false);
  // Shared with a proven one, the model is TEE (some of its sellers are).
  assert.equal(toChatModel({ id: 'm', peers: [advertised, { ...advertised, peerId: 'b', teeTier: 'sealed' }] }).tee, true);
  assert.equal(toChatModel({ id: 'm', peers: [{ peerId: 'c', inputUsdPerMillion: 1, outputUsdPerMillion: 2 }] }).tee, false);
});

test('an Auto chat asks the gateway to prefer its expected seller; a chat without one sends no preference', () => {
  const preferring = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, preferredPeerId: 'ab12' });
  assert.equal(preferring.headers?.['x-antseed-prefer-peer'], 'ab12');
  const plain = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, preferredPeerId: null });
  assert.equal(plain.headers?.['x-antseed-prefer-peer'], undefined);
});

test('a chat session compacts early enough for a full reply, after its model is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-compaction-'));
  try {
    // A seller announcing 32,000 output tokens on a 131,072 window: pi must compact at 131,072 - 32,000, not - 16,384.
    const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, contextWindow: 131_072, maxTokens: 32_000 });
    // As the chat builds its session.
    const session = async () => {
      const authStorage = AuthStorage.inMemory();
      authStorage.setRuntimeApiKey(GATEWAY_PROVIDER_ID, ENDPOINT.apiKey);
      const modelRegistry = ModelRegistry.inMemory(authStorage);
      registerGatewayProvider(modelRegistry, model.api);
      const settingsManager = SettingsManager.inMemory();
      return (await createAgentSession({ cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(), settingsManager, authStorage, modelRegistry, model })).session;
    };
    const chat = await session();
    await setChatModel(chat, model);
    assert.deepEqual(chat.settingsManager.getCompactionSettings(), { enabled: true, reserveTokens: 32_000, keepRecentTokens: 20_000 });
    // Why the order matters: pi's setModel saves, and a save drops settings applied before it.
    const early = await session();
    early.settingsManager.applyOverrides({ compaction: { reserveTokens: 32_000 } });
    await early.setModel(model);
    assert.equal(early.settingsManager.getCompactionSettings().reserveTokens, 16_384);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('after compaction, the kept history leaves room for the summary, the next message and a full reply', () => {
  const PI_DEFAULTS = { reserveTokens: 16_384, keepRecentTokens: 20_000 };
  // A medium window and a reply of half of it: the prompt gets 19,000, so pi's 20,000 of kept history alone would not fit.
  const medium = chatCompaction({ contextWindow: 38_000, maxTokens: 19_000 }, PI_DEFAULTS);
  assert.deepEqual(medium, { reserveTokens: 19_000, keepRecentTokens: 9_500 });
  assert.ok(medium.keepRecentTokens * 2 <= 38_000 - 19_000);
  // A large window keeps pi's own settings; a reply above pi's reserve raises it.
  assert.deepEqual(chatCompaction({ contextWindow: 200_000, maxTokens: 16_384 }, PI_DEFAULTS), PI_DEFAULTS);
  assert.deepEqual(chatCompaction({ contextWindow: 200_000, maxTokens: 32_000 }, PI_DEFAULTS), { reserveTokens: 32_000, keepRecentTokens: 20_000 });
  // A small window: the reserve is at most half of it, so the prompt keeps the other half and compaction keeps history,
  // rather than summarising everything after every run.
  assert.deepEqual(chatCompaction({ contextWindow: 16_384, maxTokens: 8_192 }, PI_DEFAULTS), { reserveTokens: 8_192, keepRecentTokens: 4_096 });
  assert.deepEqual(chatCompaction({ contextWindow: 8_192, maxTokens: 4_096 }, PI_DEFAULTS), { reserveTokens: 4_096, keepRecentTokens: 2_048 });
});
