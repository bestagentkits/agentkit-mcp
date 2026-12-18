import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import { payload } from '../gateway/gateway-harness.js';
import { createWorld, findCanaries, mcpResultText, type World } from './api-vault-beta/world.js';

/**
 * Code Mode against individual calls (issue #172, ADR 0042): one multi-call aggregation over the
 * beta's fake APIs, run (a) as separate `mcp_call_tool` calls whose every result the model reads,
 * and (b) as one `mcp_run_code` run that returns only the aggregate.
 *
 * Always run (deterministic): both arms give the same aggregate, neither leaks a credential, and
 * Code Mode moves fewer tokens through the model. Tokens are estimated as characters / 4, the same
 * estimate as the beta measurements (`api-vault-beta-measurements.test.ts`), over what crosses the
 * model's context: each call the model writes (tool name and arguments) and each result it reads.
 * The final answer is the same in both arms and is not counted.
 *
 * Opt-in (`CODE_MODE_BENCH=1`, timings depend on the machine): wall time of each arm over several
 * repetitions. `CODE_MODE_BENCH_OUT=<file>` also writes the report as JSON.
 */

const BENCH = process.env.CODE_MODE_BENCH === '1';
const OUT = process.env.CODE_MODE_BENCH_OUT;
const estimateTokens = (text: string) => Math.ceil(text.length / 4);
const SETTINGS = { GATEWAY_CODE_MODE_ENABLED: 'true', SCHEDULED_RUN_BUDGET: 'paid' };

interface Run {
  id: string;
  profile: string;
  status: string;
  spent_usd: number;
}
interface Profile {
  id: string;
  max_budget_usd: number;
}

/**
 * The aggregate both arms compute: spend per profile with its share of the ceiling, the active
 * runs, and the DeWee credits left. The Code Mode arm runs the same function's source in the sandbox.
 */
const AGGREGATE = `(runs, details, profiles, credits) => {
  const byProfile = {};
  for (const profile of profiles) {
    byProfile[profile.id] = { runs: 0, spentUsd: 0, ceilingUsd: profile.max_budget_usd };
  }
  for (const run of details) {
    const entry = byProfile[run.profile];
    entry.runs += 1;
    entry.spentUsd = Math.round((entry.spentUsd + run.spent_usd) * 100) / 100;
  }
  const active = details.filter((run) => run.status === 'running' || run.status === 'queued').map((run) => run.id);
  const totalUsd = Math.round(details.reduce((sum, run) => sum + run.spent_usd, 0) * 100) / 100;
  return { runs: runs.length, totalUsd, byProfile, active, creditsLeft: credits.remaining };
}`;
// The test compiles its own constant source, the one the sandbox runs, so both arms share one function.
const aggregate = new Function(`return ${AGGREGATE}`)() as (
  runs: Run[],
  details: Run[],
  profiles: Profile[],
  credits: { remaining: number },
) => unknown;

const CODE = `
const runs = (await tools.cloudharness.list_runs({})).body.runs;
const [details, profiles, credits] = await Promise.all([
  Promise.all(runs.map((run) => tools.cloudharness.get_run({ id: run.id }).then((answer) => answer.body))),
  tools.cloudharness.list_profiles({}).then((answer) => answer.body.profiles),
  tools.dewee.get_credits({}).then((answer) => answer.body),
]);
const aggregate = ${AGGREGATE};
return aggregate(runs, details, profiles, credits);`;

interface Traffic {
  calls: number;
  writtenTokens: number;
  readTokens: number;
  totalTokens: number;
  texts: string[];
}

/** One `mcp_call_tool` call as the model writes it and reads its answer. */
async function directCall(world: World, server: string, tool: string, args: Record<string, unknown>, traffic: Traffic) {
  const request = { name: 'mcp_call_tool', arguments: { server, tool, arguments: args } };
  const result = await world.agent.callTool(request);
  const text = mcpResultText(result);
  traffic.calls += 1;
  traffic.writtenTokens += estimateTokens(JSON.stringify(request));
  traffic.readTokens += estimateTokens(text);
  traffic.texts.push(text);
  return payload(result).body;
}

async function directArm(world: World): Promise<{ answer: unknown; traffic: Traffic }> {
  const traffic: Traffic = { calls: 0, writtenTokens: 0, readTokens: 0, totalTokens: 0, texts: [] };
  const runs = (await directCall(world, 'cloudharness', 'list_runs', {}, traffic)).runs as Run[];
  const details: Run[] = [];
  for (const run of runs) details.push(await directCall(world, 'cloudharness', 'get_run', { id: run.id }, traffic));
  const profiles = (await directCall(world, 'cloudharness', 'list_profiles', {}, traffic)).profiles as Profile[];
  const credits = await directCall(world, 'dewee', 'get_credits', {}, traffic);
  traffic.totalTokens = traffic.writtenTokens + traffic.readTokens;
  return { answer: aggregate(runs, details, profiles, credits), traffic };
}

async function codeArm(world: World): Promise<{ answer: unknown; traffic: Traffic; sdkCalls: number }> {
  const request = { name: 'mcp_run_code', arguments: { code: CODE } };
  const result = await world.agent.callTool(request);
  const text = mcpResultText(result);
  const body = payload(result);
  if (body.error) throw new Error(`run failed: ${JSON.stringify(body.error)}`);
  const writtenTokens = estimateTokens(JSON.stringify(request));
  const readTokens = estimateTokens(text);
  return {
    answer: body.result,
    sdkCalls: body.usage.calls,
    traffic: { calls: 1, writtenTokens, readTokens, totalTokens: writtenTokens + readTokens, texts: [text] },
  };
}

/** The discovery each arm needs once: the four operations' definitions, or their declarations. */
async function discoveryTokens(world: World) {
  let direct = 0;
  for (const [server, tool] of [
    ['cloudharness', 'list_runs'],
    ['cloudharness', 'get_run'],
    ['cloudharness', 'list_profiles'],
    ['dewee', 'get_credits'],
  ]) {
    direct += estimateTokens(
      mcpResultText(await world.agent.callTool({ name: 'mcp_get_tool', arguments: { server, tool } })),
    );
  }
  const types = mcpResultText(
    await world.agent.callTool({
      name: 'mcp_code_types',
      arguments: {
        servers: ['cloudharness', 'dewee'],
        tools: ['list_runs', 'get_run', 'list_profiles', 'get_credits'],
      },
    }),
  );
  return { direct, codeMode: estimateTokens(types) };
}

const machine = () => `${cpus()[0]?.model ?? 'unknown'} x${cpus().length}, node ${process.version}`;
const report: Record<string, unknown> = {};
function record(key: string, value: unknown) {
  report[key] = value;
  if (OUT)
    writeFileSync(OUT, `${JSON.stringify({ machine: machine(), at: new Date().toISOString(), ...report }, null, 2)}\n`);
}

describe('Code Mode benchmark: multi-call aggregation', () => {
  it('gives the same aggregate as separate calls, leaks nothing, and moves fewer tokens', async () => {
    const world = await createWorld({ settings: SETTINGS });
    const direct = await directArm(world);
    const code = await codeArm(world);
    expect(code.answer).toEqual(direct.answer);
    expect(direct.answer).toMatchObject({ runs: 5, creditsLeft: 2450 });
    expect(code.sdkCalls).toBe(direct.traffic.calls);
    // get_run echoes its Authorization header upstream; both arms read it scrubbed.
    expect(findCanaries([...direct.traffic.texts, ...code.traffic.texts])).toEqual([]);
    const discovery = await discoveryTokens(world);
    const delta = direct.traffic.totalTokens - code.traffic.totalTokens;
    const summary = {
      task: 'CloudHarness spend per profile (list_runs, get_run x5, list_profiles) plus DeWee credits',
      direct: { ...direct.traffic, texts: undefined },
      codeMode: { ...code.traffic, texts: undefined, sdkCalls: code.sdkCalls },
      tokenDelta: delta,
      tokenSavingsPercent: Math.round((delta / direct.traffic.totalTokens) * 1000) / 10,
      discovery,
      withDiscovery: {
        direct: direct.traffic.totalTokens + discovery.direct,
        codeMode: code.traffic.totalTokens + discovery.codeMode,
      },
      equivalent: true,
    };
    record('aggregation', summary);
    console.log(JSON.stringify(summary));
    expect(code.traffic.totalTokens).toBeLessThan(direct.traffic.totalTokens);
  });

  it.runIf(BENCH)('measures the wall time of each arm', async () => {
    const world = await createWorld({ settings: SETTINGS });
    const samples = { direct: [] as number[], codeMode: [] as number[] };
    for (let i = 0; i < 20; i++) {
      let t0 = performance.now();
      await directArm(world);
      samples.direct.push(performance.now() - t0);
      t0 = performance.now();
      await codeArm(world);
      samples.codeMode.push(performance.now() - t0);
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
    const timing = {
      repetitions: 20,
      directMedianMs: Math.round(median(samples.direct) * 100) / 100,
      codeModeMedianMs: Math.round(median(samples.codeMode) * 100) / 100,
    };
    record('timing', timing);
    console.log(JSON.stringify(timing));
  });
});
