import { expect } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/context.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { testFunctionRuntime } from './function-test-runtime.js';
import { countingDatabase, createGatewayHarness, defaultTools, type Payload, payload } from './gateway-harness.js';

/**
 * A gateway with reusable functions on (ADR 0043), the in-process test runtime, one MCP connection
 * `upstream` (the fake upstream's tools plus the write `hop_meta`), a manager (`console`), a reviewer
 * on another client (`console-review`) and an invoking agent (`agent`).
 */

export const MANAGE = 'mcp:manage';
export const AGENT = 'mcp:discover mcp:invoke';
export const FUNCTIONS_ON = { GATEWAY_FUNCTIONS_ENABLED: 'true' };
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

/** Runs before an outbound `tools/call` of the named tool reaches the upstream. */
export type CallHook = (tool: string) => Promise<void> | void;

export const ECHO_SOURCE = `async function main(input, tools) {
  const r = await tools.call('upstream', 'echo', { text: input.text });
  if (!r.ok) throw new Error(r.error.code);
  return { said: r.content[0].text };
}`;

export const TEXT_IN = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};
export const SAID_OUT = { type: 'object', properties: { said: { type: 'string' } }, required: ['said'] };

export const echoFunction = (overrides: Record<string, unknown> = {}) => ({
  name: 'say',
  description: 'Echo a text through the upstream',
  source: ECHO_SOURCE,
  inputSchema: TEXT_IN,
  outputSchema: SAID_OUT,
  tools: [{ server: 'upstream', tool: 'echo' }],
  ...overrides,
});

export async function setupFunctions(
  env: Record<string, string> = FUNCTIONS_ON,
  moduleOptions: GatewayModuleOptions = { functionRuntime: testFunctionRuntime() },
) {
  const hook: { current: CallHook | null } = { current: null };
  const upstreamCalls: string[] = [];
  let counter: { calls: number } | undefined;
  const wrapDb = (inner: SqlDatabase) => {
    const counting = countingDatabase(inner);
    counter = counting.counter;
    return counting.db;
  };
  const h = await createGatewayHarness(env, moduleOptions, {
    wrapDb,
    intercept: async (request) => {
      if (request.method === 'POST') {
        const body = await request.clone().text();
        const name = /"method":"tools\/call".*?"name":"([^"]+)"/.exec(body)?.[1];
        if (name) {
          upstreamCalls.push(name);
          if (hook.current) await hook.current(name);
        }
      }
      return undefined;
    },
  });
  h.tools.current = [...defaultTools(), { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT }];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const agentToken = await h.token(AGENT, 'user-1', 'agent');
  const agent = await h.mcp(agentToken);
  const call = async (args: Record<string, unknown>) =>
    (await agent.callTool({ name: 'mcp_call_function', arguments: args })) as {
      isError?: boolean;
      structuredContent?: Payload;
    };
  /** Save a function as the manager and approve it as the reviewer; answers the saved version. */
  const saveApproved = async (body: Record<string, unknown> = echoFunction()) => {
    const saved = await h.api('POST', '/functions', manager, body);
    expect(saved.status).toBe(201);
    const { functionId, version, digest } = saved.json.version;
    const approved = await h.api('POST', `/functions/${functionId}/versions/${version}/approve`, reviewer, { digest });
    expect(approved.status).toBe(200);
    return saved.json.version as Payload;
  };
  /** Save a new version as the manager and approve it as the reviewer. */
  const versionApproved = async (functionId: string, body: Record<string, unknown>) => {
    const saved = await h.api('POST', `/functions/${functionId}/versions`, manager, body);
    expect(saved.status).toBe(201);
    const { version, digest } = saved.json.version;
    const approved = await h.api('POST', `/functions/${functionId}/versions/${version}/approve`, reviewer, { digest });
    expect(approved.status).toBe(200);
    return saved.json.version as Payload;
  };
  const queries = () => counter?.calls ?? 0;
  return {
    ...h,
    hook,
    upstreamCalls,
    manager,
    reviewer,
    agentToken,
    agent,
    call,
    saveApproved,
    versionApproved,
    queries,
    connectionId: added.json.connection.id as string,
    payload,
  };
}

export type FunctionSetup = Awaited<ReturnType<typeof setupFunctions>>;
