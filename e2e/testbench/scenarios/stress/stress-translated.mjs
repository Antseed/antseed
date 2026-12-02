// The stress c8 load with half its requests sent as Anthropic Messages or OpenAI Responses, which the buyer proxy
// translates for the Chat Completions seller: translated streams under concurrency, judged by the same payment oracle.
import { GATES, stressRun, stressTopology } from '../../lib/stress.mjs';

export const meta = {
  description: '8 concurrent paid requests (120, half streamed), half of them Messages or Responses requests the buyer proxy translates for its Chat Completions seller, through Base-like RPCs; at least 99% succeed, every translated stream ends with its API\'s own end event, and the payment oracle finds delivered work paid exactly.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

export const topology = stressTopology();

export async function run(tb) {
  const outcome = await stressRun(tb, {
    load: { concurrency: 8, requests: 120, translatedRatio: 0.5 },
    gate: GATES.default,
  });
  const results = outcome?.results ?? [];
  const byApi = {};
  for (const entry of results) {
    const counts = (byApi[entry.api ?? 'chat'] ??= { requests: 0, ok: 0 });
    counts.requests += 1;
    if (!entry.error && !entry.clientAborted) counts.ok += 1;
  }
  tb.metric('requestsByApi', byApi);
  tb.check('the load sent Messages and Responses requests too', (byApi.messages?.requests ?? 0) > 0 && (byApi.responses?.requests ?? 0) > 0, byApi);
}
