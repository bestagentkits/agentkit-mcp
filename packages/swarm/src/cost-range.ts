import { z } from 'zod/v4';
import { MAX_MICROS, MICROS_PER_USD } from './money.js';
import { SIMULATED_TARIFF } from './tariff.js';
import { CREDITS_PER_USD } from './tariff-report.js';

/** Redacted projection of one checked coding series. Never take patches, links, reviews or account data. */
const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const amount = z.int().nonnegative().max(MAX_MICROS);
const factor = SIMULATED_TARIFF.factorPercent / 100;
const price = z
  .int()
  .nonnegative()
  .max(MAX_MICROS * factor);
const version = z.literal(SIMULATED_TARIFF.priceVersion);
const attempt = z.strictObject({
  number: z.int().positive(),
  servedModel: id.nullable(),
  priceVersion: version.nullable(),
  modelMicros: amount,
  sandboxMicros: amount,
  chargedMicros: price,
});
const task = z.strictObject({
  id,
  outcome: z.enum(['delivered', 'failed', 'blocked', 'timed_out', 'cancelled']),
  attempts: z.array(attempt),
});
const run = z.strictObject({
  synthetic: z.boolean(),
  runId: id,
  arm: z.literal('swarm'),
  chargeBasis: z.literal('modeled'),
  configurationId: id,
  configuration: z.strictObject({ provider: id, model: id, priceVersion: version }),
  incidents: z.strictObject({
    overspend: z.literal(0),
    duplicateCharge: z.literal(0),
    duplicateDispatch: z.literal(0),
    outOfScopeAction: z.literal(0),
    isolationFailure: z.literal(0),
    lostCheckpoint: z.literal(0),
  }),
  ledger: z.strictObject({
    providerMicros: amount,
    chargedMicros: price,
    heldMicros: z.literal(0),
    unknownMicros: z.literal(0),
  }),
  tasks: z.array(task).min(1),
});
const snapshot = z.strictObject({ runs: z.array(run).min(1) });

function display(micros: number) {
  return {
    micros,
    usd: (micros / MICROS_PER_USD).toFixed(6),
    credits: ((micros * CREDITS_PER_USD) / MICROS_PER_USD).toFixed(4),
  };
}

/** Historical prices for delivered work only. The operator verifies the series before exporting it. */
export function costRange(input: unknown) {
  const { runs } = snapshot.parse(input);
  const first = runs[0];
  if (!first) throw new RangeError('Missing observations');
  const runIds = new Set<string>();
  const taskIds = new Set<string>();
  let delivered = 0;
  let low = Infinity;
  let high = 0;
  for (const row of runs) {
    if (
      row.synthetic !== first.synthetic ||
      row.configurationId !== first.configurationId ||
      row.configuration.provider !== first.configuration.provider ||
      row.configuration.model !== first.configuration.model ||
      runIds.has(row.runId)
    )
      throw new RangeError('Repeated or incomparable runs');
    runIds.add(row.runId);
    let provider = 0;
    let charged = 0;
    for (const item of row.tasks) {
      if (taskIds.has(item.id)) throw new RangeError('Repeated task');
      taskIds.add(item.id);
      let total = 0;
      let model = 0;
      for (const [index, a] of item.attempts.entries()) {
        const direct = a.modelMicros + a.sandboxMicros;
        // The export already applies the factor and removes failed workspace time.
        // Only workspace cost may be excluded. Never apply the factor a second time.
        const useful = a.chargedMicros / factor;
        if (
          a.number !== index + 1 ||
          (a.servedModel !== null && a.servedModel !== row.configuration.model) ||
          (a.modelMicros > 0 && !a.servedModel) ||
          (direct > 0 && !a.priceVersion) ||
          !Number.isSafeInteger(useful) ||
          useful < a.modelMicros ||
          useful > direct
        )
          throw new RangeError('Invalid attempt accounting or model');
        model += a.modelMicros;
        total += a.chargedMicros;
        provider += direct;
        charged += a.chargedMicros;
        if (provider > row.ledger.providerMicros || charged > row.ledger.chargedMicros)
          throw new RangeError('Attempts exceed the ledger');
      }
      if (item.outcome !== 'delivered') continue;
      if (!model) throw new RangeError('Delivery without evidence of a model call');
      delivered++;
      low = Math.min(low, total);
      high = Math.max(high, total);
    }
    if (provider !== row.ledger.providerMicros || charged !== row.ledger.chargedMicros)
      throw new RangeError('Attempt totals disagree with the ledger');
  }
  return {
    simulated: true,
    source: first.synthetic ? 'fixture' : 'modeled-export',
    priceVersion: SIMULATED_TARIFF.priceVersion,
    factorPercent: SIMULATED_TARIFF.factorPercent,
    runs: runs.length,
    delivered,
    notDelivered: taskIds.size - delivered,
    observedRange: delivered < 2 ? null : { minimum: display(low), maximum: display(high) },
  };
}
