import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './test/wrangler.jsonc' },
      miniflare: {
        bindings: {
          SWARM_RUNTIME_KEY: 'k'.repeat(48),
          DEEPSEEK_API_KEY: ['synthetic', 'provider', 'key'].join('-'),
          PREVIEWS: 'on',
          PREVIEW_LABEL_KEY: 'p'.repeat(48),
        },
      },
    }),
  ],
  // One copy of Pi's module state for the harness and the tests.
  resolve: { dedupe: ['@earendil-works/pi-ai', '@earendil-works/pi-durable'] },
  test: {
    include: ['test/*.test.ts'],
    // Crash tests reset every Durable Object of the process, also those of other files.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
