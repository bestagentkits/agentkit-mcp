import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/benchmark/*.test.ts'],
    // Longer than the deadline of a batch. The runner itself ends a run in time.
    testTimeout: 10 * 60 * 60 * 1000,
    reporters: ['default'],
    disableConsoleIntercept: true,
  },
});
