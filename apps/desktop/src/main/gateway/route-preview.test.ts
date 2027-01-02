import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { clearRoutePreviewCache, fetchRoutePreview, parseRoutePreview } from './route-preview.js';
import type { GatewayEndpoint } from './service.js';
import { splitPinnedModel } from '../../shared/pinned-model.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

test('parseRoutePreview lists allowed sellers in Auto order, then the excluded ones', () => {
  const preview = parseRoutePreview({
    model: 'deepseek-v4-flash',
    policy: { sort: null },
    sources: [{ level: 'buyer', policy: { sort: 'expected-cost' } }],
    modelAllowed: true,
    candidates: [
      { peerId: C, displayName: 'Blocked', rank: null, eligible: false, reasons: ['blocked by workspace'], inputUsdPerMillion: 1, outputUsdPerMillion: 2, trustScore: 40, selection: null },
      { peerId: `0x${B.toUpperCase()}`, displayName: '  ', rank: 2, eligible: true, reasons: [], inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.05, trustScore: null, selection: { successRate: 0.9 }, health: { status: 'failing' } },
      { peerId: A, displayName: 'Example Seller', rank: 1, eligible: true, reasons: ['free'], inputUsdPerMillion: 0, outputUsdPerMillion: 0, trustScore: 77, selection: { successRate: 0.98, firstTokenMs: 946, tokensPerSecond: 79 } },
    ],
  });
  assert.equal(preview.sort, 'expected-cost');
  assert.equal(preview.modelAllowed, true);
  assert.deepEqual(preview.candidates.map((candidate) => candidate.peerId), [A, B, C]);
  assert.deepEqual(preview.candidates[0], {
    peerId: A,
    name: 'Example Seller',
    rank: 1,
    eligible: true,
    reasons: ['free'],
    inputUsdPerMillion: 0,
    outputUsdPerMillion: 0,
    cachedInputUsdPerMillion: null,
    trustScore: 77,
    successRate: 0.98,
    firstTokenMs: 946,
    tokensPerSecond: 79,
    failing: false,
  });
  // A seller charging only for cache reads keeps that price, so it isn't shown as free.
  assert.equal(preview.candidates[1]!.cachedInputUsdPerMillion, 0.05);
  assert.equal(preview.candidates[1]!.name, null);
  assert.equal(preview.candidates[1]!.failing, true);
  assert.equal(preview.candidates[2]!.eligible, false);
});

test('parseRoutePreview keeps an attested seller\'s tier and upstreams, and invents none', () => {
  const [sealed, unknown, unattested] = parseRoutePreview({
    candidates: [
      { peerId: A, rank: 1, eligible: true, teeTier: 'sealed', teeUpstreams: ['api.anthropic.com', 7], teeDisclosures: ['upstream_receives_plaintext'], teePlatform: 'dstack' },
      { peerId: B, rank: 2, eligible: true, teeTier: 'platinum', teeUpstreams: ['api.anthropic.com'] },
      { peerId: C, rank: 3, eligible: true },
    ],
  }).candidates;
  assert.deepEqual([sealed!.teeTier, sealed!.teeUpstreams, sealed!.teeDisclosures, sealed!.teePlatform], ['sealed', ['api.anthropic.com'], ['upstream_receives_plaintext'], 'dstack']);
  for (const candidate of [unknown!, unattested!]) assert.ok(!('teeTier' in candidate) && !('teeUpstreams' in candidate));
});

test('parseRoutePreview says what the seller Auto expects rests on: only TEE in the way, cooling down, a routed model', () => {
  const [plain, blocked, busy] = parseRoutePreview({
    candidates: [
      { peerId: A, rank: 1, eligible: true, teeOnly: 'yes', selection: { coolingDown: false, routeChainPosition: null } },
      { peerId: B, rank: null, eligible: false, teeTier: 'sealed', teeOnly: true },
      { peerId: C, rank: 2, eligible: true, selection: { coolingDown: true, routeChainPosition: 1 } },
    ],
  }).candidates.sort((a, b) => a.peerId.localeCompare(b.peerId));
  for (const flag of ['teeOnly', 'coolingDown', 'routeChain']) assert.ok(!(flag in plain!), flag);
  assert.equal(blocked!.teeOnly, true);
  assert.deepEqual([busy!.coolingDown, busy!.routeChain], [true, true]);
});

test('parseRoutePreview reads a disallowed model and tolerates a malformed body', () => {
  assert.equal(parseRoutePreview({ model: 'x', modelAllowed: false, candidates: [] }).modelAllowed, false);
  assert.deepEqual(parseRoutePreview(null), { model: '', modelAllowed: true, sort: null, candidates: [] });
});

test('console sign-in does not follow a redirect with the key', async () => {
  const listen = (server: Server) => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }));
  const seenElsewhere: string[] = [];
  const elsewhere = createServer((req, res) => { seenElsewhere.push(req.url ?? ''); res.end('{}'); });
  const target = await listen(elsewhere);
  const gateway = createServer((_req, res) => {
    res.writeHead(307, { location: `${target}/steal` });
    res.end();
  });
  const origin = await listen(gateway);
  try {
    clearRoutePreviewCache();
    const endpoint: GatewayEndpoint = { mode: 'remote', origin, apiKey: 'antseed_secret' };
    await assert.rejects(fetchRoutePreview(endpoint, 'some-model'));
    assert.deepEqual(seenElsewhere, []);
  } finally {
    clearRoutePreviewCache();
    gateway.close();
    elsewhere.close();
  }
});

test('parseRoutePreview says that the policy routes the model, by any of its ids, also when no seller on the route is there', () => {
  const candidates = [{ peerId: A, rank: 1, eligible: true, selection: {} }, { peerId: B, rank: 2, eligible: true, selection: {} }];
  const parse = (model: string, routed: string, level: 'key' | 'buyer' = 'key') => {
    const policy = { modelRoutes: { [routed]: { peerIds: [C] } } };
    return parseRoutePreview({ model, candidates, policy: level === 'key' ? policy : {}, sources: level === 'buyer' ? [{ level, policy }] : [] });
  };
  for (const [model, routed] of [['glm-5.3-flash', 'glm-5.3-flash'], ['glm-5.3-flash', 'z-ai/glm-5.3-flash'], ['GLM-5.3-Flash', 'glm-53-flash'], ['glm-5.3-flash', `${C}@glm-5.3-flash`]] as const) {
    assert.equal(parse(model, routed).modelRoute, true, `${model} by ${routed}`);
  }
  assert.equal(parse('glm-5.3-flash', 'glm-5.3-flash', 'buyer').modelRoute, true);
  assert.equal('modelRoute' in parse('glm-5.3-flash', 'kimi-k2'), false);
  assert.equal('modelRoute' in parseRoutePreview({ model: 'glm-5.3-flash', candidates }), false);
});

test('parseRoutePreview reads a policy\'s model key as the buyer does, whatever stands before its first @', () => {
  const parse = (routed: string, model = 'gpt-5') => parseRoutePreview({
    model, policy: { modelRoutes: { [routed]: { peerIds: [C] } } }, candidates: [{ peerId: A, rank: 1, eligible: true, selection: {} }],
  });
  for (const routed of [`0X${'C'.repeat(40)}@gpt-5`, 'peer@gpt-5', ' peer@GPT-5 ', 'peer@openai/gpt-5', '@gpt-5']) assert.equal(parse(routed).modelRoute, true, routed);
  for (const routed of ['peer@gpt-4', 'peer@', 'peer@other@gpt-5']) assert.equal('modelRoute' in parse(routed), false, routed);
  // A pin still needs a seller id.
  assert.deepEqual(splitPinnedModel('peer@gpt-5'), { modelId: 'peer@gpt-5', peerId: null });
});
