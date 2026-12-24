/**
 * The preview of a coding run, from the agent's tool to what the preview Worker is answered, with the run
 * object and its gate as they are and a sandbox that keeps its server in memory.
 */
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import { env as testBindings, exports as workerExports } from 'cloudflare:workers';
import {
  createRuntimeClient,
  DEEPSEEK_PRICE_VERSION,
  isTerminalRunState,
  type Result,
  type RunAccess,
  type RunPreviews,
  type RunRequest,
} from '@agentkit-mcp/swarm';
import { exampleAssignment, exampleRun } from '@agentkit-mcp/swarm/testing';
import { createPreviewHandler } from '@agentkit-mcp/swarm-preview/handler';
import { parseHost } from '@agentkit-mcp/swarm-preview/label';
import { PREVIEW_HEADERS, PREVIEW_LIMITS, type PreviewRuntime } from '@agentkit-mcp/swarm-preview/runtime';
import { fauxAssistantMessage, fauxText, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
import { freshWorld, gate, openGates, world } from './worker.js';

const bindings = testBindings as unknown as Env & { GATE: PreviewRuntime };
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const access: RunAccess = { as: 'client', principal: { owner: 'owner-1', clientId: 'client-1', grantId: 'grant-1' } };
const person: RunAccess = { as: 'owner', owner: 'owner-1' };
const client = createRuntimeClient({
  url: 'https://runtime.test',
  key: bindings.SWARM_RUNTIME_KEY ?? '',
  fetch: (request) => worker.fetch(request),
});
const previews = client.previews as RunPreviews;
const KEY = 'p'.repeat(48);
const DOMAIN = 'preview-test.example';
const PORT = 5173;

let started: string[] = [];
let logged: string[] = [];
let held = gate();

function request(overrides: Partial<RunRequest> = {}): RunRequest {
  const run = exampleRun({
    createdAt: Date.now(),
    runId: `swr_${crypto.randomUUID().replaceAll('-', '')}`,
    profile: 'coding',
    capabilities: ['sandbox.exec', 'repo.read', 'sandbox.preview'],
    assignments: [exampleAssignment('issue-1')],
    ...overrides,
  });
  run.budget = { ...run.budget, priceVersion: DEEPSEEK_PRICE_VERSION };
  return run;
}
function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result as T;
}
const inspect = async (runId: string) => must(await client.inspect(access, runId)).run;
const events = async (runId: string) => must(await client.events(access, runId, { after: 0, limit: 200 })).events;
const texts = async (runId: string) => (await events(runId)).map((event) => event.text);
async function command(runId: string, change: Record<string, unknown>) {
  must(await client.command(person, runId, { commandId: crypto.randomUUID(), ...change } as never));
}
async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await scheduler.wait(25);
  }
}
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const use = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: 'toolUse' });
function toolResult(context: TranscriptContext): string | null {
  const last = context.messages.filter((message) => message.role !== 'system').at(-1);
  return last?.role === 'toolResult' ? JSON.stringify(last.content) : null;
}
const serve = () => use('preview_start', { command: 'npm run dev', port: PORT });
/** The agent starts a preview and then works for as long as the test holds it, and ends with `last`. */
function serving(last = () => say('Done')) {
  let calls = 0;
  world.model = async (context) => {
    if (!toolResult(context)) return serve();
    calls += 1;
    if (calls === 1) await held.wait();
    return last();
  };
}
const view = async (runId: string) => (await inspect(runId)).assignments[0]?.preview;
async function ready(overrides: Partial<RunRequest> = {}): Promise<string> {
  const run = request(overrides);
  started.push(run.runId);
  must(await client.submit(run));
  await until(
    () => view(run.runId),
    (preview) => preview?.state === 'ready',
    'the preview',
  );
  return run.runId;
}
/** The person opens the preview, and what the preview Worker would read from the address. */
async function enter(runId: string) {
  const { entry } = must(await previews.act(person, runId, 'issue-1', { action: 'open', domain: DOMAIN }));
  if (!entry) throw new Error('No entry');
  const host = await parseHost(`${entry.label}.${DOMAIN}`, DOMAIN, KEY);
  if (host.kind !== 'app') throw new Error(`The label is ${host.kind}`);
  return { grant: entry.grant, address: { runId: host.runId, label: host.label, domain: DOMAIN } };
}
async function visitor(runId: string) {
  const { grant, address } = await enter(runId);
  const made = await bindings.GATE.exchangeGrant(address, grant);
  if (!made) throw new Error('No session');
  return { address, grant, session: made.session };
}
const visit = (address: { runId: string; label: string; domain: string }, capability: string) =>
  bindings.GATE.fetch(
    new Request('https://app.invalid/page?q=1', {
      headers: {
        [PREVIEW_HEADERS.runId]: address.runId,
        [PREVIEW_HEADERS.label]: address.label,
        [PREVIEW_HEADERS.domain]: address.domain,
        [PREVIEW_HEADERS.capability]: capability,
        'swarm-workspace-key': 'another-workspace',
        'x-app': 'kept',
      },
    }),
  );
/** Change what the run stored about its preview, as time passing would. */
const age = (runId: string, field: 'grants' | 'sessions') =>
  runInDurableObject(bindings.SWARM_RUN.getByName(runId), (_run, state) => {
    const key = 'preview:issue-1';
    const record = state.storage.kv.get<Record<string, object[]>>(key);
    if (!record) throw new Error('No record');
    const past = Date.now() - 1;
    const run = field === 'grants' ? { expiresAt: past } : { until: past };
    state.storage.kv.put(key, { ...record, [field]: record[field]?.map((one) => ({ ...one, ...run })) });
  });

beforeEach(() => {
  Object.assign(world, freshWorld());
  held = gate();
  started = [];
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.map(String).join(' ')));
  }
});
afterEach(async () => {
  for (const runId of started) {
    const found = await client.inspect(access, runId);
    if (!found.ok || isTerminalRunState(found.run.state)) continue;
    await client.command(person, runId, { kind: 'cancel', commandId: crypto.randomUUID() });
  }
  openGates();
  held.open();
  for (const runId of started) {
    await until(
      () => client.inspect(access, runId),
      (found) => !found.ok || isTerminalRunState(found.run.state),
      'the end',
    );
    await until(
      () =>
        runInDurableObject(bindings.SWARM_RUN.getByName(runId), (_run, state) =>
          state.storage.sql.exec('SELECT kind FROM swarm_outbox').toArray(),
        ),
      ({ length }) => length === 0,
      'the run to go quiet',
    );
  }
  vi.restoreAllMocks();
});

describe('a preview', () => {
  it('is entered once, and the session reaches only the app of this preview', async () => {
    serving();
    const runId = await ready();
    expect(await texts(runId)).toContain('The preview is ready');
    const { grant, address } = await enter(runId);
    expect(await bindings.GATE.exchangeGrant({ ...address, domain: 'other.example' }, grant)).toBeNull();
    expect(await bindings.GATE.exchangeGrant({ ...address, label: `${address.label}x` }, grant)).toBeNull();
    const both = await Promise.all([
      bindings.GATE.exchangeGrant(address, grant),
      bindings.GATE.exchangeGrant(address, grant),
    ]);
    const made = both.filter((one) => one !== null);
    expect(made).toHaveLength(1);
    expect(await bindings.GATE.exchangeGrant(address, grant)).toBeNull();
    const session = made[0]?.session ?? '';

    const found = await bindings.GATE.checkSession(address, session);
    expect(found?.port).toBe(PORT);
    expect(await bindings.GATE.checkSession(address, `${session}x`)).toBeNull();
    const capability = found?.capability ?? '';
    expect(await (await visit(address, capability)).text()).toBe('the page of the app');
    const [seen] = world.preview.visits;
    expect(seen?.url).toContain('/page?q=1');
    const headers = new Map(seen?.headers);
    expect(headers.get('x-app')).toBe('kept');
    expect(headers.get('swarm-workspace-key')).not.toBe('another-workspace');
    expect([...headers.keys()].filter((name) => name.startsWith('swarm-preview-'))).toEqual([]);
    expect((await visit(address, 'c'.repeat(43))).status).toBe(410);
    expect(world.preview.visits).toHaveLength(1);

    const everywhere = JSON.stringify([await inspect(runId), await events(runId), world.requests, logged]);
    const storedSecrets = await runInDurableObject(bindings.SWARM_RUN.getByName(runId), (_run, state) =>
      JSON.stringify([...state.storage.kv.list()]),
    );
    for (const secret of [grant, session, capability]) {
      expect(everywhere).not.toContain(secret);
      expect(storedSecrets).not.toContain(secret);
    }
    expect(everywhere).not.toContain(address.label);
  });

  /** Both ends as they are deployed: the preview Worker's own handler over the run's gate. */
  it('takes a browser from the address the person got to the app, until the person closes it', async () => {
    serving();
    const runId = await ready();
    const { entry } = must(await previews.act(person, runId, 'issue-1', { action: 'open', domain: DOMAIN }));
    if (!entry) throw new Error('No entry');
    const noSockets = () => {
      throw new Error('No WebSocket here');
    };
    const edge = createPreviewHandler(
      { PREVIEW_DOMAIN: DOMAIN, PREVIEW_LABEL_KEY: KEY, RUNTIME: bindings.GATE },
      { pair: noSockets, upgrade: noSockets },
    );
    const frame = `https://open.${DOMAIN}`;
    const app = `https://${entry.label}.${DOMAIN}`;
    expect((await edge(new Request(`${frame}/`))).status).toBe(200);
    const fromFrame = { origin: frame, 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'empty' };
    const signIn = () =>
      edge(new Request(`${app}/.preview/session`, { method: 'POST', headers: fromFrame, body: entry.grant }));
    const signedIn = await signIn();
    expect(signedIn.status).toBe(204);
    const cookie = (signedIn.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect((await signIn()).status).not.toBe(204);
    const page = () =>
      edge(
        new Request(`${app}/page?q=1`, {
          headers: {
            cookie: `${cookie}; __Host-app-theme=light; stray=1`,
            'sec-fetch-site': 'same-origin',
            'sec-fetch-dest': 'iframe',
            'sec-fetch-mode': 'navigate',
          },
        }),
      );
    const shown = await page();
    expect([shown.status, await shown.text()]).toEqual([200, 'the page of the app']);
    expect(shown.headers.get('set-cookie')).toBe('__Host-app-theme=dark; Path=/; Secure');
    expect(shown.headers.get('content-security-policy')).toContain(`frame-ancestors ${frame}`);
    const seen = new Map(world.preview.visits.at(-1)?.headers);
    expect(seen.get('cookie')).toBe('theme=light');
    expect(seen.get('host')).toBe(`localhost:${PORT}`);
    expect([...seen.keys()].filter((name) => name.startsWith('swarm-preview-'))).toEqual([]);

    must(await previews.act(person, runId, 'issue-1', { action: 'close' }));
    // A yes may be used for 5 seconds.
    await scheduler.wait(5_100);
    expect((await page()).status).not.toBe(200);
    expect(world.preview.visits).toHaveLength(1);
  });

  it('answers another person as for a run that does not exist', async () => {
    serving();
    const runId = await ready();
    const stranger: RunAccess = { as: 'owner', owner: 'owner-2' };
    for (const action of [{ action: 'open', domain: DOMAIN }, { action: 'keep' }, { action: 'close' }] as const) {
      expect(await previews.act(stranger, runId, 'issue-1', action)).toMatchObject({ error: { code: 'not_found' } });
    }
    expect(world.preview.log).toEqual(['start']);
  });

  it('lets an entry and a session run out, keeps two sessions and extends them on request', async () => {
    serving();
    const runId = await ready();
    const late = await enter(runId);
    await age(runId, 'grants');
    expect(await bindings.GATE.exchangeGrant(late.address, late.grant)).toBeNull();

    const first = await visitor(runId);
    const second = await visitor(runId);
    const third = await visitor(runId);
    expect(await bindings.GATE.checkSession(first.address, first.session)).toBeNull();
    expect(await bindings.GATE.checkSession(second.address, second.session)).not.toBeNull();
    expect(await bindings.GATE.checkSession(third.address, third.session)).not.toBeNull();

    must(await previews.act(person, runId, 'issue-1', { action: 'keep' }));
    expect(await bindings.GATE.checkSession(third.address, third.session)).not.toBeNull();
    await age(runId, 'sessions');
    expect(await bindings.GATE.checkSession(third.address, third.session)).toBeNull();
    // One that ran out stays so.
    must(await previews.act(person, runId, 'issue-1', { action: 'keep' }));
    expect(await bindings.GATE.checkSession(third.address, third.session)).toBeNull();
  });

  it('counts traffic up to the limit also when many ask at once', async () => {
    serving();
    const runId = await ready();
    const { address, session } = await visitor(runId);
    const capability = (await bindings.GATE.checkSession(address, session))?.capability ?? '';
    const whole = PREVIEW_LIMITS.totalBytes / PREVIEW_LIMITS.portionBytes;
    const answers = await Promise.all(
      Array.from({ length: whole + 30 }, () =>
        bindings.GATE.reserveTraffic(address, capability, PREVIEW_LIMITS.portionBytes),
      ),
    );
    expect(answers.filter(Boolean)).toHaveLength(whole);
    expect(await bindings.GATE.reserveTraffic(address, capability, 1)).toBe(false);
    expect(await bindings.GATE.reserveTraffic(address, 'c'.repeat(43), 1)).toBe(false);
  });

  it('keeps its sessions and its count when the objects restart', async () => {
    serving();
    const runId = await ready();
    const { address, session } = await visitor(runId);
    const capability = (await bindings.GATE.checkSession(address, session))?.capability ?? '';
    expect(await bindings.GATE.reserveTraffic(address, capability, PREVIEW_LIMITS.totalBytes - 10)).toBe(true);
    await abortAllDurableObjects();
    expect(await bindings.GATE.checkSession(address, session)).toEqual({ port: PORT, capability });
    expect(await bindings.GATE.reserveTraffic(address, capability, 11)).toBe(false);
    expect(await bindings.GATE.reserveTraffic(address, capability, 10)).toBe(true);
  });

  /** Closed for the visitor at once, then the server is stopped and the person told. */
  async function expectClosed(visiting: Awaited<ReturnType<typeof visitor>>, runId: string, reason: string) {
    expect(await bindings.GATE.checkSession(visiting.address, visiting.session)).toBeNull();
    await until(
      () => world.preview.log,
      (log) => log.includes('stop stopped'),
      'the server to be stopped',
    );
    await until(
      () => view(runId),
      (preview) => preview?.state === 'closed' && preview.reason === reason,
      'the closed preview',
    );
    expect(await texts(runId)).toContain('The preview was closed');
  }

  it.each(['pause', 'cancel'])('closes on %s', async (kind) => {
    serving();
    const runId = await ready();
    const visiting = await visitor(runId);
    await command(runId, { kind });
    await expectClosed(visiting, runId, 'work_ended');
  });

  it('closes when the agent ends its work', async () => {
    serving();
    const runId = await ready();
    const visiting = await visitor(runId);
    held.open();
    await until(
      () => inspect(runId),
      (run) => isTerminalRunState(run.state),
      'the end',
    );
    await expectClosed(visiting, runId, 'work_ended');
  });

  it('closes when the agent waits for the person', async () => {
    serving(() => use('request_approval', { action: 'Go on?' }));
    const runId = await ready();
    const visiting = await visitor(runId);
    held.open();
    await until(
      () => inspect(runId),
      (run) => run.assignments[0]?.state === 'waiting_approval',
      'the question',
    );
    await expectClosed(visiting, runId, 'work_ended');
  });

  it('is stopped before finished work is published', async () => {
    serving(() => use('finish', { summary: 'Done', completed: 'yes', checks: '', gaps: '' }));
    const runId = await ready({
      capabilities: ['sandbox.exec', 'repo.read', 'repo.publish_draft', 'sandbox.preview'],
      github: { installationId: 77, userId: 501 },
    });
    held.open();
    await until(
      () => inspect(runId),
      (run) => isTerminalRunState(run.state),
      'the end',
    );
    expect(world.preview.log).toContain('stop publishing');
    expect(await view(runId)).toEqual({ state: 'closed', reason: 'publishing' });
  });

  it('is closed by the person, and a new start has another address', async () => {
    let asked = 0;
    const forever = gate();
    world.model = async (context) => {
      if (!toolResult(context)) return serve();
      asked += 1;
      if (asked === 1) {
        await held.wait();
        return serve();
      }
      await forever.wait();
      return say('Done');
    };
    const runId = await ready();
    const before = await visitor(runId);
    expect(must(await previews.act(person, runId, 'issue-1', { action: 'close' })).entry).toBeNull();
    expect(world.preview.log).toEqual(['start', 'stop stopped']);
    expect(await view(runId)).toEqual({ state: 'closed', reason: 'stopped' });
    expect(await bindings.GATE.checkSession(before.address, before.session)).toBeNull();
    expect(await previews.act(person, runId, 'issue-1', { action: 'open', domain: DOMAIN })).toMatchObject({
      error: { code: 'state_conflict' },
    });
    held.open();
    await until(
      () => view(runId),
      (preview) => preview?.state === 'ready',
      'the second preview',
    );
    const after = await enter(runId);
    expect(after.address.label).not.toBe(before.address.label);
  });

  it('closes when the server ended by itself', async () => {
    serving();
    const runId = await ready();
    const visiting = await visitor(runId);
    world.preview.servers.clear();
    // A yes of the sandbox is believed for a few seconds.
    await until(
      () => bindings.GATE.checkSession(visiting.address, visiting.session),
      (answer) => answer === null,
      'the sandbox to be asked again',
    );
    expect(await view(runId)).toEqual({ state: 'closed', reason: 'server_ended' });
  });

  it('closes at once when an operator blocks the run', async () => {
    serving();
    const runId = await ready();
    const visiting = await visitor(runId);
    await runInDurableObject(bindings.SWARM_RUN.getByName(runId), async (run) => {
      const object = run as unknown as { env: Env };
      object.env.PREVIEW_BLOCKED = runId;
      expect(
        await (run as unknown as import('../src/run-object.js').SwarmRun).previewCheck(
          visiting.address,
          visiting.session,
        ),
      ).toBeNull();
      object.env.PREVIEW_BLOCKED = undefined;
    });
  });

  it('tells the agent why a server did not start, without an address', async () => {
    world.preview.fails = true;
    world.model = (context) => (toolResult(context) ? say('Done') : serve());
    const run = request();
    started.push(run.runId);
    must(await client.submit(run));
    await until(
      () => inspect(run.runId),
      (found) => isTerminalRunState(found.state),
      'the end',
    );
    const told = JSON.stringify(world.requests.at(-1)?.messages);
    expect(told).toContain('Nothing listens');
    expect(told).toContain('the end of the output');
    expect(await view(run.runId)).toEqual({ state: 'closed', reason: 'server_ended' });
    expect(await texts(run.runId)).not.toContain('The preview is ready');
  });

  it('gives no preview tool to a run without the right', async () => {
    world.model = () => say('Done');
    const run = request({ capabilities: ['sandbox.exec', 'repo.read'] });
    started.push(run.runId);
    must(await client.submit(run));
    await until(
      () => world.requests.length,
      (count) => count > 0,
      'a request',
    );
    expect(JSON.stringify(world.requests[0]?.messages)).not.toContain('preview_start');
  });
});
