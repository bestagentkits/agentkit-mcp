import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import { countingDatabase, type Payload, payload } from '../gateway/gateway-harness.js';
import { createWorld, mcpResultText } from './api-vault-beta/world.js';

/**
 * Beta qualification measurements for API Vault (issue #166), over the five integration-shaped
 * APIs set up the supported way (OpenAPI import, credential, approval, Auto, first call).
 *
 * Always run (deterministic, fast):
 * - Initial MCP discovery size, in estimated tokens (characters / 4, see {@link estimateTokens}).
 * - D1 queries per call path, counted the way Workers bills them (`run`, `all`, `first`, `batch`).
 *
 * Opt-in (`API_VAULT_BENCH=1`, timings depend on the machine):
 * - Search P95 over 1,000 endpoints, gateway overhead P95 excluding upstream time, setup time.
 * `API_VAULT_BENCH_OUT=<file>` also writes the report as JSON.
 */

const BENCH = process.env.API_VAULT_BENCH === '1';
const OUT = process.env.API_VAULT_BENCH_OUT;

/**
 * Tokens estimated as characters / 4. No tokenizer is a dependency of this repository, and one would
 * be model-specific anyway. Calibrated against real tokenizers on the compact listing (o200k_base,
 * cl100k_base and Gemini's countTokens, see the scorecard), this estimate errs high, so a figure
 * under budget here is under budget for those models too. The model runner also records the
 * provider's own prompt token count.
 */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

/** The tools an agent needs to discover and call API Vault operations. */
const API_VAULT_PATH = ['mcp_list_servers', 'mcp_search_tools', 'mcp_get_tool', 'mcp_call_tool'];

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}
const round = (ms: number) => Math.round(ms * 100) / 100;
const machine = () => `${cpus()[0]?.model ?? 'unknown'} x${cpus().length}, node ${process.version}`;

const report: Record<string, unknown> = {};
function record(key: string, value: unknown) {
  report[key] = value;
  if (OUT)
    writeFileSync(OUT, `${JSON.stringify({ machine: machine(), at: new Date().toISOString(), ...report }, null, 2)}\n`);
}

describe('API Vault beta: initial MCP discovery size', () => {
  it('measures the listing and the first discovery answers in estimated tokens', async () => {
    const world = await createWorld();
    const listing = await world.agent.listTools();
    const listingTokens = estimateTokens(JSON.stringify(listing));
    const pathTools = listing.tools.filter((tool) => API_VAULT_PATH.includes(tool.name));
    expect(pathTools.map((tool) => tool.name).sort()).toEqual([...API_VAULT_PATH].sort());
    const pathTokens = estimateTokens(JSON.stringify({ tools: pathTools }));
    // The first discovery answers of a typical task: which servers, which operation, its schema.
    const servers = mcpResultText(await world.agent.callTool({ name: 'mcp_list_servers', arguments: {} }));
    const search = mcpResultText(
      await world.agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'cancel a run' } }),
    );
    const found = JSON.parse(search) as Payload;
    expect(found.results[0]).toMatchObject({ server: 'cloudharness', tool: 'cancel_run' });
    const described = mcpResultText(
      await world.agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'cloudharness', tool: 'cancel_run' } }),
    );
    const answers = {
      mcp_list_servers: estimateTokens(servers),
      mcp_search_tools: estimateTokens(search),
      mcp_get_tool: estimateTokens(described),
    };
    const firstAnswers = answers.mcp_list_servers + answers.mcp_search_tools + answers.mcp_get_tool;
    const perTool = Object.fromEntries(listing.tools.map((tool) => [tool.name, estimateTokens(JSON.stringify(tool))]));
    record('discovery', {
      method: 'characters / 4',
      collections: 5,
      operations: 30,
      fullListing: { tools: listing.tools.length, tokens: listingTokens },
      apiVaultPathTools: { tools: API_VAULT_PATH, tokens: pathTokens },
      firstAnswers: { ...answers, total: firstAnswers },
      apiVaultPathPlusFirstAnswers: pathTokens + firstAnswers,
      fullListingPlusFirstAnswers: listingTokens + firstAnswers,
      perTool,
    });
    // The beta target (initial discovery under 2,000 tokens) holds for the gateway's own tools in the
    // listing an agent token loads, which is compact (ADR 0047) and holds what this owner set up
    // (ADR 0086), and for the API Vault path with its first answers. Setup ended with one read call
    // per API, and hybrid mode lists the reads an owner has used: those five are the owner's own
    // upstream definitions, bounded here separately.
    const own = listing.tools.filter((tool) => !tool.name.includes('__'));
    expect(listing.tools.length - own.length).toBe(5);
    expect(estimateTokens(JSON.stringify({ tools: own }))).toBeLessThan(2_000);
    expect(listingTokens).toBeLessThan(2_600);
    expect(pathTokens + firstAnswers).toBeLessThan(2_000);
  });
});

describe('API Vault beta: D1 queries per call path', () => {
  it('counts D1 queries of each call path against the Workers Free limit of 50', async () => {
    let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
    const world = await createWorld({
      wrapDb: (db) => {
        const counted = countingDatabase(db);
        counter = counted.counter;
        return counted.db;
      },
    });
    if (!counter) throw new Error('no counter');
    const c = counter;
    const measure = async (run: () => Promise<unknown>) => {
      const before = c.calls;
      const result = await run();
      return { queries: c.calls - before, result };
    };
    const call = (server: string, tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      world.agent.callTool({ name: 'mcp_call_tool', arguments: { server, tool, arguments: args, ...extra } });

    const listServers = await measure(() => world.agent.callTool({ name: 'mcp_list_servers', arguments: {} }));
    const search = await measure(() =>
      world.agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'list documents in a folder' } }),
    );
    const getTool = await measure(() =>
      world.agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'anymd', tool: 'list_documents' } }),
    );
    const read = await measure(() => call('anymd', 'list_documents', { folder: 'finance' }));
    expect(payload(read.result).status).toBe(200);
    const write = await measure(() => call('cloudharness', 'cancel_run', { id: 'run_12' }));
    expect(payload(write.result).status).toBe(200);
    // Ask: the held call, the person's decision, then the approved retry.
    const ask = await world.h.api('PUT', `/connections/${world.connections.get('multix')}/policy`, world.manager, {
      operation: 'create_generation',
      mode: 'ask',
    });
    expect(ask.status).toBe(200);
    const args = { body: { model: 'flux-schnell', prompt: 'a kite' } };
    const held = await measure(() => call('multix', 'create_generation', args));
    const approvalId = payload(held.result).approvalId as string;
    expect(approvalId).toBeTruthy();
    const decided = await world.h.api('POST', `/approvals/${approvalId}/decision`, world.reviewer, {
      decision: 'approved',
    });
    expect(decided.status).toBe(200);
    const approved = await measure(() => call('multix', 'create_generation', args, { approvalId }));
    expect(payload(approved.result).status).toBe(202);
    const batch = await measure(() =>
      world.agent.callTool({
        name: 'api_call_batch',
        arguments: {
          calls: [
            { server: 'anymd', tool: 'get_usage', arguments: {} },
            { server: 'multix', tool: 'get_balance', arguments: {} },
            { server: 'dewee', tool: 'get_credits', arguments: {} },
          ],
        },
      }),
    );
    const queries = {
      mcp_list_servers: listServers.queries,
      mcp_search_tools: search.queries,
      mcp_get_tool: getTool.queries,
      readCall: read.queries,
      writeCallAuto: write.queries,
      askCallHeld: held.queries,
      approvedWriteRetry: approved.queries,
      batchOfThreeReads: batch.queries,
    };
    record('d1Queries', queries);
    for (const [path, count] of Object.entries(queries)) {
      expect({ path, ok: count <= 50 }).toEqual({ path, ok: true });
    }
  });
});

describe.skipIf(!BENCH)('API Vault beta: timings', () => {
  it('measures search P95 over 1,000 endpoints', { timeout: 600_000 }, async () => {
    const world = await createWorld();
    const created = await world.h.api('POST', '/connections', world.manager, {
      kind: 'rest',
      name: 'bulk',
      environment: { baseUrl: 'https://api.anymd.test/v1' },
      credential: { type: 'bearer', token: 'bench-bulk-token-not-secret' },
      operations: [{ name: 'op_0000', method: 'GET', path: '/r0', risk: 'read' }],
    });
    expect(created.status).toBe(201);
    const id = created.json.connection.id as string;
    const resources = ['invoices', 'customers', 'orders', 'refunds', 'plans', 'shipments', 'tickets', 'reports'];
    for (let start = 1; start < 1_000; start += 50) {
      const operations = [];
      for (let i = start; i < Math.min(1_000, start + 50); i++) {
        const resource = resources[i % resources.length];
        operations.push({
          name: `op_${String(i).padStart(4, '0')}`,
          description: `${i % 4 === 0 ? 'Create' : 'List'} ${resource} for an account, variant ${i}`,
          tags: [['billing', 'crm', 'shop', 'support'][i % 4] as string],
          method: i % 4 === 0 ? 'POST' : 'GET',
          path: `/${resource}/v${i}/{id}`,
          parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
          risk: i % 4 === 0 ? 'write' : 'read',
        });
      }
      const added = await world.h.api('POST', `/connections/${id}/operations`, world.manager, { operations });
      expect(added.status).toBe(201);
    }
    // Approve them all so search ranks active tools, as an owner's collection would be.
    const tools: Payload[] = [];
    for (let offset = 0; offset < 1_000; offset += 100) {
      const page = await world.h.api('GET', `/connections/${id}/tools?limit=100&offset=${offset}`, world.reviewer);
      tools.push(...(page.json.items as Payload[]));
    }
    for (const tool of tools.filter((entry) => entry.state === 'quarantined')) {
      await world.h.api('PATCH', `/connections/${id}/tools/${tool.name}`, world.reviewer, {
        approve: true,
        fingerprint: tool.fingerprint,
      });
    }
    const queries = [
      'refunds for an account',
      'create invoices',
      'list shipments',
      'support tickets',
      'variant 512',
      'cancel a run',
      'convert a document',
      'customers crm',
    ];
    const plain: number[] = [];
    const tagged: number[] = [];
    for (let i = 0; i < 20; i++) {
      await world.agent.callTool({ name: 'mcp_search_tools', arguments: { query: queries[i % queries.length] } });
    }
    for (let i = 0; i < 200; i++) {
      let started = performance.now();
      const found = payload(
        await world.agent.callTool({ name: 'mcp_search_tools', arguments: { query: queries[i % queries.length] } }),
      );
      plain.push(performance.now() - started);
      expect(found.results.length).toBeGreaterThan(0);
      started = performance.now();
      await world.agent.callTool({
        name: 'mcp_search_tools',
        arguments: { query: queries[i % queries.length], tags: [['billing', 'crm', 'shop', 'support'][i % 4]] },
      });
      tagged.push(performance.now() - started);
    }
    const search = {
      endpoints: 1_030,
      searches: 200,
      p50Ms: round(percentile(plain, 50)),
      p95Ms: round(percentile(plain, 95)),
      taggedP50Ms: round(percentile(tagged, 50)),
      taggedP95Ms: round(percentile(tagged, 95)),
    };
    record('search', search);
    expect(search.p95Ms).toBeLessThan(200);
    expect(search.taggedP95Ms).toBeLessThan(200);
  });

  it('measures gateway overhead P95 excluding a fixed-latency upstream', { timeout: 600_000 }, async () => {
    const LATENCY = 20;
    const world = await createWorld({ latencyMs: LATENCY });
    const reads: [string, string, Record<string, unknown>][] = [
      ['anymd', 'list_documents', { folder: 'finance' }],
      ['multix', 'list_models', { capability: 'image' }],
      ['akrender', 'list_themes', {}],
      ['dewee', 'list_agents', {}],
      ['cloudharness', 'get_run', { id: 'run_10' }],
    ];
    const call = (i: number) => {
      const [server, tool, args] = reads[i % reads.length] as (typeof reads)[number];
      return world.agent.callTool({ name: 'mcp_call_tool', arguments: { server, tool, arguments: args } });
    };
    for (let i = 0; i < 25; i++) await call(i);
    const overhead: number[] = [];
    const minusFixed: number[] = [];
    const totals: number[] = [];
    for (let i = 0; i < 500; i++) {
      world.fake.resetUpstreamMs();
      const started = performance.now();
      const result = payload(await call(i));
      const total = performance.now() - started;
      expect(result.status).toBe(200);
      totals.push(total);
      overhead.push(total - world.fake.upstreamMs());
      minusFixed.push(total - LATENCY);
    }
    const gateway = {
      calls: 500,
      upstreamLatencyMs: LATENCY,
      overheadP50Ms: round(percentile(overhead, 50)),
      overheadP95Ms: round(percentile(overhead, 95)),
      totalMinusFixedLatencyP95Ms: round(percentile(minusFixed, 95)),
      totalP50Ms: round(percentile(totals, 50)),
      totalP95Ms: round(percentile(totals, 95)),
    };
    record('gatewayOverhead', gateway);
    expect(gateway.overheadP95Ms).toBeLessThan(100);
  });

  it('measures scripted setup time of the five collections', { timeout: 600_000 }, async () => {
    const runs: number[] = [];
    const perApi: Record<string, number[]> = {};
    const steps: Record<string, number[]> = {};
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      const world = await createWorld();
      runs.push(performance.now() - started);
      for (const timing of world.timings) {
        perApi[timing.api] = [...(perApi[timing.api] ?? []), timing.totalMs];
        for (const step of ['previewMs', 'applyMs', 'credentialMs', 'approveMs', 'policyMs', 'firstCallMs'] as const) {
          steps[step] = [...(steps[step] ?? []), timing[step]];
        }
      }
    }
    const setup = {
      worlds: runs.length,
      fiveCollectionsP50Ms: round(percentile(runs, 50)),
      fiveCollectionsMaxMs: round(Math.max(...runs)),
      perCollectionMaxMs: Object.fromEntries(
        Object.entries(perApi).map(([api, values]) => [api, round(Math.max(...values))]),
      ),
      stepP50Ms: Object.fromEntries(
        Object.entries(steps).map(([step, values]) => [step, round(percentile(values, 50))]),
      ),
    };
    record('setup', setup);
    expect(setup.fiveCollectionsMaxMs).toBeLessThan(5 * 60_000);
  });
});
