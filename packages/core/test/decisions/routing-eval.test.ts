import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type CapabilityKind, DEFAULT_DECISION_CONFIG } from '../../src/decisions/decision-config.js';
import { type Capability, routeTask } from '../../src/decisions/decision-engine.js';
import { capability } from './capability-fixture.js';

/**
 * Routing evaluation: the deterministic Decision Layer over a synthetic catalog, scored by how often
 * an expected capability lands in the top 3, and timed in-process. The floors guard against a
 * ranking regression; the measured numbers are printed so a change that moves them is visible.
 */

interface Dataset {
  catalog: { kind: CapabilityKind; name: string; description: string; connection?: string; title?: string }[];
  tasks: { task: string; expected: string[] }[];
}

const dataset = JSON.parse(
  readFileSync(fileURLToPath(new URL('./routing-eval-dataset.json', import.meta.url)), 'utf8'),
) as Dataset;

/** Top-3 hit rate the deterministic router must keep on the dataset. */
const TOP3_FLOOR = 0.85;
/** Mean reciprocal rank of the first expected capability it must keep. */
const MRR_FLOOR = 0.75;
/** The deterministic routing p95 target, in milliseconds. */
const P95_TARGET_MS = 500;
/** Catalog size of the latency run: the capacity target of 10,000 releases' metadata. */
const SCALED_CATALOG = 10_000;

const catalog: Capability[] = dataset.catalog.map((entry) =>
  capability(entry.kind, entry.name, entry.description, {
    ...(entry.connection ? { connection: entry.connection } : {}),
    ...(entry.title ? { title: entry.title } : {}),
  }),
);

/** Deterministic filler capabilities whose words never occur in a task. */
function filler(count: number): Capability[] {
  const kinds: CapabilityKind[] = ['tool', 'skill', 'resource', 'prompt'];
  return Array.from({ length: count }, (_, i) => {
    const kind = kinds[i % kinds.length] as CapabilityKind;
    const word = (n: number) => `w${((i * 7919 + n * 104729) % 50_000).toString(36)}x`;
    return capability(kind, `${word(1)}_${word(2)}`, `${word(3)} ${word(4)} ${word(5)} ${word(6)} ${word(7)}`, {
      ...(kind === 'skill' ? {} : { connection: `c${i % 50}` }),
    });
  });
}

async function evaluate(candidates: readonly Capability[]) {
  let hits = 0;
  let reciprocal = 0;
  const misses: string[] = [];
  const durations: number[] = [];
  for (const { task, expected } of dataset.tasks) {
    const started = performance.now();
    const result = await routeTask(task, candidates, DEFAULT_DECISION_CONFIG);
    durations.push(performance.now() - started);
    const ranked = result.recommendations.map((entry) => entry.capability.id);
    const position = ranked.findIndex((id) => expected.includes(id));
    if (position >= 0 && position < 3) hits++;
    else misses.push(task);
    if (position >= 0) reciprocal += 1 / (position + 1);
    // Every recommendation is a candidate: the router never invents an id.
    const known = new Set(candidates.map((entry) => entry.id));
    expect(ranked.every((id) => known.has(id))).toBe(true);
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
  return { top3: hits / dataset.tasks.length, mrr: reciprocal / dataset.tasks.length, misses, p95 };
}

describe('routing evaluation dataset', () => {
  it('names only capabilities of its catalog, each expected id unique', () => {
    const ids = new Set(catalog.map((entry) => entry.id));
    expect(ids.size).toBe(catalog.length);
    expect(dataset.tasks.length).toBeGreaterThanOrEqual(30);
    for (const { expected } of dataset.tasks) for (const id of expected) expect(ids.has(id), id).toBe(true);
  });

  it('keeps the deterministic quality floor on the dataset catalog', async () => {
    const result = await evaluate(catalog);
    console.info(
      `deterministic routing: top-3 ${(result.top3 * 100).toFixed(1)}%, MRR ${result.mrr.toFixed(3)}, ` +
        `p95 ${result.p95.toFixed(2)} ms over ${catalog.length} capabilities; misses: ${JSON.stringify(result.misses)}`,
    );
    expect(result.top3).toBeGreaterThanOrEqual(TOP3_FLOOR);
    expect(result.mrr).toBeGreaterThanOrEqual(MRR_FLOOR);
    expect(result.p95).toBeLessThan(P95_TARGET_MS);
  });

  it(`keeps quality and the p95 target with ${SCALED_CATALOG} capabilities`, async () => {
    const scaled = [...catalog, ...filler(SCALED_CATALOG - catalog.length)];
    const result = await evaluate(scaled);
    console.info(
      `deterministic routing at scale: top-3 ${(result.top3 * 100).toFixed(1)}%, MRR ${result.mrr.toFixed(3)}, ` +
        `p95 ${result.p95.toFixed(2)} ms over ${scaled.length} capabilities`,
    );
    expect(result.top3).toBeGreaterThanOrEqual(TOP3_FLOOR);
    expect(result.p95).toBeLessThan(P95_TARGET_MS);
  });
});
