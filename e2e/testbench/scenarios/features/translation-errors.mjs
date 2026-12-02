// The errors a client gets from the buyer proxy itself, through a real buyer and real sellers: a request only a seller
// of the client's own API can serve, a model no seller offers (502 `model_not_found`, as no peer serves it now), and a seller that is gone. Each is answered in the error
// shape of the client's API, and nothing is sent to a seller or signed for it.
//
// - Anthropic Messages: `{ type: 'error', error: { type, message }, request_id }`, `error.type` one of `ErrorObject`'s
//   types (@anthropic-ai/sdk), `request_id: string | null` (`ErrorResponse`).
// - OpenAI Chat Completions and Responses: `{ error: { message, type, param, code } }`.
// The requests only a native seller serves (packages/api-adapter/src/untranslatable.ts): a Responses request that
// continues a stored response (`previous_response_id`), a Responses sub-path (`/v1/responses/compact`), a Messages
// batch, a Messages compaction request (`compaction`) and a Chat web search (`web_search_options`).
export const meta = {
  description: 'Errors the buyer proxy writes itself, through a real buyer and real sellers: requests only a seller of the client\'s own API can serve (a stored Responses continuation, a Responses sub-path, a Messages batch, a Messages compaction, a Chat web search) sent toward a seller of another API, a model no seller offers, and a seller that stopped. Each gets a 4xx or 5xx in the client API\'s own error shape, and nothing reaches an upstream or is signed.',
  targets: ['local', 'fork'],
  requires: ['mockControl', 'sellerControl'],
};

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
export const topology = {
  mode: 'cli',
  sellers: [
    { id: 'chat', providers: { chat: { plugin: 'openai', defaults: PRICE, services: { 'testbench-chat': { categories: ['chat'] } } } } },
    { id: 'messages', providers: { messages: { plugin: 'anthropic', defaults: PRICE, services: { 'testbench-messages': { categories: ['chat'] } } } } },
  ],
};

const ANTHROPIC_ERROR_TYPES = ['invalid_request_error', 'authentication_error', 'billing_error', 'permission_error', 'not_found_error', 'rate_limit_error', 'timeout_error', 'api_error', 'overloaded_error'];
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Whether `json` is an error body of the client's API (see the header). */
export function errorShaped(client, json) {
  if (client === 'messages') {
    return isObject(json) && json.type === 'error' && isObject(json.error) && ANTHROPIC_ERROR_TYPES.includes(json.error.type)
      && typeof json.error.message === 'string' && json.error.message.length > 0 && 'request_id' in json;
  }
  return isObject(json) && isObject(json.error) && typeof json.error.message === 'string' && json.error.message.length > 0
    && (json.error.type === null || typeof json.error.type === 'string');
}

const MESSAGES_HEADERS = { 'anthropic-version': '2023-06-01' };
const PATHS = { messages: '/v1/messages', chat: '/v1/chat/completions', responses: '/v1/responses' };
/** A plain request of `client`'s API for `model`. */
function plain(client, model, prompt) {
  if (client === 'messages') return { model, max_tokens: 64, messages: [{ role: 'user', content: prompt }] };
  if (client === 'chat') return { model, max_completion_tokens: 64, messages: [{ role: 'user', content: prompt }] };
  return { model, max_output_tokens: 64, input: prompt };
}

export async function run(tb) {
  const chat = tb.seller('chat');
  const messages = tb.seller('messages');
  const [chatModel] = chat.models;
  const [messagesModel] = messages.models;
  const upstream = async () => {
    const counts = {};
    for (const seller of [chat, messages]) counts[seller.id] = (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST').length;
    return counts;
  };
  const signed = async () => Object.fromEntries(Object.entries(await tb.signedBySeller()).map(([id, amount]) => [id, String(amount)]));
  const ask = (client, body, { path = PATHS[client], headers = {}, stream = false } = {}) => tb.request(path, { body, stream, headers: { ...(client === 'messages' ? MESSAGES_HEADERS : {}), ...headers } });
  const parsed = (reply) => { try { return JSON.parse(reply.text); } catch { return null; } };
  const shape = (label, reply, client, status) => tb.check(label, status(reply.status) && errorShaped(client, parsed(reply)), { status: reply.status, body: reply.text.slice(0, 600) });

  const before = { upstream: await upstream(), signed: await signed() };
  tb.check('scenario starts on a fresh testbench (no upstream requests)', Object.values(before.upstream).every((count) => count === 0), before.upstream);

  // Requests only a native seller can serve, toward a seller of another API: 400 in the client's shape, never sent.
  const pin = (seller) => ({ 'x-antseed-pin-peer': seller.peerId });
  const refusals = [
    ['a Responses continuation of a stored response, toward the Chat seller', 'responses', { ...plain('responses', chatModel, 'And then?'), previous_response_id: 'resp_earlier' }, {}, (json) => json?.error?.code === 'native_protocol_required' && json.error.param === 'previous_response_id'],
    ['a Responses compaction sub-path, pinned to the Chat seller', 'responses', plain('responses', chatModel, 'Compact this.'), { path: '/v1/responses/compact', headers: pin(chat) }, (json) => json?.error?.type === 'invalid_request_error'],
    ['a Messages batch, pinned to the Chat seller', 'messages', { requests: [{ custom_id: 'one', params: plain('messages', chatModel, 'Hi.') }] }, { path: '/v1/messages/batches', headers: pin(chat) }, (json) => json?.error?.type === 'invalid_request_error'],
    ['a Messages compaction request, toward the Chat seller', 'messages', { ...plain('messages', chatModel, 'Summarize.'), compaction: { type: 'enabled' } }, {}, (json) => json?.error?.type === 'invalid_request_error'],
    ['a Chat web search, toward the Messages seller', 'chat', { ...plain('chat', messagesModel, 'What happened today?'), web_search_options: {} }, {}, (json) => json?.error?.code === 'native_protocol_required' && json.error.param === 'web_search_options'],
  ];
  const refused = [];
  for (const [label, client, body, options] of refusals) refused.push(await ask(client, body, options));

  // A model no seller offers, in every client API, streamed and not.
  const unknown = [];
  for (const client of ['messages', 'chat', 'responses']) {
    for (const stream of [false, true]) unknown.push([client, stream, await ask(client, { ...plain(client, 'no-such-model', 'Hello.'), ...(stream ? { stream: true } : {}) })]);
  }
  const afterRefusals = { upstream: await upstream(), signed: await signed() };

  // A seller that stopped: its clients get a server error in their own shape. Messages and Responses are translated.
  await tb.stopSeller('chat');
  const gone = [];
  for (const client of ['messages', 'chat', 'responses']) gone.push([client, await ask(client, plain(client, `${chat.peerId}@${chatModel}`, '[req:gone] Hello.'))]);
  await tb.startSeller('chat');
  const afterGone = { upstream: await upstream(), signed: await signed() };

  refusals.forEach(([label, client, , , detail], index) => {
    const reply = refused[index];
    shape(`${label}: a 400 in the ${client} client's error shape`, reply, client, (status) => status === 400);
    tb.check(`${label}: the refusal names why`, detail(parsed(reply)), reply.text.slice(0, 600));
  });
  for (const [client, stream, reply] of unknown) {
    // The buyer answers 502 model_not_found: no peer serves the model now, which on a network of peers can change.
    shape(`a model no seller offers, ${client} ${stream ? 'streamed' : 'whole'}: a 502 in the client's error shape`, reply, client, (status) => status === 502);
    tb.check(`a model no seller offers, ${client} ${stream ? 'streamed' : 'whole'}: it names the model as not found`, ['model_not_found', 'not_found_error'].includes(parsed(reply)?.error?.type) && parsed(reply)?.error?.code === 'model_not_found', reply.text.slice(0, 600));
  }
  for (const [client, reply] of gone) {
    shape(`a stopped seller, ${client}: a 5xx in the client's error shape`, reply, client, (status) => status >= 500);
  }
  tb.check('nothing reached an upstream', JSON.stringify(afterGone.upstream) === JSON.stringify(before.upstream), { before: before.upstream, afterRefusals: afterRefusals.upstream, after: afterGone.upstream });
  tb.check('nothing was signed', JSON.stringify(afterGone.signed) === JSON.stringify(before.signed), { before: before.signed, after: afterGone.signed });
}
