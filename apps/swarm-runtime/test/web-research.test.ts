import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import { env as testBindings, exports as workerExports } from 'cloudflare:workers';
import {
  createRuntimeClient,
  isTerminalRunState,
  type Result,
  type RunAccess,
  type RunRequest,
  type RunSnapshot,
  WEB_PRICE_VERSION,
  webSearchMicros,
} from '@agentkit-mcp/swarm';
import { exampleAssignment, exampleRun } from '@agentkit-mcp/swarm/testing';
import { fauxAssistantMessage, fauxText, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
import type { PageOutcome, SearchOutcome, WebProvider } from '../src/web/provider.js';
import { freshWorld, gate, openGates, world } from './worker.js';

const env = testBindings as unknown as Env;
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const access: RunAccess = {
  as: 'client',
  principal: { owner: 'owner-1', clientId: 'client-1', grantId: 'grant-1' },
};
const owner: RunAccess = { as: 'owner', owner: 'owner-1' };
const client = createRuntimeClient({
  url: 'https://runtime.test',
  key: env.SWARM_RUNTIME_KEY ?? '',
  fetch: (request) => worker.fetch(request),
});
const PRICE = webSearchMicros(WEB_PRICE_VERSION) ?? 0;

let started: string[] = [];
/** The searches and pages that reached the provider. */
let searched: string[] = [];
let fetched: string[] = [];

function provider(
  search: (query: string) => SearchOutcome | Promise<SearchOutcome>,
  pages: Record<string, PageOutcome> = {},
): WebProvider {
  return {
    name: 'Fake search',
    search: async (query) => {
      searched.push(query);
      return search(query);
    },
    fetch: async (url) => {
      fetched.push(url);
      return pages[url] ?? { ok: false, reason: 'the server answered with status 404' };
    },
  };
}
const hit = (url: string) => ({ url, title: 'A page', snippet: 'An extract' });
const page = (url: string): PageOutcome => ({ ok: true, url, title: 'A page', text: 'It is so.', isCut: false });

function request(overrides: Partial<RunRequest> = {}): RunRequest {
  const run = exampleRun({
    createdAt: Date.now(),
    runId: `swr_${crypto.randomUUID()}`,
    profile: 'research',
    capabilities: ['web.search', 'web.fetch'],
    assignments: [{ ...exampleAssignment('issue-1'), target: null }],
    ...overrides,
  });
  run.budget = { ...run.budget, priceVersion: WEB_PRICE_VERSION };
  return run;
}
function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result as T;
}
async function submit(run: RunRequest): Promise<void> {
  started.push(run.runId);
  must(await client.submit(run));
}
const inspect = async (runId: string): Promise<RunSnapshot> => must(await client.inspect(access, runId)).run;
async function until(runId: string, done: (run: RunSnapshot) => boolean): Promise<RunSnapshot> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const run = await inspect(runId).catch(() => null);
    if (run && done(run)) return run;
    if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(run)}`);
    await scheduler.wait(25);
  }
}
const ended = (runId: string) => until(runId, (run) => isTerminalRunState(run.state));
async function reached(count: () => number, wanted: number): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (count() < wanted) {
    if (Date.now() > deadline) throw new Error(`Timed out at ${count()} of ${wanted}`);
    await scheduler.wait(25);
  }
}

const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: Record<string, unknown>) => fauxToolCall(name, args as never);
const use = (...calls: ReturnType<typeof call>[]) => fauxAssistantMessage(calls, { stopReason: 'toolUse' });
const results = (context: TranscriptContext) => context.messages.filter((message) => message.role === 'toolResult');
const transcript = () => JSON.stringify(world.requests.map((context) => context.messages));
/** The model makes these calls first and answers once it has seen their results. */
const after = (calls: ReturnType<typeof call>[], answer: ReturnType<typeof say>) => (context: TranscriptContext) =>
  results(context).length ? answer : use(...calls);

/** The result files of the run, by their names. */
async function filesOf(runId: string): Promise<Record<string, string>> {
  const run = await inspect(runId);
  const out: Record<string, string> = {};
  for (const artifact of run.assignments.flatMap((assignment) => assignment.artifacts)) {
    const name = /name=([\w.]+)$/.exec(artifact.mediaType)?.[1];
    if (!name) continue;
    const parts = await runInDurableObject(env.SWARM_RUN.getByName(runId), (_run, state) =>
      state.storage.sql
        .exec<{ content: ArrayBuffer }>('SELECT content FROM swarm_content WHERE id = ? ORDER BY part', artifact.id)
        .toArray()
        .map(({ content }) => new TextDecoder().decode(content)),
    );
    out[name] = parts.join('');
  }
  return out;
}

beforeEach(() => {
  Object.assign(world, freshWorld());
  started = [];
  searched = [];
  fetched = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(async () => {
  openGates();
  for (const runId of started) {
    const run = await inspect(runId);
    if (!isTerminalRunState(run.state))
      await client.command(owner, runId, { kind: 'cancel', commandId: crypto.randomUUID() });
    await ended(runId);
  }
  vi.restoreAllMocks();
});

describe('research on the web', () => {
  it('says that search is not available, in the answer and in the result files, and pays nothing', async () => {
    world.web = null;
    world.model = after([call('web_search', { query: 'x' })], say('Nothing could be looked up.'));
    const run = request();
    await submit(run);
    const done = await ended(run.runId);
    expect(done.assignments[0]?.summary).toContain('not configured on this gateway');
    expect(transcript()).toContain('Never name a source you did not read');
    const files = await filesOf(run.runId);
    expect(files['report.md']).toContain('not configured on this gateway');
    expect(files['report.md']).toContain('No source was found or read');
    expect(JSON.parse(files['sources.json'] ?? '')).toMatchObject({ searchConfigured: false, sources: [] });
  });

  it('lists what partly failed, keeps each source once and marks invented citations', async () => {
    world.web = provider(
      () => ({
        ok: true,
        hits: [hit('https://one.example/a?utm_source=x'), hit('https://one.example/a/'), hit('https://two.example/b')],
      }),
      { 'https://one.example/a': page('https://one.example/a') },
    );
    world.model = (context) => {
      const seen = results(context).length;
      if (seen === 0) return use(call('web_search', { query: 'what is so' }));
      if (seen === 1) {
        return use(
          call('web_fetch', { url: 'https://one.example/a' }),
          call('web_fetch', { url: 'https://two.example/b' }),
        );
      }
      return say(
        'The first source says that it is so [S1].\nAnother one is said to agree [S9].\nSee https://invented.example/c for more.',
      );
    };
    const run = request();
    await submit(run);
    const done = await ended(run.runId);
    const summary = done.assignments[0]?.summary ?? '';
    expect(summary).toContain('it cites S9, which is no source of this run');
    expect(summary).not.toContain('invented.example');
    expect(summary).toContain('Sources that could not be read: 1.');
    const files = await filesOf(run.runId);
    const listing = JSON.parse(files['sources.json'] ?? '') as {
      sources: { id: string; url: string; isRead: boolean; isCited: boolean }[];
      failed: { url: string; reason: string }[];
    };
    expect(listing.sources.map(({ id, url, isRead, isCited }) => [id, url, isRead, isCited])).toEqual([
      ['S1', 'https://one.example/a', true, true],
      ['S2', 'https://two.example/b', false, false],
    ]);
    expect(listing.failed).toEqual([{ url: 'https://two.example/b', reason: 'the server answered with status 404' }]);
    expect(files['report.md']).toContain('[unsupported:');
    expect(files['report.md']).not.toContain('invented.example');
    expect(done.spend.actualMicros).toBeGreaterThanOrEqual(PRICE);
    expect(done.spend.heldMicros).toBe(0);
  });

  it.each([
    ['refused the request', 'no', 0, 0],
    ['failed', 'unknown', 0, PRICE],
    ['answered something unreadable', 'yes', PRICE, 0],
  ] as const)('settles a search that %s as the provider may charge it', async (_what, charged, billed, unknown) => {
    world.web = provider(() => ({ ok: false, charged, reason: 'the search provider is limiting requests' }));
    world.model = after([call('web_search', { query: 'x' })], say('No luck.'));
    const run = request();
    await submit(run);
    const done = await ended(run.runId);
    expect(done.assignments[0]?.summary).toContain('the search provider is limiting requests');
    expect(done.spend.unknownMicros).toBe(unknown);
    expect(done.spend.heldMicros).toBe(0);
    // The two model requests cost far less than one search.
    expect(Math.floor(done.spend.actualMicros / PRICE)).toBe(billed / PRICE);
  });

  it('lets two agents reserve at once only as far as the limit reaches', async () => {
    const models = gate();
    const search = gate();
    world.web = provider(async () => {
      await search.wait();
      return { ok: true, hits: [] };
    });
    world.model = async (context) => {
      if (results(context).length) return say('Done.');
      await models.wait();
      return use(call('web_search', { query: 'x' }));
    };
    const run = request({
      assignments: ['issue-1', 'issue-2'].map((id) => ({ ...exampleAssignment(id), target: null })),
    });
    run.limits = { ...run.limits, maxConcurrent: 2 };
    await submit(run);
    await reached(() => world.requests.length, 2);
    // Room for one search and the model requests around it, not for two searches.
    const cap = Math.floor(PRICE * 1.5);
    await runInDurableObject(env.SWARM_RUN.getByName(run.runId), (_run, state) => {
      state.storage.sql.exec('UPDATE swarm_run SET cap = ?', cap);
    });
    models.open();
    await reached(() => searched.length, 1);
    // The other agent is refused while the first search is still out, and nothing is sent for it.
    const refused = () =>
      runInDurableObject(env.SWARM_RUN.getByName(run.runId), (_run, state) =>
        state.storage.sql
          .exec<{ reason: string }>('SELECT reason FROM swarm_source_problem')
          .toArray()
          .map(({ reason }) => reason),
      ).catch(() => []);
    const deadline = Date.now() + 40_000;
    while ((await refused()).length === 0 && Date.now() < deadline) await scheduler.wait(25);
    expect(await refused()).toEqual(['the spending limit did not cover another search']);
    expect(searched).toHaveLength(1);
    search.open();
    const spend = (await until(run.runId, ({ spend }) => spend.heldMicros === 0)).spend;
    expect(spend.actualMicros).toBeGreaterThanOrEqual(PRICE);
    expect(spend.actualMicros).toBeLessThanOrEqual(cap);
    expect(searched).toHaveLength(1);
  });

  it('keeps what each of two research tasks found contradicting or missing, and lets the second read the first', async () => {
    world.web = provider(() => ({ ok: true, hits: [hit('https://one.example/a'), hit('https://two.example/b')] }));
    let handoff = '';
    const told: string[] = [];
    world.model = (context) => {
      const isSecond = JSON.stringify(context.messages).includes('Your assignment: Assignment issue-2');
      const seen = results(context);
      if (isSecond && seen.length === 0) handoff = JSON.stringify(context.messages);
      if (seen.length === 0) return use(call('web_search', { query: 'what is so' }));
      // The second task gets the report of the first as a file of its result.
      const file = /File: report (\S+)/.exec(JSON.stringify(context.messages))?.[1];
      if (isSecond && seen.length === 1) return use(call('read_result', { file, offset: 0 }));
      if (isSecond) told.push(JSON.stringify(seen.at(-1)));
      const name = isSecond ? 'second' : 'first';
      return use(
        call('finish', {
          summary: `The ${name} finding rests on the first source [S1].`,
          completed: 'yes',
          contradictions: `The ${name} task found that [S1] says 2 and [S2] says 3.`,
          gaps: `The ${name} task found no figure for 2025.`,
        }),
      );
    };
    const run = request({
      assignments: [
        { ...exampleAssignment('issue-1'), target: null },
        { ...exampleAssignment('issue-2', ['issue-1']), target: null },
      ],
    });
    await submit(run);
    const done = await ended(run.runId);
    expect(done.state).toBe('completed');
    for (const [index, name] of ['first', 'second'].entries()) {
      const report = done.assignments[index]?.artifacts.find(({ mediaType }) => mediaType.endsWith('name=report.md'));
      const read = await client.files?.readFile(owner, run.runId, report?.id ?? '');
      const text = new TextDecoder().decode(must(read as Result<{ content: Uint8Array }>).content);
      expect(text).toContain(`## Contradictions\n\n- The ${name} task found that [S1] says 2 and [S2] says 3.`);
      expect(text).toContain(`## Missing evidence\n\n- The ${name} task found no figure for 2025.`);
      expect(text).not.toContain('[unsupported:');
    }
    expect(handoff).toContain('Contradictions: The first task found that [S1] says 2 and [S2] says 3.');
    expect(handoff).toContain('Missing evidence: The first task found no figure for 2025.');
    expect(handoff).toContain('The first finding rests on the first source [S1].');
    expect(told.join()).toContain('The first task found that [S1] says 2 and [S2] says 3.');
    expect(told.join()).toContain('The first task found no figure for 2025.');
  });

  it('sends no further paid search once access is revoked', async () => {
    const search = gate();
    world.web = provider(async () => {
      await search.wait();
      return { ok: true, hits: [] };
    });
    world.model = () => use(call('web_search', { query: 'first' }), call('web_search', { query: 'second' }));
    const run = request();
    await submit(run);
    await reached(() => searched.length, 1);
    must(await client.command(owner, run.runId, { kind: 'revoke', commandId: crypto.randomUUID() }));
    search.open();
    const done = await ended(run.runId);
    expect(done.assignments[0]?.reason?.code).toBe('access_revoked');
    await scheduler.wait(500);
    expect(searched).toEqual(['first']);
    expect(world.requests).toHaveLength(1);
  });

  it('does not send a search again that a restart cut off, and keeps its price set aside', async () => {
    const search = gate();
    world.web = provider(async () => {
      await search.wait();
      return { ok: true, hits: [] };
    });
    world.heartbeatMs = 1_000;
    world.model = after([call('web_search', { query: 'x' })], say('Went on without it.'));
    const run = request();
    await submit(run);
    await reached(() => searched.length, 1);
    await abortAllDurableObjects();
    const done = await ended(run.runId);
    expect(searched).toHaveLength(1);
    expect(done.spend.unknownMicros + done.spend.heldMicros).toBe(PRICE);
    expect(transcript()).toContain('It was not sent again');
  });
});
