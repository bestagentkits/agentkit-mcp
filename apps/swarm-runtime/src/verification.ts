import {
  type Capability,
  planSetup,
  type Sandbox,
  type SandboxCommandResult,
  type SetupPlan,
} from '@agentkit-mcp/swarm';
import { sha256 } from './artifacts.js';
import { digest, observe, type Phase, type Verdict } from './verification-result.js';
import { PREPARE, RUN_CHECK, UNCHANGED } from './verification-scripts.js';

export interface VerificationInput {
  sandbox: Sandbox;
  extended?: boolean;
  phase: 'base' | 'patch';
  base: string;
  cwd?: string;
  signal: AbortSignal;
  deadlineAt: number;
  /** Rechecked at every command, including retries. Billing and stop fencing stay with the original attempt. */
  allowed: (permission: Capability) => Promise<boolean>;
  savePlan: (phase: Phase) => void;
  prior?: Phase;
  partition?: { owner: string; workspace: string; repository: number; policy: string };
}

interface Scan {
  files: Record<string, string>;
  npmLocks?: Record<string, Record<string, string>>;
  versions: Record<string, string>;
  platform: string;
  inputs: string;
  tests: string;
  tree: string;
  entrypoints: string;
  testFiles: number;
}
const transient = /\b(EAI_AGAIN|ECONNRESET|ETIMEDOUT|HTTP (?:429|502|503|504))\b/i;
export const VERIFY_MS = 95_000;
export const PRICED_VERIFY_MS = 900_000;
export const UNAVAILABLE =
  'The workspace was unavailable, interrupted or no longer authorized. Run verification again.';
export async function dependencyPartition(scope: VerificationInput['partition'], p: Phase) {
  if (
    !scope?.owner ||
    !scope.workspace ||
    !scope.repository ||
    !scope.policy ||
    !/^[a-f0-9]{40}$/.test(p.base) ||
    !p.image ||
    !p.inputs ||
    !p.plan?.reproducible ||
    !p.platform ||
    !p.versions
  )
    return;
  return digest(
    JSON.stringify([
      'npm-ci-v1',
      scope.owner,
      scope.workspace,
      scope.repository,
      p.base,
      p.inputs,
      p.image,
      p.platform,
      p.versions,
      p.plan.manager,
      p.plan.root,
      p.plan.install,
      scope.policy,
    ]),
  );
}
function needsPackages(command: string[]) {
  return !(command[0] === 'python3' && command[1] === '-m' && command[2] === 'venv');
}
export function skip(phase: Phase['phase'], base: string, reason: string): Phase {
  return { phase, base, image: null, patch: null, steps: [], status: 'NOT_VERIFIED', reason, ms: 0 };
}

/** Everything including discovery and cleanup is sent through the same metered SandboxProvider. */
export async function verifyPhase(input: VerificationInput): Promise<Phase> {
  const { sandbox, phase, base, signal, prior } = input;
  const started = Date.now(),
    until = Math.min(input.deadlineAt, started + (input.extended ? PRICED_VERIFY_MS : VERIFY_MS));
  const dir = '/tmp/ak-test-' + crypto.randomUUID();
  const report = skip(phase, base, UNAVAILABLE);
  report.image = sandbox.imageDigest;
  const end = (status: Verdict, reason: string): Phase =>
    Object.assign(report, { status, reason, ms: Date.now() - started });
  let created = false;
  const ready = async () =>
    !signal.aborted && Date.now() < until && (await input.allowed('sandbox.exec')) && !signal.aborted;
  const exec = async (
    argv: string[],
    ms: number,
    bytes = 8192,
    packages = false,
    cacheScope?: string,
    npmPins?: Record<string, string>,
  ): Promise<SandboxCommandResult> => {
    if (!(await ready()) || (packages && !(await input.allowed('sandbox.packages')))) throw new Error(UNAVAILABLE);
    const timeoutMs = Math.min(ms, until - Date.now() - (argv[0] === 'rm' ? 0 : 6500));
    if (timeoutMs < 200 || signal.aborted) throw new Error(UNAVAILABLE);
    return sandbox.exec({
      argv,
      timeoutMs,
      signal,
      maxOutputBytes: bytes,
      verification: { packages, cacheScope, ...(npmPins && { npmPins }) },
    });
  };
  const expected = async () => {
    const bytes = await sandbox.diff();
    return bytes.length ? sha256(bytes) : null;
  };
  try {
    if (!/^[a-f0-9]{40}$/.test(base) || !(await ready())) return end('NOT_VERIFIED', 'No authorized pinned checkout.');
    const source = await expected();
    if (phase === 'patch') report.patch = source;
    created = true;
    const result = await exec(
      ['node', '-e', PREPARE, dir, base, phase, ...(input.extended ? ['npm-ci-v1'] : [])],
      25_000,
      640_000,
    );
    if (result.exitCode === 127) return end('RUNTIME_MISSING', 'The image needs Node for repository inspection.');
    if (result.timedOut || result.truncated || result.exitCode !== 0)
      return end('NOT_VERIFIED', 'Cannot safely inspect the checkout within the scan limits.');
    const scan = JSON.parse(result.output) as Scan;
    if (!/^[a-f0-9]{40}$/.test(scan.tree) || !/^[a-f0-9]{64}$/.test(scan.inputs))
      return end('NOT_VERIFIED', 'Invalid checkout fingerprint.');
    const plan: SetupPlan = planSetup(scan.files, input.cwd);
    Object.assign(report, {
      plan,
      versions: scan.versions,
      platform: scan.platform,
      inputs: scan.inputs,
      tests: scan.tests,
      entrypoints: scan.entrypoints,
      testFiles: scan.testFiles,
    });
    input.savePlan(structuredClone(report));
    if (plan.status !== 'READY') return end(plan.status, plan.reasons.join(' '));
    if (!report.image) return end('NOT_VERIFIED', 'No trusted image digest was reported by the sandbox.');
    for (const [tool, version] of Object.entries(plan.versions)) {
      if (scan.versions[tool] !== version) return end('RUNTIME_MISSING', `The image needs ${tool} ${version}.`);
    }
    if (
      prior &&
      prior.inputs === report.inputs &&
      prior.image === report.image &&
      prior.steps.at(-1)?.kind === 'install' &&
      JSON.stringify(prior.versions) === JSON.stringify(report.versions) &&
      ['DEPENDENCY_FAILED', 'NETWORK_BLOCKED', 'RUNTIME_MISSING'].includes(prior.status) &&
      (await input.allowed('sandbox.packages'))
    )
      return end(prior.status, 'Skipped identical failed setup. Resolve the recorded prerequisite first.');
    const cacheScope = await dependencyPartition(input.partition, report);
    const root = plan.root === '.' ? '' : plan.root + '/';
    const shrinkwrap = root + 'npm-shrinkwrap.json';
    const lock = Object.hasOwn(scan.files, shrinkwrap) ? shrinkwrap : root + 'package-lock.json';
    const npmPins = input.extended && plan.manager === 'npm' ? scan.npmLocks?.[lock] : undefined;
    const clean = async () => {
      const proof = await exec(['sh', '-c', UNCHANGED, 'sh', dir, scan.tree, plan.root], 10_000);
      if ((await expected()) !== source) report.sourceChanged = true;
      return proof.exitCode === 0 && !proof.timedOut && !proof.truncated && !report.sourceChanged;
    };
    const run = async (kind: 'install' | 'check', command: string[]) => {
      const packages = kind === 'install' && needsPackages(command);
      if (packages && !(await input.allowed('sandbox.packages')))
        return end('NETWORK_BLOCKED', 'Downloads require an active sandbox.packages grant.');
      for (let retry = 0; retry <= 1; retry++) {
        const begin = Date.now();
        const res = await exec(
          ['sh', '-c', RUN_CHECK, 'sh', dir, plan.root, ...command],
          input.extended ? (kind === 'install' ? 300_000 : 600_000) : kind === 'install' ? 45_000 : 30_000,
          96000,
          packages,
          packages ? cacheScope : undefined,
          packages && command[0] === 'npm' && command[1] === 'ci' ? npmPins : undefined,
        );
        const step = await observe(kind, command, res, Date.now() - begin, retry + 1);
        report.steps.push(step);
        if (!(await clean()))
          return end(
            'NOT_VERIFIED',
            'Installation or testing changed source, a lockfile, or exceeded storage limits. Review the checkout.',
          );
        if (kind === 'check' || step.status === 'INSTALLED') return;
        if (retry === 0 && !res.timedOut && transient.test(res.output) && until - Date.now() > 2000) continue;
        return end(step.status, step.reason);
      }
    };
    for (const cmd of plan.install) {
      const stopped = await run('install', cmd);
      if (stopped) return stopped;
    }
    if (!plan.checks.length) return end('NOT_VERIFIED', 'No tests discovered. Add a test script or supported tests.');
    for (const cmd of plan.checks) {
      const stopped = await run('check', cmd);
      if (stopped) return stopped;
    }
    const checks = report.steps.filter((s) => s.kind === 'check');
    const incomplete = checks.find((s) => s.status !== 'TEST_FAILED' && s.status !== 'TEST_PASSED');
    const failure = incomplete ?? checks.find((s) => s.status === 'TEST_FAILED');
    if (failure && failure.status !== 'INSTALLED') return end(failure.status, failure.reason);
    if (signal.aborted || !(await ready())) return end('NOT_VERIFIED', UNAVAILABLE);
    return end('TEST_PASSED', 'All planned tests reported passing counts.');
  } catch {
    return end(
      'NOT_VERIFIED',
      signal.aborted ? 'Verification cancelled.' : Date.now() >= until ? 'Verification timed out.' : UNAVAILABLE,
    );
  } finally {
    // A stopped workspace is reaped by its lifecycle and must never be reopened for cleanup.
    if (created && !signal.aborted) {
      try {
        const removed = await exec(['rm', '-rf', '--', dir], 6000);
        if (removed.exitCode !== 0 || removed.timedOut) end('NOT_VERIFIED', 'Verification cleanup did not finish.');
      } catch {
        if (report.status === 'TEST_PASSED') end('NOT_VERIFIED', 'Verification cleanup was interrupted.');
      }
    }
  }
}
