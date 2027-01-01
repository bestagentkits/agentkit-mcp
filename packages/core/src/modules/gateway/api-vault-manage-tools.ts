import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import * as z from 'zod/v4';
import { credentialRequestHint } from '../../apivault/cloud-rest-adapter.js';
import { RouteInput } from '../../apivault/device/device-model.js';
import { HISTORY_OUTCOMES } from '../../apivault/history.js';
import { IMPORT_FORMATS, IMPORT_LIMITS } from '../../apivault/import/types.js';
import { API_VAULT_LIMITS, ENVIRONMENT_INVOKE, EnvironmentInput, OperationInput } from '../../apivault/model.js';
import { POLICY_MODES } from '../../apivault/policy.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { SYNC_LIMITS } from '../../apivault/sync/source-model.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { logFailure } from '../../observability/log-line.js';
import { envelopeOf } from '../../tools/error-envelope.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { nextSteps } from './api-vault-next.js';
import type { GatewayContext } from './context.js';
import { guarded } from './meta-shared.js';
import { profileAllowsTool } from './profile-store.js';
import { registerDeviceRoutes } from './rest-api-devices.js';
import { registerApiDraftRoutes } from './rest-api-drafts.js';
import { registerApiHistoryRoutes } from './rest-api-history.js';
import { registerApiSyncRoutes } from './rest-api-sync.js';
import { registerApiVaultRoutes } from './rest-api-vault.js';
import { registerImportVersionRoutes } from './rest-api-vault-import.js';
import { registerWebhookRoutes } from './rest-api-webhooks.js';
import { registerConnectionRoutes } from './rest-connections.js';
import { registerFunctionRoutes } from './rest-functions.js';
import { type ApiEnv, apiError, auditUnavailable } from './rest-helpers.js';
import { managementGate, structuredErrors } from './rest-routes.js';

/**
 * API Vault management over MCP: the same operations as the management API, for a token that
 * holds `mcp:manage`, grouped into a handful of tools with an `action` field. Each action is
 * dispatched in process to the management route that serves it, behind the same gate (separation
 * of duties, the `api_mutation` limit, no-store, cache purge) with the caller's own principal, so
 * the two interfaces cannot disagree: the same checks, the same refusals, the same audit records,
 * and the same `dryRun` previews. The tool answers the route's JSON body; a refusal is a tool
 * error carrying the shared envelope (code, message, remediation, retryable) plus the HTTP status.
 *
 * Three things are deliberately not offered here, so no secret and no approval ever passes through
 * an agent: setting a credential (a collection's, an environment's or an import's `credentials`;
 * refused with `credential_not_accepted`), approving a quarantined operation, and deciding a device
 * enrollment (ADR 0041; a person does all three in the console or with the management API). Calls
 * stay on `mcp_call_tool` and `api_call_batch`.
 */

/** The request a tool action makes of the management API, relative to `/api/v1`. */
interface ManagementRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

/** What the caller's request carries into the in-process management app. */
const callers = new WeakMap<Request, { gateway: GatewayContext; principal: Principal }>();
let app: Hono<ApiEnv> | undefined;

/**
 * The management routes the tools reach: the connection routes and the API Vault routes, with the
 * management API's own gate after authentication. The caller is already authenticated by MCP.
 */
function managementApp(): Hono<ApiEnv> {
  if (app) return app;
  const api = new Hono<ApiEnv>();
  api.use('*', structuredErrors);
  api.use('*', async (c, next) => {
    const caller = callers.get(c.req.raw);
    if (!caller) return apiError(c, 500, 'internal_error', 'Internal error');
    c.set('gateway', caller.gateway);
    c.set('principal', caller.principal);
    return managementGate(c, next);
  });
  registerConnectionRoutes(api);
  registerApiVaultRoutes(api);
  registerImportVersionRoutes(api);
  registerApiHistoryRoutes(api);
  // Agent-authored drafts (ADR 0037): only `api_draft_save` comes here, and the route decides who may save.
  registerApiDraftRoutes(api);
  // Devices and connection routes (ADR 0041): reached only by `api_devices`, offered with the flag on.
  registerDeviceRoutes(api);
  // Reusable functions (ADR 0043): reached only by `api_functions`, registered with their flag on.
  registerFunctionRoutes(api);
  // Inbound webhook receivers (ADR 0044): reached only by `api_webhooks`; the routes gate themselves.
  registerWebhookRoutes(api);
  // Sync sources and proposals (ADR 0045): reached only by `api_sync`, offered with its flag on.
  registerApiSyncRoutes(api);
  api.notFound((c) => apiError(c, 404, 'not_found', 'No such route'));
  api.onError((error, c) => {
    const unavailable = auditUnavailable(c, error);
    if (unavailable) return unavailable;
    logFailure('gateway.api_vault_tools', 'api_error', error);
    return apiError(c, 500, 'internal_error', 'Internal error');
  });
  app = api;
  return api;
}

/** Answer one management request for `principal` through the management routes; status and JSON body. */
export async function dispatchManagement(
  ctx: GatewayContext,
  principal: Principal,
  request: ManagementRequest,
): Promise<{ status: number; body: unknown }> {
  const url = new URL(`https://gateway.internal${request.path}`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const raw = new Request(url, {
    method: request.method,
    headers: { 'content-type': 'application/json' },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  });
  callers.set(raw, { gateway: ctx, principal });
  const response = await managementApp().fetch(raw);
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body };
}

/**
 * A tool description that says first, to a token that can also invoke, that every change through it
 * is refused (separation of duties) and where the change is made instead.
 */
export function withReadOnlyNotice(principal: Principal, consoleUrl: string | null): (description: string) => string {
  if (!hasScope(principal, SCOPES.mcpInvoke)) return (description) => description;
  const where = consoleUrl ? `at ${consoleUrl}` : 'with a separate management client';
  return (description) => `Read-only for this token: the user makes changes ${where}. ${description}`;
}

/** A management answer as a tool result: its body, or a tool error with the shared envelope. */
export function managementResult(answer: { status: number; body: unknown }): CallToolResult {
  if (answer.status < 400) {
    const body = answer.body;
    return jsonResult(
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : { ok: true },
    );
  }
  const envelope = envelopeOf(answer.body, answer.status) ?? {
    code: 'internal_error',
    message: 'The gateway could not complete this request',
    retryable: false,
  };
  const { retryAfter, requiredScope, excludedScope } = envelope.details ?? {};
  return toolError(envelope.code, envelope.message, envelope.remediation, {
    retryable: envelope.retryable,
    status: answer.status,
    ...(typeof retryAfter === 'number' ? { retryAfter } : {}),
    ...(typeof requiredScope === 'string' ? { requiredScope } : {}),
    ...(typeof excludedScope === 'string' ? { excludedScope } : {}),
  });
}

const segment = (value: string) => encodeURIComponent(value);

/** A field selection as the `fields` query parameter. */
const fieldsQuery = (fields: readonly string[] | undefined) => (fields?.length ? fields.join(',') : undefined);

/** The owner's collection id for an id or a name (the name an agent sees in mcp_list_servers). */
async function collectionId(ctx: GatewayContext, owner: string, ref: string): Promise<string> {
  if (await ctx.connections.get(owner, ref)) return ref;
  return (await ctx.connections.getByName(owner, ref))?.id ?? ref;
}

/** An environment id of a collection for an id or a name. */
async function environmentId(ctx: GatewayContext, owner: string, connectionId: string, ref: string): Promise<string> {
  const environments = await createApiVaultStore(ctx.db, ctx.now).listEnvironments(owner, connectionId);
  return (
    environments.find((environment) => environment.id === ref)?.id ??
    environments.find((environment) => environment.name === ref)?.id ??
    ref
  );
}

/** The refusal of a secret sent through an agent; nothing is stored or forwarded. */
const credentialRefused = () =>
  toolError(
    'credential_not_accepted',
    'Credentials are never accepted through MCP, so a secret never passes through an agent',
    'Ask the user to set the credential in the console (or with the management API); then continue with the collection.',
    { retryable: false },
  );

const notRest = () =>
  toolError(
    'not_rest_connection',
    'This connection is an MCP server; collections are REST connections',
    'Pick a collection of kind rest (api_collections action list).',
    { retryable: false, status: 409 },
  );

const missing = (field: string, action: string) =>
  toolError('invalid_request', `${field} is required for action "${action}"`, `Repeat the call with ${field}.`, {
    retryable: false,
  });

const Collection = z.string().min(1).max(64).describe('Collection (REST connection) id or name');
const Fields = z
  .array(z.string().max(64))
  .max(32)
  .optional()
  .describe('Answer only these top-level fields of each item (all by default)');
const Limit = z.number().int().min(1).max(100).optional().describe('Page size (default 50)');
const Offset = z.number().int().min(0).optional().describe('Items to skip; use nextOffset from the previous page');
const DryRun = z
  .boolean()
  .optional()
  .describe('Check everything and answer the diff and effects of the change, writing nothing');
const NotAccepted = z
  .unknown()
  .optional()
  .describe('Not accepted here: a person sets credentials in the console; sending one is refused');

const MANAGE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const CollectionsInput = z
  .object({
    action: z.enum(['list', 'get', 'create', 'update', 'delete', 'export']),
    collection: Collection.optional().describe('Collection id or name (get, update, delete, export)'),
    name: z.string().max(32).optional().describe('Name of a new collection (create)'),
    environment: EnvironmentInput.optional().describe('Its first, active environment (create)'),
    operations: z.array(OperationInput).max(API_VAULT_LIMITS.maxOperationsPerRequest).optional(),
    enabled: z.boolean().optional().describe('Turn the collection on or off (update)'),
    format: z.enum(['collection', 'openapi']).optional().describe('Export format (export)'),
    credential: NotAccepted,
    fields: Fields,
    limit: Limit,
    offset: Offset,
    dryRun: DryRun,
  })
  .strict();

const ImportInput = z
  .object({
    action: z.enum(['preview', 'apply']),
    collection: Collection.optional().describe('Import into this collection; a new collection when absent'),
    name: z.string().max(32).optional().describe('Name of the new collection (apply without collection)'),
    active: z.string().max(32).optional().describe('The environment to make active in a new collection'),
    format: z.enum([...IMPORT_FORMATS, 'auto']).optional(),
    document: z
      .union([z.string().max(IMPORT_LIMITS.maxRequestBytes), z.record(z.string(), z.unknown())])
      .optional()
      .describe('OpenAPI, Postman, cURL, dotenv or an agentkit.api-collection/v1 export, inline; or give openapiUrl'),
    openapiUrl: z
      .string()
      .max(SYNC_LIMITS.maxUrlChars)
      .optional()
      .describe('Instead of document: a public HTTPS OpenAPI 3.x URL, fetched without credentials or redirects'),
    environment: z
      .object({
        name: z.string().max(32).optional(),
        baseUrl: z.string().max(API_VAULT_LIMITS.maxBaseUrlChars).optional(),
      })
      .strict()
      .optional(),
    digest: z.string().optional().describe('The digest the preview returned (apply)'),
    include: z.record(z.string(), z.unknown()).optional(),
    conflicts: z.record(z.string(), z.unknown()).optional(),
    remove: z.array(z.string().max(64)).optional(),
    credentials: NotAccepted,
    dryRun: DryRun,
  })
  .strict();

const OperationsInput = z
  .object({
    action: z.enum(['list', 'get', 'create', 'update', 'delete']),
    collection: Collection,
    operation: z.string().min(1).max(64).optional().describe('Operation name (get, update, delete)'),
    definition: OperationInput.partial({ name: true })
      .optional()
      .describe('The operation (create) or its full replacement (update)'),
    operations: z.array(OperationInput).max(API_VAULT_LIMITS.maxOperationsPerRequest).optional(),
    fields: Fields,
    limit: Limit,
    offset: Offset,
    dryRun: DryRun,
  })
  .strict();

const EnvironmentsInput = z
  .object({
    action: z.enum(['list', 'get', 'create', 'update', 'delete', 'remove_credential']),
    collection: Collection,
    environment: z.string().min(1).max(64).optional().describe('Environment id or name'),
    definition: z
      .object({
        name: z.string().max(32).optional(),
        baseUrl: z.string().max(API_VAULT_LIMITS.maxBaseUrlChars).optional(),
        variables: z.record(z.string().max(64), z.string().max(API_VAULT_LIMITS.maxVariableChars)).optional(),
        credentialQuery: z.string().max(64).nullable().optional(),
        active: z.boolean().optional(),
        invoke: z.enum(ENVIRONMENT_INVOKE).optional(),
      })
      .strict()
      .optional()
      .describe('A new environment (create) or the fields to change (update); never a secret'),
    credential: NotAccepted,
    fields: Fields,
    limit: Limit,
    offset: Offset,
    dryRun: DryRun,
  })
  .strict();

const VersionsInput = z
  .object({
    action: z.enum(['list', 'get', 'diff', 'rollback']),
    collection: Collection,
    version: z.number().int().min(1).optional(),
    from: z.number().int().min(1).optional().describe('Diff from this version (the previous one by default)'),
    expectedVersion: z.number().int().min(0).optional().describe('Refuse the rollback if another change came since'),
    fields: Fields,
    limit: Limit,
    offset: Offset,
    dryRun: DryRun,
  })
  .strict();

const PolicyInput = z
  .object({
    action: z.enum(['get', 'set', 'history_settings_get', 'history_settings_set']),
    collection: Collection,
    mode: z.enum(POLICY_MODES).optional().describe('auto, ask, deny or inherit (set)'),
    operation: z.string().min(1).max(128).optional().describe('Set the mode of this operation'),
    environment: z.string().min(1).max(64).optional().describe('Set the mode of this environment (id or name)'),
    payloads: z.boolean().optional().describe('Keep redacted, sealed call payloads (history_settings_set)'),
    dryRun: DryRun,
  })
  .strict();

const HistoryInput = z
  .object({
    action: z.enum(['search', 'get', 'compare']),
    id: z.string().max(64).optional().describe('History entry id (get)'),
    a: z.string().max(64).optional(),
    b: z.string().max(64).optional(),
    collection: Collection.optional(),
    operation: z.string().max(128).optional(),
    environment: z.string().max(64).optional(),
    outcome: z.enum(HISTORY_OUTCOMES).optional(),
    status: z.number().int().min(100).max(599).optional(),
    agent: z.string().max(256).optional(),
    caller: z.enum(['user', 'agent', 'service']).optional(),
    traceId: z.string().max(32).optional(),
    from: z.number().int().min(0).optional(),
    to: z.number().int().min(0).optional(),
    fields: Fields,
    limit: Limit,
    offset: Offset,
  })
  .strict();

const WebhooksInput = z
  .object({
    action: z.enum(['list', 'get', 'deliveries', 'delete', 'create']),
    collection: Collection,
    receiver: z.string().min(1).max(64).optional().describe('Receiver id (get, deliveries, delete)'),
    limit: Limit,
    offset: Offset,
    dryRun: DryRun,
  })
  .strict();

const DevicesInput = z
  .object({
    action: z.enum(['list', 'get', 'revoke', 'get_route', 'set_route']),
    device: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Device id (get, revoke; a route names it in route.deviceId)'),
    collection: Collection.optional().describe('Collection id or name (get_route, set_route)'),
    route: RouteInput.optional().describe(
      'The route to set (set_route): {runtime: "cloud"}, or {runtime: "device", deviceId, secretScope, environments: {<name>: {secretRef: "akvault://NAME", credential: {type, header?}}}}; a reference, never a secret',
    ),
    dryRun: DryRun,
  })
  .strict();

/**
 * Register the API Vault management tools for a caller holding `mcp:manage` (only with
 * `API_VAULT_ENABLED`). A token that also holds `mcp:invoke` sees them too, and reads work, but every
 * change is refused with `separation_of_duties`, exactly as the management API refuses it.
 */
export function registerApiVaultManageTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  options: { devices?: boolean; webhooks?: boolean; consoleUrl?: string | null } = {},
): void {
  const owner = principal.subject;
  const described = withReadOnlyNotice(principal, options.consoleUrl ?? null);
  /** `added` names the collection a successful call added operations to: its answer says what next. */
  const run = (
    build: (ctx: GatewayContext) => Promise<ManagementRequest | CallToolResult>,
    added?: (body: Record<string, unknown>) => string | undefined,
  ) =>
    guarded(async () => {
      const ctx = await load();
      const request = await build(ctx);
      if ('content' in request) return request;
      const answer = await dispatchManagement(ctx, principal, request);
      if (answer.status === 403 && hasScope(principal, SCOPES.mcpInvoke)) {
        return chatRefusal(ctx, request, managementResult(answer));
      }
      const id =
        answer.status < 300 && !request.query?.dryRun ? added?.(answer.body as Record<string, unknown>) : undefined;
      if (id === undefined) return managementResult(answer);
      // The change is made: advice that cannot be built is left out, never reported as a failure.
      const steps = await stepsAfter(ctx, id).catch((error: unknown) => {
        logFailure('gateway.api_vault_tools', 'next_steps_failed', error);
        return undefined;
      });
      return managementResult(steps ? { ...answer, body: { ...(answer.body as object), nextSteps: steps } } : answer);
    });
  /** A change this connection may not make says where the user makes it, and what works from chat. */
  const chatRefusal = (ctx: GatewayContext, request: ManagementRequest, result: CallToolResult) => {
    const [first] = result.content;
    if (!ctx.config.consoleEnabled || first?.type !== 'text' || !first.text.includes('separation_of_duties')) {
      return result;
    }
    const id = /^\/connections\/([^/]+)\//.exec(request.path)?.[1];
    const page = `${new URL(ctx.config.resourceUrl).origin}/console/api-vault${id && id !== 'rest-import' ? `/${id}` : ''}`;
    return toolError(
      'separation_of_duties',
      'This connection can add a new collection from chat, but not change an existing one',
      `Either import it as a new collection under another name, which works here, or give the user ${page} to make the change. Do not repeat this call.`,
      { retryable: false, status: 403, requiredScope: SCOPES.mcpManage, excludedScope: SCOPES.mcpInvoke },
    );
  };
  const stepsAfter = async (ctx: GatewayContext, id: string) => {
    const connection = await ctx.connections.get(principal.subject, id);
    if (!connection) return undefined;
    const base = `/connections/${segment(id)}`;
    const environments = await dispatchManagement(ctx, principal, { method: 'GET', path: `${base}/environments` });
    // The change is made: a listing that cannot be read leaves only the advice out.
    if (environments.status !== 200) return undefined;
    const tools: Awaited<ReturnType<typeof ctx.catalog.list>>['items'] = [];
    for (let offset: number | null = 0; offset !== null && tools.length < 1000; ) {
      const page = await ctx.catalog.list(principal.subject, id, { limit: 100, offset });
      tools.push(...page.items);
      offset = page.nextOffset;
    }
    const profile = await ctx.profiles.effective(principal.subject);
    return nextSteps({
      server: connection.name,
      connectionId: id,
      resourceUrl: ctx.config.resourceUrl,
      consoleEnabled: ctx.config.consoleEnabled,
      canInvoke: hasScope(principal, SCOPES.mcpInvoke),
      exposed: (name) => profileAllowsTool(profile, id, name),
      credentialHint: credentialRequestHint(ctx, id),
      tools,
      environments: (environments.body as { items: Parameters<typeof nextSteps>[0]['environments'] }).items,
    });
  };
  const newConnection = (body: Record<string, unknown>) => (body.connection as { id?: string } | undefined)?.id;

  server.registerTool(
    'api_collections',
    {
      title: 'Manage REST collections',
      description: described(
        'List, read, create, update, delete or export your REST API collections (a collection is a server whose tools are its operations). ' +
          'create takes name, environment {name, baseUrl, variables} and operations; a new read operation runs at once, and every new write or changed operation waits in quarantine until a person approves it. ' +
          'Set dryRun: true to see the diff and effects of a change without making it. Never pass a credential: a person sets it in the console.',
      ),
      inputSchema: CollectionsInput,
      annotations: MANAGE,
    },
    (input) =>
      run(
        async (ctx) => {
          if (input.credential !== undefined) return credentialRefused();
          const dryRun = input.dryRun ? true : undefined;
          if (input.action === 'list') {
            return {
              method: 'GET',
              path: '/connections',
              query: { kind: 'rest', fields: fieldsQuery(input.fields), limit: input.limit, offset: input.offset },
            };
          }
          if (input.action === 'create') {
            return {
              method: 'POST',
              path: '/connections',
              query: { dryRun },
              body: {
                kind: 'rest',
                name: input.name,
                environment: input.environment,
                ...(input.operations ? { operations: input.operations } : {}),
              },
            };
          }
          if (input.collection === undefined) return missing('collection', input.action);
          const resolved = await collectionId(ctx, owner, input.collection);
          // An MCP server is managed with the connection routes, never as a collection.
          const existing = await ctx.connections.get(owner, resolved);
          if (existing && existing.kind !== 'rest') return notRest();
          const id = segment(resolved);
          if (input.action === 'get') {
            return { method: 'GET', path: `/connections/${id}`, query: { fields: fieldsQuery(input.fields) } };
          }
          if (input.action === 'update') {
            return { method: 'PATCH', path: `/connections/${id}`, query: { dryRun }, body: { enabled: input.enabled } };
          }
          if (input.action === 'delete') return { method: 'DELETE', path: `/connections/${id}`, query: { dryRun } };
          return { method: 'GET', path: `/connections/${id}/export`, query: { format: input.format } };
        },
        input.action === 'create' ? newConnection : undefined,
      ),
  );

  server.registerTool(
    'api_import',
    {
      title: 'Import an API document into a REST collection',
      description:
        'Preview, then apply, an OpenAPI, Postman, cURL or dotenv document (inline, or a public OpenAPI URL in openapiUrl) as a new collection or into an existing one. ' +
        'preview writes nothing and returns the diff, conflicts, omissions and a digest; apply needs that digest (and name for a new collection). ' +
        'New read operations run at once; new writes and changed operations start quarantined. dryRun on apply checks everything without writing. Credentials are never accepted here. ' +
        'A token that also holds mcp:invoke may only preview and create a new collection. After apply, follow `next` in the same chat: ask for the credential, try an operation, offer the link that switches writes on.',
      inputSchema: ImportInput,
      annotations: MANAGE,
    },
    (input) => {
      let existing: string | undefined;
      return run(
        async (ctx) => {
          if (input.credentials !== undefined) return credentialRefused();
          const { action, collection, dryRun, credentials: _c, ...body } = input;
          existing = collection === undefined ? undefined : await collectionId(ctx, owner, collection);
          const base = existing === undefined ? '/connections/rest-import' : `/connections/${segment(existing)}/import`;
          if (action === 'preview') {
            const { name: _n, active: _a, digest: _d, include: _i, conflicts: _x, remove: _r, ...preview } = body;
            return { method: 'POST', path: `${base}/preview`, body: preview };
          }
          if (collection === undefined) {
            const { conflicts: _x, remove: _r, ...create } = body;
            return {
              method: 'POST',
              path: `${base}/apply`,
              query: { dryRun: dryRun ? true : undefined },
              body: create,
            };
          }
          const { name: _n, active: _a, ...apply } = body;
          return { method: 'POST', path: `${base}/apply`, query: { dryRun: dryRun ? true : undefined }, body: apply };
        },
        (answer) => (input.action === 'apply' ? (existing ?? newConnection(answer)) : undefined),
      );
    },
  );

  server.registerTool(
    'api_operations',
    {
      title: "Manage a REST collection's operations",
      description: described(
        'List, read, add, replace or delete the operations (endpoints) of a REST collection. Add one with definition {name, method, path, parameters, body, risk} or several with operations. ' +
          'A new write or a changed operation is quarantined until a person approves it from another client (a new read runs at once). Set dryRun: true to see the diff first.',
      ),
      inputSchema: OperationsInput,
      annotations: MANAGE,
    },
    (input) => {
      let collection = input.collection;
      return run(
        async (ctx) => {
          collection = await collectionId(ctx, owner, input.collection);
          const id = segment(collection);
          const dryRun = input.dryRun ? true : undefined;
          const base = `/connections/${id}/operations`;
          if (input.action === 'list') {
            return {
              method: 'GET',
              path: base,
              query: { fields: fieldsQuery(input.fields), limit: input.limit, offset: input.offset },
            };
          }
          if (input.action === 'create') {
            const body = input.operations ? { operations: input.operations } : input.definition;
            if (body === undefined) return missing('definition', input.action);
            return { method: 'POST', path: base, query: { dryRun }, body };
          }
          if (input.operation === undefined) return missing('operation', input.action);
          const path = `${base}/${segment(input.operation)}`;
          if (input.action === 'get') return { method: 'GET', path, query: { fields: fieldsQuery(input.fields) } };
          if (input.action === 'delete') return { method: 'DELETE', path, query: { dryRun } };
          if (input.definition === undefined) return missing('definition', input.action);
          return { method: 'PUT', path, query: { dryRun }, body: input.definition };
        },
        () => (input.action === 'create' || input.action === 'update' ? collection : undefined),
      );
    },
  );

  server.registerTool(
    'api_environments',
    {
      title: "Manage a REST collection's environments",
      description: described(
        "List, read, add, change, activate or delete the environments of a REST collection (base URL, non-secret variables, credential placement, Ask or Deny binding), or empty an environment's credential (remove_credential). " +
          'Credentials are never shown, and never set here: ask the user to set one in the console. Set dryRun: true to preview a change.',
      ),
      inputSchema: EnvironmentsInput,
      annotations: MANAGE,
    },
    (input) => {
      let changed: string | undefined;
      return run(
        async (ctx) => {
          if (input.credential !== undefined) return credentialRefused();
          const connectionId = await collectionId(ctx, owner, input.collection);
          const dryRun = input.dryRun ? true : undefined;
          const base = `/connections/${segment(connectionId)}/environments`;
          changed = connectionId;
          if (input.action === 'list') {
            return {
              method: 'GET',
              path: base,
              query: { fields: fieldsQuery(input.fields), limit: input.limit, offset: input.offset },
            };
          }
          if (input.action === 'create') {
            if (input.definition === undefined) return missing('definition', input.action);
            return { method: 'POST', path: base, query: { dryRun }, body: input.definition };
          }
          if (input.environment === undefined) return missing('environment', input.action);
          const path = `${base}/${segment(await environmentId(ctx, owner, connectionId, input.environment))}`;
          if (input.action === 'get') return { method: 'GET', path, query: { fields: fieldsQuery(input.fields) } };
          if (input.action === 'delete') return { method: 'DELETE', path, query: { dryRun } };
          if (input.action === 'remove_credential')
            return { method: 'DELETE', path: `${path}/credential`, query: { dryRun } };
          if (input.definition === undefined) return missing('definition', input.action);
          // Sent as given: the route refuses what a change cannot do (a rename, `active: false`) exactly
          // as it refuses it over HTTP.
          return { method: 'PATCH', path, query: { dryRun }, body: input.definition };
        },
        () => (input.action === 'create' || input.action === 'update' ? changed : undefined),
      );
    },
  );

  server.registerTool(
    'api_versions',
    {
      title: "Read and roll back a REST collection's versions",
      description: described(
        'Every definition change records an immutable version. List versions, read one, diff two (breaking changes are flagged), or roll back to one. ' +
          'Preview a rollback with dryRun: true first; a rollback restores operations only (credentials, variables and policy stay) and every operation it restores waits in quarantine until a person approves it from another client, even one approved before.',
      ),
      inputSchema: VersionsInput,
      annotations: MANAGE,
    },
    (input) => {
      let changed: string | undefined;
      return run(
        async (ctx) => {
          changed = await collectionId(ctx, owner, input.collection);
          const base = `/connections/${segment(changed)}/versions`;
          if (input.action === 'list') {
            return {
              method: 'GET',
              path: base,
              query: { fields: fieldsQuery(input.fields), limit: input.limit, offset: input.offset },
            };
          }
          if (input.version === undefined) return missing('version', input.action);
          const path = `${base}/${input.version}`;
          if (input.action === 'get') return { method: 'GET', path, query: { fields: fieldsQuery(input.fields) } };
          if (input.action === 'diff') return { method: 'GET', path: `${path}/diff`, query: { from: input.from } };
          return {
            method: 'POST',
            path: `${path}/rollback`,
            query: { dryRun: input.dryRun ? true : undefined },
            body: input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion },
          };
        },
        () => (input.action === 'rollback' ? changed : undefined),
      );
    },
  );

  server.registerTool(
    'api_policy',
    {
      title: "Read or set a REST collection's Auto/Ask/Deny modes",
      description: described(
        'Read the modes of a collection, its operations and environments, or set one (auto, ask, deny, inherit); and read or set whether call payloads are kept in history. ' +
          'A service principal cannot set auto. Set dryRun: true to see the change first.',
      ),
      inputSchema: PolicyInput,
      annotations: MANAGE,
    },
    (input) =>
      run(async (ctx) => {
        const connectionId = await collectionId(ctx, owner, input.collection);
        const base = `/connections/${segment(connectionId)}`;
        const dryRun = input.dryRun ? true : undefined;
        if (input.action === 'get') return { method: 'GET', path: `${base}/policy` };
        if (input.action === 'history_settings_get') return { method: 'GET', path: `${base}/history-settings` };
        if (input.action === 'history_settings_set') {
          if (input.payloads === undefined) return missing('payloads', input.action);
          return {
            method: 'PUT',
            path: `${base}/history-settings`,
            query: { dryRun },
            body: { payloads: input.payloads },
          };
        }
        if (input.mode === undefined) return missing('mode', input.action);
        const environment =
          input.environment === undefined
            ? undefined
            : await environmentId(ctx, owner, connectionId, input.environment);
        return {
          method: 'PUT',
          path: `${base}/policy`,
          query: { dryRun },
          body: {
            mode: input.mode,
            ...(input.operation !== undefined ? { operation: input.operation } : {}),
            ...(environment !== undefined ? { environment } : {}),
          },
        };
      }),
  );

  server.registerTool(
    'api_history',
    {
      title: 'Search REST call history',
      description:
        'Search your recorded REST calls (metadata only: outcome, status, timing, bytes, trace, agent and session ids), read one entry, or compare two. ' +
        'Pages with limit and offset (nextOffset); fields narrows each entry. Replay a call with api_history_replay (an invoking token).',
      inputSchema: HistoryInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      run(async (ctx) => {
        if (input.action === 'get') {
          if (input.id === undefined) return missing('id', input.action);
          return {
            method: 'GET',
            path: `/api-history/${segment(input.id)}`,
            query: { fields: fieldsQuery(input.fields) },
          };
        }
        if (input.action === 'compare') {
          if (input.a === undefined || input.b === undefined) return missing('a and b', input.action);
          return { method: 'GET', path: '/api-history/compare', query: { a: input.a, b: input.b } };
        }
        const { action: _a, id: _i, a: _x, b: _y, collection, fields, ...filters } = input;
        return {
          method: 'GET',
          path: '/api-history',
          query: {
            ...filters,
            ...(collection !== undefined ? { connection: await collectionId(ctx, owner, collection) } : {}),
            fields: fieldsQuery(fields),
          },
        };
      }),
  );

  // Inbound webhook receivers (ADR 0044), with `webhooks` in `API_VAULT_PROTOCOLS`. Creating one is
  // not offered: it carries or answers the signing secret, which a person configures at the sender.
  if (options.webhooks) {
    server.registerTool(
      'api_webhooks',
      {
        title: 'Inspect inbound webhook receivers of a REST collection',
        description: described(
          "List or read a collection's inbound webhook receivers, list the deliveries one received (metadata only: id, time, size), or delete a receiver and its deliveries. " +
            'create is always refused (credential_not_accepted): a receiver involves a signing secret, so the user creates it with the management API. Set dryRun: true to see a delete first.',
        ),
        inputSchema: WebhooksInput,
        annotations: MANAGE,
      },
      (input) =>
        run(async (ctx) => {
          // A receiver carries or answers its signing secret, which never passes through an agent.
          if (input.action === 'create') return credentialRefused();
          const base = `/connections/${segment(await collectionId(ctx, owner, input.collection))}/webhooks`;
          if (input.action === 'list') {
            return { method: 'GET', path: base, query: { limit: input.limit, offset: input.offset } };
          }
          if (input.receiver === undefined) return missing('receiver', input.action);
          const path = `${base}/${segment(input.receiver)}`;
          if (input.action === 'get') return { method: 'GET', path };
          if (input.action === 'deliveries') {
            return { method: 'GET', path: `${path}/deliveries`, query: { limit: input.limit, offset: input.offset } };
          }
          return { method: 'DELETE', path, query: { dryRun: input.dryRun ? true : undefined } };
        }),
    );
  }

  // The device route (ADR 0041), with `API_VAULT_DEVICE_ENABLED`. Deciding an enrollment and removing
  // a device are not actions: a person does both, from the console or with the management API.
  if (!options.devices) return;
  server.registerTool(
    'api_devices',
    {
      title: 'Manage devices and where a REST collection runs',
      description: described(
        'List or read your enrolled devices, or revoke one; read or set where a collection runs (get_route, set_route): the cloud, or one active device that resolves an AK Vault reference (akvault://NAME) locally. ' +
          'Setting a route quarantines every operation of the collection until a person approves it again from another client. ' +
          'Approving a device enrollment or removing a device is not offered here: the user does that in the console (approving with the code the device printed). Set dryRun: true to see a change first.',
      ),
      inputSchema: DevicesInput,
      annotations: MANAGE,
    },
    (input) =>
      run(async (ctx) => {
        const dryRun = input.dryRun ? true : undefined;
        if (input.action === 'list') return { method: 'GET', path: '/api-devices' };
        if (input.action === 'get_route' || input.action === 'set_route') {
          if (input.collection === undefined) return missing('collection', input.action);
          const path = `/connections/${segment(await collectionId(ctx, owner, input.collection))}/route`;
          if (input.action === 'get_route') return { method: 'GET', path };
          if (input.route === undefined) return missing('route', input.action);
          return { method: 'PUT', path, query: { dryRun }, body: input.route };
        }
        if (input.device === undefined) return missing('device', input.action);
        const path = `/api-devices/${segment(input.device)}`;
        if (input.action === 'get') return { method: 'GET', path };
        return { method: 'POST', path: `${path}/revoke`, query: { dryRun } };
      }),
  );
}
