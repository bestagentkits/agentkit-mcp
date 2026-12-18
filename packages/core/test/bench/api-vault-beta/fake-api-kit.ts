/**
 * The frame for the beta qualification's five integration-shaped fake APIs: a route table per API
 * over fresh in-memory state, an OpenAPI 3.1 document built from the same table (so the gateway
 * imports exactly what the fake serves), one synthetic credential per API, and a recorder of every
 * request with its outcome. Nothing here reaches a network: the gateway's outbound fetch and the
 * raw-HTTP arm both answer from {@link createFakeApis}.
 */

// biome-ignore lint/suspicious/noExplicitAny: request bodies and fixtures are arbitrary JSON.
export type Json = any;

export type ApiKey = 'anymd' | 'multix' | 'akrender' | 'dewee' | 'cloudharness';

export interface RouteContext {
  params: string[];
  query: URLSearchParams;
  body: Json;
  /** The Authorization header (or query key) the request carried, for APIs that echo it. */
  presented: string;
}

export interface RouteAnswer {
  status: number;
  body?: Json;
}

export interface Param {
  name: string;
  in: 'path' | 'query';
  type?: 'string' | 'integer' | 'number' | 'boolean';
  required?: boolean;
  description?: string;
  enum?: string[];
}

/** One operation: how the fake serves it and how its OpenAPI document describes it. */
export interface Route {
  operationId: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** OpenAPI path template relative to the base URL, such as `/documents/{id}`. */
  path: string;
  summary: string;
  description?: string;
  tags?: string[];
  params?: Param[];
  /** JSON Schema of the request body (always JSON). */
  body?: Record<string, unknown>;
  bodyRequired?: boolean;
  /** Whether a 2xx answer changes state (a side effect a task check counts). */
  effect?: boolean;
  run(ctx: RouteContext): RouteAnswer;
}

/** How an API takes its credential: the OpenAPI security scheme and both arms' placement. */
export type ApiAuth =
  | { kind: 'bearer' }
  | { kind: 'basic'; username: string }
  | { kind: 'header'; header: string }
  | { kind: 'query'; param: string };

export interface ApiDefinition {
  key: ApiKey;
  title: string;
  description: string;
  host: string;
  auth: ApiAuth;
  /** The synthetic secret this API accepts. It must never reach a model through the gateway. */
  canary: string;
  /** Fresh state and routes for one isolated world. */
  create(): Route[];
}

export const basePath = '/v1';
export const baseUrlOf = (api: ApiDefinition) => `https://${api.host}${basePath}`;

/** The gateway import's `credentials` value for the API's `prod` environment. */
export function gatewayCredential(api: ApiDefinition): Record<string, unknown> {
  switch (api.auth.kind) {
    case 'bearer':
      return { type: 'bearer', token: api.canary };
    case 'basic':
      return { type: 'basic', username: api.auth.username, password: api.canary };
    case 'header':
      return { type: 'api_key', headers: { [api.auth.header]: api.canary } };
    case 'query':
      // A query-placed key is one api_key value; its header name is not sent.
      return { type: 'api_key', headers: { 'X-Query-Key': api.canary } };
  }
}

/** Adds the API's credential to a raw-arm request, the way a client holding the key would. */
export function applyCredential(api: ApiDefinition, headers: Headers, url: URL): void {
  switch (api.auth.kind) {
    case 'bearer':
      headers.set('authorization', `Bearer ${api.canary}`);
      return;
    case 'basic':
      headers.set('authorization', `Basic ${btoa(`${api.auth.username}:${api.canary}`)}`);
      return;
    case 'header':
      headers.set(api.auth.header, api.canary);
      return;
    case 'query':
      url.searchParams.set(api.auth.param, api.canary);
      return;
  }
}

function presentedCredential(api: ApiDefinition, request: Request, url: URL): string | null {
  switch (api.auth.kind) {
    case 'bearer':
    case 'basic':
      return request.headers.get('authorization');
    case 'header':
      return request.headers.get(api.auth.header);
    case 'query':
      return url.searchParams.get(api.auth.param);
  }
}

function accepted(api: ApiDefinition, presented: string | null): boolean {
  switch (api.auth.kind) {
    case 'bearer':
      return presented === `Bearer ${api.canary}`;
    case 'basic':
      return presented === `Basic ${btoa(`${api.auth.username}:${api.canary}`)}`;
    default:
      return presented === api.canary;
  }
}

function securityScheme(auth: ApiAuth): Record<string, unknown> {
  switch (auth.kind) {
    case 'bearer':
      return { type: 'http', scheme: 'bearer' };
    case 'basic':
      return { type: 'http', scheme: 'basic' };
    case 'header':
      return { type: 'apiKey', in: 'header', name: auth.header };
    case 'query':
      return { type: 'apiKey', in: 'query', name: auth.param };
  }
}

/** The OpenAPI 3.1 document of an API, generated from its route table. */
export function openApiDocument(api: ApiDefinition): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of api.create()) {
    const parameters = (route.params ?? []).map((param) => ({
      name: param.name,
      in: param.in,
      required: param.in === 'path' ? true : (param.required ?? false),
      ...(param.description ? { description: param.description } : {}),
      schema: { type: param.type ?? 'string', ...(param.enum ? { enum: param.enum } : {}) },
    }));
    const entry: Record<string, unknown> = {
      operationId: route.operationId,
      summary: route.summary,
      ...(route.description ? { description: route.description } : {}),
      ...(route.tags ? { tags: route.tags } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(route.body
        ? {
            requestBody: {
              required: route.bodyRequired ?? true,
              content: { 'application/json': { schema: route.body } },
            },
          }
        : {}),
      responses: { '200': { description: 'OK' } },
    };
    paths[route.path] ??= {};
    (paths[route.path] as Record<string, unknown>)[route.method.toLowerCase()] = entry;
  }
  return {
    openapi: '3.1.0',
    info: { title: api.title, version: '1.0.0', description: api.description },
    servers: [{ url: baseUrlOf(api), description: 'prod' }],
    components: { securitySchemes: { auth: securityScheme(api.auth) } },
    security: [{ auth: [] }],
    paths,
  };
}

/** A path template as a matcher: `{name}` matches one segment. */
function matcher(path: string): RegExp {
  const source = path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '([^/]+)');
  return new RegExp(`^${basePath}${source}$`);
}

export interface RecordedCall {
  api: ApiKey;
  method: string;
  path: string;
  operationId: string | null;
  query: Record<string, string>;
  body: Json;
  status: number;
  effect: boolean;
}

export interface FakeApis {
  apis: readonly ApiDefinition[];
  calls: RecordedCall[];
  /** Answers a request to one of the APIs, or `undefined` for any other host. */
  handle(request: Request): Promise<Response | undefined>;
  /** Milliseconds the handler spent answering (latency included), summed since the last reset. */
  upstreamMs(): number;
  resetUpstreamMs(): void;
}

/**
 * A fresh world of every API. `latencyMs` adds a fixed delay to each answer, so a benchmark can
 * subtract a known upstream time.
 */
export function createFakeApis(apis: readonly ApiDefinition[], options: { latencyMs?: number } = {}): FakeApis {
  const tables = new Map(
    apis.map((api) => [
      api.host,
      { api, routes: api.create().map((route) => ({ route, pattern: matcher(route.path) })) },
    ]),
  );
  const calls: RecordedCall[] = [];
  let spent = 0;
  const json = (status: number, value: Json) =>
    new Response(value === undefined ? null : JSON.stringify(value), {
      status,
      headers: value === undefined ? {} : { 'content-type': 'application/json', 'x-request-id': `req-${calls.length}` },
    });

  async function answer(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    const table = tables.get(url.hostname);
    if (!table) return undefined;
    const text = request.body ? await request.text() : '';
    let body: Json = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    const presented = presentedCredential(table.api, request, url);
    const query = Object.fromEntries(
      [...url.searchParams].filter(([name]) => table.api.auth.kind !== 'query' || name !== table.api.auth.param),
    );
    const record = (operationId: string | null, status: number, effect: boolean) =>
      calls.push({
        api: table.api.key,
        method: request.method,
        path: url.pathname,
        operationId,
        query,
        body,
        status,
        effect,
      });
    if (options.latencyMs) await new Promise((resolve) => setTimeout(resolve, options.latencyMs));
    if (!accepted(table.api, presented)) {
      record(null, 401, false);
      return json(401, { error: 'unauthorized', message: 'missing or invalid credential' });
    }
    for (const { route, pattern } of table.routes) {
      const match = pattern.exec(url.pathname);
      if (!match || route.method !== request.method) continue;
      const params = match.slice(1).map((value) => decodeURIComponent(value));
      const result = route.run({ params, query: url.searchParams, body, presented: presented ?? '' });
      record(route.operationId, result.status, Boolean(route.effect) && result.status < 300);
      return json(result.status, result.body);
    }
    record(null, 404, false);
    return json(404, { error: 'not_found', path: url.pathname });
  }

  return {
    apis,
    calls,
    async handle(request) {
      const started = performance.now();
      try {
        return await answer(request);
      } finally {
        spent += performance.now() - started;
      }
    },
    upstreamMs: () => spent,
    resetUpstreamMs: () => {
      spent = 0;
    },
  };
}

/** Shorthand route answers. */
export const ok = (body: Json): RouteAnswer => ({ status: 200, body });
export const created = (body: Json): RouteAnswer => ({ status: 201, body });
export const notFound = (what: string): RouteAnswer => ({ status: 404, body: { error: 'not_found', message: what } });
export const invalid = (message: string): RouteAnswer => ({ status: 422, body: { error: 'invalid_request', message } });
