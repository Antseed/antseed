import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // node-datachannel is a native addon that segfaults in worker threads;
    // run the suite that loads it in a forked process instead. better-sqlite3
    // can do the same when a thread that started large sellers shuts down.
    poolMatchGlobs: [['**/{webrtc-transport,seller-price-reload}.test.ts', 'forks']],
  },
});
