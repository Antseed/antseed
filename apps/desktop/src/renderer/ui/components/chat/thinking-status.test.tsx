import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatThinkingStatus, isProviderSlow, SLOW_AFTER_MS, SLOW_MESSAGE, useProviderSlow } from './thinking-status';

test('a status says the slow-provider note first, then the step, and nothing without one', () => {
  assert.equal(formatThinkingStatus(true, 'Switching to Private'), SLOW_MESSAGE);
  assert.equal(formatThinkingStatus(true, null), SLOW_MESSAGE);
  assert.equal(formatThinkingStatus(false, 'Switching to Private'), 'Switching to Private...');
  assert.equal(formatThinkingStatus(false, null), null);
});

test('a wait on the provider is slow once it lasts as long as the walking ant waits, and never without a wait', () => {
  assert.equal(isProviderSlow(1_000, 1_000 + SLOW_AFTER_MS - 1), false);
  assert.equal(isProviderSlow(1_000, 1_000 + SLOW_AFTER_MS), true);
  assert.equal(isProviderSlow(null, Number.MAX_SAFE_INTEGER), false);
});

test('a request that has waited long on its provider reads as slow from the start', () => {
  function Probe({ waitStartedAt }: { waitStartedAt: number | null }) {
    return <>{String(useProviderSlow(waitStartedAt))}</>;
  }
  assert.equal(renderToStaticMarkup(<Probe waitStartedAt={Date.now() - SLOW_AFTER_MS - 1_000} />), 'true');
  assert.equal(renderToStaticMarkup(<Probe waitStartedAt={Date.now()} />), 'false');
  assert.equal(renderToStaticMarkup(<Probe waitStartedAt={null} />), 'false');
});
