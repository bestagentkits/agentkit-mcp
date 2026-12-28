import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/docker/*.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 600_000,
    reporters: ['default'],
  },
});
