import type { Hono } from 'hono';
import { FunctionCreateBody, FunctionVersionBody } from '../../functions/model.js';
import { createFunctionStore, type StoredFunction } from '../../functions/store.js';
import { dryRunParam } from './api-vault-dry-run.js';
import {
  FunctionDecisionBody,
  FunctionDraftTestBody,
  FunctionRestoreBody,
  FunctionRollbackBody,
  FunctionTestBody,
} from './function-schemas.js';
import {
  decideVersion,
  definitionOf,
  deleteFunction,
  diffVersions,
  functionView,
  type Refusal,
  rollbackTo,
  type SaveResult,
  saveVersion,
  versionView,
} from './function-service.js';
import { testRun } from './function-test-run.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  fieldsParam,
  pageParams,
  readBody,
  selectFields,
} from './rest-helpers.js';

/** Fields `?fields=` may select on a function and on a version. */
const FUNCTION_FIELDS = ['id', 'name', 'latestVersion', 'current', 'createdAt', 'updatedAt'] as const;
const VERSION_FIELDS = [
  'functionId',
  'version',
  'major',
  'status',
  'origin',
  'language',
  'description',
  'digest',
  'inputSchema',
  'outputSchema',
  'signature',
  'tools',
  'timeoutMs',
  'maxToolCalls',
  'sourceBytes',
  'restoredFrom',
  'authorClientId',
  'createdAt',
  'decidedAt',
  'decidedByClientId',
  'approval',
] as const;

function refused(c: ApiContext, result: Refusal): Response {
  return c.json({ error: result.code, message: result.message, ...(result.details ?? {}) }, result.status);
}

/** The approval route of a version, as a save names it for the reviewer. */
const approveRoute = (id: string, version: number) => `POST /api/v1/functions/${id}/versions/${version}/approve`;

async function answerSave(c: ApiContext, result: SaveResult, status: 200 | 201): Promise<Response> {
  if (!result.ok) return refused(c, result);
  if (result.dryRun) {
    const { ok: _ok, ...body } = result;
    return c.json(body);
  }
  const store = createFunctionStore(c.var.gateway.db, c.var.gateway.now);
  const current = await store.latestApproved(c.var.principal.subject, result.fn.id);
  return c.json(
    {
      function: functionView(result.fn, current),
      version: versionView(result.fn.name, result.version),
      compatibility: result.compatibility,
      review:
        result.version.status === 'proposed'
          ? { approve: approveRoute(result.fn.id, result.version.version), digest: result.version.digest }
          : null,
    },
    status,
  );
}

/** The `:version` path parameter as a version number, or null. */
function versionParam(c: ApiContext): number | null {
  const raw = c.req.param('version') ?? '';
  return /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null;
}

/**
 * Reusable function routes (ADR 0043), mounted behind the `mcp:manage` gate only with
 * `GATEWAY_FUNCTIONS_ENABLED`. Owner-scoped; changes need a token without `mcp:invoke` (separation
 * of duties, the `api_mutation` limit) and commit with their audit record. A function is named by id
 * or name. Calls run over MCP (`mcp_call_function`, `mcp:invoke`), never here: a test run here
 * evaluates the source with a broker that sends nothing.
 */
export function registerFunctionRoutes(api: Hono<ApiEnv>): void {
  /** The function the `:id` parameter names, or the 404 answer. */
  const loadFunction = async (c: ApiContext): Promise<StoredFunction | Response> => {
    const fn = await createFunctionStore(c.var.gateway.db, c.var.gateway.now).get(
      c.var.principal.subject,
      c.req.param('id') ?? '',
    );
    return fn ?? apiError(c, 404, 'not_found', 'No such function');
  };

  api.get('/functions', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, FUNCTION_FIELDS);
    if (fields instanceof Response) return fields;
    const store = createFunctionStore(c.var.gateway.db, c.var.gateway.now);
    const listed = await store.list(c.var.principal.subject, page);
    return c.json({
      items: listed.items.map(({ fn, current }) => selectFields(functionView(fn, current), fields)),
      total: listed.total,
      nextOffset: page.offset + listed.items.length < listed.total ? page.offset + listed.items.length : null,
    });
  });

  api.post('/functions', async (c) => {
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await readBody(c, FunctionCreateBody);
    if (body instanceof Response) return body;
    const { name, ...definition } = body;
    const result = await saveVersion(c.var.gateway, c.var.principal, {
      fn: null,
      name,
      body: definition,
      origin: 'management',
      action: 'gateway.function.add',
      dryRun,
    });
    return answerSave(c, result, 201);
  });

  api.post('/functions/test', async (c) => {
    const body = await readBody(c, FunctionDraftTestBody);
    if (body instanceof Response) return body;
    const { input, stubs, ...definition } = body;
    return testRun(c, null, definition, input, stubs);
  });

  api.get('/functions/:id', async (c) => {
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const fields = fieldsParam(c, FUNCTION_FIELDS);
    if (fields instanceof Response) return fields;
    const current = await createFunctionStore(c.var.gateway.db, c.var.gateway.now).latestApproved(
      c.var.principal.subject,
      fn.id,
    );
    return c.json({ function: selectFields(functionView(fn, current), fields) });
  });

  api.delete('/functions/:id', async (c) => {
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const result = await deleteFunction(c.var.gateway, c.var.principal, fn, dryRun);
    if (dryRun) {
      return c.json({
        dryRun: true,
        action: 'gateway.function.remove',
        diff: null,
        effects: result.effects,
        preview: { function: fn.name },
      });
    }
    return c.body(null, 204);
  });

  api.get('/functions/:id/versions', async (c) => {
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, VERSION_FIELDS);
    if (fields instanceof Response) return fields;
    const listed = await createFunctionStore(c.var.gateway.db, c.var.gateway.now).versions(
      c.var.principal.subject,
      fn.id,
      page,
    );
    return c.json({
      items: listed.items.map((version) => selectFields(versionView(fn.name, version), fields)),
      total: listed.total,
      nextOffset: page.offset + listed.items.length < listed.total ? page.offset + listed.items.length : null,
    });
  });

  api.post('/functions/:id/versions', async (c) => {
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const body = await readBody(c, FunctionVersionBody);
    if (body instanceof Response) return body;
    const result = await saveVersion(c.var.gateway, c.var.principal, {
      fn,
      body,
      origin: 'management',
      action: 'gateway.function.save',
      dryRun,
    });
    return answerSave(c, result, 201);
  });

  api.get('/functions/:id/versions/:version', async (c) => {
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const number = versionParam(c);
    const version =
      number === null
        ? null
        : await createFunctionStore(c.var.gateway.db, c.var.gateway.now).version(
            c.var.principal.subject,
            fn.id,
            number,
          );
    if (!version) return apiError(c, 404, 'not_found', 'No such version');
    return c.json({ version: versionView(fn.name, version, true) });
  });

  for (const decision of ['approve', 'reject'] as const) {
    api.post(`/functions/:id/versions/:version/${decision}`, async (c) => {
      const dryRun = dryRunParam(c);
      if (dryRun instanceof Response) return dryRun;
      const fn = await loadFunction(c);
      if (fn instanceof Response) return fn;
      const number = versionParam(c);
      if (number === null) return apiError(c, 404, 'not_found', 'No such version');
      const body = await readBody(c, FunctionDecisionBody);
      if (body instanceof Response) return body;
      const result = await decideVersion(
        c.var.gateway,
        c.var.principal,
        fn,
        number,
        decision === 'approve' ? 'approved' : 'rejected',
        body.digest,
        dryRun,
      );
      if (!result.ok) return refused(c, result);
      if ('dryRun' in result) {
        return c.json({
          dryRun: true,
          action: `gateway.function.${decision}`,
          diff: null,
          effects: result.effects,
          preview: result.preview,
        });
      }
      return c.json({ version: versionView(fn.name, result.version) });
    });
  }

  api.post('/functions/:id/versions/:version/restore', async (c) => {
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const number = versionParam(c);
    const store = createFunctionStore(c.var.gateway.db, c.var.gateway.now);
    const earlier = number === null ? null : await store.version(c.var.principal.subject, fn.id, number);
    if (!earlier) return apiError(c, 404, 'not_found', 'No such version');
    const body = await readBody(c, FunctionRestoreBody);
    if (body instanceof Response) return body;
    const result = await saveVersion(c.var.gateway, c.var.principal, {
      fn,
      body: { ...definitionOf(earlier), ...body },
      origin: 'management',
      action: 'gateway.function.restore',
      restoredFrom: earlier.version,
      dryRun,
    });
    return answerSave(c, result, 201);
  });

  api.post('/functions/:id/versions/:version/test', async (c) => {
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const number = versionParam(c);
    const version =
      number === null
        ? null
        : await createFunctionStore(c.var.gateway.db, c.var.gateway.now).version(
            c.var.principal.subject,
            fn.id,
            number,
          );
    if (!version) return apiError(c, 404, 'not_found', 'No such version');
    const body = await readBody(c, FunctionTestBody);
    if (body instanceof Response) return body;
    return testRun(c, { fn, version }, definitionOf(version), body.input, body.stubs);
  });

  api.get('/functions/:id/diff', async (c) => {
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const parse = (raw: string | undefined) => (raw !== undefined && /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null);
    const from = parse(c.req.query('from'));
    const to = parse(c.req.query('to'));
    if (from === null || to === null) {
      return apiError(c, 400, 'invalid_request', 'from and to must name version numbers');
    }
    const store = createFunctionStore(c.var.gateway.db, c.var.gateway.now);
    const [before, after] = await Promise.all([
      store.version(c.var.principal.subject, fn.id, from),
      store.version(c.var.principal.subject, fn.id, to),
    ]);
    if (!before || !after) return apiError(c, 404, 'not_found', 'No such version');
    return c.json(diffVersions(before, after));
  });

  api.post('/functions/:id/rollback', async (c) => {
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const fn = await loadFunction(c);
    if (fn instanceof Response) return fn;
    const body = await readBody(c, FunctionRollbackBody);
    if (body instanceof Response) return body;
    const result = await rollbackTo(c.var.gateway, c.var.principal, fn, body.version, dryRun);
    if (!result.ok) return refused(c, result);
    const { ok: _ok, ...answer } = result;
    return c.json(answer);
  });
}
