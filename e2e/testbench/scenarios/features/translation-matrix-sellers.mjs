// The translation matrix (translation-matrix.mjs) against a seller that speaks only Anthropic Messages and one that
// speaks only OpenAI Responses: every client API through the real SDKs, streamed and not, for every behaviour the mock
// can script in each API (`SCRIPTS_BY_API` in lib/mock.mjs). A Messages client of the Messages seller and a Responses
// client of the Responses seller pass through; every other client is translated by the buyer proxy. Mock only: the
// Messages seller is the `anthropic` plugin, which reaches the mock through the CLI's preload, and the Responses seller
// the `openai-responses` plugin on a mock Codex backend (lib/config.mjs, bindUpstream).
import { runMatrix } from './translation-matrix.mjs';

export const meta = {
  description: "Translation matrix against a Messages seller and a Responses seller: Anthropic Messages, OpenAI Chat Completions and OpenAI Responses clients (the real SDKs), streamed and not, for every scripted upstream behaviour each seller API has. Each client reads what its API reference promises, each case is charged by its seller as the mock's ledger says, and settlement equals what was signed. Mock only.",
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
export const topology = {
  mode: 'cli',
  sellers: [
    { id: 'messages', providers: { messages: { plugin: 'anthropic', defaults: PRICE, services: { 'testbench-messages': { categories: ['chat'] } } } } },
    { id: 'responses', providers: { responses: { plugin: 'openai-responses', defaults: PRICE, services: { 'testbench-responses': { categories: ['chat'] } } } } },
  ],
};

export async function run(tb) {
  tb.check('the sellers run on the mock (their plugins need the mock to stand in for their vendors)', tb.manifest.upstream !== 'live', { upstream: tb.manifest.upstream });
  await runMatrix(tb, { sellers: [{ api: 'messages', seller: tb.seller('messages') }, { api: 'responses', seller: tb.seller('responses') }] });
}
