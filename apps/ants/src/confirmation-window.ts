/**
 * How long the server waits for a submitted transaction's receipt. The dashboard watches a cancelled
 * request's job for the same time, so both sides read it from here.
 */
export const CONFIRMATION_WINDOW_MS = 30 * 60_000;
