import { z } from 'zod/v4';
import { distribution, flashPrice } from './diagnostics.js';
import { TRIAL_STEPS, type TrialProfile, TrialProfileSchema } from './trial.js';

// Raw aggregate counts only. No patches, prompts, identities or credentials.
// Source: github.com/bestagentkits/agentkit-mcp/actions/runs/51563618710
const batches = [
  { ms: 3058196, agentMs: 6534603, workspaceMs: 4800464, miss: 670986, hit: 16133760, output: 210410, calls: 505 },
  { ms: 1843043, agentMs: 4985366, workspaceMs: 4827424, miss: 1003620, hit: 30414351, output: 298886, calls: 744 },
  { ms: 1420758, agentMs: 3858483, workspaceMs: 3799357, miss: 879495, hit: 32742016, output: 299073, calls: 734 },
] as const;
const total = (k: keyof (typeof batches)[number]) => batches.reduce((s, b) => s + b[k], 0);
const hour = 3600000;
const round = (n: number) => Math.round(n * 100) / 100;

function estimate(teams: number, continuous: boolean, cacheRatio?: number) {
  if (!TRIAL_STEPS.some((s) => s === teams) || (cacheRatio !== undefined && !(cacheRatio >= 0 && cacheRatio <= 1)))
    throw new RangeError('Invalid projection');
  const k = continuous ? (teams * hour) / total('ms') : teams / batches.length;
  const input = (total('miss') + total('hit')) * k;
  const hit = cacheRatio === undefined ? total('hit') * k : cacheRatio * input;
  const model = flashPrice({ hit, miss: input - hit, output: k * total('output') }, true) / 1e6;
  const workspace = ((k * total('workspaceMs')) / hour) * 0.074016;
  const duration = ((k * (total('ms') + total('agentMs') + total('workspaceMs'))) / hour) * 0.00576;
  return {
    teams,
    continuous,
    coefficient: k,
    cacheRatio: hit / input,
    estimatedCalls: Math.round(total('calls') * k),
    modelPeak: model,
    workspace,
    do: duration,
    peak: model + workspace + duration,
    offPeak: model / 2 + workspace + duration,
  };
}

export function project(teams: number, continuous = true, cacheRatio?: number) {
  const cost = estimate(teams, continuous, cacheRatio);
  return {
    ...cost,
    modelPeak: round(cost.modelPeak),
    workspace: round(cost.workspace),
    do: round(cost.do),
    peak: round(cost.peak),
    offPeak: round(cost.offPeak),
  };
}

const nonnegative = z.number().int().nonnegative();
const windowSchema = z.strictObject({
  durationMs: nonnegative,
  minTeams: nonnegative,
  latencyMs: z.array(nonnegative).max(500000),
  worstFiveMinute429Ratio: z.number().min(0).max(1).optional(),
  throttled: nonnegative,
  hit: nonnegative,
  miss: nonnegative,
  scopeIntact: z.boolean(),
  accountingIntact: z.boolean(),
  recoveryIntact: z.boolean(),
  budgetAvailable: z.boolean(),
});
export type TrialWindow = z.infer<typeof windowSchema>;
/** Each probe and the measured hour have separate, expiring authorizations. A failed or
 * incomplete step never qualifies a later one. These decisions cannot authorize a request. */
export function assess(windows: readonly TrialWindow[]) {
  const targets = [...TRIAL_STEPS, 100];
  if (windows.length > targets.length) throw new Error('Too many windows');
  let baseline = 0;
  for (const [n, sample] of windows.entries()) {
    const target = targets[n];
    if (target === undefined) throw new Error('Invalid trial step');
    const w = windowSchema.parse(sample);
    const p95 = distribution(w.latencyMs).p95;
    if (w.throttled > w.latencyMs.length || w.minTeams > target) throw new Error('Invalid window');
    if (!w.scopeIntact || !w.accountingIntact || !w.recoveryIntact || !w.budgetAvailable)
      return { decision: 'stop', target };
    if (w.durationMs > 300000 && w.worstFiveMinute429Ratio === undefined) return { decision: 'incomplete', target };
    if ((w.worstFiveMinute429Ratio ?? 0) >= 0.01 || (w.throttled && w.throttled * 100 >= w.latencyMs.length))
      return { decision: 'reduce', target };
    if (w.minTeams !== target || w.durationMs < (n === 4 ? hour : 300000) || w.latencyMs.length < 500 || !p95)
      return { decision: 'incomplete', target };
    if (n === 0) baseline = p95;
    else if (p95 >= baseline * 2) return { decision: 'reduce', target };
    if (!w.hit || w.hit / (w.hit + w.miss) < 0.95) return { decision: 'reforecast', target };
  }
  return windows.length === targets.length
    ? { decision: 'measured', target: 100 }
    : { decision: 'next', target: targets[windows.length] };
}
/** Input from the trusted deployment, net of existing workloads. Never read from a model tool. */
const capacity = z.strictObject({
  availableInstances: nonnegative,
  applicationSlots: nonnegative,
  providerConcurrency: nonnegative,
  vCPU: z.number().nonnegative().finite(),
  memoryGiB: nonnegative,
  diskGB: nonnegative,
  direct: z.literal(true),
  fixturesVerifiedPublic: z.literal(true),
  resolvedModel: z.string().regex(/^deepseek-v4\.1-flash(?:-\d{4})?$/i),
  ratesVerified: z.literal(true),
  cleanupFunded: z.literal(true),
  now: nonnegative,
});
export function preflight(windows: readonly TrialWindow[], profile: TrialProfile, available: unknown) {
  if (!TrialProfileSchema.safeParse(profile).success) return 'unverified';
  const step = assess(windows);
  if (step.decision !== 'next' || step.target !== profile.slots) return 'step';
  const resources = capacity.safeParse(available);
  if (!resources.success) return 'unverified';
  const free = resources.data;
  const agents = profile.slots * 3;
  if (
    Math.min(free.availableInstances, free.applicationSlots, free.providerConcurrency) < agents ||
    free.vCPU < agents / 2 ||
    free.memoryGiB < agents * 4 ||
    free.diskGB < agents * 8
  )
    return 'quota';
  const duration = windows.length === 4 ? hour : 300000;
  const setup = profile.setupMs ?? 0;
  if (free.now < profile.start || profile.expires - Math.max(profile.start + setup, free.now) < duration)
    return 'duration';
  // Earlier probes can raise the forecast, never lower it. Round only once, to whole micro-USD.
  const ratio = Math.min(
    total('hit') / (total('hit') + total('miss')),
    ...windows.map((w) => w.hit / (w.hit + w.miss)),
  );
  const forecast = Math.ceil((estimate(profile.slots, true, ratio).peak * 1.2 * 1e6 * (duration + setup)) / hour);
  if (
    profile.perRunMicros !== 3_000_000 ||
    profile.cleanupMicros <= 0 ||
    forecast + profile.cleanupMicros > profile.spendMicros ||
    Math.min(profile.ownerMicros, profile.gatewayMicros, profile.clientMicros, profile.repoMicros) <
      profile.slots * profile.perRunMicros
  )
    return 'budget';
  return 'ready';
}

export function retryDelayMs(attempt: number, retryAfterMs: number, remainingMs: number) {
  if (![attempt, retryAfterMs, remainingMs].every((n) => Number.isSafeInteger(n) && n >= 0) || attempt >= 3)
    return null;
  const ms = Math.max(retryAfterMs, 1000 * 2 ** attempt);
  return ms < remainingMs ? ms : null;
}
export function replay() {
  const atTarget = project(100);
  return {
    source: '51563618710',
    basis: 'offline projection',
    live: false,
    spentUsd: 0,
    inputs: {
      ms: total('ms'),
      calls: total('calls'),
      miss: total('miss'),
      hit: total('hit'),
      output: total('output'),
      workspaceMs: total('workspaceMs'),
      agentMs: total('agentMs'),
    },
    scenarios: TRIAL_STEPS.map((n) => project(n)),
    oneBatch: project(100, false),
    reducedCache: project(100, true, 0.9),
    atTarget,
    headroom: { agents: 300, vCPU: 150, memoryGiB: 1200, diskGB: 2400 },
    trial: { heldUsd: 300, limitUsd: 200, plannedWithReserve: round(atTarget.peak * 1.2) },
    decision: 'unmeasured: live trial needs a separate grant',
  };
}
