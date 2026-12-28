import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/setup-fixtures/*.test.ts'], testTimeout: 110_000, fileParallelism: false },
});
