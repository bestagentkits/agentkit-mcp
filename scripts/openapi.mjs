#!/usr/bin/env node
// Regenerate docs/openapi.yaml from the management API's zod schemas. The generator is the same
// code the contract test runs, so `pnpm openapi` and the stale-file check can never disagree.
import { spawnSync } from 'node:child_process';

const result = spawnSync('pnpm', ['--filter', '@agentkit-mcp/core', 'exec', 'vitest', 'run', 'test/openapi.test.ts'], {
  stdio: 'inherit',
  env: { ...process.env, OPENAPI_WRITE: '1' },
  shell: process.platform === 'win32',
});
if (result.error) {
  console.error(`pnpm openapi could not run vitest: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
