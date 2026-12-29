import type { SandboxCommandResult, SetupPlan } from '@agentkit-mcp/swarm';
import { sha256 } from './artifacts.js';

export type Verdict =
  | 'TEST_PASSED'
  | 'TEST_FAILED'
  | 'BASELINE_FAILED'
  | 'DEPENDENCY_FAILED'
  | 'NETWORK_BLOCKED'
  | 'RUNTIME_MISSING'
  | 'NOT_VERIFIED';
export interface Observation {
  kind: 'install' | 'check';
  command: string[];
  exit: number | null;
  ms: number;
  attempt: number;
  status: Exclude<Verdict, 'BASELINE_FAILED'> | 'INSTALLED';
  counts: { passed: number | null; failed: number | null };
  /** Fingerprints only. Raw output, test names, paths and assertion messages are never persisted. */
  failures: string[];
  log: string;
  reason: string;
}
export interface Phase {
  phase: 'base' | 'patch';
  base: string;
  patch: string | null;
  image: string | null;
  platform?: string;
  versions?: Record<string, string>;
  inputs?: string;
  tests?: string;
  entrypoints?: string;
  testFiles?: number;
  sourceChanged?: boolean;
  plan?: SetupPlan;
  steps: Observation[];
  status: Verdict;
  reason: string;
  ms: number;
}
export const digest = (s: string) => sha256(new TextEncoder().encode(s));
const next: Record<Verdict, string> = {
  TEST_PASSED: 'Review the patch and its test coverage before merging.',
  TEST_FAILED: 'Reproduce the failing check and repair the regression.',
  BASELINE_FAILED: 'Review the same failing tests on the pinned base before merging.',
  DEPENDENCY_FAILED: 'Check the committed manifests and lockfiles, then reinstall in a clean workspace.',
  NETWORK_BLOCKED: 'Review package permissions and the approved public registries.',
  RUNTIME_MISSING: 'Choose a compatible runtime pin or a supported image.',
  NOT_VERIFIED: 'Review the verification gap and rerun the checks before merging.',
};

function count(text: string, pattern: RegExp): number | null {
  const found = [...text.matchAll(pattern)];
  const total = found.reduce((sum, m) => sum + Number(m[1]), 0);
  return found.length ? total : null;
}

function sum(...values: (number | null)[]): number | null {
  return values.every((value) => value === null) ? null : values.reduce<number>((n, value) => n + (value ?? 0), 0);
}

function countsOf(text: string): Observation['counts'] {
  // unittest prints "Ran" before its result. An interrupted test runner might have printed only the first half.
  const ran = count(text, /^Ran (\d+) tests? in [\d.]+s\s+(?:OK|FAILED)\b/gm);
  const pyFailed =
    ran === null ? null : (count(text, /(?:errors|(?<!expected )failures|unexpected successes)=(\d+)/g) ?? 0);
  const pySkipped = ran === null ? 0 : (count(text, /(?:skipped|expected failures)=(\d+)/g) ?? 0);
  const pyPassed = ran === null ? null : Math.max(0, ran - (pyFailed ?? 0) - pySkipped);
  // Parse only test summaries. In particular a passing test file/suite is NOT a passing test.
  const tests = text
    .split('\n')
    .filter(
      (line) =>
        /^Tests?\s*:?\s+\d+\b/i.test(line) ||
        /^\d+ (?:pass|fail)(?:\s|$)/.test(line) ||
        /^\d+ (?:passing|failing)\b/.test(line) ||
        /^(?:=+\s*)?\d+ (?:passed|failed|skipped|errors?|xfailed|xpassed|deselected|warnings?)\b(?:,.*| in [\d.:]+s.*|\s*=+)?$/.test(
          line,
        ),
    )
    .join('\n');
  return {
    passed: sum(pyPassed, count(text, /^(?:#|ℹ)\s+pass\s+(\d+)\b/gmu), count(tests, /\b(\d+) pass(?:ed|ing)?\b/g)),
    failed: sum(
      pyFailed,
      count(text, /^(?:#|ℹ)\s+fail\s+(\d+)\b/gmu),
      count(tests, /\b(\d+) (?:fail(?:ed|ing)?|errors?)\b/g),
    ),
  };
}

const workspacePrefix = /^([\w@./-]+) test(?::(?:ci|unit))?:\s+/;

/** Use the available workspace or file along with the name. The same title can fail in two different suites. */
function failureNames(lines: string[]): string[] {
  const names = new Set<string>();
  const files = new Map<string, string>();
  let tap: string | undefined;
  for (const raw of lines) {
    const workspace = raw.match(workspacePrefix)?.[1] ?? '';
    const line = raw.replace(workspacePrefix, '').replace(/\/tmp\/ak-test-[0-9a-f-]+/g, '<workspace>');
    const file = line.match(/^(?:FAIL\s+|test at )(.{1,512})$/)?.[1];
    if (file) files.set(workspace, file);
    if (tap && /^location: /.test(line)) {
      names.delete(tap);
      names.add(`${tap}\0${line}`);
      tap = undefined;
    }
    const title = line.match(
      /^(?:not ok \d+\s*-\s*|FAILED (?!\()|FAIL: |ERROR: |✖ (?!failing tests:)|× |✗ |● |\(fail\) )(.{1,512})$/u,
    )?.[1];
    if (!title) continue;
    const name = line.startsWith('FAILED ') ? title.split(' - ')[0] : title;
    if (!name) continue;
    const id = `${workspace}\0${name.replace(/\s+(?:\([\d.]+m?s\)|\[[\d.]+m?s\]|[\d.]+\s*ms)$/, '')}`;
    tap = line.startsWith('not ok ') ? id : undefined;
    const source = files.get(workspace);
    // The Node spec reporter prints failures again with their source locations at the end.
    if (source) names.delete(id);
    names.add(source ? `${id}\0${source}` : id);
    if (names.size > 64) break;
  }
  return [...names];
}

export async function observe(
  kind: Observation['kind'],
  command: string[],
  result: SandboxCommandResult,
  ms: number,
  attempt: number,
): Promise<Observation> {
  const { output, truncated, timedOut, exitCode } = result;
  // pnpm prefixes recursive output with the workspace and script name.
  const lines = output
    .replace(/\p{Cc}\[[0-9;]*m/gu, '')
    .split('\n')
    .map((line) => line.trim());
  const text = lines.map((line) => line.replace(workspacePrefix, '')).join('\n');
  const counts = kind === 'check' ? countsOf(text) : { passed: null, failed: null };
  const names = kind === 'check' && !truncated ? failureNames(lines) : [];
  const failures = names.length > 64 ? [] : await Promise.all(names.map(digest));
  const log = await digest(output);
  const step = (status: Observation['status'], reason: string): Observation => ({
    kind,
    command,
    ms,
    attempt,
    exit: exitCode,
    counts,
    failures,
    status,
    log: `sha256:${log}`,
    reason,
  });
  if (Object.values(counts).some((value) => value !== null && !Number.isSafeInteger(value))) {
    counts.failed = null;
    counts.passed = null;
    return step('NOT_VERIFIED', 'Invalid test summary.');
  }
  if (kind === 'check' && /^(?:(?:#|ℹ)\s+tests\s+0\b|1\.\.0(?:$|\s))|^Ran 0 tests? in /m.test(text))
    return step('NOT_VERIFIED', 'A test suite discovered no runnable tests.');
  if (kind === 'check' && exitCode === 0) {
    const suite = count(text, /^(?:#|ℹ)\s+tests\s+(\d+)\b/gm);
    const passes = count(text, /^(?:#|ℹ)\s+pass\s+(\d+)\b/gm);
    const fails = count(text, /^(?:#|ℹ)\s+fail\s+(\d+)\b/gm);
    if (passes !== null && (fails === null || (suite !== null && passes + fails > suite)))
      return step('NOT_VERIFIED', 'Inconsistent TAP test counts.');
    if (/^Errors?\s+[1-9]\d*\s+errors?\b/im.test(text))
      return step('TEST_FAILED', 'The test runner reported unhandled errors.');
  }
  if (/^NOT_VERIFIED:/m.test(text)) return step('NOT_VERIFIED', 'The check could not run.');
  if (
    timedOut ||
    [124, 130, 137, 143].includes(exitCode) ||
    /^(?:cancelled|canceled|interrupted|aborted|killed|(?:#|ℹ)\s+cancelled\s+[1-9]\d*)\b/im.test(text)
  )
    return step('NOT_VERIFIED', 'Timed out or interrupted.');
  if (exitCode === 78) return step('NOT_VERIFIED', 'Workspace validation failed.');
  if (exitCode === 79) return step('NOT_VERIFIED', 'Scratch storage limit exceeded.');
  if (
    exitCode === 126 ||
    exitCode === 127 ||
    /\b(?:command not found|no such command|no module named (?:pip|pytest)|unsupported engine|EBADENGINE)\b|\b(?:g\+\+|gcc|cc|clang\+\+|make|python3?)\s*:\s*(?:not found|no such file or directory)/i.test(
      text,
    )
  )
    return step('RUNTIME_MISSING', 'A required tool or compatible runtime is unavailable.');
  if (
    exitCode !== 0 &&
    /This workspace may not reach|EAI_AGAIN|ECONN(?:RESET|REFUSED)|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|network is unreachable|403 forbidden|failed to fetch|could not resolve|certificate verify failed|temporary failure in name resolution/i.test(
      text,
    )
  )
    return step('NETWORK_BLOCKED', 'Registry access was denied or unreachable.');
  if (kind === 'install')
    return exitCode === 0
      ? step('INSTALLED', 'Install completed.')
      : step('DEPENDENCY_FAILED', 'Dependency installation failed.');
  if (
    /\bno test(?:s| files)? (?:were )?(?:found|collected|discovered|ran)|\bcollected 0 items\b|no test specified|ran 0 tests/i.test(
      text,
    )
  )
    return step('NOT_VERIFIED', 'No runnable tests discovered.');
  if (exitCode !== 0 || (counts.failed ?? 0) > 0 || names.length) return step('TEST_FAILED', 'The check failed.');
  if (truncated || !counts.passed)
    return step('NOT_VERIFIED', truncated ? 'Output was truncated.' : 'No passing test count was reported.');
  return step('TEST_PASSED', 'Tests reported a passing count.');
}

const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
const commands = (plan: SetupPlan | undefined) => JSON.stringify([plan?.root, plan?.install, plan?.checks]);
// Optional inventory probes may time out independently on a busy guest. Keep the full
// inventory for cache isolation and evidence. Require both plans' pins in both phases,
// and reject any explicit drift even in tools neither phase requires.
function sameToolchain(base: Phase, patch: Phase) {
  const before = base.versions ?? {};
  const after = patch.versions ?? {};
  const pins = [...Object.entries(base.plan?.versions ?? {}), ...Object.entries(patch.plan?.versions ?? {})];
  if (!pins.length)
    return JSON.stringify(Object.entries(before).sort()) === JSON.stringify(Object.entries(after).sort());
  if (!pins.every(([name, pin]) => before[name] === pin && after[name] === pin)) return false;
  return Object.entries(before).every(([name, v]) => !Object.hasOwn(after, name) || after[name] === v);
}
const ran = (row: Observation) => (row.counts.passed ?? 0) + (row.counts.failed ?? 0);

/** Unknown identities are never enough to classify a regression as an existing failure. */
export function compareTests(base: Phase | undefined, patch: Phase) {
  const before = base?.steps.filter((x) => x.kind === 'check') ?? [];
  const after = patch.steps.filter((x) => x.kind === 'check');
  const inputsChanged = base?.inputs !== patch.inputs;
  const entrypointsChanged = base?.entrypoints !== patch.entrypoints;
  const commandsChanged = entrypointsChanged || commands(base?.plan) !== commands(patch.plan);
  const testsChanged = base?.tests !== patch.tests;
  const missed = (plan: SetupPlan | undefined, rows: Observation[]) =>
    !plan?.checks.length || plan.checks.some((command) => !rows.some((row) => same(command, row.command)));
  const missing = missed(base?.plan, before) || missed(base?.plan, after) || missed(patch.plan, after);
  const fewer = before.some((row) => after.some((check) => same(row.command, check.command) && ran(check) < ran(row)));
  const failed = after.filter((row) => row.status === 'TEST_FAILED');
  const sameEnvironment =
    base?.phase === 'base' &&
    patch.phase === 'patch' &&
    base.base === patch.base &&
    base.platform === patch.platform &&
    !!patch.image &&
    base.image === patch.image &&
    sameToolchain(base, patch) &&
    base.plan?.root === patch.plan?.root;
  const total = (rows: Observation[]) => rows.reduce((n, r) => n + ran(r), 0);
  const unprovenTests = (patch.testFiles ?? 0) > (base?.testFiles ?? 0) && total(after) <= total(before);
  const comparable =
    sameEnvironment &&
    !entrypointsChanged &&
    !unprovenTests &&
    !!patch.patch &&
    !missing &&
    !fewer &&
    ['TEST_FAILED', 'TEST_PASSED'].includes(base.status) &&
    [...before, ...after].every((row) => row.status === 'TEST_FAILED' || row.status === 'TEST_PASSED');
  const existing =
    comparable &&
    !inputsChanged &&
    !commandsChanged &&
    !testsChanged &&
    base?.status === 'TEST_FAILED' &&
    failed.length > 0 &&
    failed.every((row) => {
      const prior = before.find((old) => same(old.command, row.command));
      return (
        prior?.status === 'TEST_FAILED' &&
        row.failures.length > 0 &&
        row.failures.length === row.counts.failed &&
        prior.failures.length === prior.counts.failed &&
        row.failures.every((f) => prior.failures.includes(f))
      );
    });
  let status = patch.status;
  let gap = patch.reason;
  if (status === 'TEST_FAILED' && existing) status = 'BASELINE_FAILED';
  if (status === 'TEST_PASSED' && (!comparable || failed.length)) {
    status = 'NOT_VERIFIED';
    gap = entrypointsChanged
      ? 'A test entrypoint changed. Verify both versions of the command.'
      : unprovenTests
        ? 'New test files did not increase the executed test count.'
        : !patch.patch
          ? 'No patch identity was recorded.'
          : !base
            ? 'No comparable baseline was verified.'
            : missing
              ? 'A planned check did not run.'
              : fewer
                ? 'A check ran fewer tests than on the base.'
                : 'No comparable baseline was verified.';
  }
  return { schema: 1, status, base, patch, inputsChanged, commandsChanged, testsChanged, gap, next: next[status] };
}

export function evidence(report: ReturnType<typeof compareTests>, id: string | null) {
  const { status, base, patch, next } = report;
  const head = `Verification: ${status}. Base ${patch.base}, patch ${patch.patch ?? 'none'}.`;
  const checks = [
    head,
    ...[base, patch].flatMap(
      (phase) =>
        phase?.steps.map(
          (step) =>
            `${phase.phase}: ${step.command.join(' ')} — ${step.status}, exit ${step.exit ?? 'unknown'}, ${step.ms} ms, passed ${step.counts.passed ?? '?'}, failed ${step.counts.failed ?? '?'}. Log ${step.log.slice(0, 23)}.`,
        ) ?? [],
    ),
  ];
  const gap = [
    ...(status === 'TEST_PASSED' ? [] : [report.gap, next]),
    ...(!id ? ['The detailed test report could not be saved.'] : []),
  ];
  return { summary: `${head} ${gap.join(' ')} ${id ? `Test report ${id}` : ''}`.trim(), checks, gap };
}
