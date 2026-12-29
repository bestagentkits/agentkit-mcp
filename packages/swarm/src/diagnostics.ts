import { z } from 'zod/v4';
import { UsageSchema } from './contracts.js';
import { SWARM_ERRORS } from './errors.js';
import type { SyncSql } from './ports.js';
import { workspaceProfile } from './prices.js';

export const StageSchema = z.enum([
  'queue',
  'startup',
  'restore',
  'tool',
  'install',
  'verification',
  'cleanup',
  'dispatch',
]);
export type Stage = z.infer<typeof StageSchema>;
export const StageSample = z.strictObject({
  stage: StageSchema,
  ms: z.number().int().nonnegative().max(259_200_000),
  key: z.string().min(1).max(128),
});
export const STAGE_SCHEMA =
  'CREATE TABLE IF NOT EXISTS swarm_stage(run_id TEXT NOT NULL,attempt TEXT NOT NULL,stage TEXT NOT NULL,key TEXT NOT NULL,ms INTEGER NOT NULL,PRIMARY KEY(run_id,attempt,stage,key))';
export function timing(sql: SyncSql, run: string, attempt: string, sample: z.infer<typeof StageSample>) {
  const event = StageSample.safeParse(sample);
  if (!event.success) return;
  sql.all(
    `INSERT OR IGNORE INTO swarm_stage SELECT ?,?,?,?,?
 WHERE (SELECT COUNT(*) FROM swarm_stage WHERE run_id=? AND attempt=?)<512`,
    run,
    attempt,
    event.data.stage,
    event.data.key,
    event.data.ms,
    run,
    attempt,
  );
}
export function distribution(values: number[]) {
  const sorted = values.filter((v) => Number.isSafeInteger(v) && v >= 0).sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(q * sorted.length) - 1] ?? null;
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95) };
}

type Call = {
  kind: string;
  state: string;
  reserved: number;
  actual: number;
  usage: string | null;
  at: number;
  ended: number | null;
  limited: number | null;
  compact: number;
  review: number;
};
const counters = () => ({ count: 0, settledMicros: 0, heldMicros: 0, unknownMicros: 0, released: 0 });
const tokenCounts = () => ({ hit: 0, miss: 0, output: 0 });
/** Provider invoice estimate only. Keep original settlement untouched, including calendar changes. */
export function flashPrice(tokens: ReturnType<typeof tokenCounts>, peak: boolean) {
  return (tokens.hit * 0.006 + tokens.miss * 0.3 + tokens.output * 1.2) * (peak ? 1 : 0.5);
}
export function peakUtc(ms: number, holidays: ReadonlySet<string>) {
  const t = new Date(ms);
  return (
    t.getUTCDay() > 0 &&
    t.getUTCDay() < 6 &&
    !holidays.has(t.toISOString().slice(0, 10)) &&
    ((t.getUTCHours() >= 1 && t.getUTCHours() < 4) || (t.getUTCHours() >= 6 && t.getUTCHours() < 10))
  );
}
export interface TrialSample {
  runId: string;
  accepted: number | null;
  cpuMs?: number;
  peakMemoryBytes?: number;
  doActiveMs?: number;
  cacheHit?: boolean;
}
/** Only an operator with access to the coordinator storage may run this offline export.
 * No request, run identifiers, tools, provider text, arguments or output are copied to it. */
export function trialReport(sql: SyncSql, samples: readonly TrialSample[], holidays: ReadonlySet<string> = new Set()) {
  if (new Set(samples.map((s) => s.runId)).size !== samples.length) throw new Error('Duplicate run');
  return sql.transaction(() => {
    const all: number[] = [];
    const totals = tokenCounts();
    let actual = 0,
      accepted: number | null = 0,
      limited = 0,
      requests = 0,
      uncertainty = 0;
    const runs = samples.map((sample) => {
      const { runId } = sample;
      const [run] = sql.all<{ state: string; reason: string | null; provider: string; price: string; count: number }>(
        `SELECT state,json_extract(reason,'$.code') reason,
 json_extract(request,'$.model.provider') provider,json_extract(request,'$.budget.priceVersion') price,
 json_array_length(request,'$.assignments')-CASE WHEN json_extract(request,'$.closing') IS NULL THEN 0 ELSE 1 END AS count
 FROM swarm_run WHERE run_id=? AND purged=0`,
        runId,
      );
      if (!run) throw new Error('Unknown or expired run');
      for (const value of [sample.accepted, sample.cpuMs, sample.peakMemoryBytes, sample.doActiveMs])
        if (value != null && (!Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid measurement');
      if (sample.accepted !== null && sample.accepted > run.count) throw new Error('Invalid accepted count');
      if (accepted !== null) accepted = sample.accepted === null ? null : accepted + sample.accepted;
      const profile = workspaceProfile(run.price);
      const categories = {
        agent: counters(),
        compact: counters(),
        review: counters(),
        tool: counters(),
        workspace: counters(),
      };
      const times: number[] = [],
        tokens = tokenCounts(),
        models = new Set<string>();
      let repriced: number | null = 0,
        clockErrors = 0,
        missingUsage = 0,
        throttled = 0,
        modelCalls = 0;
      const calls = sql.all<Call>(
        `SELECT c.kind,c.state,c.reserved,c.actual,c.usage,c.at,e.ended,e.limited,
 c.call_id LIKE 'compact:%' compact,c.assignment_id=json_extract(r.request,'$.closing.assignmentId') review
 FROM swarm_call c JOIN swarm_run r ON c.run_id=r.run_id LEFT JOIN swarm_call_end e ON e.run_id=c.run_id AND e.call_id=c.call_id WHERE c.run_id=?`,
        runId,
      );
      for (const c of calls) {
        const bucket =
          c.kind === 'compute'
            ? categories.workspace
            : c.kind === 'tool'
              ? categories.tool
              : c.compact
                ? categories.compact
                : c.review
                  ? categories.review
                  : categories.agent;
        bucket.count++;
        if (c.state === 'settled') {
          bucket.settledMicros += c.actual;
          actual += c.actual;
        }
        if (c.state === 'held') {
          bucket.heldMicros += c.reserved;
          uncertainty += c.reserved;
        }
        if (c.state === 'unknown') {
          bucket.unknownMicros += c.reserved;
          uncertainty += c.reserved;
        }
        if (c.state === 'released') bucket.released++;
        if (c.kind !== 'model') continue;
        if ((c.state === 'released' && !c.limited) || c.state === 'held') continue;
        modelCalls++;
        requests++;
        if (c.limited) {
          throttled++;
          limited++;
        }
        if (c.ended != null) {
          if (c.ended >= c.at) {
            times.push(c.ended - c.at);
            all.push(c.ended - c.at);
          } else clockErrors++;
        }
        if (c.state !== 'settled') {
          if (c.state === 'unknown') repriced = null;
          continue;
        }
        const u = UsageSchema.safeParse(c.usage ? JSON.parse(c.usage) : null);
        if (!u.success) {
          missingUsage++;
          repriced = null;
          continue;
        }
        const { cachedInputUnits: hit, inputUnits: miss, outputUnits: output, resolvedModel } = u.data;
        for (const group of [totals, tokens]) {
          group.hit += hit;
          group.miss += miss;
          group.output += output;
        }
        if (resolvedModel)
          models.add(/^deepseek-(?:v4(?:\.1)?-)?flash(?:-\d{4})?$/i.test(resolvedModel) ? resolvedModel : 'other');
        if (repriced !== null && c.ended !== null && c.ended >= c.at)
          repriced += flashPrice({ hit, miss, output }, peakUtc(c.at, holidays) || peakUtc(c.ended, holidays));
        else repriced = null;
      }
      const stages = sql.all<{ stage: Stage; ms: number }>('SELECT stage,ms FROM swarm_stage WHERE run_id=?', runId);
      const timing = Object.fromEntries(
        StageSchema.options.map((k) => [k, distribution(stages.filter((v) => v.stage === k).map((v) => v.ms))]),
      );
      return {
        state: run.state,
        reason: run.reason && Object.hasOwn(SWARM_ERRORS, run.reason) ? run.reason : null,
        priceVersion: profile?.base ?? (/^\d{4}-\d\d-\d\d$/.test(run.price) ? run.price : 'other'),
        basis: run.provider === 'deepseek' ? 'direct estimate' : 'simulated',
        models: [...models],
        categories,
        tokens,
        clockErrors,
        missingUsage,
        throttled,
        modelCalls,
        flashEstimateMicros: repriced,
        timingMs: { ...timing, model: distribution(times) },
        cpuMs: sample.cpuMs ?? null,
        peakMemoryBytes: sample.peakMemoryBytes ?? null,
        instance: profile?.instance ?? 'standard-1',
        doDurationEstimateMicros: sample.doActiveMs == null ? null : sample.doActiveMs * 0.0016,
        cacheHit: sample.cacheHit ?? null,
        accepted: sample.accepted,
      };
    });
    const inputs = totals.hit + totals.miss;
    return {
      runs,
      cohort: {
        tokens: totals,
        hitRatio: inputs ? totals.hit / inputs : null,
        throttleRatio: requests ? limited / requests : null,
        modelMs: distribution(all),
        ledgerMicros: actual,
        unresolvedMicros: uncertainty,
        accepted,
        costPerAcceptedMicros: accepted && !uncertainty ? actual / accepted : null,
      },
    };
  });
}
