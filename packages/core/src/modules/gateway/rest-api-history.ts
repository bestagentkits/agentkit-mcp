import type { Hono } from 'hono';
import {
  diffMetadata,
  diffValues,
  getHistory,
  type HistoryRow,
  historyView,
  openHistoryPayload,
  payloadSettingStatement,
  payloadsEnabled,
  searchHistory,
} from '../../apivault/history.js';
import {
  CAPPED_POLICY_SQL,
  collectionRules,
  type ModeLevel,
  modeOf,
  modeTarget,
  setModeStatements,
} from '../../apivault/policy.js';
import { createApiVaultStore, restConnectionGuard } from '../../apivault/store.js';
import { recordWithChange } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import { batchChanges } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import {
  CollectionModeBody,
  HistoryCompareQuery,
  HistoryEntry,
  HistorySearchQuery,
  HistorySettingsBody,
} from './api-history-schemas.js';

import { dryRunAnswer, dryRunParam } from './api-vault-dry-run.js';
import type { GatewayContext } from './context.js';
import { DEFAULT_API_HISTORY_RETENTION_DAYS, MAX_POLICIES_PER_OWNER } from './limits.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  fieldsParam,
  parseFields,
  readBody,
  refuseServicePrincipal,
  selectFields,
} from './rest-helpers.js';
import { budgetScope, capHolder } from './service-tenants.js';

/** The fields `fields=` may select from a history entry. */
export const HISTORY_FIELDS = Object.keys(HistoryEntry.shape);

/**
 * REST call history and collection policy (ADR 0036), mounted with `API_VAULT_ENABLED` behind the
 * management gate (`mcp:manage`; a change also needs a token without `mcp:invoke`). Every read is
 * the caller's own rows; a payload is opened only for a person signed in directly (the same rule as
 * an approval's arguments), and each such read is audited. Replay is not here: it invokes, which a
 * management token cannot, so it is the MCP tool `api_history_replay`.
 */
export function registerApiHistoryRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-history', async (c) => {
    const query = HistorySearchQuery.safeParse(c.req.query());
    if (!query.success) {
      return apiError(c, 400, 'invalid_request', `Invalid query: ${query.error.issues.map(issuePath).join(', ')}`);
    }
    const { limit, offset, fields: rawFields, ...filters } = query.data;
    const fields = rawFields === undefined ? null : parseFields(rawFields.split(','), HISTORY_FIELDS);
    if (fields === null && rawFields !== undefined && rawFields.trim() !== '') {
      return apiError(c, 400, 'invalid_request', `fields may name at most 32 of: ${HISTORY_FIELDS.join(', ')}`);
    }
    const page = await searchHistory(c.var.gateway.db, c.var.principal.subject, filterOf(filters), { limit, offset });
    return c.json({
      items: page.items.map((row) => selectFields(historyView(row), fields)),
      nextOffset: page.nextOffset,
    });
  });

  api.get('/api-history/compare', async (c) => {
    const query = HistoryCompareQuery.safeParse(c.req.query());
    if (!query.success) return apiError(c, 400, 'invalid_request', 'a and b must name two history entries');
    const { gateway, principal } = c.var;
    const owner = principal.subject;
    const [a, b] = await Promise.all([
      getHistory(gateway.db, owner, query.data.a),
      getHistory(gateway.db, owner, query.data.b),
    ]);
    if (!a || !b) return apiError(c, 404, 'not_found', 'No such history entry');
    const [viewA, viewB] = [historyView(a), historyView(b)];
    const readable = canDecideApprovals(principal) && a.payload !== null && b.payload !== null;
    const [payloadA, payloadB] = readable ? await Promise.all([openPayload(c, a), openPayload(c, b)]) : [null, null];
    return c.json({
      a: viewA,
      b: viewB,
      metadata: diffMetadata(viewA, viewB),
      payload: payloadA && payloadB ? diffValues(payloadA, payloadB) : null,
    });
  });

  api.get('/api-history/:id', async (c) => {
    const { gateway, principal } = c.var;
    const fields = fieldsParam(c, HISTORY_FIELDS);
    if (fields instanceof Response) return fields;
    const row = await getHistory(gateway.db, principal.subject, c.req.param('id'));
    if (!row) return apiError(c, 404, 'not_found', 'No such history entry');
    const readable = canDecideApprovals(principal);
    const payload = readable && row.payload !== null ? await openPayload(c, row) : null;
    return c.json({ entry: selectFields(historyView(row), fields), payload, payloadReadable: readable });
  });

  api.get('/connections/:id/history-settings', async (c) => {
    const connection = await restCollection(c);
    if (connection instanceof Response) return connection;
    return c.json(await settingsView(c.var.gateway, connection));
  });

  api.put('/connections/:id/history-settings', async (c) => {
    const connection = await restCollection(c);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await readBody(c, HistorySettingsBody);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    if (dryRun) {
      const current = await settingsView(gateway, connection);
      return dryRunAnswer(c, {
        action: 'gateway.api_vault.history.settings',
        effects: current.payloads === body.payloads ? [] : ['history_settings_changed'],
        preview: { before: current, after: { ...current, payloads: body.payloads } },
      });
    }
    // Committed with its audit record: who turned payload history on or off, and when.
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [payloadSettingStatement(gateway.db, connection.owner, connection.id, body.payloads, gateway.now())],
      event: {
        action: 'gateway.api_vault.history.settings',
        outcome: 'success',
        target: connection.id,
        detail: { payloads: body.payloads },
      },
      guard: restConnectionGuard(connection.owner, connection.id),
    });
    return c.json(await settingsView(gateway, connection));
  });

  api.get('/connections/:id/policy', async (c) => {
    const connection = await restCollection(c);
    if (connection instanceof Response) return connection;
    return c.json(await collectionPolicy(c.var.gateway, connection));
  });

  api.put('/connections/:id/policy', async (c) => {
    const action = 'gateway.policy.set_mode';
    const connection = await restCollection(c);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await readBody(c, CollectionModeBody);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    if (body.operation !== undefined && body.environment !== undefined) {
      return apiError(c, 400, 'invalid_request', 'Set the mode of an operation or of an environment, not both');
    }
    // As for policy rules: a service principal may tighten (Ask, Deny) but never allow.
    if (principal.kind === 'service' && body.mode === 'auto') {
      return refuseServicePrincipal(c, action, 'A service principal cannot set Auto; a person must grant it', {
        target: connection.id,
      });
    }
    const store = createApiVaultStore(gateway.db, gateway.now);
    let level: ModeLevel = 'connection';
    let name: string | undefined;
    if (body.operation !== undefined) {
      if (!(await store.getOperation(connection.owner, connection.id, body.operation))) {
        return apiError(c, 404, 'not_found', 'No such operation');
      }
      level = 'tool';
      name = body.operation;
    } else if (body.environment !== undefined) {
      if (!(await store.getEnvironment(connection.owner, connection.id, body.environment))) {
        return apiError(c, 404, 'not_found', 'No such environment');
      }
      level = 'environment';
      name = body.environment;
    }
    const target = modeTarget(level, connection.id, name);
    if (dryRun) {
      const current = await collectionPolicy(gateway, connection);
      const before =
        level === 'connection'
          ? current.collection
          : level === 'tool'
            ? current.operations.find((entry) => entry.name === name)?.mode
            : current.environments.find((entry) => entry.id === name)?.mode;
      return dryRunAnswer(c, {
        action,
        effects: before === body.mode ? [] : ['policy_changed'],
        preview: { level, target, before: before ?? 'inherit', after: body.mode },
      });
    }
    const scope = budgetScope(principal);
    const owner = connection.owner;
    // The cap counts every rule a person wrote except those this change replaces, so the delete and
    // the insert see the same count: a refused change removes nothing either.
    const guard = {
      sql: `${restConnectionGuard(owner, connection.id).sql} AND (SELECT COUNT(*) FROM policies
              WHERE (${scope.sql}) AND ${CAPPED_POLICY_SQL}
                AND NOT (owner = ? AND level = ? AND target = ? AND action = 'invoke')) < ?`,
      params: [
        ...restConnectionGuard(owner, connection.id).params,
        ...scope.params,
        owner,
        level,
        target,
        MAX_POLICIES_PER_OWNER,
      ],
    };
    const statements = setModeStatements(gateway.db, {
      owner,
      level,
      target,
      mode: body.mode,
      now: gateway.now(),
      guard,
    });
    const results = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements,
      event: {
        action,
        outcome: 'success',
        target: connection.id,
        detail: { level, policyTarget: target, mode: body.mode },
      },
      guard,
      before: true,
      applied: (done) => body.mode === 'inherit' || batchChanges(done[1]) > 0,
    });
    if (body.mode !== 'inherit' && batchChanges(results[1]) === 0) {
      await gateway.audit.record(principal, {
        action,
        outcome: 'denied',
        target: connection.id,
        detail: { reason: 'limit_reached' },
      });
      return apiError(
        c,
        409,
        'limit_reached',
        `${capHolder(principal)} ${MAX_POLICIES_PER_OWNER} policies, the most allowed; delete one first`,
      );
    }
    return c.json(await collectionPolicy(gateway, connection));
  });
}

function issuePath(issue: { path: PropertyKey[] }): string {
  return issue.path.map(String).join('.') || '(query)';
}

/** The search filters of a parsed query, renamed to the store's. */
export function filterOf(query: Omit<HistorySearchQuery, 'limit' | 'offset'>) {
  return {
    ...(query.connection !== undefined ? { connectionId: query.connection } : {}),
    ...(query.operation !== undefined ? { operation: query.operation } : {}),
    ...(query.environment !== undefined ? { environment: query.environment } : {}),
    ...(query.outcome !== undefined ? { outcome: query.outcome } : {}),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(query.agent !== undefined ? { agentId: query.agent } : {}),
    ...(query.caller !== undefined ? { caller: query.caller } : {}),
    ...(query.traceId !== undefined ? { traceId: query.traceId } : {}),
    ...(query.replayOf !== undefined ? { replayOf: query.replayOf } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
  };
}

/** Open a row's payload for the caller, auditing the read (ids only). */
async function openPayload(c: ApiContext, row: HistoryRow) {
  const { gateway, principal } = c.var;
  const payload = await openHistoryPayload(gateway.vault, row);
  if (payload) {
    await gateway.audit.record(principal, {
      action: 'gateway.api_vault.history.read_payload',
      outcome: 'success',
      target: row.id,
      detail: { connectionId: row.connection_id },
    });
  }
  return payload;
}

/** The owner's REST connection named by the route, or a 404 or 409 answer. */
async function restCollection(c: ApiContext): Promise<UpstreamConnection | Response> {
  const connection = await c.var.gateway.connections.get(c.var.principal.subject, c.req.param('id') ?? '');
  if (!connection) return apiError(c, 404, 'not_found', 'No such connection');
  if (connection.kind !== 'rest') {
    return apiError(c, 409, 'not_rest_connection', 'Policy modes and history belong to REST connections');
  }
  return connection;
}

async function settingsView(gateway: GatewayContext, connection: UpstreamConnection) {
  return {
    connectionId: connection.id,
    payloads: await payloadsEnabled(gateway.db, connection.owner, connection.id),
    retentionDays: gateway.config.apiVaultHistoryRetentionDays ?? DEFAULT_API_HISTORY_RETENTION_DAYS,
  };
}

/** The collection's modes at each level, from its `invoke` rules (three queries). */
export async function collectionPolicy(gateway: GatewayContext, connection: UpstreamConnection) {
  const store = createApiVaultStore(gateway.db, gateway.now);
  const [rules, operations, environments] = await Promise.all([
    collectionRules(gateway.db, connection.owner, connection.id),
    store.listOperations(connection.owner, connection.id),
    store.listEnvironments(connection.owner, connection.id),
  ]);
  const at = (level: string, target: string) => rules.filter((rule) => rule.level === level && rule.target === target);
  return {
    connectionId: connection.id,
    collection: modeOf(at('connection', connection.id)),
    environments: environments.map((environment) => ({
      id: environment.id,
      name: environment.name,
      mode: modeOf(at('environment', modeTarget('environment', connection.id, environment.id))),
    })),
    operations: operations.map((operation) => {
      const own = at('tool', modeTarget('tool', connection.id, operation.name));
      return {
        name: operation.name,
        risk: operation.risk,
        mode: modeOf(own),
        imported: own.length > 0 && own.every((rule) => rule.origin === 'import'),
      };
    }),
  };
}
