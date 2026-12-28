import { describe, expect, it } from 'vitest';
import {
  type AllocatedCost,
  type AttemptUsage,
  DEEPSEEK_PRICE_VERSION,
  type RunAccess,
  SIMULATED_TARIFF,
  SIMULATED_WEB_TARIFF,
  type Spend,
  simulateTariff,
  WEB_PRICE_VERSION,
  WORKSPACE_PRICE_VERSION,
  webSearchMicros,
  workspaceSliceId,
  workspaceSliceMicros,
} from '../src/index.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import { createFakeRuntime, exampleRun, SELF_HOST_TARIFF } from '../src/testing.js';

const MINUTE = 60_000;
/** What one slice of 5 minutes costs. */
const SLICE = 6_168;
const NOT_KNOWN: AllocatedCost = { paymentFeesMicros: null, operationsMicros: null, supportMicros: null };

type Use = { model?: number; workspace?: Partial<AttemptUsage['workspace']>; tools?: number; open?: number };
const attempt = ({ model = 0, workspace = {}, tools = 0, open = 0 }: Use): AttemptUsage => ({
  assignmentId: 'issue-0',
  attemptId: 'attempt',
  model: { calls: 1, inputUnits: 100, cachedInputUnits: 40, outputUnits: 10, actualMicros: model },
  workspace: { usedMs: 0, platformMs: 0, actualMicros: 0, isComplete: true, ...workspace },
  toolMicros: tools,
  openMicros: open,
});
/** A ledger whose open amounts are unknown, unless `spend` says that they are held. */
function ledger(uses: Use[], spend: Partial<Spend> = {}, priceVersion = WORKSPACE_PRICE_VERSION) {
  const usage = uses.map(attempt);
  const sum = (pick: (each: AttemptUsage) => number) => usage.reduce((total, each) => total + pick(each), 0);
  return {
    priceVersion,
    usage,
    spend: {
      capMicros: null,
      actualMicros: sum((each) => each.model.actualMicros + each.workspace.actualMicros + each.toolMicros),
      heldMicros: 0,
      unknownMicros: sum((each) => each.openMicros),
      remainingMicros: null,
      ...spend,
    },
  };
}
const simulate = (uses: Use[], spend?: Partial<Spend>, allocated = NOT_KNOWN) =>
  simulateTariff(SIMULATED_TARIFF, ledger(uses, spend), allocated);

describe('the simulated tariff', () => {
  it('uses the workspace price of its price list', () => {
    expect(SIMULATED_TARIFF.workspaceSliceMicros).toBe(workspaceSliceMicros(SIMULATED_TARIFF.priceVersion));
  });

  it('prices model, workspace and tools together, and names what nobody measures', () => {
    const uses = [
      { model: 90_000, workspace: { usedMs: 10 * MINUTE, actualMicros: 2 * SLICE } },
      { model: 10_000, tools: 664 },
    ];
    expect(simulate(uses)).toEqual({
      tariffVersion: 'simulated-2026-12-24',
      direct: { model: 100_000, workspace: 12_336, tools: 664, network: null, storage: null, workers: null },
      incomplete: ['network', 'storage', 'workers'],
      modelUnits: { input: 200, cachedInput: 80, output: 20 },
      usefulMicros: 113_000,
      platformPaid: { failureMicros: 0, overLimitMicros: 0 },
      heldMicros: 0,
      unknownMicros: 0,
      revenueMicros: 339_000,
      gross: { profitMicros: 226_000, share: 2 / 3 },
      fullyLoaded: null,
    });
  });

  it('prices a self-hosted ledger at its own cost, with tools as not measured', () => {
    const workspace = { usedMs: 5 * MINUTE, platformMs: MINUTE, actualMicros: 1_000 };
    const run = ledger([{ model: 500, workspace }], {}, SELF_HOST_TARIFF.priceVersion);
    expect(simulateTariff(SELF_HOST_TARIFF, run, NOT_KNOWN)).toMatchObject({
      tariffVersion: 'self-host-example',
      direct: { model: 500, workspace: 1_000, tools: null },
      incomplete: ['tools', 'network', 'storage', 'workers'],
      platformPaid: { failureMicros: 200 },
      revenueMicros: 1_300,
      gross: { profitMicros: -200 },
    });
    // What the ledger does hold is shown, but may not be all.
    const paid = ledger([{ tools: 5 }], {}, SELF_HOST_TARIFF.priceVersion);
    const simulated = simulateTariff(SELF_HOST_TARIFF, paid, NOT_KNOWN);
    expect(simulated.direct.tools).toBe(5);
    expect(simulated.incomplete).toContain('tools');
  });

  it('says that workspace time is incomplete when a container may have run uncounted', () => {
    const workspace = { usedMs: 5 * MINUTE, actualMicros: SLICE, isComplete: false };
    expect(simulate([{ model: 1 }, { workspace }]).incomplete).toEqual(['workspace', 'network', 'storage', 'workers']);
  });

  it('earns nothing with held and unknown amounts, and counts them as cost', () => {
    const settled = simulate([{ model: 1_000 }]);
    const open = simulate([{ model: 1_000, open: 700 }], { heldMicros: 300, unknownMicros: 400 });
    expect(open).toMatchObject({ heldMicros: 300, unknownMicros: 400, revenueMicros: settled.revenueMicros });
    expect(open.gross.profitMicros).toBe(settled.gross.profitMicros - 700);
    expect(simulate([{ open: 700 }])).toMatchObject({ revenueMicros: 0, gross: { profitMicros: -700, share: null } });
  });

  it('has no margin for a run that used nothing', () => {
    expect(simulate([])).toMatchObject({ revenueMicros: 0, gross: { profitMicros: 0, share: null } });
  });

  it('keeps 60 percent while platform-paid and unknown cost are a fifth of the useful cost', () => {
    const failed = { usedMs: 5 * MINUTE, platformMs: 5 * MINUTE, actualMicros: SLICE };
    const useful = 10 * SLICE;
    expect(simulate([{ model: useful, workspace: failed, open: SLICE }]).gross.share).toBeCloseTo(0.6, 12);
    expect(simulate([{ model: useful, workspace: failed, open: SLICE + 1 }]).gross.share).toBeLessThan(0.6);
  });
});

describe('what the platform pays', () => {
  it('is failed workspace time, which still counts as direct cost', () => {
    const workspace = { usedMs: 10 * MINUTE, platformMs: 5 * MINUTE, actualMicros: 2 * SLICE };
    expect(simulate([{ model: 1_000, workspace }])).toMatchObject({
      direct: { workspace: 2 * SLICE },
      usefulMicros: 1_000 + SLICE,
      platformPaid: { failureMicros: SLICE, overLimitMicros: 0 },
      revenueMicros: 3 * (1_000 + SLICE),
      gross: { profitMicros: 3 * (1_000 + SLICE) - 1_000 - 2 * SLICE },
    });
  });

  it('is rounded once for the run, not for each attempt', () => {
    // A millisecond costs 0.02056 micro-USD, so fifty agents that each lost one cost 1.028 together.
    const workspace = { usedMs: MINUTE, platformMs: 1, actualMicros: 1_234 };
    expect(simulate(Array(50).fill({ workspace })).platformPaid.failureMicros).toBe(2);
  });

  it('is never more than the workspace of the same agent cost so far', () => {
    const early = { usedMs: 7 * MINUTE, platformMs: 7 * MINUTE, actualMicros: SLICE };
    const other = { usedMs: 5 * MINUTE, actualMicros: SLICE };
    expect(simulate([{ workspace: early, open: SLICE }, { workspace: other }])).toMatchObject({
      usefulMicros: SLICE,
      platformPaid: { failureMicros: SLICE },
    });
  });

  it.each(['heldMicros', 'unknownMicros'])('is taken from settled time first while a slice counts as %s', (state) => {
    // Two of seven minutes failed. They may lie in the open slice, but the use of the agent cannot say so.
    const workspace = { usedMs: 7 * MINUTE, platformMs: 2 * MINUTE, actualMicros: SLICE };
    const spend = { heldMicros: 0, unknownMicros: 0, [state]: SLICE };
    const failureMicros = Math.ceil((2 * SLICE) / 5);
    const usefulMicros = SLICE - failureMicros;
    expect(simulate([{ workspace, open: SLICE }], spend)).toMatchObject({
      usefulMicros,
      platformPaid: { failureMicros, overLimitMicros: 0 },
      revenueMicros: 3 * usefulMicros,
      gross: { profitMicros: 3 * usefulMicros - 2 * SLICE },
    });
  });

  it('is also what the rest cost above the limit', () => {
    expect(simulate([{ model: 1_200 }], { capMicros: 1_000 })).toMatchObject({
      usefulMicros: 1_000,
      platformPaid: { failureMicros: 0, overLimitMicros: 200 },
      revenueMicros: 3_000,
      gross: { profitMicros: 1_800 },
    });
  });

  it('counts failed time that crossed the limit once', () => {
    const workspace = { usedMs: 15 * MINUTE, platformMs: 5 * MINUTE, actualMicros: 3 * SLICE };
    expect(simulate([{ workspace }], { capMicros: 2 * SLICE })).toMatchObject({
      usefulMicros: 2 * SLICE,
      platformPaid: { failureMicros: SLICE, overLimitMicros: 0 },
    });
  });
});

describe('allocated cost', () => {
  it('lowers only the fully loaded margin', () => {
    const allocated = { paymentFeesMicros: 300, operationsMicros: 0, supportMicros: 200 };
    expect(simulate([{ model: 1_000 }], {}, allocated)).toMatchObject({
      revenueMicros: 3_000,
      gross: { profitMicros: 2_000 },
      fullyLoaded: { profitMicros: 1_500, share: 0.5 },
    });
  });

  it.each(['paymentFeesMicros', 'operationsMicros', 'supportMicros'])('is not guessed: %s', (missing) => {
    const allocated = { paymentFeesMicros: 0, operationsMicros: 0, supportMicros: 0 };
    expect(simulate([{ model: 1 }], {}, allocated).fullyLoaded).not.toBeNull();
    expect(simulate([{ model: 1 }], {}, { ...allocated, [missing]: null }).fullyLoaded).toBeNull();
    for (const amount of [-1, 0.5, Number.NaN]) {
      expect(() => simulate([{ model: 1 }], {}, { ...allocated, [missing]: amount })).toThrow(RangeError);
    }
  });
});

describe('amounts', () => {
  it('stay exact where floating point would not', () => {
    const model = 3_002_399_751_580_330;
    expect(simulate([{ model }]).revenueMicros).toBe(9_007_199_254_740_990);
    // 1.15 has no exact floating-point value: 100 * 1.15 is a little less than 115.
    const tariff = { ...SIMULATED_TARIFF, factorPercent: 115 };
    expect(simulateTariff(tariff, ledger([{ model: 100 }]), NOT_KNOWN).revenueMicros).toBe(115);
  });

  it('round the price down once for the run', () => {
    const tariff = { ...SIMULATED_TARIFF, factorPercent: 150 };
    const run = ledger([{ model: 1 }, { model: 1 }, { model: 1 }]);
    expect(simulateTariff(tariff, run, NOT_KNOWN).revenueMicros).toBe(4);
  });

  it('are refused from another price list, or when they do not add up', () => {
    expect(() => simulateTariff(SIMULATED_TARIFF, ledger([], {}, DEEPSEEK_PRICE_VERSION), NOT_KNOWN)).toThrow(
      'price list',
    );
    expect(() => simulate([{ model: 5 }], { actualMicros: 6 })).toThrow('add up');
    expect(() => simulate([{ open: 5 }], { unknownMicros: 6 })).toThrow('add up');
  });
});

it('reads the ledger of a run as the coordinator reports it, and changes nothing', async () => {
  const createdAt = 1_800_000_000_000;
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }], now: () => createdAt });
  const { runtime } = fake;
  const budget = { capMicros: 1_000_000, priceVersion: WORKSPACE_PRICE_VERSION, approvalId: null };
  const request = exampleRun({ createdAt, budget });
  await runtime.submit(request);
  await fake.settle();
  const [agent] = fake.executor.dispatched;
  if (!agent) throw new Error('No agent started');
  for (const n of [1, 2]) {
    runtime.beginCall(agent, { callId: workspaceSliceId(agent.attemptId, n), kind: 'compute', worstMicros: SLICE });
  }
  runtime.beginCall(agent, { callId: 'answered', kind: 'model', worstMicros: 900 });
  runtime.settleCall(agent, 'answered', { status: 'settled', actualMicros: 400 });
  runtime.beginCall(agent, { callId: 'lost', kind: 'model', worstMicros: 50 });
  runtime.settleCall(agent, 'lost', { status: 'unknown' });

  const access: RunAccess = { as: 'owner', owner: request.principal.owner };
  const inspect = async () => {
    const result = await runtime.inspect(access, request.runId);
    if (!result.ok || !result.run.usage) throw new Error('The run does not list its use');
    return { priceVersion: budget.priceVersion, spend: result.run.spend, usage: result.run.usage };
  };
  const before = await inspect();
  expect(simulateTariff(SIMULATED_TARIFF, before, NOT_KNOWN)).toMatchObject({
    direct: { model: 400, workspace: 0 },
    heldMicros: 2 * SLICE,
    unknownMicros: 50,
    revenueMicros: 1_200,
  });
  expect(await inspect()).toEqual(before);

  const meter = { usedMs: 6 * MINUTE, platformMs: MINUTE, final: true, complete: true };
  runtime.settleWorkspace(agent, meter);
  const cost = SLICE + Math.ceil(SLICE / 5);
  const failureMicros = Math.ceil(SLICE / 5);
  expect(simulateTariff(SIMULATED_TARIFF, await inspect(), NOT_KNOWN)).toMatchObject({
    direct: { model: 400, workspace: cost },
    platformPaid: { failureMicros, overLimitMicros: 0 },
    heldMicros: 0,
    unknownMicros: 50,
    revenueMicros: 3 * (400 + SLICE),
    gross: { profitMicros: 3 * (400 + SLICE) - 400 - cost - 50 },
  });
});

describe('the price of a web search', () => {
  it('belongs to the price list of the run, which also still names the workspace time', () => {
    expect(webSearchMicros(WEB_PRICE_VERSION)).toBe(8_000);
    // The searches of such a run are part of what it cost.
    const searched = ledger([{ model: 1_000, tools: 8_000 }], {}, WEB_PRICE_VERSION);
    expect(simulateTariff(SIMULATED_WEB_TARIFF, searched, NOT_KNOWN)).toMatchObject({ usefulMicros: 9_000 });
    expect(workspaceSliceMicros(WEB_PRICE_VERSION)).toBe(SLICE);
    // A run approved under an earlier price list was never told that searching costs money.
    expect(webSearchMicros(WORKSPACE_PRICE_VERSION)).toBeNull();
    expect(webSearchMicros('unknown')).toBeNull();
  });
});

describe('operator infrastructure measurements', () => {
  const costs = { network: 100, storage: 40, workers: 60 };
  const allocated = { paymentFeesMicros: 100, operationsMicros: 100, supportMicros: 100 };
  it('accounts for additional costs without repricing usage or changing the ledger', () => {
    const run = ledger([{ model: 1_000 }]);
    const original = structuredClone(run);
    expect(simulateTariff(SIMULATED_TARIFF, run, allocated, costs)).toMatchObject({
      direct: costs,
      incomplete: [],
      usefulMicros: 1_000,
      revenueMicros: 3_000,
      gross: { profitMicros: 1_800, share: 0.6 },
      fullyLoaded: { profitMicros: 1_500, share: 0.5 },
    });
    expect(run).toEqual(original);
    expect(simulateTariff(SIMULATED_TARIFF, run, NOT_KNOWN, { ...costs, network: null, storage: 0 })).toMatchObject({
      direct: { network: null, storage: 0 },
      incomplete: ['network'],
      gross: { profitMicros: 1_940 },
      fullyLoaded: null,
    });
  });
  it.each([-1, 0.2, NaN, Number.MAX_SAFE_INTEGER])('rejects an invalid measured amount %o', (workers) => {
    expect(() => simulateTariff(SIMULATED_TARIFF, ledger([]), allocated, { ...costs, workers })).toThrow(RangeError);
  });
});
