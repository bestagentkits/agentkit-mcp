import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { REAP_SPARING } from '../src/scripts.js';

/** Whether the sparing cleanup takes the process of such a status for a live one of the workspace user. */
function mine(state: string, threads: number, uid = 1000): boolean {
  const directory = mkdtempSync(join(tmpdir(), 'swarm-status-'));
  writeFileSync(
    join(directory, 'status'),
    `Name:\tx\nState:\t${state}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nThreads:\t${threads}\n`,
  );
  const functions = REAP_SPARING.slice(0, REAP_SPARING.indexOf('spare=$1'));
  // The script refuses to run as root, which tests may do.
  const program = `id() { echo 1000; }\n${functions}\nif mine "$1"; then echo yes; else echo no; fi`;
  try {
    return execFileSync('sh', ['-c', program, 'sh', directory], { encoding: 'utf8' }).trim() === 'yes';
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  ['S (sleeping)', 1, true],
  ['Z (zombie)', 1, false],
  ['X (dead)', 1, false],
  // The main thread has ended while others still run.
  ['Z (zombie)', 3, true],
])('a process in state %s with %i threads counts: %s', (state, threads, counts) => {
  expect(mine(state, threads)).toBe(counts);
});

test('a process of another user does not count', () => {
  expect(mine('Z (zombie)', 3, 0)).toBe(false);
});
