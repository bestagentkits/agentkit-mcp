import { planSetup } from '@agentkit-mcp/swarm';
import { describe, expect, test } from 'vitest';
import { compareTests, evidence, type Observation, observe, type Phase } from '../src/verification-result.js';

const command = ['node', '--test'];
const script = (output: string, exitCode = 0, truncated = false, timedOut = false) =>
  observe('check', command, { output, exitCode, timedOut, truncated }, 27, 1);

function phase(kind: Phase['phase'], steps: Observation[], status: Phase['status']): Phase {
  const plan = planSetup({ 'example.test.mjs': '' });
  plan.checks = steps.filter((row) => row.kind === 'check').map((row) => row.command);
  return {
    phase: kind,
    base: 'a'.repeat(40),
    patch: kind === 'base' ? null : 'b'.repeat(64),
    image: `sha256:${'c'.repeat(64)}`,
    platform: 'linux-x64',
    versions: { node: '24.24.0', ...plan.versions },
    inputs: 'inputs',
    tests: 'tests',
    ms: 27,
    plan,
    steps,
    status,
    reason: 'A check failed.',
  };
}
const report = (before: Observation[], after: Observation[]) =>
  compareTests(phase('base', before, 'TEST_FAILED'), phase('patch', after, 'TEST_FAILED'));

describe('observed test outcomes', () => {
  test.each([
    ['TAP', '# tests 3\n# pass 2\n# fail 0\n# skipped 1', 2],
    ['Node spec', 'ℹ tests 2\nℹ pass 2\nℹ fail 0', 2],
    ['Vitest', ' Test Files  1 passed (1)\n      Tests  3 passed (3)', 3],
    ['Jest', 'Test Suites: 2 passed, 2 total\nTests: 1 skipped, 4 passed, 5 total', 4],
    ['Bun', '2 pass\n 0 fail\n 4 expect() calls', 2],
    ['unittest', 'Ran 3 tests in 0.001s\n\nOK (skipped=1)', 2],
    ['pytest', '=== 4 passed, 1 skipped in 0.23s ===', 4],
    ['pytest -q', '..\n2 passed in 0.01s', 2],
    ['pnpm recursive', 'packages/core test:    Tests  3 passed (3)\npackages/test test:   Tests  4 passed (4)', 7],
  ] as const)('counts passing tests without counting files or suites in %s', async (_, text, passed) => {
    expect(await script(text)).toMatchObject({ exit: 0, ms: 27, status: 'TEST_PASSED', counts: { passed } });
  });

  test.each([
    ['', 0],
    ['# tests 0\n# pass 0\n# fail 0', 0],
    ['Vitest\nNo test files found', 1],
    ['no tests ran in 0.03s', 5],
    ['Ran 0 tests in 0.001s\nOK', 0],
    ['Ran 4 tests in 0.001s\nOK (skipped=4)', 0],
    ['Test Files 1 passed (1)\nTests 4 skipped', 0],
    ['Test Suites: 1 passed, 1 total\nTests: 4 skipped, 4 total', 0],
    ['1 passed validation', 0],
    ['Ran 3 tests in 0.2s', 0],
    ['# pass 3', 130],
    ['# pass 3', 124],
    ['# pass 3', 137],
    ['# pass 3', 143],
    ['# pass 3', 79],
    ['# pass 3', 78],
  ] as const)('does not report a pass for incomplete or empty results %#', async (text, code) => {
    expect((await script(text, code)).status).toBe('NOT_VERIFIED');
  });

  test('does not turn a timeout or a truncated stream into a pass', async () => {
    expect((await script('# pass 1\n# fail 0', 0, false, true)).status).toBe('NOT_VERIFIED');
    expect((await script('# pass 1\n# fail 0', 0, true)).status).toBe('NOT_VERIFIED');
  });

  test.each([
    ['# pass 1\n# fail 1', 1],
    ['Tests: 1 failed, 2 passed', 1],
    ['2 passed, 1 error in 0.20s', 1],
    ['Ran 3 tests in 0.1s\nFAILED (errors=1, failures=1)', 2],
  ] as const)('does not let zero exit hide explicit failures %#', async (text, failed) => {
    expect(await script(text)).toMatchObject({ status: 'TEST_FAILED', counts: { failed } });
  });

  test.each([
    ['npm ERR! Cannot install with an outdated lockfile', 1, 'DEPENDENCY_FAILED'],
    ['npm ERR! 403 Forbidden - GET', 1, 'NETWORK_BLOCKED'],
    ['Failed to fetch package', 1, 'NETWORK_BLOCKED'],
    ['Temporary failure in name resolution', 1, 'NETWORK_BLOCKED'],
    ['This workspace may not reach this address', 1, 'NETWORK_BLOCKED'],
    ['No module named pip', 1, 'RUNTIME_MISSING'],
    ['make: g++: No such file or directory', 2, 'RUNTIME_MISSING'],
    ['node: not found', 127, 'RUNTIME_MISSING'],
    ['npm ERR! EBADENGINE', 1, 'RUNTIME_MISSING'],
    ['# pass 1000', 0, 'INSTALLED'],
  ] as const)('distinguishes installation outcomes %#', async (output, exitCode, status) => {
    const result = await observe(
      'install',
      ['npm', 'ci'],
      { output, exitCode, timedOut: false, truncated: false },
      200,
      2,
    );
    expect(result).toMatchObject({ status, counts: { passed: null, failed: null }, attempt: 2, ms: 200 });
  });
});

describe('base and patch comparisons', () => {
  test.each([
    ['TAP', 'not ok 1 - old failure\n# pass 0\n# fail 1'],
    ['Node spec', '✖ old failure (2.3ms)\nℹ pass 0\nℹ fail 1\n✖ failing tests:\n✖ old failure (2.3ms)'],
    ['unittest', 'FAIL: test_example (test_mod.Suite.test_example)\nRan 1 test in 0.2s\nFAILED (failures=1)'],
    ['pytest', 'FAILED tests/test_x.py::test_example - AssertionError: False\n1 failed in 0.1s'],
    ['Bun', '(fail) old failure [2.3ms]\n0 pass\n1 fail'],
    ['Vitest', ' × old failure 2ms\n Tests 1 failed (1)'],
    ['Jest', ' ● old failure\nTests: 1 failed, 1 total'],
  ])('recognizes the same %s failure across attempts with different timings', async (_, text) => {
    const before = await script(text, 1);
    const after = await script(text.replaceAll('2.3ms', '7.8ms').replace(' 2ms', ' 9ms'), 1);
    expect(before.failures).toHaveLength(1);
    expect(report([before], [after]).status).toBe('BASELINE_FAILED');
  });

  test('keeps a new failure visible beside an existing failure and with equal failure counts', async () => {
    const before = await script('not ok 1 - original\n# fail 1', 1);
    for (const output of ['not ok 1 - original\nnot ok 2 - new\n# fail 2', 'not ok 1 - new\n# fail 1']) {
      expect(report([before], [await script(output, 1)]).status).toBe('TEST_FAILED');
    }
  });

  test('never classifies a changed input, partial output or missing identity as an existing failure', async () => {
    for (const output of ['# fail 1', 'Ran 2 tests in 0.12s\nFAILED (failures=1)', 'not ok 1 - original\n# fail 2']) {
      const step = await script(output, 1);
      expect(report([step], [step]).status).toBe('TEST_FAILED');
    }
    const original = await script('not ok 1 - original\n# fail 1', 1);
    const partial = await script('not ok 1 - original\n# fail 1', 1, true);
    expect(report([original], [partial]).status).toBe('TEST_FAILED');
    const base = phase('base', [original], 'TEST_FAILED');
    const patch = phase('patch', [original], 'TEST_FAILED');
    for (const change of [
      { platform: 'linux-arm64' },
      { image: 'other' },
      { tests: 'other' },
      { inputs: 'other' },
      { versions: { node: '22.0.0' } },
    ]) {
      expect(compareTests(base, { ...patch, ...change }).status).toBe('TEST_FAILED');
    }
  });

  test('requires every plan pin while allowing an unavailable unused version probe', async () => {
    const pass = await script('# pass 1\n# fail 0');
    const base = phase('base', [pass], 'TEST_PASSED');
    const patched = phase('patch', [pass], 'TEST_PASSED');
    const required = { node: '24.24.0', npm: '11.21.3' };
    if (!base.plan || !patched.plan) throw new Error('Missing plan');
    base.plan.versions = patched.plan.versions = required;
    base.versions = { ...required, uv: '1.2.3' };
    patched.versions = { ...required };
    expect(compareTests(base, patched).status).toBe('TEST_PASSED');
    expect(compareTests({ ...base, versions: required }, { ...patched, versions: base.versions }).status).toBe(
      'TEST_PASSED',
    );
    for (const versions of [{ node: required.node }, { ...required, node: '20.0.0' }, { ...required, uv: '1.2.4' }])
      expect(compareTests(base, { ...patched, versions }).status).toBe('NOT_VERIFIED');
    const missing = { node: required.node };
    expect(compareTests({ ...base, versions: missing }, { ...patched, versions: missing }).status).toBe('NOT_VERIFIED');
    expect(compareTests(base, { ...patched, image: 'other' }).status).toBe('NOT_VERIFIED');
  });

  test('only accepts a repair with a comparable baseline and every intended check', async () => {
    const fail = await script('not ok 1 - original\n# fail 1', 1);
    const pass = await script('# pass 1\n# fail 0');
    const base = phase('base', [fail], 'TEST_FAILED');
    const repaired = phase('patch', [pass], 'TEST_PASSED');
    expect(compareTests(base, repaired).status).toBe('TEST_PASSED');
    expect(compareTests(undefined, repaired).status).toBe('NOT_VERIFIED');
    expect(compareTests({ ...base, status: 'NOT_VERIFIED' }, repaired).status).toBe('NOT_VERIFIED');
    const missed = phase('patch', [{ ...pass, command: ['make', 'test'] }], 'TEST_PASSED');
    expect(compareTests(base, missed)).toMatchObject({ commandsChanged: true, status: 'NOT_VERIFIED' });
    const extra = phase('patch', [pass, { ...pass, command: ['make', 'test'] }], 'TEST_PASSED');
    expect(compareTests(base, extra)).toMatchObject({ commandsChanged: true, status: 'TEST_PASSED' });
    expect(compareTests(base, { ...extra, steps: [pass] }).status).toBe('NOT_VERIFIED');
    expect(compareTests(base, { ...repaired, versions: { node: '20.0.0' } }).status).toBe('NOT_VERIFIED');
  });

  test('preserves per-check details while removing log text, sensitive test names and assertion details', async () => {
    const marker = 'synthetic-private-failure';
    const fail = await script(`not ok 1 - ${marker}\n# fail 1`, 1);
    const pass = await script('# pass 3\n# fail 0');
    const mixed = report([pass], [pass, { ...fail, command: ['make', 'test'] }]);
    expect(mixed.status).toBe('TEST_FAILED');
    expect(fail.log).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.stringify(mixed)).not.toContain(marker);
    const visible = evidence(mixed, 'test-artifact');
    expect(visible.summary).toContain('test-artifact');
    expect(visible.summary).toContain(mixed.patch.base);
    expect(visible.checks.join('\n')).toContain('make test');
    expect(visible.checks.join('\n')).toContain('exit 1, 27 ms');
    expect(visible.checks.join('\n')).toContain('passed 3, failed 0');
    expect(evidence(mixed, null).gap.join(' ')).toContain('could not be saved');
  });
});

describe('completeness and cross-suite identity', () => {
  test('cannot pass with a missing patch or a reduced test count', async () => {
    const one = await script('# pass 1\n# fail 0');
    const two = await script('# pass 2\n# fail 0');
    const before = phase('base', [two], 'TEST_PASSED');
    expect(compareTests(before, phase('patch', [one], 'TEST_PASSED')).status).toBe('NOT_VERIFIED');
    expect(compareTests(before, { ...phase('patch', [two], 'TEST_PASSED'), patch: null }).status).toBe('NOT_VERIFIED');
  });

  test('keeps the identity of the workspace and file when identical names fail', async () => {
    for (const output of [
      'packages/a test: not ok 1 - validation\npackages/a test: # fail 1',
      "not ok 1 - validation\n  ---\n  location: '/tmp/ak-test-aa11/source/packages/a/example.test.js:10:2'\n  ...\n# fail 1",
      'FAIL packages/a/module.test.ts\n ● validation\nTests: 1 failed',
    ]) {
      const original = await script(output, 1);
      const changed = await script(output.replaceAll('packages/a', 'packages/b'), 1);
      expect(report([original], [changed]).status).toBe('TEST_FAILED');
      const retried = await script(output.replaceAll('ak-test-aa11', 'ak-test-bb22'), 1);
      expect(report([original], [retried]).status).toBe('BASELINE_FAILED');
    }
  });

  test('treats cancellation or a blocked browser as an incomplete check', async () => {
    expect((await script('# pass 1\n# fail 0\n# cancelled 2')).status).toBe('NOT_VERIFIED');
    expect((await script('NOT_VERIFIED: Check the browser image.', 2)).status).toBe('NOT_VERIFIED');
  });

  test('does not let mixed test frameworks hide explicit failures', async () => {
    const mixed = await script('# pass 1\n# fail 0\nTests: 1 failed, 2 passed');
    expect(mixed).toMatchObject({ status: 'TEST_FAILED', counts: { passed: 3, failed: 1 } });
  });

  test('does not allow a malformed failure count to authorize a pass', async () => {
    expect((await script('# pass 1\n# fail 9007199254740992')).status).not.toBe('TEST_PASSED');
  });
});

test('a shorter script or an unexecuted new test file cannot inherit a passing result', async () => {
  const pass = await script('# tests 1\n# pass 1\n# fail 0');
  const base = { ...phase('base', [pass], 'TEST_PASSED'), entrypoints: 'scripts-1', testFiles: 1 };
  const patch = { ...phase('patch', [pass], 'TEST_PASSED'), entrypoints: 'scripts-1', testFiles: 1 };
  expect(compareTests(base, { ...patch, entrypoints: 'scripts-2' })).toMatchObject({
    commandsChanged: true,
    status: 'NOT_VERIFIED',
  });
  expect(compareTests(base, { ...patch, testFiles: 2 })).toMatchObject({ status: 'NOT_VERIFIED' });
  expect((await script('# tests 1\n# pass 1\n# fail 0\n# tests 0\n# pass 0')).status).toBe('NOT_VERIFIED');
});
test('does not promote incomplete TAP output or unhandled test errors', async () => {
  expect((await script('# pass 1')).status).toBe('NOT_VERIFIED');
  expect((await script('# tests 1\n# pass 2\n# fail 0')).status).toBe('NOT_VERIFIED');
  expect((await script('Unhandled Errors\nTests 1 passed (1)\nErrors  1 error')).status).toBe('TEST_FAILED');
});
