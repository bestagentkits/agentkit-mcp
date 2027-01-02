import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { keyFits, originOf, sameHost } from '../../apivault/key-host.js';
import type { RestEnvironment } from '../../apivault/model.js';
import type { ApiProtocol } from '../../apivault/protocols/protocol-flags.js';
import { parseRestCredential } from '../../apivault/rest-credential.js';
import { connectionSecretRef, createApiVaultStore } from '../../apivault/store.js';
import { federationLive } from '../../apps/apps-federation.js';
import { durableCommit, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import {
  approvePendingStatement,
  countPendingCatalogItems,
  countUnheldCatalogRows,
  holdConnectionStatements,
} from '../../catalog/catalog-items.js';
import { resetRefreshFailures } from '../../catalog/refresh-state.js';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import { ConnectionView } from '../../openapi/schemas.js';
import type { SqlStatement } from '../../store/sql.js';
import { traceOf } from '../../telemetry/tracer.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { ConnectionStoreError } from '../../upstream/connection-model.js';
import { CredentialError, parseCredential, type UpstreamCredential } from '../../upstream/credential.js';
import { duplicateBuildWithAkWarning } from '../build-with-ak/legacy-endpoint.js';
import { dryRunAnswer, dryRunParam } from './api-vault-dry-run.js';
import { ShownBaseUrl } from './api-vault-schemas.js';
import { connectionHealth } from './connection-health.js';
import type { GatewayContext } from './context.js';
import { validRunnerCredential } from './database.js';
import { forgetDatabaseRecords } from './database-records.js';
import { DIRECT_DATABASE_URL } from './database-runtime.js';
import { countConnections, MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import { forgetConnectionStatements } from './response-cache-store.js';
import {
  connectionPlacementMoves,
  createRestConnection,
  type DecidedOn,
  ENVIRONMENT_CHANGED,
  editorOf,
  HOST_CHANGED,
} from './rest-api-vault.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  dryRunMarker,
  fieldsParam,
  pageParams,
  paginate,
  parseBody,
  refuseServicePrincipal,
  selectFields,
  validateBody,
} from './rest-helpers.js';
import { budgetScope, capHolder } from './service-tenants.js';
import {
  auditRefresh,
  describeFailure,
  isRenewalBusy,
  type OpFailure,
  RENEWAL_BUSY_RETRY_AFTER_S,
  type RefreshOutcome,
  refreshConnection,
  revokeConnectionGrant,
  testUpstream,
} from './upstream-ops.js';
import { connectionView } from './views.js';

/** The fields `fields=` may select from a connection. */
export const CONNECTION_FIELDS = Object.keys(ConnectionView.shape);

export const NewConnectionBody = z
  .object({
    kind: z.literal('database').optional().describe('A registered AgentKit database runner'),
    name: z.string().max(32),
    url: z.string().max(2048),
    // Validated by parseCredential; kept opaque here so schema errors never echo values.
    credential: z.unknown().default({ type: 'none' }),
  })
  .strict();
export const ConnectionPatch = z
  .object({
    enabled: z.boolean().optional(),
    // The owner vouches for the upstream's tool annotations (they then count as known reads).
    trustAnnotations: z.boolean().optional(),
    // New resources, resource templates and prompts of this upstream are served without approval.
    autoApproveContent: z.boolean().optional(),
    // The owner opts the upstream into MCP Apps view federation (ADR 0026); effective only with the instance flag.
    appsFederation: z.boolean().optional(),
    // Replaces the stored credential; validated by parseCredential like POST, never echoed.
    credential: z.unknown().optional(),
    baseUrl: ShownBaseUrl,
  })
  .strict()
  .refine(
    (body) =>
      body.enabled !== undefined ||
      body.trustAnnotations !== undefined ||
      body.autoApproveContent !== undefined ||
      body.appsFederation !== undefined ||
      body.credential !== undefined,
    'nothing to update',
  );

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export async function ownedConnection(c: ApiContext) {
  const { gateway, principal } = c.var;
  return gateway.connections.get(principal.subject, c.req.param('id') ?? '');
}

export const notFound = (c: ApiContext) => apiError(c, 404, 'not_found', 'No such connection');

/** Answer a refused connection change and audit it with the error code only, never submitted values. */
async function refuse(
  c: ApiContext,
  action: string,
  refusal: { status: ContentfulStatusCode; error: string; message: string },
  target?: string,
): Promise<Response> {
  await c.var.gateway.audit.record(c.var.principal, {
    action,
    outcome: 'denied',
    ...(target !== undefined ? { target } : {}),
    detail: { reason: refusal.error, ...dryRunMarker(c) },
  });
  return apiError(c, refusal.status, refusal.error, refusal.message);
}

/**
 * A credential from a request body, or the refusal to send back. With `API_VAULT_ENABLED` the
 * `bearer` and `basic` conveniences are accepted too; each is stored as an `api_key` credential.
 */
function credentialFrom(
  raw: unknown,
  rest: false | { protocols: readonly ApiProtocol[] } = false,
): UpstreamCredential | { status: 400; error: string; message: string } {
  try {
    return rest ? parseRestCredential(raw, rest.protocols) : parseCredential(raw);
  } catch (error) {
    if (error instanceof CredentialError) return { status: 400, error: error.code, message: error.message };
    throw error;
  }
}

type TestOutcome =
  | { ok: true; connection: UpstreamConnection }
  | { ok: false; connection: UpstreamConnection; error: OpFailure };

/** Record the exact failure code and message on the connection. */
async function noteFailure(gateway: GatewayContext, connection: UpstreamConnection, error: OpFailure) {
  const patch = { lastErrorCode: error.code, lastError: error.message };
  return (await gateway.connections.update(connection.owner, connection.id, patch)) ?? connection;
}

/**
 * Run an upstream operation; when it fails with `auth_required` on an `oauth` connection, renew the
 * grant once and retry. A 401 is answered before the upstream acts, so retrying is safe. When the
 * authorization server refuses the renewal for good, its reason replaces the upstream's 401.
 *
 * `by` is whose request this is: the store records a renewal it causes as `gateway.connection.renew`
 * (security retention), apart from the caller's own audit row.
 */
export async function withRenewal<T extends TestOutcome | RefreshOutcome>(
  gateway: GatewayContext,
  connection: UpstreamConnection,
  run: (connection: UpstreamConnection) => Promise<T>,
  by?: Principal,
): Promise<T> {
  let outcome = await run(connection);
  if (!outcome.ok && outcome.error.code === 'auth_required' && connection.authType === 'oauth') {
    const renewal = await gateway.connections.refreshOAuth(connection.owner, connection.id, by);
    if (renewal.renewed) outcome = await run(outcome.connection);
    else if (renewal.failure?.code === 'auth_required' || renewal.failure?.code === 'renewal_busy') {
      outcome = { ...outcome, error: describeFailure(renewal.failure) };
    }
  }
  // Another runtime renewing the grant is not the connection's error: nothing is recorded.
  if (!outcome.ok && !isRenewalBusy(outcome.error))
    return { ...outcome, connection: await noteFailure(gateway, outcome.connection, outcome.error) };
  return outcome;
}

/**
 * Non-blocking notes on a connection, present only when there is one: today, that it duplicates
 * the tools a first-party module already serves.
 */
export function connectionWarnings(gateway: GatewayContext, connection: UpstreamConnection): { warnings?: string[] } {
  const duplicate = duplicateBuildWithAkWarning(gateway.config, connection.url, connection.id);
  return duplicate ? { warnings: [duplicate] } : {};
}

/**
 * The warning that replacing a REST connection's credential, which binds it to the host of its active
 * environment (ADR 0034), leaves other environments that sent the old one without a credential.
 */
async function environmentsLosingKey(
  gateway: GatewayContext,
  connection: UpstreamConnection,
  active: RestEnvironment | null,
): Promise<string | null> {
  const environments = await createApiVaultStore(gateway.db, gateway.now).listEnvironments(
    connection.owner,
    connection.id,
  );
  const names = environments
    .filter(
      (environment) =>
        environment.secretRef === connectionSecretRef(connection.id) &&
        keyFits(environment.keyOrigins, environment.baseUrl) &&
        !(active && sameHost(active.baseUrl, environment.baseUrl)),
    )
    .map((environment) => `"${environment.name}"`);
  return names.length === 0
    ? null
    : `The new credential goes only to ${active ? originOf(active.baseUrl) : 'no host yet'}; set a credential of its own for environment ${names.join(', ')}, which goes to another host`;
}

/** Test the connection with its stored credential and, when that works, refresh its catalog. */
async function testAndRefresh(c: ApiContext, connection: UpstreamConnection) {
  const { gateway, principal } = c.var;
  const trace = traceOf(c.req.raw);
  const warnings = connectionWarnings(gateway, connection);
  const test = await withRenewal(
    gateway,
    connection,
    (current) => testUpstream(gateway, current, trace, principal),
    principal,
  );
  if (!test.ok) return { connection: connectionView(test.connection), error: test.error, ...warnings };
  const refreshed = await refreshConnection(gateway, test.connection, { trace, renewedBy: principal });
  await auditRefresh(gateway, principal, refreshed);
  return refreshed.ok
    ? { connection: connectionView(refreshed.connection), catalog: refreshed.summary, ...warnings }
    : { connection: connectionView(refreshed.connection), error: refreshed.error, ...warnings };
}

/** Connection routes; mounted behind the `mcp:manage` gate, owner-scoped. */
export function registerConnectionRoutes(api: Hono<ApiEnv>): void {
  api.post('/connections', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.add';
    const raw = await parseBody(c, z.unknown());
    if (!raw.ok) return refuse(c, action, raw);
    // A REST connection (ADR 0033) only while the operator turned them on; otherwise `kind` is an
    // unknown field, refused exactly as before.
    if (gateway.config.apiVaultEnabled && isObject(raw.data) && 'kind' in raw.data) {
      if (raw.data.kind === 'rest') return createRestConnection(c, raw.data);
      if (raw.data.kind === 'mcp') {
        const { kind: _mcp, ...rest } = raw.data;
        raw.data = rest;
      }
    }
    // A dry run is offered for REST collections only; an MCP connection is tested when it is added.
    if (c.req.query('dryRun') !== undefined) {
      return refuse(c, action, {
        status: 400,
        error: 'invalid_request',
        message: 'dryRun applies to REST collections (kind: "rest") only',
      });
    }
    const body = validateBody(NewConnectionBody, raw.data);
    if (!body.ok) return refuse(c, action, body);
    const scope = budgetScope(principal);
    if ((await countConnections(gateway.db, scope)) >= MAX_CONNECTIONS_PER_OWNER) {
      return refuse(c, action, {
        status: 409,
        error: 'limit_reached',
        message: `${capHolder(principal)} ${MAX_CONNECTIONS_PER_OWNER} connections, the most allowed; delete one first`,
      });
    }
    try {
      await assertPublicDestination(body.data.url, gateway.destinationPolicy);
    } catch (error) {
      if (error instanceof SafeFetchError) {
        return refuse(c, action, { status: 400, error: error.code, message: error.message });
      }
      throw error;
    }
    const credential = credentialFrom(body.data.credential);
    if ('error' in credential) return refuse(c, action, credential);
    if (body.data.kind === 'database') {
      const url = URL.parse(body.data.url);
      if (
        !url ||
        url.href === DIRECT_DATABASE_URL ||
        !validRunnerCredential(credential) ||
        url.protocol !== 'https:' ||
        url.search ||
        url.hash ||
        url.username ||
        url.password
      ) {
        return refuse(c, action, {
          status: 400,
          error: 'invalid_request',
          message:
            'Use the HTTPS runner endpoint without query parameters and a bearer grant in the Authorization header.',
        });
      }
    }
    let created: UpstreamConnection;
    try {
      created = await gateway.connections.add(
        principal.subject,
        { name: body.data.name, url: body.data.url, credential, ...(body.data.kind ? { kind: body.data.kind } : {}) },
        scope,
      );
    } catch (error) {
      if (error instanceof ConnectionStoreError) {
        const status = error.code === 'name_taken' || error.code === 'limit_reached' ? 409 : 400;
        return refuse(c, action, { status, error: error.code, message: error.message });
      }
      throw error;
    }
    await gateway.audit.record(principal, { action, outcome: 'success', target: created.id });
    return c.json(await testAndRefresh(c, created), 201);
  });

  api.get('/connections', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, CONNECTION_FIELDS);
    if (fields instanceof Response) return fields;
    const kind = c.req.query('kind');
    if (kind !== undefined && kind !== 'mcp' && kind !== 'rest' && kind !== 'database') {
      return apiError(c, 400, 'invalid_request', 'kind must be "mcp", "database" or "rest"');
    }
    const listed = await c.var.gateway.connections.list(c.var.principal.subject);
    const all = kind === undefined ? listed : listed.filter((connection) => connection.kind === kind);
    const { items, nextOffset } = paginate(all, page);
    return c.json({
      items: items.map((connection) => selectFields(connectionView(connection), fields)),
      total: all.length,
      nextOffset,
    });
  });

  api.get('/connections/:id', async (c) => {
    const fields = fieldsParam(c, CONNECTION_FIELDS);
    if (fields instanceof Response) return fields;
    const connection = await ownedConnection(c);
    return connection ? c.json({ connection: selectFields(connectionView(connection), fields) }) : notFound(c);
  });

  api.patch('/connections/:id', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.update';
    const id = c.req.param('id');
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await parseBody(c, ConnectionPatch);
    if (!body.ok) return refuse(c, action, body, id);
    // Vouching for an upstream is a human review; turning either flag off stays open to everyone.
    if (
      principal.kind === 'service' &&
      (body.data.trustAnnotations === true || body.data.autoApproveContent === true)
    ) {
      return refuseServicePrincipal(
        c,
        action,
        'A service principal cannot set trustAnnotations or autoApproveContent; a person must vouch for the upstream',
        { target: id },
      );
    }
    // Serving an upstream's views to a host is the owner's choice; turning it off stays open.
    if (principal.kind === 'service' && body.data.appsFederation === true) {
      return refuseServicePrincipal(
        c,
        action,
        'A service principal cannot turn on appsFederation; a person must opt the upstream into MCP Apps views',
        { target: id },
      );
    }
    let credential: UpstreamCredential | undefined;
    if (body.data.credential !== undefined) {
      const parsed = credentialFrom(
        body.data.credential,
        gateway.config.apiVaultEnabled ? { protocols: gateway.config.apiVaultProtocols } : false,
      );
      if ('error' in parsed) return refuse(c, action, parsed, id);
      credential = parsed;
    }
    const missing = { status: 404, error: 'not_found', message: 'No such connection' } as const;
    let connection = await gateway.connections.get(principal.subject, id);
    if (!connection) return refuse(c, action, missing, id);
    const { enabled, trustAnnotations, autoApproveContent, appsFederation, baseUrl } = body.data;
    if (
      connection.kind === 'database' &&
      ((credential && (connection.url === DIRECT_DATABASE_URL || !validRunnerCredential(credential))) ||
        appsFederation ||
        autoApproveContent ||
        trustAnnotations ||
        baseUrl)
    ) {
      return refuse(
        c,
        action,
        {
          status: 400,
          error: 'invalid_request',
          message:
            'Database runners accept only explicit tool review, an Authorization bearer grant and a fixed endpoint.',
        },
        id,
      );
    }
    // A REST connection's credential is entered for the host of its active environment (ADR 0034).
    const placement =
      credential && connection.kind === 'rest'
        ? await connectionPlacementMoves(gateway, createApiVaultStore(gateway.db, gateway.now), connection, credential)
        : null;
    const goesTo = placement ? placement.active?.baseUrl : connection.url;
    if (credential && baseUrl !== undefined && !(goesTo !== undefined && sameHost(baseUrl, goesTo))) {
      return refuse(c, action, HOST_CHANGED, id);
    }
    const losing = placement ? await environmentsLosingKey(gateway, connection, placement.active) : null;
    if (dryRun) {
      const changes = { enabled, trustAnnotations, autoApproveContent, appsFederation };
      const changed = Object.fromEntries(
        Object.entries(changes).filter(
          ([key, value]) => value !== undefined && value !== connection?.[key as keyof typeof changes],
        ),
      );
      return dryRunAnswer(c, {
        action,
        effects: [
          ...(Object.keys(changed).length > 0 ? (['connection_updated'] as const) : []),
          ...(credential ? (['credential_sealed', 'approvals_voided', 'catalog_rebuilt'] as const) : []),
        ],
        preview: {
          connection: { ...connectionView(connection), ...changed },
          ...(credential ? { authType: credential.type } : {}),
          ...(losing ? { warnings: [losing] } : {}),
        },
      });
    }
    const statements: SqlStatement[] = [];
    if (
      enabled !== undefined ||
      trustAnnotations !== undefined ||
      autoApproveContent !== undefined ||
      appsFederation !== undefined
    ) {
      statements.push(
        gateway.connections.updateStatement(principal.subject, id, {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(trustAnnotations !== undefined ? { trustAnnotations } : {}),
          ...(autoApproveContent !== undefined ? { autoApproveContent } : {}),
          ...(appsFederation !== undefined ? { appsFederation } : {}),
        }),
      );
    }
    // Opting out withdraws every view link at once, before the refresh below recomputes the
    // fingerprints (so no link outlives the setting, even when that refresh fails).
    const federationChanged = appsFederation !== undefined && appsFederation !== connection.appsFederation;
    if (appsFederation === false && federationChanged) {
      statements.push(
        gateway.db
          .prepare(
            'UPDATE catalog_tools SET ui_view = NULL, ui_base_fingerprint = NULL WHERE owner = ? AND connection_id = ?',
          )
          .bind(principal.subject, id),
      );
    }
    // Turning auto-approval on approves the backlog of items still waiting for their first approval
    // in the same batch; the audit records how many (counted just before), never which. A deployment
    // that requires approval keeps them.
    let approvedPendingItems: number | null = null;
    if (autoApproveContent === true && !gateway.config.upstreamRequireToolApproval) {
      approvedPendingItems = await countPendingCatalogItems(gateway.db, principal.subject, id);
      statements.push(approvePendingStatement(gateway.db, principal.subject, id));
    }
    // A replaced OAuth grant is revoked at its authorization server first (best effort, RFC 7009);
    // if the batch below then fails, the request can be repeated with the same credential.
    let revoked: boolean | null = null;
    let decidedOn: DecidedOn | undefined;
    if (credential) {
      if (connection.authType === 'oauth') revoked = await revokeConnectionGrant(gateway, principal.subject, id);
      const origin = placement?.active ? originOf(placement.active.baseUrl) : null;
      statements.push(...(await gateway.connections.credentialStatements(principal.subject, id, credential, origin)));
      if (connection.kind === 'database') {
        // Rotation can switch tenant. Invalidate held calls and require fresh catalog review.
        statements.push(
          createApiVaultStore(gateway.db, gateway.now).voidApprovals(principal.subject, id),
          gateway.db
            .prepare(
              "UPDATE catalog_tools SET approved_fingerprint=NULL,state='quarantined' WHERE owner=? AND connection_id=? AND approved_fingerprint=fingerprint",
            )
            .bind(principal.subject, id),
        );
      }
      // A REST connection's approvals were decided for calls sent with the replaced credential
      // (ADR 0034): every one still usable is voided with the replacement, in the same batch.
      // The replacement may also move where the credential travels (its type or header names, which
      // the operations' fingerprints bind): then its editor is recorded, and cannot approve them.
      if (placement) {
        const vault = createApiVaultStore(gateway.db, gateway.now);
        statements.push(
          vault.voidApprovals(principal.subject, id),
          ...(placement.edits ? vault.markEdited(principal.subject, id, editorOf(principal), ['credential']) : []),
        );
        // When the active environment sends this credential and the replacement moves it (another
        // type or header names), its catalog approvals are forgotten in the batch, so a change back
        // needs a fresh review rather than reactivating them (ADR 0034).
        if (placement.moves) statements.push(vault.forgetEnvironmentApprovals(principal.subject, id));
        // The batch commits only on the active environment this decision read.
        statements.unshift(placement.decidedOn.statement);
        decidedOn = placement.decidedOn;
      }
    }
    if (statements.length > 0) {
      // Every change commits with its audit row (fail closed). The row is guarded on the connection
      // still existing, and so is every statement (each names the owner's connection, and the
      // credential insert checks it exists), so a connection deleted meanwhile gets no write and no
      // row; the old grant revoked above stays revoked.
      try {
        await recordWithChange(gateway.db, gateway.audit, principal, {
          statements,
          guard: {
            sql: 'EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ?)',
            params: [principal.subject, id],
          },
          event: {
            action,
            outcome: 'success',
            target: id,
            detail: {
              ...(enabled !== undefined ? { enabled } : {}),
              ...(trustAnnotations !== undefined ? { trustAnnotations } : {}),
              ...(autoApproveContent !== undefined ? { autoApproveContent } : {}),
              ...(appsFederation !== undefined ? { appsFederation } : {}),
              ...(approvedPendingItems !== null ? { approvedPendingItems } : {}),
              // Which kind of credential was stored, never its value.
              ...(credential ? { authReplaced: true, authType: credential.type } : {}),
              ...(revoked !== null ? { grantRevoked: revoked } : {}),
            },
          },
        });
      } catch (error) {
        // A concurrent change of the active environment made the decision above stale.
        if (decidedOn && !(await decidedOn.holds())) return refuse(c, action, ENVIRONMENT_CHANGED, id);
        throw error;
      }
      connection = await gateway.connections.get(principal.subject, id);
      if (!connection) return refuse(c, action, missing, id);
    }
    // The owner fixed the connection, so earlier failures no longer back off the scheduled refresh.
    if (credential || body.data.enabled === true) {
      await resetRefreshFailures(gateway.db, principal.subject, id);
    }
    // A changed view opt-in takes effect through a refresh right away while federation is on: the
    // catalog keeps or drops the view links, and the response shows which tools now wait for approval.
    const refreshViews = federationChanged && federationLive(gateway.config) && connection.enabled;
    if (!credential && !refreshViews) return c.json({ connection: connectionView(connection) });
    const answer = await testAndRefresh(c, connection);
    return c.json(losing ? { ...answer, warnings: [...(answer.warnings ?? []), losing] } : answer);
  });

  api.delete('/connections/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const connection = await gateway.connections.get(principal.subject, id);
    if (!connection) return notFound(c);
    if (dryRun) {
      const vault = createApiVaultStore(gateway.db, gateway.now);
      const [operations, environments] =
        connection.kind === 'rest'
          ? await Promise.all([
              vault.listOperations(principal.subject, id),
              vault.listEnvironments(principal.subject, id),
            ])
          : [[], []];
      return dryRunAnswer(c, {
        action: 'gateway.connection.remove',
        effects: ['connection_removed', 'approvals_voided', 'policy_changed'],
        preview: {
          connection: connectionView(connection),
          operations: operations.length,
          environments: environments.length,
        },
      });
    }
    // Revoke an OAuth grant at its authorization server first (best effort, RFC 7009).
    const revoked =
      connection.authType === 'oauth' ? await revokeConnectionGrant(gateway, principal.subject, id) : null;
    // One batch removes the connection with its credential, catalog, approvals and policies (and,
    // with the response cache on, its cache rules, entries and mark), and commits its audit row
    // (fail closed).
    const removed = await gateway.connections.remove(
      principal.subject,
      id,
      durableCommit(gateway.db, gateway.audit, principal, {
        action: 'gateway.connection.remove',
        outcome: 'success',
        target: id,
        ...(revoked !== null ? { detail: { grantRevoked: revoked } } : {}),
      }),
      [
        ...(connection.kind === 'database' ? forgetDatabaseRecords(gateway, principal.subject, id) : []),
        ...(gateway.config.gatewayResponseCacheEnabled
          ? forgetConnectionStatements(gateway.db, principal.subject, id)
          : []),
        // A REST connection's operations and environments go with it (ADR 0033), whatever the flag.
        ...(connection.kind === 'rest'
          ? createApiVaultStore(gateway.db, gateway.now).forgetConnection(principal.subject, id)
          : []),
      ],
    );
    if (!removed) return notFound(c);
    return c.body(null, 204);
  });

  /**
   * Quarantine a connection: every tool, resource, resource template and prompt it has loses its
   * approval to the connection hold, and its `autoApproveContent` is turned off, so agents can
   * neither discover nor call anything of it until a manager approves each reviewed definition
   * again. While any of its tools stays held, tools it lists for the first time are held too.
   * Nothing is deleted and the connection stays enabled; its health checks and refreshes go on.
   * Restricting never needs a person's review, so a service principal may quarantine too.
   */
  api.post('/connections/:id/quarantine', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.quarantine';
    const id = c.req.param('id');
    const connection = await gateway.connections.get(principal.subject, id);
    if (!connection) return refuse(c, action, { status: 404, error: 'not_found', message: 'No such connection' }, id);
    // Counted just before, like the auto-approval backlog: the audit records how many, never which.
    const held = await countUnheldCatalogRows(gateway.db, principal.subject, id);
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        ...holdConnectionStatements(gateway.db, principal.subject, id),
        gateway.connections.updateStatement(principal.subject, id, { autoApproveContent: false }),
      ],
      guard: {
        sql: 'EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ?)',
        params: [principal.subject, id],
      },
      event: {
        action,
        outcome: 'success',
        target: id,
        detail: { heldTools: held.tools, heldItems: held.items },
      },
    });
    const after = await gateway.connections.get(principal.subject, id);
    if (!after) return refuse(c, action, { status: 404, error: 'not_found', message: 'No such connection' }, id);
    return c.json({ connection: connectionView(after), held });
  });

  api.get('/connections/:id/health', async (c) => {
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    return c.json({ health: await connectionHealth(c.var.gateway, connection) });
  });

  /** Health check: initialize plus one tools/list page. Never invokes a tool or changes the catalog. */
  api.post('/connections/:id/test', async (c) => {
    const { gateway, principal } = c.var;
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const startedAt = gateway.now();
    const trace = traceOf(c.req.raw);
    // The test's own row is diagnostic (kept briefly); a credential renewal it causes is recorded
    // apart by the store, with security retention.
    const outcome = await withRenewal(
      gateway,
      connection,
      (current) => testUpstream(gateway, current, trace, principal),
      principal,
    );
    await gateway.audit.record(principal, {
      action: 'gateway.connection.test',
      outcome: outcome.ok ? 'success' : 'error',
      target: connection.id,
      detail: { durationMs: gateway.now() - startedAt, ...(outcome.ok ? {} : { code: outcome.error.code }) },
    });
    const health = await connectionHealth(gateway, outcome.connection);
    return c.json({
      ok: outcome.ok,
      connection: connectionView(outcome.connection),
      health,
      ...(outcome.ok ? {} : { error: outcome.error.code, message: outcome.error.message }),
    });
  });

  api.post('/connections/:id/refresh', async (c) => {
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const outcome = await withRenewal(
      c.var.gateway,
      connection,
      (current) => refreshConnection(c.var.gateway, current, { trace: traceOf(c.req.raw), renewedBy: c.var.principal }),
      c.var.principal,
    );
    await auditRefresh(c.var.gateway, c.var.principal, outcome);
    if (outcome.ok) {
      return c.json({
        connection: connectionView(outcome.connection),
        catalog: outcome.summary,
        ...connectionWarnings(c.var.gateway, outcome.connection),
      });
    }
    if (isRenewalBusy(outcome.error)) {
      c.header('Retry-After', String(RENEWAL_BUSY_RETRY_AFTER_S));
      return c.json({ error: outcome.error.code, message: outcome.error.message }, 503);
    }
    return c.json({ error: outcome.error.code, message: outcome.error.message }, 502);
  });
}
