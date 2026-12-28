// Exercise the operator script with a local, deterministic Wrangler response. No credentials or network.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const base = {
  runId: 'r1',
  priceVersion: '2026-12-23',
  meteredMicros: 10_000,
  infrastructure: { network: 3_000, storage: 1_000, workers: 1_000 },
  allocated: { paymentFeesMicros: 1_000, operationsMicros: 0, supportMicros: 2_000 },
};
const row = {
  id: base.runId,
  priceVersion: base.priceVersion,
  phase: 'ended',
  state: 'completed',
  submittedAt: 1,
  capMicros: 10_000,
  reasonCode: null,
  retryable: null,
  reportedState: 'completed',
  spend: JSON.stringify({
    capMicros: 10_000,
    actualMicros: 10_000,
    heldMicros: 0,
    unknownMicros: 0,
    remainingMicros: 0,
  }),
  usage: JSON.stringify([
    {
      assignmentId: 'task1',
      attemptId: 'attempt1',
      toolMicros: 0,
      openMicros: 0,
      model: { calls: 1, inputUnits: 1, cachedInputUnits: 0, outputUnits: 1, actualMicros: 10_000 },
      workspace: { usedMs: 0, platformMs: 0, actualMicros: 0, isComplete: true },
    },
  ]),
  ledger: JSON.stringify({
    valid: 1,
    ownerMatches: 1,
    versionMatches: 1,
    entries: 2,
    first: 10_000,
    hold: 10_000,
    settle: 10_000,
    release: 0,
    unknown: 0,
  }),
};

it.skipIf(process.platform === 'win32')(
  'reads expenses from stdin with --costs and redacts rejected input',
  () => {
    const bin = mkdtempSync(join(tmpdir(), 'swarm-tariff-'));
    try {
      const query = JSON.stringify([{ success: true, results: [row] }]);
      writeFileSync(join(bin, 'npx'), `#!/bin/sh\nprintf '%s' '${query}'\n`, { mode: 0o700 });
      const script = fileURLToPath(new URL('../../../scripts/swarm-tariff.mjs', import.meta.url));
      const run = (input) =>
        spawnSync(process.execPath, [script, '--local', ...(input ? ['--costs'] : [])], {
          encoding: 'utf8',
          env: { PATH: bin },
          input: input ? JSON.stringify(input) : '',
        });
      const original = run();
      expect(original.status).toBe(0);
      expect(original.stdout).toContain('Fully loaded margin: not known');
      const priced = run({ source: 'fixture', runs: [base] });
      expect(priced.status).toBe(0);
      expect(priced.stdout).toContain('Additional costs from fixture');
      expect(priced.stdout).toContain('total of 1 ended and priced runs: cost $0.015000, simulated price $0.030000');
      expect(priced.stdout).toContain('Fully loaded margin: $0.012000, 40.0%');
      for (const bad of [
        { source: 'fixture', runs: [{ ...base, runId: 'UNMATCHED' }] },
        { source: 'fixture', runs: [{ ...base, email: 'PRIVATE' }] },
        { source: 'reconciled-export', runs: [base] },
      ]) {
        const result = run(bad);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).not.toMatch(/UNMATCHED|PRIVATE/);
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  },
  30000,
);
