import { vi } from 'vitest';
import { baseUrlOf, createFakeApis, openApiDocument, type RecordedCall } from './fake-api-kit.js';
import { type AgentOptions, type AgentRun, type AgentTool, runAgent } from './model-agent.js';
import type { BetaTask } from './task-checks.js';
import { BETA_APIS, callGatewayTool, createWorld, rawHttpRequest } from './world.js';

/**
 * The two arms of a model run over one task, each in a fresh world: the same model, data, APIs and
 * credentials, differing only in the tools handed to the model.
 *
 * - `gateway`: exactly the tools the gateway lists to an agent token (`mcp:discover mcp:invoke`),
 *   called over in-process MCP. Every operation of the five imported collections is approved and
 *   set to Auto, so no call waits for a person.
 * - `raw`: each API's OpenAPI document (the one the gateway imports) and a plain HTTP tool that adds
 *   the API's credential and refuses any other destination.
 */

export type Arm = 'gateway' | 'raw';

const INSTRUCTIONS =
  'Complete the task by calling the APIs with your tools. Make only the changes the task asks for, each ' +
  'exactly once. When you are done, reply with a short final answer that states the requested facts ' +
  '(ids, names, numbers, URLs) explicitly. Do not ask the user questions.';

export const GATEWAY_SYSTEM = `You can reach these APIs only through the AgentKit gateway's tools; each API is a gateway server named in backticks:\n${BETA_APIS.map((api) => `- ${api.title} (\`${api.key}\`): ${api.description}`).join('\n')}\n\n${INSTRUCTIONS}`;

export const RAW_SYSTEM = `You can call these APIs over HTTPS with the http_request tool; authentication is added for you. Read an API's OpenAPI document with get_api_doc before calling it.\n${BETA_APIS.map((api) => `- ${api.title} (\`${api.key}\`), base URL ${baseUrlOf(api)}: ${api.description}`).join('\n')}\n\n${INSTRUCTIONS}`;

export interface ArmRun {
  run: AgentRun;
  calls: RecordedCall[];
  /** Log lines written while the arm ran (the gateway arm's console output). */
  logs: string[];
}

type AgentSettings = Omit<AgentOptions, 'system' | 'task' | 'tools'>;

export async function runGatewayArm(task: BetaTask, settings: AgentSettings): Promise<ArmRun> {
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    });
  }
  try {
    const world = await createWorld();
    const listing = await world.agent.listTools();
    const tools: AgentTool[] = listing.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? tool.title ?? tool.name,
      parameters: tool.inputSchema as Record<string, unknown>,
      run: (args) => callGatewayTool(world.agent, tool.name, args),
    }));
    const run = await runAgent({ ...settings, system: GATEWAY_SYSTEM, task: task.prompt, tools });
    return { run, calls: world.fake.calls, logs };
  } finally {
    vi.restoreAllMocks();
  }
}

export async function runRawArm(task: BetaTask, settings: AgentSettings): Promise<ArmRun> {
  const fake = createFakeApis(BETA_APIS);
  const tools: AgentTool[] = [
    {
      name: 'get_api_doc',
      description: "Read an API's OpenAPI 3.1 document.",
      parameters: {
        type: 'object',
        properties: { api: { type: 'string', enum: BETA_APIS.map((api) => api.key) } },
        required: ['api'],
        additionalProperties: false,
      },
      run: async (args) => {
        const api = BETA_APIS.find((entry) => entry.key === args.api);
        return api ? JSON.stringify(openApiDocument(api)) : JSON.stringify({ error: 'unknown api' });
      },
    },
    {
      name: 'http_request',
      description:
        'Send an HTTPS request to one of the APIs. Put query parameters in the URL. Returns status and body.',
      parameters: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] },
          url: { type: 'string', description: 'Absolute URL under one of the base URLs' },
          body: { type: 'object', description: 'JSON request body' },
        },
        required: ['method', 'url'],
        additionalProperties: false,
      },
      run: (args) => rawHttpRequest(fake, args as { method?: string; url?: string; body?: unknown }),
    },
  ];
  const run = await runAgent({ ...settings, system: RAW_SYSTEM, task: task.prompt, tools });
  return { run, calls: fake.calls, logs: [] };
}

export const runArm = (arm: Arm, task: BetaTask, settings: AgentSettings) =>
  arm === 'gateway' ? runGatewayArm(task, settings) : runRawArm(task, settings);
