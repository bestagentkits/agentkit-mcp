import { describe, expect, it } from 'vitest';
import { echoFunction, FUNCTIONS_ON, MANAGE, setupFunctions, TEXT_IN } from './function-harness.js';
import { auditRows, type Payload, payload } from './gateway-harness.js';

const AUTOMATIC = { ...FUNCTIONS_ON, GATEWAY_CODE_MODE_ENABLED: 'true', PERMISSION_PRESET: 'automatic' };
const SERVICE = 'aksvc_CCCCCCCCCCCCCCCCCCCCCC';
const errorOf = (result: unknown) => payload(result as Parameters<typeof payload>[0]).error;

async function setup(env: Record<string, string> = AUTOMATIC) {
  const h = await setupFunctions(env);
  const tool = async (name: string, args: Record<string, unknown>) =>
    payload(await h.agent.callTool({ name, arguments: args }));
  return {
    ...h,
    save: (definition: Record<string, unknown> = echoFunction()) => tool('mcp_propose_function', definition),
    rollback: (args: Record<string, unknown> = {}) => tool('mcp_rollback_function', { name: 'say', ...args }),
    say: async (): Promise<unknown> => {
      const result = await h.call({ name: 'say', input: { text: 'x' } });
      return result.isError ? errorOf(result).code : (result.structuredContent?.output as Payload | undefined)?.said;
    },
    review: () => h.agent.callTool({ name: 'permission_mode', arguments: { mode: 'review' } }),
  };
}
const shouting = (word: string) =>
  echoFunction({
    source: `async function main(input, tools) {
      const r = await tools.call('upstream', 'echo', { text: input.text });
      return { said: r.content[0].text + '${word}' };
    }`,
  });

describe('reusable functions in Automatic mode', () => {
  it('lets one agent write, run, change and roll back a function without a person', async () => {
    const h = await setup();
    expect(await h.save({ ...echoFunction(), dryRun: true })).toMatchObject({
      effects: ['function_created', 'version_recorded', 'version_approved'],
      preview: { status: 'approved' },
    });
    const saved = await h.save();
    expect(saved).toMatchObject({ status: 'active', version: 1 });
    expect(await h.say()).toBe('x');

    expect(await h.save(shouting('!'))).toMatchObject({ status: 'active', version: 2 });
    expect(await h.say()).toBe('x!');
    expect(await h.rollback({ dryRun: true })).toMatchObject({ status: 'dry_run', current: 1, withdrawn: [2] });
    expect(await h.say()).toBe('x!');
    expect(await h.rollback()).toMatchObject({ status: 'rolled_back', current: 1, withdrawn: [2] });
    expect(await h.say()).toBe('x');
    expect((await h.rollback({ version: 2 })).error.code).toBe('not_approved');

    // The owner sees that no person approved it, and what happened.
    const { items } = (await h.api('GET', `/functions/${saved.functionId}/versions`, h.manager)).json;
    expect(items.map((item: Payload) => [item.version, item.status, item.approval, item.origin])).toEqual([
      [2, 'withdrawn', null, 'agent'],
      [1, 'approved', 'automatic', 'agent'],
    ]);
    expect((await auditRows(h, 'gateway.function.propose')).map((row) => row.detail.approval)).toEqual([
      'automatic',
      'automatic',
    ]);
    expect((await auditRows(h, 'gateway.function.rollback')).map((row) => row.outcome)).toEqual(['success', 'denied']);
  });

  it('undoes the only version, and a new major, in one step', async () => {
    const h = await setup();
    await h.save();
    expect(await h.rollback({ dryRun: true })).toMatchObject({ status: 'dry_run', current: null, withdrawn: [1] });
    expect(await h.rollback()).toMatchObject({ status: 'rolled_back', current: null, withdrawn: [1] });
    expect(await h.say()).toBe('version_not_found');
    expect((await h.rollback()).error.code).toBe('version_not_found');

    await h.save();
    await h.save({ ...echoFunction({ inputSchema: { ...TEXT_IN, required: ['text', 'n'] } }), breaking: true });
    expect(await h.say()).toBe('invalid_arguments');
    expect(await h.rollback()).toMatchObject({ current: 2, withdrawn: [3] });
    expect(await h.say()).toBe('x');
  });

  it('makes a restored version callable, and one that waited before only when it is saved again', async () => {
    const h = await setup();
    await h.agent.callTool({ name: 'permission_mode', arguments: { mode: 'review' } });
    const waiting = await h.save();
    expect(waiting.status).toBe('proposed');
    await h.db.prepare('DELETE FROM policies').run();
    await h.db.prepare('DELETE FROM permission_choices').run();
    expect(await h.say()).toBe('version_not_found');
    expect((await h.save()).status).toBe('active');
    const restored = await h.api('POST', `/functions/${waiting.functionId}/versions/1/restore`, h.manager, {});
    expect(restored.json.version).toMatchObject({ version: 3, status: 'approved', restoredFrom: 1 });
  });

  it('keeps the review where agents may not run their own code, and under an account-wide rule', async () => {
    const reviewed = await setup({ ...FUNCTIONS_ON, PERMISSION_PRESET: 'automatic' });
    expect((await reviewed.save()).status).toBe('proposed');
    expect((await reviewed.rollback()).error.code).toBe('review_mode');
    for (const effect of ['approve', 'deny']) {
      const h = await setup();
      const rule = { level: 'user', target: '*', action: 'invoke', effect };
      expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
      expect((await h.save()).status, effect).toBe('proposed');
    }
  });

  it('still refuses a breaking change within a major, and a definition that is not valid', async () => {
    const h = await setup();
    await h.save();
    const breaking = echoFunction({ inputSchema: { ...TEXT_IN, required: ['text', 'n'] } });
    expect((await h.save(breaking)).error.code).toBe('breaking_change');
    expect((await h.save(echoFunction({ inputSchema: { type: 'object', oneOf: [] } }))).error.code).toBe(
      'invalid_schema',
    );
    expect(await h.say()).toBe('x');
    expect(await h.save({ ...breaking, breaking: true })).toMatchObject({ status: 'active', major: 2 });
  });

  it('gives a function no more than its caller: a tool the owner refuses stays refused', async () => {
    const h = await setup();
    await h.save();
    const denied = await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/echo`,
      action: 'invoke',
      effect: 'deny',
    });
    expect(denied.status).toBe(201);
    const result = await h.call({ name: 'say', input: { text: 'x' } });
    expect(result.isError).toBe(true);
    expect(h.upstreamCalls).toEqual([]);
  });

  it('does not count what runs at once against the proposals that may wait', async () => {
    const h = await setup();
    await h.save();
    for (let n = 0; n < 21; n += 1) expect((await h.save(shouting(String(n)))).status).toBe('active');
  });

  it('activates what a person saves in the console too', async () => {
    const h = await setup();
    const saved = await h.api('POST', '/functions', h.manager, echoFunction());
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ review: null, version: { status: 'approved', approval: 'automatic' } });
    expect(await h.say()).toBe('x');
  });

  it('waits for a person again once the account reviews, and leaves undoing to them', async () => {
    const h = await setup();
    await h.save();
    await h.save(shouting('!'));
    expect((await h.review()).isError).toBeFalsy();
    const waiting = await h.save(shouting('?'));
    expect(waiting).toMatchObject({ status: 'proposed', version: 3 });
    // What ran before keeps running; each of its calls follows the new mode.
    expect(await h.say()).toBe('x!');
    expect((await h.rollback()).error.code).toBe('review_mode');
    expect(await h.say()).toBe('x!');

    const path = `/functions/${waiting.functionId}/versions/3`;
    expect((await h.api('POST', `${path}/approve`, h.manager, { digest: waiting.digest })).status).toBe(200);
    expect((await h.api('GET', path, h.manager)).json.version.approval).toBe('person');
  });

  it("follows a service client's own setting", async () => {
    const h = await setup();
    const save = async (access: Record<string, unknown>) => {
      const token = await h.issuer.sign(
        {
          sub: SERVICE,
          client_id: SERVICE,
          principal_type: 'service',
          owner_type: 'user',
          owner_id: 'user-1',
          scope: 'mcp:discover mcp:invoke',
          ...access,
        },
        { expiresIn: '60s' },
      );
      const client = await h.mcp(token);
      return payload(await client.callTool({ name: 'mcp_propose_function', arguments: echoFunction() }));
    };
    expect((await save({})).error).toMatchObject({
      code: 'principal_not_allowed',
      remediation: expect.stringContaining('Automatic'),
    });
    expect(await save({ agent_mode: 'automatic' })).toMatchObject({ status: 'active' });
  });

  it('offers the rollback only with the scope that runs functions', async () => {
    const h = await setup();
    const names = async (scope: string) =>
      (await (await h.mcp(await h.token(scope, 'user-1', 'other'))).listTools()).tools.map((tool) => tool.name);
    expect(await names('mcp:discover')).not.toContain('mcp_rollback_function');
    expect(await names(MANAGE)).not.toContain('mcp_rollback_function');
  });
});
