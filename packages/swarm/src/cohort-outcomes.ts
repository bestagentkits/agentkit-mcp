import { z } from 'zod/v4';
import { contribution, type DirectPart } from './tariff.js';

export const reportSource = z.enum(['fixture', 'settled-export']);
export const cancellation = z.enum(['owner', 'budget', 'permission', 'timeout', 'other', 'unknown']);
const amount = z.int().nonnegative().nullable();
const resources = [
  'model',
  'workspace',
  'tools',
  'network',
  'storage',
  'workers',
] as const satisfies readonly DirectPart[];
const overhead = ['paymentFeesMicros', 'operationsMicros', 'supportMicros'] as const;

/** A final per-task allocation after reversals. Each amount, including zero, must come from the export. */
export const observations = z.strictObject({
  source: reportSource,
  interventions: amount,
  pullRequest: z.enum(['accepted', 'not_accepted', 'none']).nullable(),
  earnedMicros: amount,
  platformPaidMicros: amount,
  directMicros: z.strictObject({
    model: amount,
    workspace: amount,
    tools: amount,
    network: amount,
    storage: amount,
    workers: amount,
  }),
  allocated: z.strictObject({ paymentFeesMicros: amount, operationsMicros: amount, supportMicros: amount }),
});
export type Observation = z.infer<typeof observations>;

/** Fail closed on absent measurements. A known zero requires an explicit zero in every row. */
function total(values: readonly (number | null | undefined)[]): number | null {
  if (!values.length) return null;
  let sum = 0;
  for (const value of values) {
    if (value == null) return null;
    sum += value;
    if (!Number.isSafeInteger(sum)) throw new RangeError('Amount exceeds safe precision');
  }
  return sum;
}

export function directCost(row: Observation) {
  return total(resources.map((key) => row.directMicros[key]));
}

/** Include every customer task started in the window, including work without a charge or a final report. */
export function outcomes(rows: readonly (Observation | undefined)[]) {
  const directMicros = Object.fromEntries(
    resources.map((key) => [key, total(rows.map((row) => row?.directMicros[key]))]),
  );
  const allocated = Object.fromEntries(overhead.map((key) => [key, total(rows.map((row) => row?.allocated[key]))]));
  const cost = total(Object.values(directMicros));
  const loaded = total([cost, ...Object.values(allocated)]);
  const earnedMicros = total(rows.map((row) => row?.earnedMicros));
  const classified = rows.filter((row) => row?.pullRequest != null);
  const accepted = classified.filter((row) => row?.pullRequest === 'accepted').length;
  // Count all attempts at a pull request, including rejected work, against how many were accepted.
  const prCost =
    classified.length === rows.length
      ? total(classified.filter((row) => row?.pullRequest !== 'none').map((row) => row && directCost(row)))
      : null;
  return {
    tasks: rows.length,
    reported: rows.filter(Boolean).length,
    interventions: total(rows.map((row) => row?.interventions)),
    pullRequests: {
      classifiedTasks: classified.length,
      accepted,
      directMicros: prCost,
      costPerAcceptedMicros: prCost === null || !accepted ? null : prCost / accepted,
    },
    earnedMicros,
    directMicros,
    totalDirectMicros: cost,
    platformPaidMicros: total(rows.map((row) => row?.platformPaidMicros)),
    allocated,
    gross: earnedMicros === null || cost === null ? null : contribution(earnedMicros, cost),
    fullyLoaded: earnedMicros === null || loaded === null ? null : contribution(earnedMicros, loaded),
  };
}
