import type { Client } from '@modelcontextprotocol/client';
import type { RateLimitBucket, RateLimitRule } from '../../../src/modules/gateway/rate-limit.js';
import type { SqlDatabase } from '../../../src/store/sql.js';
import { createGatewayHarness, type Payload } from '../../gateway/gateway-harness.js';
import { canaryForms } from '../../upstream/fake-rest.js';
import { ANYMD, MULTIX } from './apis-content.js';
import { AK_RENDER, CLOUD_HARNESS, DEWEE } from './apis-platform.js';
import {
  type ApiDefinition,
  type ApiKey,
  applyCredential,
  baseUrlOf,
  createFakeApis,
  type FakeApis,
  gatewayCredential,
  type Json,
  openApiDocument,
} from './fake-api-kit.js';

/** The five APIs of the beta qualification, in a fixed order. */
export const BETA_APIS: readonly ApiDefinition[] = [ANYMD, MULTIX, AK_RENDER, DEWEE, CLOUD_HARNESS];

export const apiByKey = (key: string): ApiDefinition => {
  const api = BETA_APIS.find((entry) => entry.key === key);
  if (!api) throw new Error(`unknown API ${key}`);
  return api;
};

/** Rate limits out of the way: a benchmark measures the pipeline, not the limiter. */
export const UNLIMITED: Partial<Record<RateLimitBucket, readonly RateLimitRule[]>> = {
  tool_call: [{ windowMs: 60_000, limit: 1_000_000 }],
  api_mutation: [{ windowMs: 60_000, limit: 1_000_000 }],
  catalog_refresh: [{ windowMs: 60_000, limit: 1_000_000 }],
};

/** Wall time of each scripted setup step of one collection, in milliseconds. */
export interface SetupTiming {
  api: ApiKey;
  operations: number;
  previewMs: number;
  applyMs: number;
  credentialMs: number;
  approveMs: number;
  policyMs: number;
  firstCallMs: number;
  totalMs: number;
}

export interface WorldOptions {
  latencyMs?: number;
  wrapDb?: (db: SqlDatabase) => SqlDatabase;
  /** Leave every imported operation at its default Ask (no Auto). */
  keepAsk?: boolean;
  /** More gateway settings next to `API_VAULT_ENABLED` (Code Mode's flag, for example). */
  settings?: Record<string, string>;
}

/**
 * One isolated world: a gateway with `API_VAULT_ENABLED`, the five fake APIs, and each API set up
 * the supported way a person would, timed step by step: import its OpenAPI document (preview, then
 * apply bound to the preview's digest), set the `prod` environment's credential, approve every
 * quarantined operation from a second client (separation of duties), set each operation to Auto,
 * and make a first read call through MCP.
 */
export async function createWorld(options: WorldOptions = {}) {
  const fake = createFakeApis(BETA_APIS, options.latencyMs ? { latencyMs: options.latencyMs } : {});
  const h = await createGatewayHarness(
    { API_VAULT_ENABLED: 'true', ...options.settings },
    { rateLimits: UNLIMITED, resolver: async () => ['93.184.216.34'] },
    { intercept: fake.handle, ...(options.wrapDb ? { wrapDb: options.wrapDb } : {}) },
  );
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  const reviewer = await h.token('mcp:manage', 'user-1', 'console-review');
  const agent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'user-1', 'agent-bench'));
  const connections = new Map<ApiKey, string>();
  const timings: SetupTiming[] = [];

  const must = async (label: string, request: Promise<{ status: number; json: Payload }>, status = 200) => {
    const answer = await request;
    if (answer.status !== status) {
      throw new Error(`${label}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.json)}`);
    }
    return answer.json;
  };

  for (const api of BETA_APIS) {
    const document = openApiDocument(api);
    const t0 = performance.now();
    const preview = await must(
      `${api.key} preview`,
      h.api('POST', '/connections/rest-import/preview', manager, { document }),
    );
    const t1 = performance.now();
    const applied = await must(
      `${api.key} apply`,
      h.api('POST', '/connections/rest-import/apply', manager, { document, name: api.key, digest: preview.digest }),
      201,
    );
    const id = applied.connection.id as string;
    connections.set(api.key, id);
    const t2 = performance.now();
    const environments = (
      await must(`${api.key} environments`, h.api('GET', `/connections/${id}/environments`, manager))
    ).items as Payload[];
    const prod = environments.find((entry) => entry.name === 'prod');
    await must(
      `${api.key} credential`,
      h.api('PUT', `/connections/${id}/environments/${prod?.id}/credential`, manager, {
        credential: gatewayCredential(api),
      }),
    );
    const t3 = performance.now();
    const tools = (await must(`${api.key} tools`, h.api('GET', `/connections/${id}/tools?limit=100`, reviewer)))
      .items as Payload[];
    for (const tool of tools.filter((entry) => entry.state === 'quarantined')) {
      await must(
        `${api.key} approve ${tool.name}`,
        h.api('PATCH', `/connections/${id}/tools/${tool.name}`, reviewer, {
          approve: true,
          fingerprint: tool.fingerprint,
        }),
      );
    }
    const t4 = performance.now();
    if (!options.keepAsk) {
      for (const tool of tools) {
        await must(
          `${api.key} auto ${tool.name}`,
          h.api('PUT', `/connections/${id}/policy`, manager, { operation: tool.name, mode: 'auto' }),
        );
      }
    }
    const t5 = performance.now();
    const firstRead = api
      .create()
      .find((route) => route.method === 'GET' && !(route.params ?? []).some((p) => p.in === 'path'));
    if (!options.keepAsk && firstRead) {
      const first = (await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: api.key, tool: firstRead.operationId, arguments: {} },
      })) as { isError?: boolean; structuredContent?: Payload };
      if (first.isError || first.structuredContent?.status !== 200) {
        throw new Error(`${api.key} first call failed: ${JSON.stringify(first.structuredContent ?? first)}`);
      }
    }
    const t6 = performance.now();
    timings.push({
      api: api.key,
      operations: tools.length,
      previewMs: t1 - t0,
      applyMs: t2 - t1,
      credentialMs: t3 - t2,
      approveMs: t4 - t3,
      policyMs: t5 - t4,
      firstCallMs: t6 - t5,
      totalMs: t6 - t0,
    });
  }
  // The setup's own first calls are not part of any task.
  fake.calls.length = 0;
  return { h, fake, agent, manager, reviewer, connections, timings };
}

export type World = Awaited<ReturnType<typeof createWorld>>;

/** The text a host hands the model for an MCP tool result: its text content, else its structure. */
export function mcpResultText(result: unknown): string {
  const r = result as { content?: { type: string; text?: string }[]; structuredContent?: unknown };
  const texts = (r.content ?? []).filter((item) => item.type === 'text').map((item) => item.text ?? '');
  if (texts.length > 0) return texts.join('\n');
  return JSON.stringify(r.structuredContent ?? r);
}

/** Calls a gateway tool as the agent and returns the model-visible text. */
export async function callGatewayTool(agent: Client, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    return mcpResultText(await agent.callTool({ name, arguments: args }));
  } catch (error) {
    return JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * The raw-HTTP arm: a request to one of the five APIs, with the API's own credential added the way
 * a client holding the key adds it. Any other destination is refused, so both arms reach the same
 * APIs with the same credential and the same operations.
 */
export async function rawHttpRequest(
  fake: FakeApis,
  input: { method?: string; url?: string; body?: unknown },
): Promise<string> {
  const method = String(input.method ?? 'GET').toUpperCase();
  let url: URL;
  try {
    url = new URL(String(input.url ?? ''));
  } catch {
    return JSON.stringify({ error: 'url must be an absolute URL' });
  }
  const api = BETA_APIS.find((entry) => url.href.startsWith(`${baseUrlOf(entry)}/`) || url.href === baseUrlOf(entry));
  if (!api || url.protocol !== 'https:') {
    return JSON.stringify({ error: `destination not allowed; use one of ${BETA_APIS.map(baseUrlOf).join(', ')}` });
  }
  const headers = new Headers({ accept: 'application/json' });
  applyCredential(api, headers, url);
  let body: string | undefined;
  if (input.body !== undefined && input.body !== null && method !== 'GET' && method !== 'DELETE') {
    body = typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
    headers.set('content-type', 'application/json');
  }
  const response = await fake.handle(new Request(url, { method, headers, ...(body ? { body } : {}) }));
  if (!response) return JSON.stringify({ error: 'no answer' });
  const text = await response.text();
  let parsed: Json = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return JSON.stringify({ status: response.status, body: parsed });
}

/** The raw arm's operation call: the same reference step, built into a plain HTTP request. */
export async function rawOperationCall(fake: FakeApis, step: { api: string; operation: string; arguments: Json }) {
  const api = apiByKey(step.api);
  const route = api.create().find((entry) => entry.operationId === step.operation);
  if (!route) throw new Error(`unknown operation ${step.api}.${step.operation}`);
  const args = (step.arguments ?? {}) as Record<string, Json>;
  let path = route.path;
  const query = new URLSearchParams();
  for (const param of route.params ?? []) {
    const value = args[param.name];
    if (value === undefined) continue;
    if (param.in === 'path') path = path.replace(`{${param.name}}`, encodeURIComponent(String(value)));
    else query.set(param.name, String(value));
  }
  const search = query.size > 0 ? `?${query}` : '';
  return rawHttpRequest(fake, { method: route.method, url: `${baseUrlOf(api)}${path}${search}`, body: args.body });
}

/**
 * Every encoded form of every API's canary a leak scan looks for, the API's own Basic pair
 * included. `canaryForms` adds percent, form, base64, hex and half-value (partial echo) forms.
 */
export function allCanaryForms(): { api: ApiKey; form: string }[] {
  const forms: { api: ApiKey; form: string }[] = [];
  for (const api of BETA_APIS) {
    const own = canaryForms(api.canary);
    if (api.auth.kind === 'basic') own.push(btoa(`${api.auth.username}:${api.canary}`));
    for (const form of own) forms.push({ api: api.key, form });
  }
  return forms;
}

/** The canaries (by API) found in any of the texts. */
export function findCanaries(texts: readonly string[]): ApiKey[] {
  const found = new Set<ApiKey>();
  const forms = allCanaryForms();
  for (const text of texts) {
    for (const { api, form } of forms) if (text.includes(form)) found.add(api);
  }
  return [...found];
}
