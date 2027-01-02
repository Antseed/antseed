import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Tests that run the ant-agent import this package through it: use the source under test, not a build.
  resolve: { alias: [{ find: /^@antseed\/node$/, replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)) }] },
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // node-datachannel is a native addon that segfaults in worker threads;
    // run the suite that loads it in a forked process instead.
    poolMatchGlobs: [['**/webrtc-transport.test.ts', 'forks']],
  },
});
