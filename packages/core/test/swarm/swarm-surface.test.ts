import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { CONSOLE_CSP } from '../../src/console/routes.js';
import { SWARM_TOOL_SCOPES } from '../../src/modules/swarm/tools.js';
import { runtimeChannel } from '../../src/swarm/channels.js';
import { DEFAULT_RETENTION, SWARM_LIMITS } from '../../src/swarm/limits.js';
import { KEYRING, payload } from '../gateway/gateway-harness.js';
import { RESOURCE, rpc } from '../helpers.js';
import { checkOpenCode, isStatusOnly, questions, statusProbe } from './status-intent.js';
import { ACCOUNT_PAGE, APPROVED_PRESET, CONSOLE, FINISH, SWARM_ON, text } from './swarm-harness.js';
import { CHANNEL_LISTING_TOKENS, createSurface, RUN_LISTING_TOKENS, WORK } from './swarm-surface-harness.js';

const TOOLS = Object.keys(SWARM_TOOL_SCOPES).sort();
/** Kept free, so that a new field does not have to fight for its description. */
const LISTING_ROOM = 60;
/** Everything that adds to what a Swarm token lists. */
const LISTS_MOST = {
  ...SWARM_ON,
  SWARM_GITHUB_ENABLED: 'true',
  SWARM_ISSUES_PER_RUN: '10',
  SWARM_TOOLS_ENABLED: 'true',
  SWARM_SKILLS_ENABLED: 'true',
  ARTIFACTS_ENABLED: 'true',
  MCP_FILE_TRANSFER_ENABLED: 'true',
  MCP_TASKS_ENABLED: 'true',
  MCP_EVENTS_ENABLED: 'true',
  MCP_APPS_ENABLED: 'true',
  OBSERVABILITY_ENABLED: 'true',
  GATEWAY_WORKFLOWS_ENABLED: 'true',
  GATEWAY_FUNCTIONS_ENABLED: 'true',
  GATEWAY_CODE_MODE_ENABLED: 'true',
  GATEWAY_MONITORING_ENABLED: 'true',
};
/** A raw Tasks request; the SDK client has no method for one. */
async function taskCall(s: Awaited<ReturnType<typeof createSurface>>, token: string, method: string, taskId: string) {
  const request = rpc(method, {
    taskId,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
    },
  });
  const res = await s.fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      'mcp-name': taskId,
    },
  });
  const text = await res.text();
  const data = text.split('\n').findLast((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice(5) : text);
}

type Surface = Awaited<ReturnType<typeof createSurface>>;

/** One request as a client of that protocol era sends it, without what the SDK client would choose. */
async function eraRequest(
  s: Surface,
  era: '2025-06-18' | '2026-07-28',
  method: string,
  params: Record<string, unknown> & { name?: string },
  capabilities: Record<string, unknown> = {},
  token = s.agent,
) {
  const isModern = era === '2026-07-28';
  const meta = {
    'io.modelcontextprotocol/protocolVersion': era,
    'io.modelcontextprotocol/clientCapabilities': capabilities,
  };
  const request = rpc(method, isModern ? { ...params, _meta: meta } : params);
  const res = await s.fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      // The first request of the older era has no version header yet.
      ...(method === 'initialize' ? {} : { 'mcp-protocol-version': era }),
      ...(isModern ? { 'mcp-method': method, ...(params.name ? { 'mcp-name': params.name } : {}) } : {}),
    },
  });
  const body = await res.text();
  const data = body.split('\n').findLast((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice(5) : body);
}

describe('Swarm status questions', () => {
  const choose = (name: string, args = '{}') => ({ type: 'function', function: { name, arguments: args } });
  const action = (...tool_calls: unknown[]) => ({ finish_reason: 'tool_calls', message: { tool_calls } });

  it('fails closed on a side effect, malformed call, invented handle or extra action', () => {
    const read = choose('swarm_status');
    expect(isStatusOnly(action(read), false)).toBe(true);
    for (const name of TOOLS.filter((tool) => tool !== 'swarm_status')) {
      expect(isStatusOnly(action(choose(name)), false)).toBe(false);
      expect(isStatusOnly(action(read, choose(name)), false)).toBe(false);
      expect(isStatusOnly(action(choose(name)), true)).toBe(false);
    }
    for (const args of ['{"runId":"guessed"}', 'oops', 'null']) {
      expect(isStatusOnly(action(choose('swarm_status', args)), false)).toBe(false);
    }
    expect(isStatusOnly({ finish_reason: 'stop', message: { content: 'No prior work.' } }, true)).toBe(true);
    expect(
      isStatusOnly(
        { finish_reason: 'stop', message: { content: 'Done', function_call: { name: 'swarm_start' } } },
        true,
      ),
    ).toBe(false);
    expect(
      isStatusOnly(
        { finish_reason: 'stop', message: { content: 'Nothing', tool_calls: [choose('swarm_start')] } },
        true,
      ),
    ).toBe(false);
  });

  it('returns only counts and never follows redirects, prints a reply or retries a failed request', async () => {
    const usage = { prompt_tokens: 3, completion_tokens: 2 };
    const body = statusProbe([], questions[0][1]);
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ choices: [action(choose('swarm_status'))], usage: { ...usage, detail: 'ignored' } }),
      )
      .mockRejectedValueOnce(new Error('provider error includes private data'));
    try {
      vi.stubGlobal('fetch', fetchStub);
      vi.stubEnv('CI', undefined);
      vi.stubEnv('OPENCODE_API_KEY', crypto.randomUUID());
      vi.stubEnv('SWARM_STATUS_PROBE', undefined);
      await expect(checkOpenCode(body, false)).rejects.toThrow('Live status check unavailable');
      vi.stubEnv('SWARM_STATUS_PROBE', 'opencode-go');
      await expect(checkOpenCode(body, false)).resolves.toEqual(usage);
      expect(fetchStub.mock.calls[0]?.[1]?.redirect).toBe('error');
      await expect(checkOpenCode(body, false)).rejects.toThrow(
        /^No usable model response\. Check usage before repeating\.$/,
      );
      expect(fetchStub).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it.each(questions)('builds the %s probe with every Swarm action and a real empty list', async (_, question) => {
    const s = await createSurface(LISTS_MOST);
    const mcp = await s.mcp(s.agent);
    const { tools } = await mcp.listTools();
    const empty = payload(await mcp.callTool({ name: 'swarm_status', arguments: {} }));
    expect(empty.runs).toEqual([]);
    for (const result of [undefined, JSON.stringify(empty)]) {
      const body = statusProbe(tools, question, result);
      expect(body.tools.map((t) => t.function.name).sort()).toEqual(TOOLS);
      expect(body.messages[0]?.content).toContain('Never call');
      expect(body.messages[1]?.content).toEqual(question);
      expect(body.messages).toHaveLength(result ? 4 : 2);
      expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThan(40_000);
    }
    expect(s.link.state.submitted).toHaveLength(0);
    await mcp.close();
  });

  it.runIf(process.env.SWARM_STATUS_PROBE === 'opencode-go' && !process.env.CI)(
    'checks both languages with OpenCode Go without dispatching model requests to tools',
    async () => {
      const s = await createSurface(LISTS_MOST);
      const mcp = await s.mcp(s.agent);
      const { tools } = await mcp.listTools();
      const empty = payload(await mcp.callTool({ name: 'swarm_status', arguments: {} }));
      expect(empty.runs).toEqual([]);
      await mcp.close();
      for (const [language, question] of questions) {
        for (const result of [undefined, JSON.stringify(empty)]) {
          const usage = await checkOpenCode(statusProbe(tools, question, result), result !== undefined);
          console.log(JSON.stringify({ language, afterEmptyList: result !== undefined, ...usage }));
        }
      }
      expect(s.link.state.submitted).toHaveLength(0);
    },
    200_000,
  );
});

describe('Swarm over MCP and REST', () => {
  it.each(['2025-06-18', '2026-07-28'] as const)('starts a run and reads its status over MCP %s', async (era) => {
    const s = await createSurface();
    if (era === '2025-06-18') {
      const hello = await eraRequest(s, era, 'initialize', {
        protocolVersion: era,
        capabilities: {},
        clientInfo: { name: 'older-client', version: '1.0.0' },
      });
      expect(hello.result.protocolVersion).toBe(era);
    }
    const call = async (name: string, args: Record<string, unknown>) =>
      payload((await eraRequest(s, era, 'tools/call', { name, arguments: args })).result);
    const begun = await call('swarm_start', WORK);
    expect(begun).toMatchObject({ status: 'started', replayed: false });
    const { runId } = begun.run;
    await s.later();
    expect(await call('swarm_status', { runId })).toMatchObject({ runId, state: 'completed', finished: true });
    expect(s.link.state.submitted).toHaveLength(1);
  });

  const startWithTasks = async (s: Surface, token = s.agent) =>
    (
      await eraRequest(
        s,
        '2026-07-28',
        'tools/call',
        { name: 'swarm_start', arguments: WORK },
        { extensions: { 'io.modelcontextprotocol/tasks': {} } },
        token,
      )
    ).result;

  it('returns the same negotiated task after disconnect and links its result to the REST run', async () => {
    const s = await createSurface({ ...SWARM_ON, MCP_TASKS_ENABLED: 'true' });
    const task = await startWithTasks(s);
    expect(task).toMatchObject({ resultType: 'task', status: 'working', pollIntervalMs: SWARM_LIMITS.pollIntervalMs });
    const receipt = (await s.api('POST', '/swarm/runs', s.agent, WORK)).json;
    const { runId, jobId } = receipt.run;
    expect(receipt.replayed).toBe(true);
    expect(task.taskId).toBe(jobId);
    expect(task.statusMessage).toContain(runId);
    expect(task.statusMessage).toContain('To end it');
    expect((await startWithTasks(s)).taskId).toBe(jobId);
    const other = await s.token('swarm:read swarm:run', 'user-1', 'client-1', { grant_id: 'new-grant' });
    for (const method of ['tasks/get', 'tasks/cancel']) {
      expect((await taskCall(s, other, method, jobId)).error).toBeDefined();
    }
    await s.later();
    expect((await s.api('GET', `/swarm/runs/${runId}`, s.agent)).json.state).toBe('completed');
    expect((await taskCall(s, s.agent, 'tasks/get', jobId)).result).toMatchObject({
      status: 'completed',
      result: { resultType: 'complete', runId, state: 'completed' },
    });
    expect(await startWithTasks(s)).toMatchObject({ taskId: jobId, status: 'completed' });
    expect(s.link.state.submitted).toHaveLength(1);
  });

  it('keeps immediate replies for approvals, disabled tasks and callers who cannot poll', async () => {
    const off = await createSurface({ ...SWARM_ON, MCP_TASKS_ENABLED: 'false' });
    expect(payload(await startWithTasks(off)).status).toBe('started');
    const s = await createSurface({ ...SWARM_ON, MCP_TASKS_ENABLED: 'true' });
    expect(payload(await startWithTasks(s, await s.token('swarm:run'))).status).toBe('started');
    const asked = await createSurface({ ...SWARM_ON, MCP_TASKS_ENABLED: 'true' });
    const client = await asked.mcp(asked.agent);
    await client.callTool({ name: 'swarm_limits', arguments: { perDayMicros: 2_000_000 } });
    expect(payload(await startWithTasks(asked)).status).toBe('approval_required');
    expect(asked.link.state.submitted).toHaveLength(0);
  });

  it('gives a reader that is far behind every event in pages of a bounded size', async () => {
    const written = 3 * SWARM_LIMITS.eventsPageMax + 7;
    const said = Array.from({ length: written }, (_, n) => ({ do: 'say', text: `step ${n}` }) as const);
    const s = await createSurface(SWARM_ON, APPROVED_PRESET, [...said, ...FINISH]);
    const runId = await s.started();
    await s.later();
    const path = `/swarm/runs/${runId}/events`;
    const client = await s.mcp(s.agent);
    const read = async (args: Record<string, unknown>) =>
      payload(await client.callTool({ name: 'swarm_events', arguments: { runId, ...args } }));

    expect((await s.api('GET', path, s.agent)).json.events).toHaveLength(SWARM_LIMITS.eventsPageDefault);
    expect((await read({})).events).toHaveLength(SWARM_LIMITS.eventsPageDefault);
    const over = SWARM_LIMITS.eventsPageMax + 1;
    expect((await s.api('GET', `${path}?limit=${over}`, s.agent)).status).toBe(400);
    expect((await client.callTool({ name: 'swarm_events', arguments: { runId, limit: over } })).isError).toBe(true);

    const events: { seq: number; text: string | null }[] = [];
    let after = 0;
    let lastSeq = 0;
    do {
      const page = await read({ after, limit: SWARM_LIMITS.eventsPageMax });
      expect(page.events.length).toBeGreaterThan(0);
      expect(page.events.length).toBeLessThanOrEqual(SWARM_LIMITS.eventsPageMax);
      events.push(...page.events);
      after = page.nextAfter;
      lastSeq = page.lastSeq;
    } while (after < lastSeq);
    expect(events.map(({ seq }) => seq)).toEqual(Array.from({ length: lastSeq }, (_, n) => n + 1));
    expect(events.filter(({ text }) => text?.startsWith('step '))).toHaveLength(written);
  });

  it('lets a token that may only read a run follow its task but not cancel it', async () => {
    const s = await createSurface({ ...SWARM_ON, MCP_TASKS_ENABLED: 'true' });
    const runId = await s.started();
    const { jobId } = (await s.api('GET', `/swarm/runs/${runId}`, s.agent)).json;
    const reader = await s.token('swarm:read');
    expect((await taskCall(s, reader, 'tasks/get', jobId)).result.status).toBe('working');
    expect((await taskCall(s, reader, 'tasks/cancel', jobId)).error).toBeDefined();
    const requested = async () =>
      (await s.db.prepare('SELECT cancel_requested_at AS at FROM jobs').first<{ at: number | null }>())?.at;
    expect(await requested()).toBeNull();
    expect((await taskCall(s, s.agent, 'tasks/cancel', jobId)).error).toBeUndefined();
    expect(await requested()).not.toBeNull();
  });

  it('starts runs for the named person only, where the operator says so', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_OWNER_ONLY: 'true', SWARM_OPENCODE_OWNER: 'user-1' });
    const other = await s.token('swarm:read swarm:run', 'user-2');
    for (const [path, body] of [
      ['/swarm/quotes', { goal: WORK.goal }],
      ['/swarm/runs', WORK],
    ] as const) {
      const refused = await s.api('POST', path, other, body);
      expect([refused.status, refused.json.error], path).toEqual([403, 'principal_not_allowed']);
    }
    const mcp = await s.mcp(other);
    expect(payload(await mcp.callTool({ name: 'swarm_start', arguments: WORK })).error).toMatchObject({
      code: 'principal_not_allowed',
    });
    expect(s.link.state.submitted).toEqual([]);
    expect((await s.api('POST', '/swarm/runs', s.agent, WORK)).status).toBeLessThan(300);
  });

  it('takes one run from the request to the result, across both interfaces and connections', async () => {
    const s = await createSurface();
    const first = await s.mcp(s.agent);
    const lowered = payload(await first.callTool({ name: 'swarm_limits', arguments: { perDayMicros: 2_000_000 } }));
    expect(lowered).toMatchObject({ perDayMicros: 2_000_000, workingRuns: [] });
    const asked = payload(await first.callTool({ name: 'swarm_start', arguments: WORK }));
    expect(asked).toMatchObject({ status: 'approval_required', approval: { state: 'pending', simulated: true } });
    expect(asked.message).toMatch(/Nothing has started.*2\.00 USD.*https:\/\/gw\.test\/console\/swarm/);
    expect(s.link.state.submitted).toEqual([]);
    // The agent leaves; the person decides in the console.
    await first.close();
    const { approvals } = (await s.api('GET', '/swarm/approvals', s.owner)).json;
    expect(approvals).toHaveLength(1);
    const decision = `/swarm/approvals/${approvals[0].approvalId}/decision`;
    expect((await s.api('POST', decision, s.owner, { decision: 'approved' })).json.state).toBe('approved');

    const second = await s.mcp(s.agent);
    const begun = payload(await second.callTool({ name: 'swarm_start', arguments: WORK }));
    expect(begun).toMatchObject({ status: 'started', replayed: false });
    const { runId } = begun.run;
    const early = await s.api('GET', `/swarm/runs/${runId}/result`, s.agent);
    expect([early.status, early.json.error]).toEqual([409, 'not_finished']);
    await s.later();
    const status = payload(await second.callTool({ name: 'swarm_status', arguments: { runId } }));
    expect(status).toMatchObject({ state: 'completed', finished: true });
    const page = payload(await second.callTool({ name: 'swarm_events', arguments: { runId, limit: 2 } }));
    expect(page.events).toMatchObject([
      { version: 1, seq: 1 },
      { version: 1, seq: 2 },
    ]);
    const rest = await s.api('GET', `/swarm/runs/${runId}/events?after=${page.nextAfter}`, s.agent);
    expect(rest.json.events[0]).toMatchObject({ version: 1, seq: 3 });
    const result = payload(await second.callTool({ name: 'swarm_result', arguments: { runId } }));
    expect(result.assignments[0].summary).toBe('Three sources agree.');
    expect((await s.api('GET', '/swarm/runs', s.owner)).json.runs).toHaveLength(1);
    expect((await s.api('POST', '/swarm/runs', s.agent, WORK)).json).toMatchObject({ replayed: true, run: { runId } });
    expect(s.link.state.submitted).toHaveLength(1);
  });

  it('hides a run from another person and from another client of the same person', async () => {
    const s = await createSurface();
    const runId = await s.started();
    for (const bearer of [
      await s.token('swarm:read swarm:run', 'user-2'),
      await s.token('swarm:read swarm:run', 'user-1', 'client-2'),
      await s.token('swarm:read swarm:manage', 'user-2', CONSOLE),
    ]) {
      for (const [method, path, body] of [
        ['GET', `/swarm/runs/${runId}`, undefined],
        ['GET', `/swarm/runs/${runId}/events`, undefined],
        ['GET', `/swarm/runs/${runId}/result`, undefined],
        ['POST', `/swarm/runs/${runId}/commands`, { action: 'cancel' }],
      ] as const) {
        const answer = await s.api(method, path, bearer, body);
        expect([answer.status, answer.json.error], `${method} ${path}`).toEqual([404, 'not_found']);
      }
      expect((await s.api('GET', '/swarm/runs', bearer)).json.runs).toEqual([]);
    }
  });

  it('lists tools only to a token with a Swarm scope, within a small budget', async () => {
    const s = await createSurface();
    expect(await s.names(s.agent)).toEqual(TOOLS);
    expect(await s.names(await s.token('swarm:read'))).toEqual([
      'swarm_events',
      'swarm_limits',
      'swarm_message_read',
      'swarm_message_wait',
      'swarm_preview',
      'swarm_result',
      'swarm_status',
    ]);
    expect(await s.names(await s.token('swarm:run'))).toEqual([
      'swarm_channel_create',
      'swarm_channel_link',
      'swarm_control',
      'swarm_message_send',
      'swarm_start',
    ]);
    expect(await s.names(await s.token('mcp:read mcp:invoke mcp:manage'))).toEqual([]);
    const full = await createSurface(LISTS_MOST);
    const { tools } = await (await full.mcp(full.agent)).listTools();
    const swarm = tools.filter((tool) => tool.name.startsWith('swarm_'));
    expect(swarm.map(({ name }) => name).sort()).toEqual(TOOLS);
    expect(JSON.stringify(swarm)).toContain('secondDraft');
    const tokens = (list: typeof swarm) => Math.ceil(JSON.stringify(list).length / 4);
    const channel = /^swarm_(channel|message)_/;
    expect(tokens(swarm.filter(({ name }) => !channel.test(name)))).toBeLessThanOrEqual(
      RUN_LISTING_TOKENS - LISTING_ROOM,
    );
    expect(tokens(swarm.filter(({ name }) => channel.test(name)))).toBeLessThanOrEqual(CHANNEL_LISTING_TOKENS);
    expect(tokens(swarm)).toBeLessThanOrEqual(RUN_LISTING_TOKENS + CHANNEL_LISTING_TOKENS - LISTING_ROOM);
    // No fixed default: without an amount, the limits decide.
    for (const name of ['swarm_preview', 'swarm_start']) {
      const fields = swarm.find((tool) => tool.name === name)?.inputSchema.properties;
      expect(fields, name).toMatchObject({ skills: { type: 'array' }, tools: { type: 'array' } });
      const schema = fields?.capMicros;
      expect(schema, name).not.toHaveProperty('default');
      expect(schema, name).toMatchObject({
        description: expect.stringMatching(/Left out: what their limits leave, or no limit/),
      });
    }
  });

  async function channelSessions() {
    // Exercise the two-slot staging configuration entirely inside the local gateway.
    const claims = { iss: 'https://staging.agentkit.best', aud: 'https://staging.mcp.agentkit.best/mcp' };
    const s = await createSurface(
      {
        ...SWARM_ON,
        DEPLOY_ENV: 'staging',
        OAUTH_ISSUER: claims.iss,
        MCP_RESOURCE_URL: claims.aud,
        ALLOWED_HOSTS: 'gw.test',
        SWARM_G2_LIMITS_ENABLED: 'true',
      },
      APPROVED_PRESET,
      [{ do: 'hang' }],
    );
    const agent = await s.token('swarm:read swarm:run', 'user-1', 'client-1', claims);
    const owner = await s.token('swarm:manage', 'user-1', CONSOLE, claims);
    const client = await s.mcp(agent);
    const call = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }));
    const post = (args: Record<string, unknown>, token = agent) => s.api('POST', '/swarm/channels', token, args);
    const { runId } = (await call('swarm_start', WORK)).run;
    const peer = (await call('swarm_start', { ...WORK, idempotencyKey: 'key-2' })).run.runId;
    const create = { name: 'Compare sources', runIds: [runId, peer], requestId: 'both' };
    return { s, owner, client, call, post, runId, peer, create };
  }

  it('links live runs, sends and waits over MCP and REST without restarting either session', async () => {
    const { s, owner, client, call, post, runId, peer, create } = await channelSessions();
    const linked = await call('swarm_channel_create', create);
    expect(linked.channels).toEqual([
      { channelId: expect.any(String), name: create.name, runIds: [runId, peer].sort(), latest: 0 },
    ]);
    const { channelId } = linked.channels[0];
    expect((await post({ action: 'create', ...create })).json).toEqual(linked);
    expect(await call('swarm_message_read', { runId })).toEqual(linked);

    const question = { runId, channelId, to: peer, kind: 'question', text: 'Can we cite this?', requestId: 'cite' };
    const { messageId } = await call('swarm_message_send', question);
    expect(messageId).toEqual(expect.any(String));
    expect((await post({ ...question, action: 'send' })).json).toEqual({ messageId });
    const read = await post({ action: 'read', runId: peer, channelId }, owner);
    expect(read.json.messages).toMatchObject([
      { id: messageId, seq: 1, from: 'client', to: peer, text: question.text },
    ]);
    expect(read.headers.get('cache-control')).toContain('no-store');
    const wait = { runId, channelId, replyTo: messageId, timeoutMs: 0 };
    expect(await call('swarm_message_wait', wait)).toEqual({ messages: [], timedOut: true });
    const response = await runtimeChannel(s.db, 'user-1', peer, {
      action: 'send',
      channelId,
      replyTo: messageId,
      text: 'Yes, it is public.',
      requestId: 'reply',
    });
    if (!response.ok) throw new Error(response.error.code);
    expect((await call('swarm_message_wait', wait)).messages).toMatchObject([
      { id: response.messageId, seq: 2, replyTo: messageId, from: peer, to: 'client', kind: 'reply' },
    ]);
    expect((await post({ action: 'read', runId, channelId, after: 2 })).json.messages).toEqual([]);
    const removed = await call('swarm_channel_link', { runId: peer, channelId, unlink: true });
    expect(removed.channels[0].runIds).toEqual([runId]);
    expect((await post({ action: 'read', runId: peer, channelId })).status).toBe(404);
    expect((await call('swarm_channel_link', { runId: peer, channelId })).channels[0].runIds).toContain(peer);
    expect((await post({ action: 'link', runId: peer, channelId, unlink: true }, owner)).status).toBe(200);
    expect((await post({ action: 'read', runId, channelId })).status).toBe(404);
    expect(s.link.state.submitted.map((run) => run.runId)).toEqual([runId, peer]);
    await client.close();
  });

  it('suspends live channel access during a client pause and keeps history readable for the owner', async () => {
    const { s, owner, client, call, post, runId, peer, create } = await channelSessions();
    const { channelId } = (await call('swarm_channel_create', create)).channels[0];
    const other = await call('swarm_channel_create', { ...create, requestId: 'other' });
    const link = { action: 'link', channelId: other.channels[0].channelId, runId: peer };
    expect((await post({ ...link, unlink: true })).status).toBe(200);
    const send = { action: 'send', channelId, to: peer, text: 'First source', requestId: 'first' };
    expect(await runtimeChannel(s.db, 'user-1', runId, send)).toMatchObject({ ok: true });
    const read = { action: 'read', channelId };
    const status = async () => (await s.api('GET', `/swarm/runs/${peer}`, owner)).json;
    const wait = { action: 'wait', runId: peer, channelId, timeoutMs: 0 };
    const next = { ...send, runId, text: 'Second source', requestId: 'second' };

    await call('swarm_control', { runId: peer, action: 'pause' });
    expect(await status()).toMatchObject({ state: 'paused', pausedByOwner: false, channelEligible: false });
    expect((await post({ ...read, runId: peer }, owner)).json.messages).toMatchObject([{ text: send.text }]);
    expect((await post({ ...create, action: 'create', requestId: 'another' })).status).toBe(404);
    expect((await post(link)).status).toBe(404);
    expect((await post(wait)).status).toBe(404);
    expect((await post(next)).status).toBe(409);
    expect(await runtimeChannel(s.db, 'user-1', peer, read)).toMatchObject({ ok: false });

    await call('swarm_control', { runId: peer, action: 'resume' });
    expect(await status()).toMatchObject({ channelEligible: true });
    expect((await post(link)).status).toBe(200);
    expect((await post(wait)).json.messages).toMatchObject([{ text: send.text }]);
    expect((await post(next)).status).toBe(200);
    expect(await runtimeChannel(s.db, 'user-1', peer, read)).toMatchObject({
      messages: [{ text: send.text }, { text: next.text }],
    });
    await client.close();
  });

  it('refuses missing channel scopes, forged senders and oversized waits before acting', async () => {
    const s = await createSurface();
    const runId = await s.started();
    const channelId = `sch_${'1'.repeat(32)}`;
    const send = { runId, channelId, text: 'hello', requestId: 'test' };
    const reader = await s.token('swarm:read');
    const writer = await s.token('swarm:run');
    const post = (args: Record<string, unknown>, token = s.agent) => s.api('POST', '/swarm/channels', token, args);
    const writeDenied = await post({ action: 'send', ...send }, reader);
    expect(writeDenied.status).toBe(403);
    expect(writeDenied.headers.get('www-authenticate')).toContain('scope="swarm:run"');
    const readDenied = await post({ action: 'wait', runId, channelId, timeoutMs: 0 }, writer);
    expect(readDenied.status).toBe(403);
    expect(readDenied.headers.get('www-authenticate')).toContain('scope="swarm:read"');
    expect((await post({ action: 'send', ...send, from: runId })).status).toBe(400);
    expect((await post({ action: 'wait', runId, channelId, timeoutMs: 10_001 })).status).toBe(400);
    const client = await s.mcp(s.agent);
    expect((await client.callTool({ name: 'swarm_message_send', arguments: { ...send, from: runId } })).isError).toBe(
      true,
    );
    expect(
      (await client.callTool({ name: 'swarm_message_read', arguments: { action: 'send', ...send } })).isError,
    ).toBe(true);
    await client.close();
  });

  it('names the missing scope', async () => {
    const s = await createSurface();
    const none = await s.api('GET', '/swarm/runs');
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain('Bearer');
    const refused = await s.api('POST', '/swarm/runs', await s.token('swarm:read'), WORK);
    expect([refused.status, refused.json.error]).toEqual([403, 'insufficient_scope']);
    expect(refused.headers.get('www-authenticate')).toContain('scope="swarm:run"');
    const decide = await s.api('POST', '/swarm/controls/stop', s.agent, {});
    expect([decide.status, decide.json.error]).toEqual([403, 'insufficient_scope']);
  });

  it('starts at once within the limits and asks beyond them, whatever the tool mode', async () => {
    const s = await createSurface();
    const manager = await s.token('mcp:manage', 'user-1', CONSOLE);
    expect((await s.api('PUT', '/permissions', manager, { mode: 'allow_all' })).status).toBe(200);
    expect((await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros: 1_000_000 })).status).toBe(200);
    const all = await s.token('mcp:read mcp:invoke swarm:read swarm:run');
    for (let n = 0; n < 2; n += 1) {
      const asked = await s.api('POST', '/swarm/runs', all, { ...WORK, capMicros: 1_000_001 });
      expect([asked.status, asked.json.status]).toEqual([202, 'approval_required']);
    }
    expect(s.link.state.submitted).toEqual([]);
    expect((await s.api('PUT', '/permissions', manager, { mode: 'default' })).status).toBe(200);
    const begun = await s.api('POST', '/swarm/runs', s.agent, { ...WORK, idempotencyKey: 'key-2' });
    expect([begun.status, begun.json.status]).toEqual([200, 'started']);
  });

  it('refuses unknown fields, oversized pages and unknown ids', async () => {
    const s = await createSurface();
    for (const [method, path, bearer, body] of [
      ['POST', '/swarm/quotes', s.agent, { goal: 'x', price: 1 }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, approved: true }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, capMicros: SWARM_LIMITS.largestLimitMicros + 1 }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, profile: 'coding' }],
      ['POST', '/swarm/controls/stop', s.owner, { all: true }],
      ['POST', '/swarm/limits/lower', s.agent, {}],
      ['POST', '/swarm/limits/lower', s.agent, { perRunMicros: 0 }],
      ['POST', '/swarm/limits/lower', s.agent, { perRunMicros: 1_000_000, raise: true }],
      ['GET', `/swarm/runs?limit=${SWARM_LIMITS.listPageMax + 1}`, s.agent, undefined],
      ['GET', '/swarm/runs?page=2', s.agent, undefined],
    ] as const) {
      const answer = await s.api(method, path, bearer, body);
      expect([answer.status, answer.json.error], `${method} ${path}`).toEqual([400, 'invalid_request']);
    }
    const empty = await s.api('POST', '/swarm/limits/lower', s.agent, {});
    expect(empty.json.message).toMatch(/at least one of perRunMicros, perDayMicros/);
    expect((await s.api('GET', '/swarm/runs/nope', s.agent)).status).toBe(404);
    expect((await s.api('GET', '/swarm/other', s.agent)).status).toBe(404);
  });

  it('lowers a limit over REST, never raises or removes one, and keeps to those of the operator', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_MAX_USD_PER_OWNER_DAY: '4' });
    const lowered = await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros: 3_000_000 });
    expect([lowered.status, lowered.json]).toEqual([
      200,
      expect.objectContaining({ perRunMicros: 3_000_000, perDayMicros: null, workingRuns: [] }),
    ]);
    for (const perRunMicros of [3_000_001, null]) {
      const refused = await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros });
      expect([refused.status, refused.json.error]).toEqual([403, 'limit_not_lowered']);
    }
    expect((await s.api('GET', '/swarm/limits', s.owner)).json).toMatchObject({
      perRunMicros: 3_000_000,
      gatewayPerDayMicros: 4_000_000,
      leftTodayMicros: 4_000_000,
    });
    const above = await s.api('POST', '/swarm/quotes', s.agent, { goal: 'x', capMicros: 4_000_001 });
    expect([above.status, above.json.error]).toEqual([429, 'gateway_limit']);
    expect(above.headers.get('retry-after')).toBeNull();
    expect((await s.api('GET', '/swarm/limits', await s.token('swarm:run'))).json.error).toBe('insufficient_scope');
  });

  it('takes as many tasks as the operator allows, and refuses the rest alike over MCP and REST', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_ISSUES_PER_RUN: '2' });
    const tasks = [{ task: 'Prices' }, { task: 'Dates', after: [1] }];
    const many = { ...WORK, tasks: [...tasks, { task: 'Names' }] };
    const refused = await s.api('POST', '/swarm/runs', s.agent, many);
    expect([refused.status, refused.json]).toEqual([
      409,
      expect.objectContaining({
        error: 'request_not_usable',
        retryable: false,
        problems: [{ code: 'too_many', message: expect.stringContaining('task 3') }],
        correctedCall: { ...WORK, profile: 'research', tasks },
      }),
    ]);
    const client = await s.mcp(s.agent);
    const answer = await client.callTool({ name: 'swarm_start', arguments: many });
    expect([answer.isError, payload(answer).error]).toEqual([
      true,
      expect.objectContaining({ code: 'request_not_usable', correctedCall: refused.json.correctedCall }),
    ]);
    const started = payload(await client.callTool({ name: 'swarm_start', arguments: refused.json.correctedCall }));
    expect(started).toMatchObject({ status: 'started', next: expect.stringContaining('`run.plan`') });
    const { runId, plan } = started.run;
    expect(plan).toContain('task 2 "Dates", after task 1');
    const control = { runId, action: 'stop_issue' };
    expect((await client.callTool({ name: 'swarm_control', arguments: control })).isError).toBe(true);
    const stopped = payload(await client.callTool({ name: 'swarm_control', arguments: { ...control, issue: 1 } }));
    expect(stopped.message).toContain('Task 1 is stopped for good');
    const last = await s.api('POST', `/swarm/runs/${runId}/commands`, s.owner, { action: 'stop_issue', issue: 9 });
    expect([last.status, last.json.error]).toEqual([404, 'not_found']);
  });

  it('moves one task over both interfaces, with a number to move and one to go before', async () => {
    const s = await createSurface(LISTS_MOST);
    const client = await s.mcp(s.agent);
    const tasks = [{ task: 'Prices' }, { task: 'Dates', after: [1] }, { task: 'Names', after: [1] }];
    const { runId } = payload(await client.callTool({ name: 'swarm_start', arguments: { ...WORK, tasks } })).run;
    const move = (more: object) =>
      client.callTool({ name: 'swarm_control', arguments: { runId, action: 'move_issue', ...more } });
    for (const wrong of [{}, { before: 2 }, { issue: 3, before: 0 }, { issue: 3, text: 'x' }]) {
      expect((await move(wrong)).isError, JSON.stringify(wrong)).toBe(true);
    }
    const pause = { runId, action: 'pause', before: 2 };
    expect((await client.callTool({ name: 'swarm_control', arguments: pause })).isError).toBe(true);
    expect(payload(await move({ issue: 3, before: 2 })).message).toMatch(/in this order: .*task 3, task 2\./);
    const path = `/swarm/runs/${runId}/commands`;
    const last = await s.api('POST', path, s.agent, { action: 'move_issue', issue: 3 });
    expect([last.status, last.json.message]).toEqual([200, expect.stringMatching(/task 2, task 3\./)]);
    const refused = await s.api('POST', path, s.agent, { action: 'move_issue', issue: 2, before: 1 });
    expect([refused.status, refused.json.error]).toEqual([409, 'state_conflict']);
    const reader = await s.token('swarm:read');
    const unscoped = await s.api('POST', path, reader, { action: 'move_issue', issue: 3 });
    expect([unscoped.status, unscoped.json.error]).toEqual([403, 'insufficient_scope']);
    expect((await s.api('POST', path, s.agent, { action: 'move_issue' })).status).toBe(400);
  });

  it('raises or removes a limit only with the token of the account page', async () => {
    const s = await createSurface({ ...SWARM_ON, OAUTH_ISSUER: 'https://as.test' });
    await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros: 1_000_000, perDayMicros: 2_000_000 });
    const page = await s.token('mcp:manage', 'user-1', ACCOUNT_PAGE);
    const seen = await s.api('GET', '/swarm/limits', page);
    expect([seen.status, seen.json]).toEqual([
      200,
      expect.objectContaining({ perRunMicros: 1_000_000, perDayMicros: 2_000_000, usedTodayMicros: 0 }),
    ]);
    const body = { perRunMicros: null, perDayMicros: 9_000_000, version: seen.json.version };
    for (const [bearer, error] of [
      [s.agent, 'insufficient_scope'],
      [s.owner, 'insufficient_scope'],
      [await s.token('mcp:manage', 'user-1', CONSOLE), 'separation_of_duties'],
      [await s.token('mcp:manage', 'user-1', 'client-1'), 'separation_of_duties'],
      [await s.token('mcp:manage mcp:invoke', 'user-1', 'client-1'), 'separation_of_duties'],
      [await s.token('mcp:manage swarm:read swarm:run', 'user-1', 'client-1'), 'separation_of_duties'],
      [await s.token('mcp:manage swarm:manage', 'user-1', 'client-1'), 'separation_of_duties'],
    ] as const) {
      const refused = await s.api('PUT', '/swarm/limits', bearer, body);
      expect([refused.status, refused.json.error]).toEqual([403, error]);
    }
    for (const wrong of [
      { ...body, perRunMicros: undefined },
      { ...body, version: undefined },
      { ...body, more: 1 },
    ]) {
      expect((await s.api('PUT', '/swarm/limits', page, wrong)).status).toBe(400);
    }
    const raised = await s.api('PUT', '/swarm/limits', page, body);
    expect([raised.status, raised.json]).toEqual([
      200,
      expect.objectContaining({ perRunMicros: null, perDayMicros: 9_000_000, workingRuns: [] }),
    ]);
    const stale = await s.api('PUT', '/swarm/limits', page, { ...body, perDayMicros: null });
    expect([stale.status, stale.json.error]).toEqual([409, 'limits_changed']);
    expect(seen.json.settingsUrl).toBe('https://as.test/account/mcp/spending');
    // A page this gateway would refuse is not worth a link.
    const closed = await createSurface({ ...SWARM_ON, OAUTH_ISSUER: 'https://as.test', SWARM_LIMITS_CLIENT_ID: '' });
    expect((await closed.api('GET', '/swarm/limits', closed.agent)).json.settingsUrl).toBeNull();
    await closed.api('POST', '/swarm/limits/lower', closed.agent, { perRunMicros: 3_000_000 });
    const without = await closed.api('POST', '/swarm/limits/lower', closed.agent, { perRunMicros: null });
    expect([without.status, without.json.error]).toEqual([403, 'limit_not_lowered']);
    // No token made by hand could do it, so nobody is sent to make one.
    expect(without.json.remediation).toContain('ask whoever runs the gateway');
    expect(without.json.remediation).not.toMatch(/token|PUT/);
    const client = await s.mcp(s.agent);
    const refused = await client.callTool({ name: 'swarm_limits', arguments: { perDayMicros: null } });
    expect(payload(refused).error ?? payload(refused)).toMatchObject({ code: 'limit_not_lowered' });
  });

  it('lets the person stop an app and allow it again, and nobody else', async () => {
    const s = await createSurface();
    expect((await s.api('POST', '/swarm/clients/client-1/revoke', s.owner, {})).status).toBe(200);
    const refused = await s.api('POST', '/swarm/runs', s.agent, WORK);
    expect([refused.status, refused.json.error]).toEqual([403, 'app_stopped']);
    expect((await s.api('GET', '/swarm/controls', s.owner)).json.stoppedApps).toEqual([
      { clientId: 'client-1', stoppedAt: expect.any(Number) },
    ]);
    expect((await s.api('POST', '/swarm/clients/client-1/allow', s.agent, {})).status).toBe(403);
    expect((await s.api('POST', '/swarm/clients/client-1/allow', s.owner, {})).json.stoppedApps).toEqual([]);
    expect((await s.api('POST', '/swarm/runs', s.agent, WORK)).json.status).toBe('started');
  });

  it('advertises the scopes of an agent, never the one that decides', async () => {
    const s = await createSurface();
    const metadata = await (await s.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).text();
    expect(metadata).toContain('swarm:run');
    expect(metadata).not.toContain('swarm:manage');
  });
});

describe('Files over MCP and REST', () => {
  const WITH_FILES = { ...SWARM_ON, ARTIFACTS_ENABLED: 'true' };

  it('takes an upload in, hands the result out by link, and deletes both on request', async () => {
    const s = await createSurface(WITH_FILES);
    const client = await s.mcp(await s.token('mcp:discover mcp:invoke swarm:read swarm:run'));
    const bytes = text('a,b\n1,2\n');
    const upload = payload(
      await client.callTool({
        name: 'artifact_create_upload',
        arguments: { filename: 'data.csv', mimeType: 'text/csv', size: bytes.byteLength },
      }),
    );
    const { artifactId } = { artifactId: upload.artifact.id };
    const work = { ...WORK, privacy: 'private', files: [artifactId] };
    // Reserved but not uploaded yet.
    const early = await s.api('POST', '/swarm/quotes', s.agent, { goal: 'x', files: [artifactId] });
    expect([early.status, early.json.error]).toEqual([400, 'file_not_usable']);
    await s.fetchApp(upload.upload.url, { method: 'PUT', headers: upload.upload.headers, body: bytes });
    await client.callTool({ name: 'artifact_finalize', arguments: { artifactId } });

    const quote = payload(
      await client.callTool({ name: 'swarm_preview', arguments: { ...work, idempotencyKey: undefined } }),
    );
    expect(quote).toMatchObject({ dataHandling: { privacy: 'private' }, terms: { files: [{ name: 'data.csv' }] } });
    const runId = await s.started(work);
    await s.later();
    const result = payload(await client.callTool({ name: 'swarm_result', arguments: { runId } }));
    const patch = result.files.find((file: { kind: string }) => file.kind === 'patch');
    expect(patch).toMatchObject({ state: 'ready', name: 'main-patch-1.patch', mediaType: 'text/plain' });
    expect(result.filesUrl).toBe(`${new URL(RESOURCE).origin}/console/swarm/${runId}/files`);
    const readResult = async () => (await s.api('GET', `/swarm/runs/${runId}/result`, s.agent)).json;
    const resultView = await readResult();
    expect(resultView.files).toHaveLength(2);
    expect(resultView.filesUrl).toBe(result.filesUrl);

    const got = payload(
      await client.callTool({
        name: 'artifact_get',
        arguments: { artifactId: patch.artifactId, includeDownload: true },
      }),
    );
    const fetchLink = () => s.fetchApp(got.download.url, { headers: got.download.headers ?? {} });
    expect(await (await fetchLink()).text()).toBe('+ one line\n');

    const command = `/swarm/runs/${runId}/commands`;
    const purged = await s.api('POST', command, s.agent, { action: 'purge' });
    expect([purged.status, purged.json.content.state]).toEqual([200, expect.stringMatching(/^delet/)]);
    expect(await readResult()).not.toHaveProperty('filesUrl');
    // The link was good for minutes more; the deletion ends it now.
    expect((await fetchLink()).status).toBe(401);
    const events = await s.api('GET', `/swarm/runs/${runId}/events`, s.agent);
    expect([events.status, events.json.error]).toEqual([410, 'content_deleted']);
    for (let looks = 0; looks < 5; looks += 1) await s.api('GET', `/swarm/runs/${runId}`, s.agent);
    expect(s.objects.size).toBe(0);
  });

  it('hands the person a file as an attachment that no browser would show, also through the console', async () => {
    const s = await createSurface(WITH_FILES);
    const runId = await s.started();
    await s.later();
    const { files } = (await s.api('GET', `/swarm/runs/${runId}/result`, s.owner)).json;
    const path = `/api/v1/swarm/runs/${runId}/files/${files[0].artifactId}`;
    const asked = (token: string) =>
      s.fetchApp(`https://gw.test${path}`, { headers: { host: 'gw.test', authorization: `Bearer ${token}` } });
    const res = await asked(s.owner);
    expect(await res.text()).toBe('+ one line\n');
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': '11',
      'content-disposition': expect.stringMatching(/^attachment; filename="main-patch-1\.patch"/),
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    expect((await asked(s.agent)).status).toBe(403);

    const signedIn = await s.fetchApp('https://gw.test/console/session', {
      method: 'POST',
      headers: {
        host: 'gw.test',
        origin: 'https://gw.test',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: await s.token('mcp:manage swarm:read swarm:manage', 'user-1', CONSOLE) }),
    });
    const cookie = signedIn.headers.get('set-cookie')?.split(';')[0] ?? '';
    const proxied = await s.fetchApp(`https://gw.test/console${path}`, {
      headers: { host: 'gw.test', cookie, 'sec-fetch-site': 'same-origin' },
    });
    expect(await proxied.text()).toBe('+ one line\n');
    expect(proxied.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(proxied.headers.get('content-type')).toBe('application/octet-stream');
    expect(proxied.headers.get('x-content-type-options')).toBe('nosniff');
    // Both policies apply: the page's, and the stricter one of the file.
    expect(proxied.headers.get('content-security-policy')).toBe(`${CONSOLE_CSP}, default-src 'none'; sandbox`);
    const status = await s.fetchApp(`https://gw.test/console/api/v1/swarm/runs/${runId}`, {
      headers: { host: 'gw.test', cookie, 'sec-fetch-site': 'same-origin' },
    });
    expect([status.status, status.headers.get('content-security-policy')]).toEqual([200, CONSOLE_CSP]);
  });

  it('ends a link the client already holds when the owner revokes the client', async () => {
    const s = await createSurface(WITH_FILES);
    const reader = await s.token('mcp:discover swarm:read');
    const client = await s.mcp(reader);
    const runId = await s.started();
    await s.later();
    const { files } = payload(await client.callTool({ name: 'swarm_result', arguments: { runId } }));
    const get = () =>
      client.callTool({ name: 'artifact_get', arguments: { artifactId: files[0].artifactId, includeDownload: true } });
    const { download } = payload(await get());
    const fetchLink = () => s.fetchApp(download.url, { headers: download.headers ?? {} });
    expect((await fetchLink()).status).toBe(200);
    expect((await s.api('POST', '/swarm/clients/client-1/revoke', s.owner, {})).status).toBe(200);
    expect((await fetchLink()).status).toBe(401);
    expect((await get()).isError).toBe(true);
    const manager = await s.token('mcp:manage', 'user-1', CONSOLE);
    expect((await s.api('GET', `/artifacts/${files[0].artifactId}`, manager)).status).toBe(200);
  });

  it('takes retention and limits from the environment and refuses values that make no sense', () => {
    const base = {
      OAUTH_ISSUER: 'https://as.test',
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      ...SWARM_ON,
    };
    const parse = (settings: Record<string, string>) => parseConfig({ ...base, ...settings }, { version: '0.0.0' });
    expect(parse({}).swarmRetention).toEqual(DEFAULT_RETENTION);
    expect(parse({ SWARM_FILE_RETENTION_DAYS: '7', SWARM_PRIVATE_EXPORT_MINUTES: '30' }).swarmRetention).toMatchObject({
      filesMs: 7 * 86_400_000,
      exportMs: 30 * 60_000,
    });
    expect(parse({}).swarmOperatorLimits).toEqual({ perOwnerDayMicros: null, perDayMicros: null });
    expect(parse({ SWARM_MAX_USD_PER_OWNER_DAY: '20', SWARM_MAX_USD_PER_DAY: '100' }).swarmOperatorLimits).toEqual({
      perOwnerDayMicros: 20_000_000,
      perDayMicros: 100_000_000,
    });
    // One issue at a time, unless the operator says otherwise.
    expect(parse({}).swarmIssuesPerRun).toBeUndefined();
    const staging = {
      DEPLOY_ENV: 'staging',
      OAUTH_ISSUER: 'https://staging.agentkit.best',
      MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
    };
    expect(parse({ ...staging, SWARM_ISSUES_PER_RUN: '10' }).swarmG2LimitsEnabled).toBeUndefined();
    const enabled = { ...staging, SWARM_G2_LIMITS_ENABLED: 'true' };
    expect(parse(enabled).swarmG2LimitsEnabled).toBe(true);
    const outside: Record<string, string>[] = [
      { DEPLOY_ENV: 'production' },
      { SWARM_ENABLED: 'false' },
      { MCP_RESOURCE_URL: 'https://mcp.agentkit.best/mcp' },
      { OAUTH_ISSUER: 'https://agentkit.best' },
    ];
    for (const change of outside) {
      expect(() => parse({ ...enabled, ...change })).toThrow('SWARM_G2_LIMITS_ENABLED');
    }
    expect(SWARM_LIMITS.issuesPerRun).toBe(1);
    expect(parse({ SWARM_ISSUES_PER_RUN: '10' }).swarmIssuesPerRun).toBe(10);
    expect(parse({}).swarmLimitsClientId).toBe(ACCOUNT_PAGE);
    expect(parse({ SWARM_LIMITS_CLIENT_ID: '' }).swarmLimitsClientId).toBeUndefined();
    // Whose subscription it is shows neither in the configuration nor in an error.
    const named = parse({ SWARM_OPENCODE_OWNER: ' person-1\n' });
    expect(named.swarmOpenCodeOwner).toBe('person-1');
    expect(JSON.stringify(named)).not.toContain('person-1');
    expect({ ...named }).not.toHaveProperty('swarmOpenCodeOwner');
    for (const none of ['', ' ']) expect(parse({ SWARM_OPENCODE_OWNER: none }).swarmOpenCodeOwner).toBeUndefined();
    expect(() => parse({ SWARM_OPENCODE_OWNER: 'person-1 person-2' })).toThrow(/^(?!.*person-).*SWARM_OPENCODE_OWNER/);
    expect(named.swarmOwnerOnly).toBeUndefined();
    expect(parse({ SWARM_OPENCODE_OWNER: 'person-1', SWARM_OWNER_ONLY: 'true' }).swarmOwnerOnly).toBe(true);
    expect(() => parse({ SWARM_OWNER_ONLY: 'true' })).toThrow('SWARM_OWNER_ONLY needs SWARM_OPENCODE_OWNER');
    for (const [name, wrong] of [
      ['SWARM_LIMITS_CLIENT_ID', CONSOLE],
      ['SWARM_LIMITS_CLIENT_ID', 'two words'],
      ['SWARM_FILE_RETENTION_DAYS', '0'],
      ['SWARM_LOG_RETENTION_DAYS', '91'],
      ['SWARM_PRIVATE_EXPORT_MINUTES', '1'],
      ['SWARM_RECORD_RETENTION_DAYS', '10'],
      ['SWARM_MAX_USD_PER_OWNER_DAY', '0'],
      ['SWARM_MAX_USD_PER_DAY', '1.5'],
      ['SWARM_ISSUES_PER_RUN', '0'],
      ['SWARM_ISSUES_PER_RUN', '11'],
    ] as const) {
      expect(() => parse({ [name]: wrong }), name).toThrow(name);
    }
  });
});

describe('Swarm switched off', () => {
  it('adds no tool, route or scope', async () => {
    const s = await createSurface({});
    expect(await s.names(s.agent)).toEqual([]);
    const manager = await s.token('mcp:manage');
    for (const path of ['/swarm/runs', '/never-existed']) {
      expect((await s.api('GET', path, manager)).status, path).toBe(404);
    }
    const capabilities = JSON.stringify((await s.api('GET', '/capabilities')).json);
    expect(capabilities).not.toContain('swarm:');
    expect(capabilities).not.toContain('swarm_');
  });

  it('names what is missing in an incomplete configuration', () => {
    const base = {
      OAUTH_ISSUER: 'https://as.test',
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
    };
    const parse = (settings: Record<string, string>) =>
      parseConfig({ ...base, ...SWARM_ON, ...settings }, { version: '0.0.0' });
    expect(() => parse({ SWARM_RUNTIME_KEY: '' })).toThrow('SWARM_RUNTIME_KEY');
    expect(() => parse({ SWARM_RUNTIME_KEY: 'short' })).toThrow('SWARM_RUNTIME_KEY');
    expect(() => parse({ MODULES: 'skills' })).toThrow('gateway module');
    expect(() => parse({ SWARM_RUNTIME_URL: 'http://runtime.test' })).toThrow('https');
    expect(() => parse({ CONSOLE_ENABLED: 'false', CONSOLE_OAUTH_CLIENT_ID: '' })).toThrow('CONSOLE_OAUTH_CLIENT_ID');
    expect(parse({}).enabledModules).toContain('swarm');
    // The key never reaches a serialized configuration.
    expect(JSON.stringify(parse({}))).not.toContain(SWARM_ON.SWARM_RUNTIME_KEY);
    expect(parse({ SWARM_ENABLED: 'false' }).enabledModules).not.toContain('swarm');
  });
});
