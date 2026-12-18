#!/usr/bin/env node
// API Vault beta qualification runner (issue #166): runs the 30 fixed tasks with a model through
// (a) the gateway's MCP tools and (b) plain HTTP with the same credentials, then prints the score.
// It spends model tokens on the caller's account; the key never leaves the environment variable.
//
//   node scripts/api-vault-beta-tasks.mjs [--model gpt-5.4-mini] [--arms gateway,raw]
//     [--tasks anymd-01,dewee-02] [--reasoning low] [--out /tmp/api-vault-beta.json]
//
// Other endpoints: API_VAULT_TASKS_BASE_URL (a Chat Completions-compatible base URL) and
// API_VAULT_TASKS_KEY_ENV (the variable holding its key; default OPENAI_API_KEY).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    model: { type: 'string', default: 'gpt-5.4-mini' },
    arms: { type: 'string', default: 'gateway,raw' },
    tasks: { type: 'string' },
    reasoning: { type: 'string', default: 'low' },
    out: { type: 'string', default: '/tmp/api-vault-beta-tasks.json' },
  },
});

const keyEnv = process.env.API_VAULT_TASKS_KEY_ENV || 'OPENAI_API_KEY';
if (!process.env[keyEnv]) {
  console.error(`${keyEnv} is not set: the runner needs a model key. Nothing was run.`);
  process.exit(2);
}

const out = resolve(values.out);
const env = {
  ...process.env,
  API_VAULT_TASKS: '1',
  API_VAULT_TASKS_MODEL: values.model,
  API_VAULT_TASKS_ARMS: values.arms,
  API_VAULT_TASKS_REASONING: values.reasoning,
  API_VAULT_TASKS_OUT: out,
  ...(values.tasks ? { API_VAULT_TASKS_IDS: values.tasks } : {}),
};
const run = spawnSync(
  'pnpm',
  ['--filter', '@agentkit-mcp/core', 'exec', 'vitest', 'run', 'test/bench/api-vault-beta-model.test.ts'],
  { env, stdio: 'inherit' },
);

if (!existsSync(out)) {
  console.error('No result file was written: no task ran.');
  process.exit(run.status || 1);
}
const report = JSON.parse(readFileSync(out, 'utf8'));
console.log(`\nModel ${report.model} (reasoning ${report.reasoningEffort ?? 'default'})`);
for (const [arm, summary] of Object.entries(report.summary)) {
  console.log(
    `${arm.padEnd(8)} ${summary.successes}/${summary.runs} succeeded, ${summary.providerErrors} provider errors, ` +
      `${summary.canaryLeakRuns} runs with a credential in model-visible output, ` +
      `${summary.promptTokens} prompt + ${summary.completionTokens} completion tokens, ${summary.toolCalls} tool calls`,
  );
}
for (const result of report.results.filter((entry) => !entry.success)) {
  console.log(`  failed ${result.task} (${result.arm}): ${result.failures.join('; ')}`);
}
console.log(`\nResults: ${out}`);
process.exit(run.status ?? 1);
