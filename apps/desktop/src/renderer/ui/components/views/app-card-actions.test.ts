import { expect, it } from 'vitest';
import { errorCardActions, offersConnectAnyway } from './app-card-actions';

it('keeps Connect for a seemingly missing tool on Windows, where it may be inside WSL', () => {
  expect(offersConnectAnyway('win32')).toBe(true);
  expect(offersConnectAnyway('darwin')).toBe(false);
  expect(offersConnectAnyway('linux')).toBe(false);
  expect(offersConnectAnyway(undefined)).toBe(false);
});

it('keeps a way out for a connected app with an error: Retry and Disconnect, not a dead card', () => {
  // After the model-list retries run out the app is still connected, with its error.
  expect(errorCardActions(true)).toEqual(['retry', 'disconnect']);
  expect(errorCardActions(false)).toEqual(['connect']);
});
