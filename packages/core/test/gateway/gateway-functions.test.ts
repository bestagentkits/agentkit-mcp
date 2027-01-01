import { afterEach, describe, expect, it, vi } from 'vitest';
import { UNAVAILABLE_FUNCTION_RUNTIME } from '../../src/functions/runtime.js';
import {
  AGENT,
  ECHO_SOURCE,
  echoFunction,
  FUNCTIONS_ON,
  type FunctionSetup,
  MANAGE,
  setupFunctions,
  TEXT_IN,
} from './function-harness.js';
import { auditRows, onlyAgentSends, type Payload, payload } from './gateway-harness.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const errorOf = (result: unknown) => payload(result).error as Payload;

async function toolNames(h: FunctionSetup, scope: string, client = 'other') {
  const client_ = await h.mcp(await h.token(scope, 'user-1', client));
  return (await client_.listTools()).tools.map((tool) => tool.name);
}

describe('reusable functions: flag off', () => {
  it('mounts no route and lists no function tool without GATEWAY_FUNCTIONS_ENABLED', async () => {
    const h = await setupFunctions({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect((await h.api('GET', '/functions', h.manager)).status).toBe(404);
    expect((await h.api('POST', '/functions', h.manager, echoFunction())).status).toBe(404);
    const names = await toolNames(h, `${AGENT} ${MANAGE}`);
    expect(names).toContain('mcp_call_tool');
    for (const name of [
      'mcp_list_functions',
      'mcp_describe_function',
      'mcp_call_function',
      'mcp_propose_function',
      'api_functions',
    ]) {
      expect(names).not.toContain(name);
    }
  });
});

describe('reusable functions: save, review and call', () => {
  it('offers each tool only to the scope it needs', async () => {
    const h = await setupFunctions({ ...FUNCTIONS_ON, GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect(await toolNames(h, 'mcp:discover')).toEqual(
      expect.arrayContaining(['mcp_list_functions', 'mcp_describe_function']),
    );
    expect(await toolNames(h, 'mcp:discover')).not.toContain('mcp_call_function');
    expect(await toolNames(h, AGENT)).toEqual(expect.arrayContaining(['mcp_call_function', 'mcp_propose_function']));
    expect(await toolNames(h, AGENT)).not.toContain('api_functions');
    const manage = await toolNames(h, MANAGE);
    expect(manage).toContain('api_functions');
    for (const name of ['mcp_list_functions', 'mcp_call_function', 'mcp_propose_function']) {
      expect(manage).not.toContain(name);
    }
  });

  it('saves a proposed version that runs only once a person on another client approved it', async () => {
    const h = await setupFunctions();
    const saved = await h.api('POST', '/functions', h.manager, echoFunction());
    expect(saved.status).toBe(201);
    expect(saved.json.version).toMatchObject({ version: 1, major: 1, status: 'proposed', origin: 'management' });
    expect(saved.json.version.signature).toBe(
      'declare function say(input: { text: string }): Promise<{ said: string }>;',
    );
    expect(saved.json.function.current).toBeNull();
    const { functionId, digest } = saved.json.version;
    expect(saved.json.review.approve).toBe(`POST /api/v1/functions/${functionId}/versions/1/approve`);

    // Not callable while proposed.
    expect(errorOf(await h.call({ name: 'say', input: { text: 'hi' } })).code).toBe('version_not_found');
    expect(h.upstreamCalls).toEqual([]);

    // The client that saved it cannot approve it; a wrong digest is refused; an agent has no route.
    const self = await h.api('POST', `/functions/${functionId}/versions/1/approve`, h.manager, { digest });
    expect(self.status).toBe(403);
    expect(self.json.code).toBe('separation_of_duties');
    const stale = await h.api('POST', `/functions/${functionId}/versions/1/approve`, h.reviewer, {
      digest: 'sha256:00',
    });
    expect(stale.json.code).toBe('digest_mismatch');
    expect((await h.api('POST', `/functions/${functionId}/versions/1/approve`, h.agentToken, { digest })).status).toBe(
      403,
    );
    const approved = await h.api('POST', `/functions/${functionId}/versions/1/approve`, h.reviewer, { digest });
    expect(approved.status).toBe(200);
    expect(approved.json.version).toMatchObject({ status: 'approved', decidedByClientId: 'console-review' });
    const again = await h.api('POST', `/functions/${functionId}/versions/1/approve`, h.reviewer, { digest });
    expect(again.json.code).toBe('not_pending');

    const result = await h.call({ name: 'say', input: { text: 'hi' } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: 'completed',
      function: 'say',
      version: 1,
      major: 1,
      output: { said: 'hi' },
      calls: [{ server: 'upstream', tool: 'echo', status: 'ok' }],
    });
    expect(h.upstreamCalls).toEqual(['echo']);

    const described = payload(await h.agent.callTool({ name: 'mcp_describe_function', arguments: { name: 'say' } }));
    expect(described).toMatchObject({ name: 'say', version: 1, source: ECHO_SOURCE, inputSchema: TEXT_IN });
    const listed = payload(await h.agent.callTool({ name: 'mcp_list_functions', arguments: {} }));
    expect(listed).toMatchObject({ total: 1, nextOffset: null, items: [{ name: 'say', callable: true }] });

    const actions = (await auditRows(h, 'gateway.function.add')).map((row) => row.outcome);
    expect(actions).toEqual(['success']);
    const approvals = await auditRows(h, 'gateway.function.approve');
    expect(approvals.map((row) => [row.outcome, row.detail.reason ?? null])).toEqual([
      ['denied', 'separation_of_duties'],
      ['denied', 'digest_mismatch'],
      ['success', null],
      ['denied', 'not_pending'],
    ]);
    const calls = await auditRows(h, 'gateway.function.call');
    expect(calls.at(-1)).toMatchObject({ outcome: 'success', target: functionId });
    expect(calls.at(-1)?.detail).toMatchObject({ name: 'say', version: 1, calls: 1, runtime: 'codemode-quickjs' });
    // The nested call's own audit row names the function call it ran in.
    const invoke = (await auditRows(h, 'gateway.tool.invoke')).at(-1);
    expect(invoke?.detail.functionCall).toBe(calls.at(-1)?.detail.callId);
    expect(calls.at(-1)?.detail.invocations).toBe(invoke?.detail.invocationId);
    // No audit row holds the source.
    const all = await h.db.prepare('SELECT detail FROM audit_events').all<{ detail: string }>();
    expect(JSON.stringify(all.results)).not.toContain('tools.call');
  });

  it('types the input and the output, and runs TypeScript', async () => {
    const h = await setupFunctions();
    await h.saveApproved(
      echoFunction({
        language: 'typescript',
        source: ECHO_SOURCE.replace(
          '(input, tools)',
          '(input: { text: string }, tools: any): Promise<{ said: string }>',
        ),
      }),
    );
    const invalid = errorOf(await h.call({ name: 'say', input: { text: 5 } }));
    expect(invalid).toMatchObject({ code: 'invalid_arguments', retryable: false });
    expect(h.upstreamCalls).toEqual([]);
    expect((await h.call({ name: 'say', input: { text: 'ts' } })).structuredContent?.output).toEqual({ said: 'ts' });

    await h.saveApproved(
      echoFunction({
        name: 'liar',
        source: 'async function main(input, tools) { return { said: 42 }; }',
        tools: [],
      }),
    );
    const lied = errorOf(await h.call({ name: 'liar', input: { text: 'x' } }));
    expect(lied.code).toBe('invalid_output');
    await h.saveApproved(
      echoFunction({ name: 'thrower', source: 'async function main() { throw new Error("boom"); }' }),
    );
    expect(errorOf(await h.call({ name: 'thrower', input: { text: 'x' } }))).toMatchObject({
      code: 'function_error',
      message: 'Error: boom',
    });
  });

  it('refuses definitions it cannot type, credentials and oversized sources', async () => {
    const h = await setupFunctions();
    const post = (body: Record<string, unknown>) => h.api('POST', '/functions', h.manager, body);
    expect((await post(echoFunction({ name: 'Bad-Name' }))).json.code).toBe('invalid_name');
    expect((await post(echoFunction({ source: 'return 1' }))).json.code).toBe('invalid_function');
    expect((await post(echoFunction({ inputSchema: { type: 'string' } }))).json.code).toBe('invalid_schema');
    const anyOf = { type: 'object', properties: { a: { anyOf: [{ type: 'string' }] } } };
    const unsupported = await post(echoFunction({ inputSchema: anyOf }));
    expect(unsupported.json).toMatchObject({ code: 'invalid_schema' });
    expect(unsupported.json.message).toContain('inputSchema.properties.a.anyOf');
    const secret = await post(
      echoFunction({ source: `${ECHO_SOURCE}\n// Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789` }),
    );
    expect(secret.json.code).toBe('credential_in_definition');
    expect(JSON.stringify(secret.json)).not.toContain('abcdefghijklmnopqrstuvwxyz');
    const big = await post(echoFunction({ source: `${ECHO_SOURCE}\n//${'x'.repeat(33 * 1024)}` }));
    expect([big.status, big.json.code]).toEqual([400, 'invalid_request']);
    // Under the character cap but over the byte cap.
    const wide = await post(echoFunction({ source: `${ECHO_SOURCE}\n//${'é'.repeat(16 * 1024)}` }));
    expect(wide.json).toMatchObject({ code: 'invalid_function', message: expect.stringContaining('bytes') });
    const twice = await post(
      echoFunction({
        tools: [
          { server: 'upstream', tool: 'echo' },
          { server: 'upstream', tool: 'echo' },
        ],
      }),
    );
    expect(twice.json.code).toBe('invalid_function');
    expect((await h.api('GET', '/functions', h.manager)).json.total).toBe(0);
  });
});

describe('reusable functions: versions, pinning, compatibility and rollback', () => {
  const optionalLang = {
    type: 'object',
    properties: { text: { type: 'string' }, lang: { type: 'string' } },
    required: ['text'],
  };
  const requiredLang = { ...optionalLang, required: ['text', 'lang'] };
  const tagged = (tag: string) => ECHO_SOURCE.replace('input.text', `'${tag}:' + input.text`);

  it('pins versions and majors, refuses breaking edits, and rolls back', async () => {
    const h = await setupFunctions();
    const v1 = await h.saveApproved(echoFunction({ source: tagged('v1') }));
    const id = v1.functionId as string;
    // A compatible edit (a new optional input) stays in major 1.
    const { name: _v2, ...v2Body } = echoFunction({ source: tagged('v2'), inputSchema: optionalLang });
    const v2 = await h.versionApproved(id, v2Body);
    expect(v2).toMatchObject({ version: 2, major: 1 });
    const { name: _name, ...definition } = echoFunction({ source: tagged('v3'), inputSchema: requiredLang });

    // A new required input would break callers: refused, with the break, unless it starts a new major.
    const refused = await h.api('POST', `/functions/${id}/versions`, h.manager, definition);
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({
      code: 'breaking_change',
      against: 2,
      breaking: { input: [{ path: '$.lang', code: 'property_required' }], output: [] },
    });
    const preview = await h.api('POST', `/functions/${id}/versions?dryRun=true`, h.manager, {
      ...definition,
      breaking: true,
    });
    expect(preview.json).toMatchObject({
      dryRun: true,
      effects: ['version_recorded', 'review_required', 'major_started'],
      preview: { version: 3, major: 2, status: 'proposed' },
    });
    expect((await h.api('GET', `/functions/${id}/versions`, h.manager)).json.total).toBe(2);
    const v3 = await h.versionApproved(id, { ...definition, breaking: true });
    expect(v3).toMatchObject({ version: 3, major: 2 });

    const run = async (pin: Record<string, unknown>, input: Record<string, unknown> = { text: 'x', lang: 'en' }) =>
      h.call({ name: 'say', input, ...pin });
    expect((await run({})).structuredContent).toMatchObject({ version: 3, output: { said: 'v3:x' } });
    expect((await run({ major: 1 })).structuredContent).toMatchObject({ version: 2, output: { said: 'v2:x' } });
    // Version 1 accepts only its own input.
    expect(errorOf(await run({ version: 1 })).code).toBe('invalid_arguments');
    expect((await run({ version: 1 }, { text: 'x' })).structuredContent).toMatchObject({
      version: 1,
      output: { said: 'v1:x' },
    });
    expect(errorOf(await run({ major: 7 })).code).toBe('version_not_found');
    // Callers pinned to major 1 keep their interface: lang stays optional there.
    expect((await run({ major: 1 }, { text: 'y' })).structuredContent?.output).toEqual({ said: 'v2:y' });

    // An output that may lose a property breaks consumers within a major.
    const looser = await h.api('POST', `/functions/${id}/versions`, h.manager, {
      ...definition,
      outputSchema: { type: 'object', properties: { said: { type: 'string' } } },
    });
    expect(looser.json.breaking.output).toEqual([{ path: '$.said', code: 'property_required' }]);

    const diff = await h.api('GET', `/functions/${id}/diff?from=2&to=3`, h.manager);
    expect(diff.status).toBe(200);
    expect(diff.json.changes).toEqual(['source', 'inputSchema']);
    expect(diff.json.source).toMatchObject({ added: 1, removed: 1, truncated: false });
    expect(diff.json.source.lines).toContain(`- ${tagged('v2').split('\n')[1]}`);
    expect(diff.json.compatibility.breaking).toBe(true);

    // Roll back to version 1: versions 2 and 3 are withdrawn; previews change nothing.
    const dry = await h.api('POST', `/functions/${id}/rollback?dryRun=true`, h.manager, { version: 1 });
    expect(dry.json).toMatchObject({ dryRun: true, current: 1, withdrawn: [2, 3] });
    expect((await run({})).structuredContent?.version).toBe(3);
    const rolled = await h.api('POST', `/functions/${id}/rollback`, h.manager, { version: 1 });
    expect(rolled.json).toMatchObject({ dryRun: false, current: 1, withdrawn: [2, 3] });
    expect((await run({}, { text: 'x' })).structuredContent).toMatchObject({ version: 1, output: { said: 'v1:x' } });
    expect(errorOf(await run({ version: 3 })).code).toBe('version_not_found');
    const statuses = (await h.api('GET', `/functions/${id}/versions`, h.manager)).json.items.map((v: Payload) => [
      v.version,
      v.status,
    ]);
    expect(statuses).toEqual([
      [3, 'withdrawn'],
      [2, 'withdrawn'],
      [1, 'approved'],
    ]);
    expect((await h.api('POST', `/functions/${id}/rollback`, h.manager, { version: 3 })).json.code).toBe(
      'not_approved',
    );

    // Restore version 3's content: a new proposed version, which needs its own approval.
    const restored = await h.api('POST', `/functions/${id}/versions/3/restore`, h.manager, { breaking: true });
    expect(restored.status).toBe(201);
    // Majors only grow: a breaking restore after a rollback starts major 3.
    expect(restored.json.version).toMatchObject({ version: 4, major: 3, status: 'proposed', restoredFrom: 3 });
    expect((await run({}, { text: 'x' })).structuredContent?.version).toBe(1);
    expect(
      (await auditRows(h, 'gateway.function.rollback')).map((row) => [
        row.outcome,
        row.detail.withdrawn ?? row.detail.reason,
      ]),
    ).toEqual([
      ['success', '2,3'],
      ['denied', 'not_approved'],
    ]);
  });

  it('re-checks compatibility when a version is approved after another one was', async () => {
    const h = await setupFunctions();
    const v1 = await h.saveApproved(echoFunction());
    const id = v1.functionId as string;
    const { name: _name, ...definition } = echoFunction({ inputSchema: optionalLang });
    // Two proposals against version 1: the second narrows what the first one adds.
    const widened = await h.api('POST', `/functions/${id}/versions`, h.manager, {
      ...definition,
      inputSchema: { ...optionalLang, properties: { ...optionalLang.properties, lang: { type: 'string' } } },
    });
    const narrowed = await h.api('POST', `/functions/${id}/versions`, h.manager, {
      ...definition,
      inputSchema: TEXT_IN,
      source: tagged('n'),
    });
    expect([widened.status, narrowed.status]).toEqual([201, 201]);
    const approve = (saved: Payload) =>
      h.api('POST', `/functions/${id}/versions/${saved.version.version}/approve`, h.reviewer, {
        digest: saved.version.digest,
      });
    expect((await approve(widened.json)).status).toBe(200);
    const late = await approve(narrowed.json);
    expect(late.json).toMatchObject({ code: 'breaking_change', against: 2 });
  });

  it('answers pages with totals and selected fields, and deletes a function with its versions', async () => {
    const h = await setupFunctions();
    for (const name of ['a_fn', 'b_fn', 'c_fn']) await h.saveApproved(echoFunction({ name }));
    const page = await h.api('GET', '/functions?limit=2&fields=name,current', h.manager);
    expect(page.json).toMatchObject({ total: 3, nextOffset: 2 });
    expect(Object.keys(page.json.items[0]).sort()).toEqual(['current', 'name']);
    expect((await h.api('GET', '/functions?fields=nope', h.manager)).json.code).toBe('invalid_request');
    const byName = await h.api('GET', '/functions/b_fn', h.manager);
    expect(byName.json.function.name).toBe('b_fn');
    const id = byName.json.function.id;
    const version = await h.api('GET', `/functions/${id}/versions/1`, h.manager);
    expect(version.json.version.source).toBe(ECHO_SOURCE);
    const dry = await h.api('DELETE', `/functions/${id}?dryRun=true`, h.manager);
    expect(dry.json).toMatchObject({ dryRun: true, effects: ['function_deleted', 'versions_deleted'] });
    expect((await h.api('DELETE', `/functions/${id}`, h.manager)).status).toBe(204);
    expect((await h.api('GET', `/functions/${id}`, h.manager)).status).toBe(404);
    expect((await h.api('GET', '/functions', h.manager)).json.total).toBe(2);
    // Another owner never sees them.
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', '/functions', other)).json.total).toBe(0);
    expect((await h.api('GET', '/functions/a_fn', other)).status).toBe(404);
  });

  it('refuses every change to a token that can also invoke', async () => {
    const h = await setupFunctions();
    const both = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'both');
    const refused = await h.api('POST', '/functions', both, echoFunction());
    expect(refused.json.code).toBe('separation_of_duties');
    expect((await h.api('GET', '/functions', both)).status).toBe(200);
  });
});

describe('reusable functions: test runs send nothing', () => {
  it('tests a saved version and an unsaved draft with stubbed answers', async () => {
    const h = await setupFunctions();
    const saved = await h.api('POST', '/functions', h.manager, echoFunction());
    const id = saved.json.version.functionId;
    // A proposed version can be tested before anyone approves it.
    const tested = await h.api('POST', `/functions/${id}/versions/1/test`, h.manager, {
      input: { text: 'dry' },
      stubs: [{ server: 'upstream', tool: 'echo', result: { content: [{ type: 'text', text: 'stubbed' }] } }],
    });
    expect(tested.json).toMatchObject({
      status: 'completed',
      runtime: 'codemode-quickjs',
      output: { said: 'stubbed' },
      calls: [{ server: 'upstream', tool: 'echo', status: 'dry' }],
    });
    const unstubbed = await h.api('POST', `/functions/${id}/versions/1/test`, h.manager, { input: { text: 'x' } });
    expect(unstubbed.json).toMatchObject({
      status: 'failed',
      error: { code: 'function_error', message: 'Error: dry_run' },
    });
    const draft = await h.api('POST', '/functions/test', h.manager, {
      ...echoFunction({ source: ECHO_SOURCE.replace("'echo'", "'search_pull_requests'") }),
      name: undefined,
      input: { text: 'x' },
    });
    expect(draft.json.calls).toEqual([
      { server: 'upstream', tool: 'search_pull_requests', status: 'refused', code: 'tool_not_declared' },
    ]);
    expect(h.upstreamCalls).toEqual([]);
    expect((await auditRows(h, 'gateway.function.test')).map((row) => row.detail.status)).toEqual([
      'completed',
      'failed',
      'failed',
    ]);
  });
});

describe('reusable functions: agents propose, people approve', () => {
  it('stores an agent proposal quarantined until a person on another client approves it', async () => {
    const h = await setupFunctions();
    const propose = (args: Record<string, unknown>) =>
      h.agent.callTool({ name: 'mcp_propose_function', arguments: args });
    const dry = payload(await propose({ ...echoFunction(), dryRun: true }));
    expect(dry).toMatchObject({ dryRun: true, preview: { version: 1, status: 'proposed' } });
    expect((await h.api('GET', '/functions', h.manager)).json.total).toBe(0);

    const proposed = payload(await propose(echoFunction()));
    expect(proposed).toMatchObject({ status: 'proposed', function: 'say', version: 1 });
    expect(proposed.message).toContain('another client');
    expect(errorOf(await h.call({ name: 'say', input: { text: 'x' } })).code).toBe('version_not_found');
    const version = (await h.api('GET', `/functions/${proposed.functionId}/versions/1`, h.manager)).json.version;
    expect(version).toMatchObject({ origin: 'agent', authorClientId: 'agent', status: 'proposed' });

    // A management token of the agent's own client cannot approve what the agent wrote.
    const sameClient = await h.token(MANAGE, 'user-1', 'agent');
    const self = await h.api('POST', `/functions/${proposed.functionId}/versions/1/approve`, sameClient, {
      digest: proposed.digest,
    });
    expect(self.json.code).toBe('separation_of_duties');
    const ok = await h.api('POST', `/functions/${proposed.functionId}/versions/1/approve`, h.manager, {
      digest: proposed.digest,
    });
    expect(ok.status).toBe(200);
    expect((await h.call({ name: 'say', input: { text: 'x' } })).structuredContent?.output).toEqual({ said: 'x' });

    // The next proposal must stay compatible or start a new major; the current version keeps running.
    const broken = errorOf(await propose(echoFunction({ inputSchema: { ...TEXT_IN, required: ['text', 'n'] } })));
    expect(broken).toMatchObject({ code: 'breaking_change', remediation: expect.stringContaining('breaking: true') });
    const secret = errorOf(
      await propose(echoFunction({ description: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' })),
    );
    expect(secret.code).toBe('credential_in_definition');
    expect(
      (await auditRows(h, 'gateway.function.propose')).map((row) => [row.outcome, row.detail.reason ?? null]),
    ).toEqual([
      ['success', null],
      ['denied', 'breaking_change'],
      ['denied', 'credential_in_definition'],
    ]);
  });
});

describe('reusable functions: nested calls are governed calls', () => {
  const WRITE_SOURCE = `async function main(input, tools) {
    const read = await tools.call('upstream', 'echo', { text: input.text });
    const write = await tools.call('upstream', 'hop_meta', { text: input.text });
    if (!write.ok) return { said: 'held:' + write.error.code };
    return { said: read.content[0].text + '+' + write.content[0].text };
  }`;
  const writer = () =>
    echoFunction({
      name: 'writer',
      source: WRITE_SOURCE,
      tools: [
        { server: 'upstream', tool: 'echo' },
        { server: 'upstream', tool: 'hop_meta' },
      ],
    });

  it('holds a write for approval, stops there, and consumes the approval on the next call', async () => {
    const h = await setupFunctions();
    await h.saveApproved(writer());
    const held = await h.call({ name: 'writer', input: { text: 'w' } });
    expect(held.isError).toBeFalsy();
    const body = held.structuredContent as Payload;
    expect(body).toMatchObject({ status: 'approval_required', approvals: [{ server: 'upstream', tool: 'hop_meta' }] });
    expect(body.calls.map((call: Payload) => call.status)).toEqual(['ok', 'approval_required']);
    expect(h.upstreamCalls).toEqual(['echo']);
    const approvalId = body.approvals[0].approvalId;
    // Not yet decided: offered again, the call is held again.
    expect(
      (await h.call({ name: 'writer', input: { text: 'w' }, approvals: [approvalId] })).structuredContent?.status,
    ).toBe('approval_required');
    const pending = (await h.api('GET', '/approvals?status=pending', h.manager)).json.items as Payload[];
    await onlyAgentSends(h);
    for (const item of pending) {
      await h.api('POST', `/approvals/${item.id}/decision`, h.manager, { decision: 'approved' });
    }
    const latest = pending.at(-1)?.id as string;
    const done = await h.call({ name: 'writer', input: { text: 'w' }, approvals: [latest] });
    expect(done.structuredContent).toMatchObject({ status: 'completed', output: { said: 'w+meta' } });
    expect(h.upstreamCalls).toEqual(['echo', 'echo', 'echo', 'hop_meta']);
    const consumed = await auditRows(h, 'gateway.approval.consume');
    expect(consumed.at(-1)).toMatchObject({ outcome: 'success', target: latest });
    expect(consumed.at(-1)?.detail.functionCall).toBeTruthy();
    // Used up: the same approval cannot cover a second run.
    expect(
      (await h.call({ name: 'writer', input: { text: 'w' }, approvals: [latest] })).structuredContent?.status,
    ).toBe('approval_required');
  });

  it('refuses undeclared tools and calls past the limit before they reach the gateway path', async () => {
    const h = await setupFunctions();
    await h.saveApproved(
      echoFunction({
        name: 'greedy',
        maxToolCalls: 2,
        source: `async function main(input, tools) {
          const codes = [];
          for (let i = 0; i < 3; i += 1) { const r = await tools.call('upstream', 'echo', { text: 'x' }); codes.push(r.ok ? 'ok' : r.error.code); }
          const other = await tools.call('upstream', 'fails', {});
          codes.push(other.ok ? 'ok' : other.error.code);
          return { said: codes.join(',') };
        }`,
      }),
    );
    const result = await h.call({ name: 'greedy', input: { text: 'x' } });
    expect(result.structuredContent?.output).toEqual({ said: 'ok,ok,call_limit,call_limit' });
    expect(h.upstreamCalls).toEqual(['echo', 'echo']);
  });

  it('answers runtime_unavailable when the host turned execution off, while saving and reviewing still work', async () => {
    const h = await setupFunctions(undefined, { functionRuntime: UNAVAILABLE_FUNCTION_RUNTIME });
    await h.saveApproved(echoFunction());
    expect(errorOf(await h.call({ name: 'say', input: { text: 'x' } })).code).toBe('runtime_unavailable');
    const id = (await h.api('GET', '/functions/say', h.manager)).json.function.id;
    const tested = await h.api('POST', `/functions/${id}/versions/1/test`, h.manager, { input: { text: 'x' } });
    expect(tested.json).toMatchObject({
      status: 'failed',
      runtime: 'unavailable',
      error: { code: 'runtime_unavailable' },
    });
  });
});

describe('reusable functions: management over MCP', () => {
  it('reaches the same routes through api_functions, refusing changes to a token that can invoke', async () => {
    const h = await setupFunctions();
    const manager = await h.mcp(h.manager);
    const manage = async (args: Record<string, unknown>, client = manager) =>
      client.callTool({ name: 'api_functions', arguments: args });
    const dry = payload(await manage({ action: 'create', definition: echoFunction(), dryRun: true }));
    expect(dry).toMatchObject({ dryRun: true, effects: ['function_created', 'version_recorded', 'review_required'] });
    const created = payload(await manage({ action: 'create', definition: echoFunction() }));
    expect(created.version).toMatchObject({ version: 1, status: 'proposed' });
    const listed = payload(await manage({ action: 'list', fields: ['name'] }));
    expect(listed).toEqual({ items: [{ name: 'say' }], total: 1, nextOffset: null });
    const tested = payload(
      await manage({
        action: 'test',
        function: 'say',
        version: 1,
        input: { text: 'a' },
        stubs: [{ server: 'upstream', tool: 'echo', result: { content: [{ type: 'text', text: 'b' }] } }],
      }),
    );
    expect(tested.output).toEqual({ said: 'b' });
    const missing = await manage({ action: 'version', function: 'say' });
    expect(errorOf(missing).code).toBe('invalid_request');
    const unknown = await manage({ action: 'get', function: 'nope' });
    expect(errorOf(unknown)).toMatchObject({ code: 'not_found', status: 404 });
    const both = await h.mcp(await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'both'));
    const refused = await manage({ action: 'create', definition: echoFunction({ name: 'other' }) }, both);
    expect(errorOf(refused)).toMatchObject({ code: 'separation_of_duties', status: 403 });
    // No MCP action approves.
    const approve = await manage({ action: 'approve', function: 'say', version: 1 });
    expect(approve.isError).toBe(true);
  });
});
