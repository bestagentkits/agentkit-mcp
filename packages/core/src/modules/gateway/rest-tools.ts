import type { Hono } from 'hono';
import * as z from 'zod/v4';
import type { Approver } from '../../apivault/edit-log.js';
import { AuditWriteError, durableCommit } from '../../audit/audit.js';
import { managedTools } from '../../catalog/managed-tools.js';
import { TOOL_RISKS } from '../../policy/risk.js';
import { SIGNIN_CONSOLE_CLIENT_ID } from '../../signin/config.js';
import { notFound, ownedConnection } from './rest-connections.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  pageParams,
  readBody,
  refuseServicePrincipal,
} from './rest-helpers.js';
import { refusedReview, reviewOperation } from './rest-operation-review.js';
import { runBudgetFor } from './run-budget.js';
import { toolDetail } from './views.js';

export const ToolPatch = z
  .object({
    enabled: z.boolean().optional(),
    approve: z.literal(true).optional(),
    /** The fingerprint the manager reviewed; required with `approve`. */
    fingerprint: z.string().max(80).optional(),
    /** Quarantine the tool now; approving the fingerprint you reviewed releases it. */
    quarantine: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (body) => body.enabled !== undefined || body.approve !== undefined || body.quarantine !== undefined,
    'nothing to update',
  )
  .refine((body) => !(body.approve && body.quarantine), 'approve and quarantine cannot be combined');

export const UPDATE_FAILURES = {
  not_found: [404, 'No such tool on this connection'],
  fingerprint_required: [400, 'Send the fingerprint you reviewed with approve'],
  fingerprint_mismatch: [409, 'The tool changed since you reviewed it; review the current definition'],
  separation_of_duties: [
    403,
    'This client changed what the REST operation sends since it was last approved, so it cannot approve it; a person must approve it from another client (for example the console)',
  ],
} as const;

export const CatalogQuery = z.object({
  q: z.string().trim().min(1).max(128).optional(),
  connectionId: z.string().min(1).max(64).optional(),
  kind: z.enum(['mcp', 'rest', 'database']).optional(),
  risk: z.enum(TOOL_RISKS).optional(),
  state: z.enum(['active', 'quarantined', 'stale']).optional(),
  limit: z
    .string()
    .regex(/^\d{1,2}$/)
    .transform(Number)
    .pipe(z.number().min(1).max(25))
    .default(20),
  offset: z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number)
    .default(0),
});

/** The refusal of a tool change; an approval by a client that edited the REST operation is audited too. */
async function refuseReview(
  c: ApiContext,
  connectionId: string,
  name: string,
  reason: keyof typeof UPDATE_FAILURES,
): Promise<Response> {
  const [status, message] = UPDATE_FAILURES[reason];
  if (reason !== 'separation_of_duties') return apiError(c, status, reason, message);
  await c.var.gateway.audit.record(c.var.principal, {
    action: 'gateway.tool.update',
    outcome: 'denied',
    target: `${connectionId}/${name.slice(0, 128)}`,
    detail: { reason, approved: false },
  });
  return apiError(c, status, reason, message);
}

/** The most operations one bulk approval takes, to stay within one request's database budget. */
export const BULK_APPROVE_MAX = 25;

export const ToolBulk = z
  .object({
    /** Turn the listed operations on or off. */
    enabled: z.boolean(),
    tools: z
      .array(
        z
          .object({
            name: z.string().min(1).max(128),
            /** With `enabled: true`: the reviewed fingerprint of one still waiting for approval. */
            fingerprint: z.string().min(1).max(80).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(BULK_APPROVE_MAX),
  })
  .strict();

/** Worst-case D1 queries of one approval, to size a bulk request to the deployment's budget. */
const APPROVAL_QUERIES = 15;

/**
 * Who asks to approve. The console client (the built-in sign-in's, or `CONSOLE_OAUTH_CLIENT_ID`)
 * counts only for a person signed in directly, never a delegated actor (ADR 0083).
 */
export function approverOf(c: ApiContext): Approver {
  const { gateway, principal } = c.var;
  const { config } = gateway;
  const consoleClientId = config.signin ? SIGNIN_CONSOLE_CLIENT_ID : config.consoleOAuthClientId;
  return {
    subject: principal.subject,
    clientId: principal.clientId,
    ...(principal.kind === 'user' && consoleClientId ? { consoleClientId } : {}),
  };
}

/** Catalog routes; mounted behind the `mcp:manage` gate, owner-scoped. */
export function registerToolRoutes(api: Hono<ApiEnv>): void {
  api.get('/tools', async (c) => {
    const query = CatalogQuery.safeParse(c.req.query());
    if (!query.success)
      return apiError(
        c,
        400,
        'invalid_request',
        'Invalid tool filters. Use 1–128 search characters, a known risk or state, limit 1–25 and a non-negative offset.',
      );
    const { items, nextOffset } = await managedTools(c.var.gateway.db, c.var.principal.subject, query.data);
    return c.json({ items: items.map(({ tool, ...source }) => ({ ...toolDetail(tool), ...source })), nextOffset });
  });

  api.get('/connections/:id/tools', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const { items, nextOffset } = await c.var.gateway.catalog.list(c.var.principal.subject, connection.id, page);
    return c.json({ items: items.map(toolDetail), nextOffset });
  });

  // Turn many REST operations on or off in one `api_mutation` charge. Turning on one that waits
  // for approval is that approval, with the PATCH's own fingerprint check, editor check and audit.
  api.post('/connections/:id/tools/bulk', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, ToolBulk);
    if (body instanceof Response) return body;
    const approves = body.enabled && body.tools.some((tool) => tool.fingerprint !== undefined);
    if (approves && principal.kind === 'service') {
      return refuseServicePrincipal(
        c,
        'gateway.tool.update',
        'A service principal cannot approve tool definitions; a person must review and approve them',
        { target: c.req.param('id') },
      );
    }
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    if (connection.kind !== 'rest') {
      return apiError(c, 400, 'invalid_request', 'Bulk changes are for REST collections only');
    }
    const approver = approverOf(c);
    // A long-lived process (Node) has no per-request ceiling; a Worker has its plan's, also when it
    // has a background runner.
    const budget = gateway.longLived
      ? Number.POSITIVE_INFINITY
      : runBudgetFor(gateway.config.scheduledRunBudget).queries;
    const cap = Math.max(1, Math.floor(budget / APPROVAL_QUERIES));
    const changed: string[] = [];
    const failed: { name: string; error: string }[] = [];
    // The same refusal evidence as the single approval, so bulk is no quieter way to try.
    const refuse = async (name: string, reason: keyof typeof UPDATE_FAILURES) => {
      await refuseReview(c, connection.id, name, reason);
      failed.push({ name, error: reason });
    };
    const change = async (tool: (typeof body.tools)[number]) => {
      const { name } = tool;
      const fingerprint = body.enabled ? tool.fingerprint : undefined;
      const review =
        fingerprint === undefined ? null : await reviewOperation(c, connection, name, fingerprint, approver);
      if (review && !review.ok) {
        await refuse(name, review.reason);
        return;
      }
      const result = await gateway.catalog.update(
        principal.subject,
        connection.id,
        name,
        {
          enabled: body.enabled,
          ...(review?.ok ? { approve: true, expectedFingerprint: fingerprint as string, ...review.patch } : {}),
        },
        durableCommit(gateway.db, gateway.audit, principal, {
          action: 'gateway.tool.update',
          outcome: 'success',
          target: `${connection.id}/${name}`,
          detail: { enabled: body.enabled, approved: review !== null },
        }),
      );
      if (result.ok) changed.push(name);
      else {
        await refuse(
          name,
          result.reason === 'guard_failed' ? await refusedReview(c, connection, name, approver) : result.reason,
        );
      }
    };
    const batch = body.tools.slice(0, cap);
    for (const [index, tool] of batch.entries()) {
      try {
        await change(tool);
      } catch (error) {
        // Before anything committed, the failure answers for the whole request. After that, say
        // what was applied rather than "nothing was".
        if (changed.length === 0 || !(error instanceof AuditWriteError)) throw error;
        failed.push(...batch.slice(index).map((rest) => ({ name: rest.name, error: 'audit_unavailable' })));
        break;
      }
    }
    return c.json({ changed, failed, deferred: body.tools.slice(cap).map((tool) => tool.name) });
  });

  api.patch('/connections/:id/tools/:name', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, ToolPatch);
    if (body instanceof Response) return body;
    if (body.approve) {
      if (principal.kind === 'service') {
        return refuseServicePrincipal(
          c,
          'gateway.tool.update',
          'A service principal cannot approve tool definitions; a person must review and approve them',
          { target: `${c.req.param('id')}/${c.req.param('name').slice(0, 128)}` },
        );
      }
      if (body.fingerprint === undefined) {
        const [status, message] = UPDATE_FAILURES.fingerprint_required;
        return apiError(c, status, 'fingerprint_required', message);
      }
    }
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const name = c.req.param('name');
    // A REST operation is its editors' own text (ADR 0033, "Rights"): a client that changed what it
    // sends since the last approval cannot approve it, so one token can never both define and approve a
    // request. The same person through another client can: another person's edit (a workspace editor's,
    // ADR 0039) through a client of the same id is not this approver's own.
    const approver = approverOf(c);
    const review =
      body.approve && connection.kind === 'rest'
        ? await reviewOperation(c, connection, name, body.fingerprint as string, approver)
        : null;
    if (review && !review.ok) return refuseReview(c, connection.id, name, review.reason);
    // The change commits with its audit row (fail closed); a patch that changes nothing records none.
    const result = await gateway.catalog.update(
      principal.subject,
      connection.id,
      name,
      {
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.approve ? { approve: true } : {}),
        ...(body.fingerprint !== undefined ? { expectedFingerprint: body.fingerprint } : {}),
        ...(body.quarantine ? { quarantine: true } : {}),
        ...(review?.ok ? review.patch : {}),
      },
      durableCommit(gateway.db, gateway.audit, principal, {
        action: 'gateway.tool.update',
        outcome: 'success',
        target: `${connection.id}/${name}`,
        detail: { approved: !!body.approve, ...(body.quarantine ? { quarantined: true } : {}) },
      }),
    );
    if (!result.ok) {
      const reason =
        result.reason === 'guard_failed' ? await refusedReview(c, connection, name, approver) : result.reason;
      return refuseReview(c, connection.id, name, reason);
    }
    return c.json({ tool: toolDetail(result.tool) });
  });
}
