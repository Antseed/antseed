// The desktop chat asked every seller for at most 8,192 output tokens. In a long agent run the model wrote a big file
// in one tool call, hit 8,192 halfway through the call's arguments and stopped with `finish_reason: "length"`. The
// buyer's telemetry showed it as `buyer_request_finished` with `finish_reason: "length"` and `output_tokens: 8192`.
// The agent parses the cut call's unfinished arguments and runs it: the file is written truncated and the model is
// told the write succeeded.
//
// Two sellers of one model announce different output limits (65,536 and 20,000 tokens). The desktop chat, in Auto,
// asks the mock upstream for a `write` call of 12,000 tokens, more than 8,192 and less than either limit. The chat
// must ask for the lowest announced limit (20,000), so the call is not cut, the write runs and the reply after it
// arrives. The buyer's own telemetry, captured by a local PostHog stand-in, must report that request finished by a
// tool call with all 12,000 output tokens, and no request finished at the output limit.
const MODEL = 'testbench-chat';
const WRITE_TOKENS = 12_000;
const LOWEST_LIMIT = 20_000;
const OLD_FIXED_LIMIT = 8_192;

export const meta = {
  description: 'A desktop chat tool call longer than 8,192 tokens: the chat asks for the sellers\' announced output limit, the call is not cut, the run replies, and buyer telemetry reports no finish at the length limit.',
  targets: ['local', 'fork'],
  requires: ['desktop', 'mockControl'],
};

const provider = (maxOutputTokens) => ({
  chat: {
    plugin: 'openai',
    defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
    services: { [MODEL]: { categories: ['chat'], capabilities: { maxOutputTokens } } },
  },
});

export const topology = {
  // Only the CLI buyer sends telemetry.
  mode: 'cli',
  buyer: { telemetry: 'capture' },
  sellers: [
    { id: 'roomy', providers: provider(65_536) },
    { id: 'tight', providers: provider(LOWEST_LIMIT) },
  ],
};

export async function run(tb) {
  // The listing the desktop reads: the buyer's lowest limit across the model's offers.
  const models = await tb.request('/v1/models');
  const entry = (models.json?.data ?? []).find((model) => model.id === MODEL);
  const announced = (entry?.peers ?? []).map((peer) => peer.capabilities?.maxOutputTokens ?? null).sort((a, b) => (a ?? 0) - (b ?? 0));
  tb.check('both sellers announce their output limit', announced.length === 2 && announced[0] === LOWEST_LIMIT && announced[1] === 65_536, announced);
  tb.check('the listing\'s guaranteed output limit is the lowest announced', entry?.max_output_tokens === LOWEST_LIMIT, entry?.max_output_tokens ?? 'none');

  const ui = await tb.desktop();
  const { page } = ui;
  // The user's telemetry opt-in, after the desktop wrote its own choice (off in a testbench) at launch.
  await tb.optInBuyerTelemetry();
  await ui.openChat();
  // Full access, so the write runs without an approval card, as in a user's long agent run.
  await page.locator('button[aria-haspopup="menu"]').filter({ hasText: /Ask first|Full access/ }).click();
  await page.getByRole('menuitemradio', { name: 'Full access' }).click();
  await page.waitForTimeout(1000);
  await ui.screenshot('full-access');

  const prompt = `[long-write:${WRITE_TOKENS}] [req:long-write] write the whole file`;
  await page.locator('textarea').first().fill(prompt);
  await page.getByRole('button', { name: 'Send message' }).click();
  // The reply after the write, or the run ending without one (the Stop button gone for 3 s).
  const outcome = await (async () => {
    const deadline = Date.now() + 180_000;
    let idleSince = null;
    while (Date.now() < deadline) {
      const proceed = page.getByRole('button', { name: 'Continue anyway' });
      if (await proceed.isVisible().catch(() => false)) await proceed.click().catch(() => {});
      const body = await ui.text();
      const at = body.lastIndexOf(prompt);
      if (at >= 0 && /Hello from testbench seller/.test(body.slice(at + prompt.length))) return 'reply';
      const running = await page.getByRole('button', { name: 'Stop', exact: true }).isVisible().catch(() => false);
      if (running || at < 0) idleSince = null;
      else if (idleSince === null) idleSince = Date.now();
      else if (Date.now() - idleSince >= 3000) return 'ended without a reply';
      await page.waitForTimeout(250);
    }
    return 'timeout';
  })();
  await ui.screenshot(`after-long-write-${outcome.replace(/\s+/g, '-')}`);

  // Everything is observed before any check, so the first failing check shows the whole run: what the upstream was
  // asked for and answered, how the desktop run ended, and the buyer's own `buyer_request_finished` events as PostHog
  // would have received them.
  const writes = [];
  const toolResults = [];
  for (const seller of tb.sellers) {
    for (const request of await tb.mockRequests(seller.id)) {
      if (request.longWrite) writes.push({ seller: seller.id, ...request.longWrite });
      if (request.toolResult) toolResults.push(request.toolResult);
    }
  }
  await tb.telemetryEvents({ event: 'buyer_request_finished', match: (event) => event.properties?.output_tokens >= OLD_FIXED_LIMIT, timeoutMs: 15_000 });
  const telemetry = (await tb.telemetryEvents({ event: 'buyer_request_finished' })).map((event) => ({
    outcome: event.properties?.outcome,
    finish_reason: event.properties?.finish_reason ?? null,
    output_tokens: event.properties?.output_tokens ?? null,
  }));
  const write = writes[0] ?? {};
  const observed = { upstreamWrite: write, writeResult: toolResults, desktop: outcome, buyerRequestFinished: telemetry };
  tb.metric('bufferedTelemetryEvents', telemetry.length);

  tb.check('the long write reached a seller upstream once', writes.length === 1, { ...observed, upstreamWrites: writes });
  tb.check(`the desktop chat asked for the lowest announced output limit (${LOWEST_LIMIT}), not ${OLD_FIXED_LIMIT}`, write.maxTokens === LOWEST_LIMIT, observed);
  tb.check('the upstream finished the write call instead of cutting it at max_tokens', write.finishReason === 'tool_calls', observed);
  tb.check(`the agent wrote the whole file (${WRITE_TOKENS * 4} bytes), not a truncated one`, toolResults.some((result) => result.includes(`wrote ${WRITE_TOKENS * 4} bytes`)), observed);
  tb.check('the desktop ran the write and showed the reply after it', outcome === 'reply', observed);
  tb.check('buyer telemetry reports the long write finished by its tool call with every output token',
    telemetry.some((event) => event.finish_reason === 'tool_call' && event.output_tokens === WRITE_TOKENS), observed);
  tb.check('buyer telemetry reports no request finished at the output limit', telemetry.length > 0 && telemetry.every((event) => event.finish_reason !== 'length'), observed);

  tb.check('no renderer errors during the run', ui.errors.length === 0, ui.errors.slice(0, 5));
  await ui.close();
}
