// An automatically routed request whose seller answers empty (no text, no tool call) is sent to one more seller, and
// the client gets that seller's answer. Two sellers offer the same model; the cheaper one, which the buyer tries
// first, answers every request empty. The first request (a Messages client, translated) is retried on the second
// seller. The empty answer counts against its seller, so a later request may go to the second seller straight away;
// one that goes to the empty seller is retried the same way. Each seller is charged exactly for the answers its mock
// delivered, an empty answer it delivered whole included (the buyer received it), the buyer signs exactly those
// charges, and the chain settles what was signed.
export const meta = {
  description: 'A seller that answers empty is retried on a second seller of the same model: a translated Messages request is answered by the second seller after the cheaper one answered empty, every later request is answered by the second seller, with or without the empty seller first, every client reads the second seller\'s text, and each seller is charged and paid exactly for what its mock delivered.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

const SERVICE = 'testbench-chat';
const provider = (price) => ({ chat: { plugin: 'openai', defaults: { inputUsdPerMillion: price, outputUsdPerMillion: price }, services: { [SERVICE]: { categories: ['chat'] } } } });
export const topology = {
  mode: 'cli',
  sellers: [
    // The cheaper seller is tried first.
    { id: 'empty', providers: provider(1), mock: { emptyAnswers: true } },
    { id: 'good', providers: provider(3) },
  ],
};

export async function run(tb) {
  const model = SERVICE;
  const posts = async (id) => (await tb.mockRequests(id)).filter((entry) => entry.method === 'POST');
  const earlier = [...await posts('empty'), ...await posts('good')];
  tb.check('scenario starts on a fresh testbench (no upstream requests)', earlier.length === 0, earlier);

  const prompt = (tag) => `[req:${tag}] Say hello.`;
  const asks = {
    messages: (tag) => tb.request('/v1/messages', { headers: { 'anthropic-version': '2023-06-01' }, body: { model, max_tokens: 64, messages: [{ role: 'user', content: prompt(tag) }] } }),
    chat: (tag) => tb.request('/v1/chat/completions', { body: { model, max_completion_tokens: 64, messages: [{ role: 'user', content: prompt(tag) }] } }),
    responses: (tag) => tb.request('/v1/responses', { body: { model, max_output_tokens: 64, input: prompt(tag) } }),
  };
  const textOf = {
    messages: (json) => (json?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join(''),
    chat: (json) => json?.choices?.[0]?.message?.content ?? '',
    responses: (json) => (json?.output ?? []).flatMap((item) => item.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text).join(''),
  };
  const replies = {};
  for (const client of Object.keys(asks)) replies[client] = await asks[client](`retry-${client}`);

  const ledgers = { empty: (await tb.deliveries('empty')).byTag, good: (await tb.deliveries('good')).byTag };
  for (const [client, reply] of Object.entries(replies)) {
    const tag = `retry-${client}`;
    tb.check(`the ${client} client got an answer`, reply.status === 200, { status: reply.status, body: reply.text.slice(0, 400) });
    tb.check(`the ${client} client read the second seller's text`, /Hello from testbench seller good/.test(textOf[client](reply.json)), reply.text.slice(0, 400));
    if (client === 'messages') tb.check('the empty seller answered the first request first, empty, and was not asked again', ledgers.empty[tag]?.status === 'ok' && !ledgers.empty[tag].attempts, ledgers.empty[tag]);
    else tb.check(`the empty seller was asked the ${client} request at most once`, !ledgers.empty[tag]?.attempts, ledgers.empty[tag] ?? null);
    tb.check(`the second seller answered the ${client} request once`, ledgers.good[tag]?.status === 'ok' && !ledgers.good[tag].attempts, ledgers.good[tag]);
  }
  tb.metric('retried', Object.keys(ledgers.empty).length);

  // The money, per seller: its own charges against its mock's ledger, then what the buyer signed and the chain settled.
  const charged = {};
  for (const id of ['empty', 'good']) {
    const delivered = Object.values(ledgers[id]).reduce((sum, entry) => sum + (entry.status === 'ok' ? BigInt(entry.cost) : 0n), 0n);
    const answers = Object.values(ledgers[id]).length;
    await tb.waitFor(async () => (await tb.sellerCosts(id)).length >= answers, `the ${id} seller's charges`, { timeoutMs: 15_000, intervalMs: 200 }).catch(() => {});
    const lines = await tb.sellerCosts(id);
    charged[id] = lines.reduce((sum, line) => sum + line.cost, 0n);
    tb.check(`the ${id} seller charged exactly what its mock delivered, once per answer`, lines.length === answers && charged[id] === delivered, { charged: lines.map((line) => String(line.cost)), delivered: String(delivered) });
  }
  await tb.closeAll();
  const signed = await tb.signedBySeller();
  tb.check('the buyer signed exactly what each seller charged', ['empty', 'good'].every((id) => signed[id] === charged[id]), { signed: Object.fromEntries(Object.entries(signed).map(([id, amount]) => [id, String(amount)])), charged: Object.fromEntries(Object.entries(charged).map(([id, amount]) => [id, String(amount)])) });
  await tb.assertSettlementMatchesSigned(signed);
}
