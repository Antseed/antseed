export const meta = {
  description: 'Reasoning levels an upstream lists per model reach the buyer: `antseed seller start` fills them from the upstream\'s `/v1/models` (xAI\'s `capabilities.reasoning_effort`), the buyer sees them for that seller after discovery, a model listed without levels announces none, and a chat asking for a level reaches the upstream with it unchanged.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

const REASONER = 'reasoner-model';
const PLAIN = 'plain-model';
const LEVELS = ['low', 'medium', 'high'];

// cli mode, so the real `antseed seller start` runs the plugin's fill before it announces the services.
export const topology = {
  mode: 'cli',
  sellers: [{
    id: 'seller',
    providers: {
      mock: {
        plugin: 'openai',
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        services: { [REASONER]: { categories: ['chat'] }, [PLAIN]: { categories: ['chat'] } },
      },
    },
    // The seller's config names no levels: only the upstream's listing does, and only for the reasoner.
    mock: { reasoningEfforts: { [REASONER]: LEVELS } },
  }],
};

/** A service's capabilities as the buyer discovered them for one seller, whichever provider announced it. */
function discoveredCapabilities(peer, service) {
  return Object.values(peer?.providerServiceCapabilities ?? {}).map((provider) => provider?.services?.[service]).find(Boolean) ?? null;
}

const sameSet = (a, b) => Array.isArray(a) && a.length === b.length && [...a].sort().join() === [...b].sort().join();

export async function run(tb) {
  const [seller] = tb.sellers;
  const upstream = async () => tb.mockRequests(seller.id);

  const fresh = (await upstream()).filter((entry) => entry.path === '/v1/chat/completions').length;
  tb.check('scenario starts on a fresh testbench (no chats upstream)', fresh === 0, { chats: fresh });

  // What the buyer holds for this seller after discovery, not the seller's own config.
  const peer = (await tb.peers()).find((entry) => entry.peerId === seller.peerId);
  tb.check('the buyer discovered the seller', Boolean(peer), { peerId: seller.peerId });
  const reasoner = discoveredCapabilities(peer, REASONER);
  // The order is not part of the announcement (the signed encoding sorts the list), so it is compared as a set.
  tb.check(`the buyer sees the levels the upstream lists for ${REASONER}`, sameSet(reasoner?.reasoningEfforts, LEVELS),
    { discovered: reasoner?.reasoningEfforts ?? null, expected: LEVELS, capabilities: reasoner });
  const plain = discoveredCapabilities(peer, PLAIN);
  tb.check(`the buyer sees no levels for ${PLAIN}, which the upstream lists without any`, plain?.reasoningEfforts === undefined,
    { discovered: plain?.reasoningEfforts ?? null, capabilities: plain });

  // Where the levels came from: the seller's read of the listing at start.
  const listingReads = (await upstream()).filter((entry) => entry.method === 'GET' && entry.path === '/v1/models').length;
  tb.check('the seller read the upstream model listing at start', listingReads > 0, { listingReads });

  // A level the seller announces, asked for by the buyer, reaches the upstream unchanged.
  const reply = await tb.request('/v1/chat/completions', {
    body: { model: `${seller.peerId}@${REASONER}`, reasoning_effort: 'high', messages: [{ role: 'user', content: 'Think hard, then say hello.' }] },
  });
  const content = reply.json?.choices?.[0]?.message?.content ?? '';
  tb.check(`a chat to ${REASONER} with reasoning_effort high is answered`, reply.status === 200 && content.length > 0,
    { status: reply.status, content, body: reply.status === 200 ? undefined : reply.text.slice(0, 300) });
  const chats = (await upstream()).filter((entry) => entry.path === '/v1/chat/completions');
  tb.check('the upstream saw exactly that chat, with reasoning_effort high', chats.length === 1 && chats[0].model === REASONER && chats[0].reasoningEffort === 'high',
    chats.map(({ model, reasoningEffort }) => ({ model, reasoningEffort })));

  await tb.waitForPaidChannels(seller.id, { requests: 1, signed: tb.mockCostPerChat(seller.id, REASONER) });
  await tb.closeAll();
  await tb.assertSettlementMatchesSigned();
}
