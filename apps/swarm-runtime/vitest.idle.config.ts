// An opt-in real-time observation. A busy machine or a host that keeps objects resident
// can make the result inconclusive, so this is separate from deterministic runtime tests.
import { defineConfig } from 'vitest/config';
import runtime from './vitest.config.js';

export default defineConfig({
  ...runtime,
  test: { ...runtime.test, include: ['test/idle/*.test.ts'], testTimeout: 90_000, reporters: ['default'] },
});
