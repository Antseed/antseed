import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // streamdown ships its own React copy; keep a single one (as vite.config.ts does).
  // react-query is inlined so its hooks use that same copy in component tests.
  resolve: { dedupe: ['react', 'react-dom'], alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    server: { deps: { inline: ['streamdown', '@tanstack/react-query'] } },
  },
})
