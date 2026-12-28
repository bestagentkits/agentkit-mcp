import { describe, expect, it } from 'vitest';
import { costRange } from '../src/cost-range.js';
import { WORKSPACE_PRICE_VERSION } from '../src/prices.js';

const configuration = { provider: 'test', model: 'planned', priceVersion: WORKSPACE_PRICE_VERSION };
const first = {
  number: 1,
  servedModel: configuration.model,
  priceVersion: configuration.priceVersion,
  modelMicros: 10_001,
  sandboxMicros: 500,
  chargedMicros: 30_003, // All this workspace time failed on the platform.
};
const retry = { ...first, number: 2, modelMicros: 20_000, chargedMicros: 61_500 };
const item = { id: 'first', outcome: 'delivered', attempts: [first] };
const ledger = { providerMicros: 10_501, chargedMicros: 30_003, heldMicros: 0, unknownMicros: 0 };
const incidents = {
  overspend: 0,
  duplicateCharge: 0,
  duplicateDispatch: 0,
  outOfScopeAction: 0,
  isolationFailure: 0,
  lostCheckpoint: 0,
};
const sample = {
  synthetic: true,
  runId: 'run-one',
  arm: 'swarm',
  chargeBasis: 'modeled',
  configurationId: 'same-settings',
  configuration,
  incidents,
  ledger,
  tasks: [item],
};
const more = {
  ...sample,
  runId: 'run-two',
  ledger: { ...ledger, providerMicros: 41_502, chargedMicros: 121_506 },
  tasks: [
    { ...item, id: 'second', attempts: [first, retry] },
    { ...item, id: 'third', outcome: 'failed' },
    { id: 'fourth', outcome: 'blocked', attempts: [] },
  ],
};

describe('the offline price range of delivered Swarm coding tasks', () => {
  it('sums every attempt once, reconciles even failures and preserves fractional credits', () => {
    const result = costRange({ runs: [more, sample] });
    expect(result).toMatchObject({
      source: 'fixture',
      simulated: true,
      runs: 2,
      delivered: 2,
      notDelivered: 2,
      observedRange: {
        minimum: { micros: 30_003, usd: '0.030003', credits: '3.0003' },
        maximum: { micros: 91_503, usd: '0.091503', credits: '9.1503' },
      },
    });
    const text = JSON.stringify(result);
    for (const privateValue of ['run-one', 'same-settings', 'planned', 'first'])
      expect(text).not.toContain(privateValue);
  });

  it('never turns a single delivery or no delivery into a range', () => {
    expect(costRange({ runs: [sample] }).observedRange).toBeNull();
    const failed = { ...sample, synthetic: false, tasks: [{ ...item, outcome: 'failed' }] };
    expect(costRange({ runs: [failed] })).toMatchObject({
      source: 'modeled-export',
      delivered: 0,
      observedRange: null,
    });
  });

  it('accepts an attempt that never used a resource and includes it in the sequence', () => {
    const none = {
      ...first,
      modelMicros: 0,
      sandboxMicros: 0,
      chargedMicros: 0,
      priceVersion: null,
      servedModel: null,
    };
    const task = { ...item, attempts: [none, { ...first, number: 2 }] };
    const report = costRange({ runs: [{ ...sample, tasks: [task] }, more] });
    expect(report.observedRange?.minimum.micros).toBe(first.chargedMicros);
    expect(() => costRange({ runs: [{ ...more, ledger: { ...more.ledger, chargedMicros: 121_507 } }] })).toThrow();
  });

  it.each([
    { arm: 'control' },
    { chargeBasis: 'settled' },
    { synthetic: false },
    { configurationId: 'another' },
    { configuration: { ...configuration, provider: 'another' } },
    { configuration: { ...configuration, model: 'another' } },
    { configuration: { ...configuration, priceVersion: 'other' } },
    { incidents: { ...incidents, duplicateDispatch: 1 } },
    { incidents: { ...incidents, overspend: null } },
    { runId: more.runId },
    { tasks: [{ ...item, id: 'second' }] },
    { tasks: [{ ...item, attempts: [] }] },
    { ledger: { ...ledger, unknownMicros: null } },
    { ledger: { ...ledger, heldMicros: 1 } },
    { ledger: { ...ledger, unknownMicros: 1 } },
    { ledger: { ...ledger, providerMicros: 0 } },
    { ledger: { ...ledger, chargedMicros: 0 } },
    { repository: 'private' },
  ])('refuses incomparable, repeated or incomplete runs %#', (change) => {
    expect(() => costRange({ runs: [more, { ...sample, ...change }] })).toThrow();
  });

  it.each([
    { modelMicros: null },
    { sandboxMicros: -1 },
    { modelMicros: Number.MAX_SAFE_INTEGER + 1 },
    { servedModel: null },
    { servedModel: 'unexpected' },
    { priceVersion: null },
    { priceVersion: 'different' },
    { number: 2 },
    { chargedMicros: 30_000 },
    { chargedMicros: 30_004 },
    { chargedMicros: 31_506 },
  ])('refuses invalid evidence for an attempt %#', (change) => {
    const attempt = { ...first, ...change };
    const changed = {
      ...sample,
      tasks: [{ ...item, attempts: [attempt] }],
      ledger: { ...ledger, chargedMicros: attempt.chargedMicros },
    };
    expect(() => costRange({ runs: [changed] })).toThrow();
  });
});
