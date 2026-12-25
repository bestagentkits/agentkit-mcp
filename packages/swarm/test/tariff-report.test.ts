import { describe, expect, it } from 'vitest';
import { type AttemptUsage, WEB_PRICE_VERSION, WORKSPACE_PRICE_VERSION } from '../src/index.js';
import { readTariffOptions, tariffReport as report, type TariffRecord } from '../src/tariff-report.js';

const attempt: AttemptUsage = {
  assignmentId: 'issue-0',
  attemptId: 'attempt',
  model: { calls: 1, inputUnits: 100, cachedInputUnits: 40, outputUnits: 10, actualMicros: 10_000 },
  workspace: { usedMs: 0, platformMs: 0, actualMicros: 0, isComplete: true },
  toolMicros: 0,
  openMicros: 0,
};
type Spend = NonNullable<TariffRecord['snapshot']>['spend'];
const spend = (over: Partial<Spend> = {}): Spend => ({
  capMicros: 1_000_000,
  actualMicros: 10_000,
  heldMicros: 0,
  unknownMicros: 0,
  remainingMicros: null,
  ...over,
});
const snapshot = (over: Partial<NonNullable<TariffRecord['snapshot']>> = {}) => ({
  state: 'completed' as const,
  spend: spend(),
  usage: [attempt],
  ...over,
});
const run = (over: Partial<TariffRecord> = {}): TariffRecord => ({
  id: 'r1',
  priceVersion: WORKSPACE_PRICE_VERSION,
  phase: 'ended',
  state: 'completed',
  submittedAt: 1,
  capMicros: 1_000_000,
  reason: null,
  snapshot: snapshot(),
  ...over,
});
const tariffReport = (runs: TariffRecord[]) => report(runs, 7);
/** A run the gateway ended because the runtime lost it. */
const lost = (over: Partial<TariffRecord> = {}) =>
  run({
    state: 'failed',
    reason: { code: 'runtime_unavailable', retryable: true },
    snapshot: snapshot({ state: 'active' }),
    ...over,
  });

describe('the report of the simulated tariff', () => {
  it('shows cost, price in USD and credits, and margin, marked as simulated', () => {
    const text = tariffReport([run()]);
    expect(text).toMatch(/^SIMULATED\. Nobody is charged/);
    expect(text).toContain('Runs started in the last 7 days. Not listed: runs started earlier');
    expect(text).toContain('cost $0.010000: settled $0.010000, held or unknown $0.000000');
    expect(text).toContain('simulated price $0.030000 (3.00 credits)');
    expect(text).toContain('gross margin $0.020000, 66.7%');
    expect(text).toContain('total of 1 ended and priced runs: cost $0.010000');
    expect(text).toContain('Fully loaded margin: not known');
  });

  it('keeps working, unpriced and inconsistent runs out of the total and counts them', () => {
    const text = tariffReport([
      run({ id: 'working', phase: 'running', state: 'active', snapshot: snapshot({ state: 'active' }) }),
      run({ id: 'starting', phase: 'starting', state: 'starting', snapshot: null }),
      run({ id: 'unmetered', snapshot: snapshot({ usage: null }) }),
      run({ id: 'other-list', priceVersion: '2026-12-22' }),
      run({ id: 'broken', snapshot: snapshot({ usage: [] }) }),
    ]);
    expect(text).toContain('run working (active), not final');
    expect(text).toContain('no report yet: cost not known yet, at most $1.000000');
    expect(text).toContain('no price, its use was not reported');
    expect(text).toContain('no price, no tariff for 2026-12-22');
    expect(text).toContain('no price, The use of the attempts does not add up');
    expect(text).toContain('total of 0 ended and priced runs');
    expect(text).toContain('none without a price');
    expect(text).toContain('left out of the total: 2 still working, 3 ended without a price (cost $0.030000)');
  });

  it('counts the rest of the limit of a lost run as unknown cost', () => {
    const text = tariffReport([lost()]);
    expect(text).toContain('run r1 (failed), lost by the runtime');
    expect(text).not.toContain('not final');
    expect(text).toContain('cost $1.000000: settled $0.010000, held or unknown $0.990000');
    expect(text).toContain('gross margin -$0.970000, -3233.3%');
    expect(text).toContain('total of 1 ended and priced runs: cost $1.000000');
  });

  it('counts the whole limit of a run that was lost before any report', () => {
    const text = tariffReport([lost({ snapshot: null })]);
    expect(text).toContain('cost $1.000000: settled $0.000000, held or unknown $1.000000');
    expect(text).toContain('gross margin -$1.000000, none without a price');
    expect(text).toContain('total of 1 ended and priced runs: cost $1.000000');
  });

  it('does not put a figure on a lost run without a limit', () => {
    const uncapped = { capMicros: null };
    const text = tariffReport([
      lost({ ...uncapped, id: 'silent', snapshot: null }),
      lost({ ...uncapped, id: 'heard', snapshot: snapshot({ state: 'active', spend: spend({ capMicros: null }) }) }),
    ]);
    expect(text).toContain('cost not known: no report and no limit');
    expect(text).toContain('cost at least $0.010000');
    expect(text).toContain('gross margin not known');
    expect(text).toContain('total of 0 ended and priced runs');
    expect(text).toContain('2 ended with a cost that is not known');
  });

  it('charges nothing to a run that was never sent or that the runtime refused', () => {
    const text = tariffReport([
      run({ state: 'cancelled', submittedAt: null, snapshot: null }),
      run({ state: 'failed', reason: { code: 'invalid_request', retryable: false }, snapshot: null }),
    ]);
    expect(text.match(/never ran: cost \$0\.000000/g)).toHaveLength(2);
    expect(text).toContain('total of 2 ended and priced runs: cost $0.000000');
  });

  it('counts held and unknown amounts as cost, and marks them while they can change', () => {
    const text = tariffReport([
      run({
        phase: 'reconciling',
        snapshot: snapshot({
          spend: spend({ heldMicros: 2_000, unknownMicros: 3_000 }),
          usage: [{ ...attempt, openMicros: 5_000 }],
        }),
      }),
    ]);
    expect(text).toContain('run r1 (completed), reconciling: held or unknown amounts can still change');
    expect(text).toContain('cost $0.015000: settled $0.010000, held or unknown $0.005000');
    expect(text).toContain('gross margin $0.015000, 50.0%');
    expect(text).toContain('still reconciling, so it can change: 1');
  });

  it('shows a negative margin when the cost passed the limit of the run', () => {
    const text = tariffReport([run({ capMicros: 2_000, snapshot: snapshot({ spend: spend({ capMicros: 2_000 }) }) })]);
    expect(text).toContain('simulated price $0.006000 (0.60 credits)');
    expect(text).toContain('gross margin -$0.004000, -66.7%');
  });

  it('prices a run of the price list with paid searches by its own tariff', () => {
    const text = tariffReport([
      run({
        priceVersion: WEB_PRICE_VERSION,
        snapshot: snapshot({
          spend: spend({ actualMicros: 15_000 }),
          usage: [{ ...attempt, toolMicros: 5_000 }],
        }),
      }),
    ]);
    expect(text).toContain('simulated price $0.045000 (4.50 credits), tariff simulated-web-2026-12-24');
  });
});

describe('the options of the tariff script', () => {
  it('accepts staging or the local database', () => {
    expect(readTariffOptions({ env: 'staging', days: '7' })).toEqual({ days: 7 });
    expect(readTariffOptions({ local: true, days: '30', persistTo: '/tmp/d1' })).toEqual({ days: 30 });
  });

  it('refuses any other environment, loose numbers and a state directory without --local', () => {
    for (const options of [
      { days: '7' },
      { env: 'production', days: '7' },
      { env: 'staging', local: true, days: '7' },
      { env: 'staging', days: '7', persistTo: '/tmp/d1' },
      ...['0', '-1', '1.5', '1e3', '0x10', ' 7', '', '10000'].map((days) => ({ env: 'staging', days })),
    ]) {
      expect(readTariffOptions(options)).toHaveProperty('error');
    }
  });
});
