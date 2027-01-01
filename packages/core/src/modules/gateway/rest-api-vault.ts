import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { createDraftStore } from '../../apivault/authoring/draft-store.js';
import type { Editor } from '../../apivault/edit-log.js';
import type { Omission } from '../../apivault/import/types.js';
import { holdsOwnKey, keyElsewhere, sameHost } from '../../apivault/key-host.js';
import { exportableValue } from '../../apivault/literal-secrets.js';
import {
  API_VAULT_LIMITS,
  DefinitionError,
  ENVIRONMENT_INVOKE,
  ENVIRONMENT_NAME,
  EnvironmentInput,
  type EnvironmentInvoke,
  EnvironmentPatch,
  normalizeBaseUrl,
  OperationInput,
  type RestEnvironment,
  type RestOperation,
  validateCredentialQuery,
  validateOperation,
  validateVariables,
} from '../../apivault/model.js';
import { collectionOpenApi } from '../../apivault/openapi-export.js';
import { linkPrefixProblem } from '../../apivault/pagination.js';
import { forgetOperationPolicy, modeTarget, setModeStatements } from '../../apivault/policy.js';
import { type ApiProtocol, protocolDisabledMessage } from '../../apivault/protocols/protocol-flags.js';
import {
  type CredentialPlacement,
  credentialPlacement,
  environmentBindingChanged,
  operationInputSchema,
} from '../../apivault/rest-catalog.js';
import { activePlacement } from '../../apivault/rest-connection-ops.js';
import { parseRestCredential } from '../../apivault/rest-credential.js';
import {
  type ApiVaultStore,
  connectionSecretRef,
  createApiVaultStore,
  type EnvironmentWhich,
  environmentCredentialBinding,
  environmentSecretRef,
  restConnectionGuard,
} from '../../apivault/store.js';
import { createVersionStore } from '../../apivault/versions.js';
import { recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import { batchChanges, type SqlStatement } from '../../store/sql.js';
import { traceOf } from '../../telemetry/tracer.js';
import { CONNECTION_NAME, ConnectionStoreError, type UpstreamConnection } from '../../upstream/connection-model.js';
import { CredentialError, type UpstreamCredential } from '../../upstream/credential.js';
import { approvedWithFirstCredential, lowRiskApprovals, lowRiskOf, newCollectionApprovals } from './api-automatic.js';
import {
  collectionSnapshot,
  dryRunAnswer,
  dryRunParam,
  EMPTY_SNAPSHOT,
  snapshotOf,
  withEnvironment,
  withOperations,
} from './api-vault-dry-run.js';
import { EnvironmentView, OperationView, ShownBaseUrl } from './api-vault-schemas.js';
import { countConnections, MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  dryRunMarker,
  fieldsParam,
  pageParams,
  paginate,
  parseBody,
  selectFields,
  validateBody,
} from './rest-helpers.js';
import { validateArguments } from './schema-validate.js';
import { budgetScope, capHolder } from './service-tenants.js';
import { auditRefresh, refreshConnection } from './upstream-ops.js';
import { connectionView } from './views.js';

/**
 * Management of REST connections (ADR 0033), mounted only with `API_VAULT_ENABLED`, behind the
 * management gate: `mcp:manage`, and for a change a token without `mcp:invoke` (separation of
 * duties), so an agent that can call an operation can never edit, retarget or re-approve it. Every
 * change commits in one batch with its audit record and is guarded on the owner's REST connection
 * still existing; the catalog is then rebuilt from the stored definitions, which quarantines every
 * changed tool until a person approves its new fingerprint. Messages name fields, never values.
 */

export const NewRestConnectionBody = z
  .object({
    kind: z.literal('rest'),
    name: z.string().max(32),
    environment: EnvironmentInput,
    // Validated by parseRestCredential; kept opaque here so schema errors never echo values.
    credential: z.unknown().default({ type: 'none' }),
    operations: z.array(OperationInput).max(API_VAULT_LIMITS.maxOperationsPerRequest).optional(),
  })
  .strict();

export const NewOperationsBody = z
  .object({ operations: z.array(OperationInput).min(1).max(API_VAULT_LIMITS.maxOperationsPerRequest) })
  .strict();
export const OperationReplaceBody = OperationInput.partial({ name: true });
export const NewEnvironmentBody = EnvironmentInput.safeExtend({
  active: z.boolean().optional(),
  invoke: z.enum(ENVIRONMENT_INVOKE).optional(),
  // Validated by parseRestCredential; kept opaque here so schema errors never echo values.
  credential: z.unknown().optional(),
});
/** A credential for an environment's own slot: the shapes a REST connection's credential takes. */
export const EnvironmentCredentialBody = z.object({ credential: z.unknown(), baseUrl: ShownBaseUrl }).strict();

/** The fields `fields=` may select from an operation view. */
export const OPERATION_FIELDS = Object.keys(OperationView.shape);
/** The fields `fields=` may select from an environment view. */
export const ENVIRONMENT_FIELDS = Object.keys(EnvironmentView.shape);

/** A stored operation as its manager sees it: the definition, never a credential. */
export function operationView(operation: RestOperation) {
  return {
    ...(operation.graphql ? { protocol: 'graphql' as const } : {}),
    name: operation.name,
    title: operation.title ?? null,
    description: operation.description ?? null,
    tags: operation.tags,
    method: operation.method,
    path: operation.path,
    parameters: operation.parameters,
    body: operation.body,
    risk: operation.risk,
    headers: operation.headers,
    query: operation.query,
    pagination: operation.pagination ?? null,
    response: operation.response ?? null,
    timeoutMs: operation.timeoutMs ?? null,
  };
}

/** An environment as its manager sees it: the secret reference names a slot, never its value. */
export function environmentView(environment: RestEnvironment) {
  return {
    id: environment.id,
    name: environment.name,
    baseUrl: environment.baseUrl,
    variables: environment.variables,
    credentialQuery: environment.credentialQuery,
    secretRef: environment.secretRef,
    hasCredential: holdsOwnKey(environment),
    needsCredential: keyElsewhere(environment),
    invoke: environment.invoke,
    active: environment.active,
    authStatus: environment.authStatus ?? null,
    createdAt: environment.createdAt,
    updatedAt: environment.updatedAt,
  };
}

export interface Refusal {
  status: ContentfulStatusCode;
  error: string;
  message: string;
}

/** Answer a refused change and audit it with the error code only, never submitted values. */
export async function refuse(c: ApiContext, action: string, refusal: Refusal, target?: string): Promise<Response> {
  await c.var.gateway.audit.record(c.var.principal, {
    action,
    outcome: 'denied',
    ...(target !== undefined ? { target } : {}),
    detail: { reason: refusal.error, ...dryRunMarker(c) },
  });
  return apiError(c, refusal.status, refusal.error, refusal.message);
}

export function definitionRefusal(error: unknown): Refusal | null {
  if (error instanceof DefinitionError) return { status: 400, error: error.code, message: error.message };
  return null;
}

/**
 * Validate one operation and check that its input schema is one the gateway can check calls
 * against (a schema it cannot check would refuse every call; it is refused now instead).
 */
export function checkOperation(
  input: OperationInput,
  field: string,
  protocols: readonly ApiProtocol[],
): RestOperation | Refusal {
  // A GraphQL operation is stored only where the graphql protocol is staged (ADR 0044).
  if (input.graphql !== undefined && !protocols.includes('graphql')) {
    return { status: 400, error: 'protocol_disabled', message: protocolDisabledMessage('graphql') };
  }
  let operation: RestOperation;
  try {
    operation = validateOperation(input, field);
  } catch (error) {
    const refusal = definitionRefusal(error);
    if (refusal) return refusal;
    throw error;
  }
  const check = validateArguments(operationInputSchema(operation), {});
  if (!check.ok && check.code === 'schema_unsupported') {
    return {
      status: 400,
      error: 'invalid_operation',
      message: `${field} has a parameter or body schema the gateway cannot check (${check.reason})`,
    };
  }
  return operation;
}

/** Validate operations and check that each input schema is one the gateway can check calls against. */
function validateOperations(
  inputs: readonly OperationInput[],
  at: string,
  protocols: readonly ApiProtocol[],
): RestOperation[] | Refusal {
  const operations: RestOperation[] = [];
  const names = new Set<string>();
  for (const [index, input] of inputs.entries()) {
    const field = inputs.length === 1 && at === 'operation' ? at : `${at}.${index}`;
    const operation = checkOperation(input, field, protocols);
    if ('error' in operation) return operation;
    if (names.has(operation.name)) {
      return { status: 400, error: 'invalid_operation', message: `${field}.name is used twice in this request` };
    }
    names.add(operation.name);
    operations.push(operation);
  }
  return operations;
}

/**
 * The refusal of a `link` pagination spec whose path prefix leaves an environment's base path
 * (ADR 0034): checked for every pair of an operation and an environment of the connection, when
 * either is saved, so a next link can never take the credential elsewhere on the origin.
 */
export function linkPrefixRefusal(
  operations: readonly RestOperation[],
  environments: readonly Pick<RestEnvironment, 'name' | 'baseUrl'>[],
): Refusal | null {
  for (const operation of operations) {
    for (const environment of environments) {
      const problem = linkPrefixProblem(operation.pagination, environment.baseUrl);
      if (problem) {
        return {
          status: 400,
          error: 'invalid_operation',
          message: `operation ${operation.name}: pagination.${problem} of environment "${environment.name}"`,
        };
      }
    }
  }
  return null;
}

/** A validated environment input, with its destination checked now (DNS included). */
export async function validateEnvironment(
  c: ApiContext,
  input: z.infer<typeof EnvironmentInput>,
): Promise<Pick<RestEnvironment, 'name' | 'baseUrl' | 'variables' | 'credentialQuery'> | Refusal> {
  const name = input.name ?? 'default';
  if (!ENVIRONMENT_NAME.test(name)) {
    return { status: 400, error: 'invalid_environment', message: `name must match ${ENVIRONMENT_NAME.source}` };
  }
  try {
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const refusal = await destinationRefusal(c, baseUrl);
    if (refusal) return refusal;
    return {
      name,
      baseUrl,
      variables: validateVariables(input.variables),
      credentialQuery: validateCredentialQuery(input.credentialQuery),
    };
  } catch (error) {
    const refusal = definitionRefusal(error);
    if (refusal) return refusal;
    throw error;
  }
}

/** The SSRF refusal of a base URL at save time: the same check every send repeats. */
export async function destinationRefusal(c: ApiContext, baseUrl: string): Promise<Refusal | null> {
  try {
    await assertPublicDestination(baseUrl, c.var.gateway.destinationPolicy);
    return null;
  } catch (error) {
    if (error instanceof SafeFetchError) return { status: 400, error: error.code, message: error.message };
    throw error;
  }
}

/** The editor a change is attributed to: the caller's subject and OAuth client. */
export function editorOf(principal: Principal): Editor {
  return { subject: principal.subject, clientId: principal.clientId };
}

/** Rebuild the catalog from the stored definitions and audit it as a refresh; the summary or error. */
export async function rebuild(c: ApiContext, connection: UpstreamConnection, approves?: ReadonlyMap<string, string>) {
  const { gateway, principal } = c.var;
  const outcome = await refreshConnection(gateway, connection, {
    trace: traceOf(c.req.raw),
    renewedBy: principal,
    ...(approves ? { approves } : {}),
  });
  await auditRefresh(gateway, principal, outcome);
  return outcome.ok
    ? { connection: connectionView(outcome.connection), catalog: outcome.summary }
    : { connection: connectionView(outcome.connection), error: outcome.error };
}

/**
 * Create a REST connection (`POST /connections` with `kind: "rest"`): the connection with its sealed
 * credential, then its first environment (active) and operations committed with the audit record,
 * then its catalog built from them. A failure after the connection row was written removes it again.
 */
export async function createRestConnection(c: ApiContext, raw: unknown): Promise<Response> {
  const { gateway, principal } = c.var;
  const action = 'gateway.connection.add';
  const dryRun = dryRunParam(c);
  if (dryRun instanceof Response) return dryRun;
  const body = validateBody(NewRestConnectionBody, raw);
  if (!body.ok) return refuse(c, action, body);
  const scope = budgetScope(principal);
  if ((await countConnections(gateway.db, scope)) >= MAX_CONNECTIONS_PER_OWNER) {
    return refuse(c, action, {
      status: 409,
      error: 'limit_reached',
      message: `${capHolder(principal)} ${MAX_CONNECTIONS_PER_OWNER} connections, the most allowed; delete one first`,
    });
  }
  const environment = await validateEnvironment(c, body.data.environment);
  if ('error' in environment) return refuse(c, action, environment);
  const operations = validateOperations(
    body.data.operations ?? [],
    'operations',
    c.var.gateway.config.apiVaultProtocols,
  );
  if ('error' in operations) return refuse(c, action, operations);
  if (operations.length > 0) {
    const drafting = await draftingClientRefusal(c);
    if (drafting) return refuse(c, action, drafting);
  }
  const outside = linkPrefixRefusal(operations, [environment]);
  if (outside) return refuse(c, action, outside);
  let credential: UpstreamCredential;
  try {
    credential = parseRestCredential(body.data.credential, c.var.gateway.config.apiVaultProtocols);
  } catch (error) {
    if (error instanceof CredentialError)
      return refuse(c, action, { status: 400, error: error.code, message: error.message });
    throw error;
  }
  if (dryRun) {
    if (!CONNECTION_NAME.test(body.data.name)) {
      return refuse(c, action, {
        status: 400,
        error: 'invalid_request',
        message: `name must match ${CONNECTION_NAME.source}`,
      });
    }
    if (await gateway.connections.getByName(principal.subject, body.data.name)) {
      return refuse(c, action, {
        status: 409,
        error: 'name_taken',
        message: `A connection named "${body.data.name}" exists`,
      });
    }
    const after = withOperations(
      withEnvironment(EMPTY_SNAPSHOT, {
        ...environment,
        credentialQuery: environment.credentialQuery,
        active: true,
        ownCredential: false,
      }),
      operations,
    );
    const reads = lowRiskOf(principal, operations).length;
    return dryRunAnswer(c, {
      action,
      after,
      effects: [
        'connection_created',
        ...(credential.type === 'none' ? [] : (['credential_sealed'] as const)),
        'version_recorded',
        'catalog_rebuilt',
        ...(reads < operations.length ? (['operations_quarantined'] as const) : []),
        ...(reads > 0 ? (['reads_enabled'] as const) : []),
      ],
      preview: {
        name: body.data.name,
        kind: 'rest',
        authType: credential.type,
        environment: { name: environment.name, baseUrl: environment.baseUrl, active: true },
        operations: operations.map(operationView),
      },
    });
  }
  let created: UpstreamConnection;
  try {
    created = await gateway.connections.add(
      principal.subject,
      { name: body.data.name, url: environment.baseUrl, credential, kind: 'rest' },
      scope,
    );
  } catch (error) {
    if (error instanceof ConnectionStoreError) {
      const status = error.code === 'name_taken' || error.code === 'limit_reached' ? 409 : 400;
      return refuse(c, action, { status, error: error.code, message: error.message });
    }
    throw error;
  }
  const store = createApiVaultStore(gateway.db, gateway.now);
  const owner = principal.subject;
  try {
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        ...store.insertEnvironment(
          owner,
          created.id,
          { id: crypto.randomUUID(), ...environment, active: true },
          editorOf(principal),
        ),
        ...store.insertOperations(owner, created.id, operations, editorOf(principal)),
        ...store.markEdited(owner, created.id, editorOf(principal), ['credential']),
        ...createVersionStore(gateway.db, gateway.now).record(owner, created.id, editorOf(principal), action),
      ],
      guard: restConnectionGuard(owner, created.id),
      event: {
        action,
        outcome: 'success',
        target: created.id,
        detail: {
          kind: 'rest',
          operations: operations.length,
          approvedReads: lowRiskOf(principal, operations).length,
          authType: credential.type,
        },
      },
    });
  } catch (error) {
    // Nothing of the connection may stay half made: no environment means no call could be sent.
    await gateway.connections.remove(owner, created.id).catch(() => undefined);
    throw error;
  }
  const approves = await newCollectionApprovals(gateway, principal, store, created, operations);
  return c.json(await rebuild(c, created, approves), 201);
}

/**
 * The statements that set an environment's call policy (`invoke`) as its environment-level policy
 * row (ADR 0036): `approve` is Ask, `deny` is Deny, `inherit` removes the row. The row is written
 * only while the environment exists, so a refused insert leaves no rule behind.
 */
function environmentInvokeStatements(
  c: ApiContext,
  connection: UpstreamConnection,
  environmentId: string,
  invoke: EnvironmentInvoke,
): SqlStatement[] {
  return setModeStatements(c.var.gateway.db, {
    owner: connection.owner,
    level: 'environment',
    target: modeTarget('environment', connection.id, environmentId),
    mode: invoke === 'approve' ? 'ask' : invoke === 'deny' ? 'deny' : 'inherit',
    now: c.var.gateway.now(),
    origin: 'environment_binding',
    guard: {
      sql: 'EXISTS (SELECT 1 FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ?)',
      params: [connection.owner, connection.id, environmentId],
    },
  });
}

/** The owner's connection when it is a REST connection, or the refusal. */
export async function restConnection(c: ApiContext, action: string): Promise<UpstreamConnection | Response> {
  const { gateway, principal } = c.var;
  const id = c.req.param('id') ?? '';
  const connection = await gateway.connections.get(principal.subject, id);
  const read = c.req.method === 'GET';
  if (!connection) {
    const refusal = { status: 404 as const, error: 'not_found', message: 'No such connection' };
    return read ? apiError(c, refusal.status, refusal.error, refusal.message) : refuse(c, action, refusal, id);
  }
  if (connection.kind !== 'rest') {
    const refusal = {
      status: 409 as const,
      error: 'not_rest_connection',
      message: 'This connection is an MCP server; operations and environments belong to REST connections',
    };
    return read ? apiError(c, refusal.status, refusal.error, refusal.message) : refuse(c, action, refusal, id);
  }
  return connection;
}

/**
 * The refusal for a client that holds a live draft (ADR 0037 §7): the client that drafted from an
 * untrusted document registers no operation by any route while its draft lives, not only through
 * the draft's save, so a person saves from another client. The same `separation_of_duties` as the
 * save. It is defense in depth: whatever any client registers starts quarantined with that client
 * as editor, and only another client can approve it.
 */
export async function draftingClientRefusal(c: ApiContext): Promise<Refusal | null> {
  const { gateway, principal } = c.var;
  if (!(await createDraftStore(gateway.db, gateway.now).heldBy(principal.subject, principal.clientId))) return null;
  return {
    status: 403,
    error: 'separation_of_duties',
    message:
      'This client holds an API draft it wrote from a document, so it cannot register operations; a person does that from another management client, such as the console',
  };
}

/** A change planned against a version of a collection that is no longer its latest. */
export class StaleCollection extends Error {
  constructor() {
    super('The collection changed since the change was planned');
  }
}

/** The refusal of a credential entered for a host the environment no longer goes to. */
export const HOST_CHANGED = {
  status: 409 as const,
  error: 'version_stale',
  message:
    'This environment now sends to another host than the one you were shown; check it and enter the credential again',
};

/** A state a write was decided on, pinned in its batch (see {@link commit}). */
export interface DecidedOn {
  statement: SqlStatement;
  holds: () => Promise<boolean>;
}

/** The refusal of an environment write whose decision read a state that changed before it committed. */
export const ENVIRONMENT_CHANGED = {
  status: 409 as const,
  error: 'version_stale',
  message: 'The environment changed while this change was being decided; read it again and retry',
};

/**
 * The state of an environment an approval decision reads (ADR 0034), read now and pinned: the write
 * then commits only while it is unchanged. Read it before the decision's own reads, so a change
 * between the two is a conflict rather than a decision on stale input.
 */
export async function decidedOnEnvironment(
  store: ApiVaultStore,
  connection: UpstreamConnection,
  which: EnvironmentWhich,
): Promise<DecidedOn> {
  const state = await store.environmentState(connection.owner, connection.id, which);
  return {
    statement: store.expectEnvironmentState(connection.owner, connection.id, which, state),
    holds: async () => (await store.environmentState(connection.owner, connection.id, which)) === state,
  };
}

/**
 * Commit `statements` with the audit event, guarded on the REST connection (and `also`, when given),
 * and record the collection's new version in the same batch (ADR 0035: a change that leaves the
 * definitions as they were adds none). The results are those of `statements` only.
 *
 * With `atVersion`, the change was planned against that version: the batch commits only while it is
 * still the latest (checked inside the batch, so an edit that lands while the caller awaited DNS or
 * sealing is never overwritten); otherwise nothing is written and {@link StaleCollection} is thrown.
 */
export async function commit(
  c: ApiContext,
  connection: UpstreamConnection,
  statements: SqlStatement[],
  event: { action: string; detail: Record<string, string | number | boolean | null> },
  also?: { sql: string; params: (string | number | null)[] },
  /** Evaluate the guard before the change (a deletion, whose guard names the row it removes). */
  before = false,
  atVersion?: number,
  /**
   * A state the change was decided on: `statement` fails the batch unless it still holds, and
   * `holds` reads it again after a failed batch, which then throws {@link StaleCollection}.
   */
  decidedOn?: DecidedOn,
): Promise<unknown[]> {
  const guard = restConnectionGuard(connection.owner, connection.id);
  const versionStore = createVersionStore(c.var.gateway.db, c.var.gateway.now);
  const versions = versionStore.record(connection.owner, connection.id, editorOf(c.var.principal), event.action);
  const moved = async () =>
    atVersion !== undefined && (await versionStore.head(connection.owner, connection.id)) !== atVersion;
  const stale = async () => (await moved()) || (decidedOn !== undefined && !(await decidedOn.holds()));
  // The version is checked before the batch too, so the usual conflict is a plain answer rather than
  // a failed batch; the state a change was decided on was read just before it.
  if (await moved()) throw new StaleCollection();
  const check = [
    ...(atVersion === undefined ? [] : [versionStore.expectHead(connection.owner, connection.id, atVersion)]),
    ...(decidedOn === undefined ? [] : [decidedOn.statement]),
  ];
  let results: unknown[];
  try {
    results = await recordWithChange(c.var.gateway.db, c.var.gateway.audit, c.var.principal, {
      statements: [...check, ...statements, ...versions],
      guard: also ? { sql: `${guard.sql} AND ${also.sql}`, params: [...guard.params, ...also.params] } : guard,
      event: { action: event.action, outcome: 'success', target: connection.id, detail: event.detail },
      ...(before ? { before: true } : {}),
    });
  } catch (error) {
    if (await stale()) throw new StaleCollection();
    throw error;
  }
  return results.slice(check.length, check.length + statements.length);
}

function registerOperationRoutes(api: Hono<ApiEnv>, storeOf: (c: ApiContext) => ApiVaultStore): void {
  api.get('/connections/:id/operations', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.operation.list');
    if (connection instanceof Response) return connection;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, OPERATION_FIELDS);
    if (fields instanceof Response) return fields;
    const all = await storeOf(c).listOperations(connection.owner, connection.id);
    const { items, nextOffset } = paginate(all, page);
    return c.json({
      items: items.map((operation) => selectFields(operationView(operation), fields)),
      total: all.length,
      nextOffset,
    });
  });

  api.post('/connections/:id/operations', async (c) => {
    const action = 'gateway.api_vault.operation.add';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const drafting = await draftingClientRefusal(c);
    if (drafting) return refuse(c, action, drafting, connection.id);
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const raw = await parseBody(c, z.unknown());
    if (!raw.ok) return refuse(c, action, raw, connection.id);
    // One operation, or `{operations: [...]}` with up to 50.
    const batch = typeof raw.data === 'object' && raw.data !== null && 'operations' in raw.data;
    const inputs = batch ? validateBody(NewOperationsBody, raw.data) : validateBody(OperationInput, raw.data);
    if (!inputs.ok) return refuse(c, action, inputs, connection.id);
    const list = 'operations' in inputs.data ? inputs.data.operations : [inputs.data];
    const operations = validateOperations(
      list,
      batch ? 'operations' : 'operation',
      c.var.gateway.config.apiVaultProtocols,
    );
    if ('error' in operations) return refuse(c, action, operations, connection.id);
    const store = storeOf(c);
    const [existing, environments] = await Promise.all([
      store.listOperations(connection.owner, connection.id),
      store.listEnvironments(connection.owner, connection.id),
    ]);
    const outside = linkPrefixRefusal(operations, environments);
    if (outside) return refuse(c, action, outside, connection.id);
    const taken = operations.find((operation) => existing.some((other) => other.name === operation.name));
    if (taken) {
      return refuse(
        c,
        action,
        { status: 409, error: 'name_taken', message: `An operation named "${taken.name}" exists` },
        connection.id,
      );
    }
    if (existing.length + operations.length > API_VAULT_LIMITS.maxOperationsPerConnection) {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'limit_reached',
          message: `A REST connection holds at most ${API_VAULT_LIMITS.maxOperationsPerConnection} operations`,
        },
        connection.id,
      );
    }
    const approves = await lowRiskApprovals(c.var.gateway, c.var.principal, storeOf(c), connection, operations);
    const approvedReads = approves?.size ?? 0;
    if (dryRun) {
      const before = snapshotOf(existing, environments);
      return dryRunAnswer(c, {
        action,
        before,
        after: withOperations(before, operations),
        effects: [
          ...(approvedReads < operations.length ? (['operations_quarantined'] as const) : []),
          ...(approvedReads > 0 ? (['reads_enabled'] as const) : []),
          'version_recorded',
          'catalog_rebuilt',
        ],
        preview: { added: operations.length, operations: operations.map(operationView) },
      });
    }
    // A tool left `stale` by an earlier delete of the name keeps no approval for the new operation.
    const forget = store.forgetApprovals(connection.owner, connection.id, operations);
    const results = await commit(
      c,
      connection,
      [...forget, ...store.insertOperations(connection.owner, connection.id, operations, editorOf(c.var.principal))],
      {
        action,
        detail: { operations: operations.length, approvedReads },
      },
    );
    const added = results
      .slice(forget.length, forget.length + operations.length)
      .filter((result) => batchChanges(result) > 0).length;
    const rebuilt = await rebuild(c, connection, approves);
    return c.json({ added, operations: operations.map(operationView), ...rebuilt }, 201);
  });

  api.get('/connections/:id/operations/:name', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.operation.get');
    if (connection instanceof Response) return connection;
    const fields = fieldsParam(c, OPERATION_FIELDS);
    if (fields instanceof Response) return fields;
    const operation = await storeOf(c).getOperation(connection.owner, connection.id, c.req.param('name'));
    if (!operation) return apiError(c, 404, 'not_found', 'No such operation');
    return c.json({ operation: selectFields(operationView(operation), fields) });
  });

  api.put('/connections/:id/operations/:name', async (c) => {
    const action = 'gateway.api_vault.operation.update';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const drafting = await draftingClientRefusal(c);
    if (drafting) return refuse(c, action, drafting, connection.id);
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const name = c.req.param('name');
    const body = await parseBody(c, OperationReplaceBody);
    if (!body.ok) return refuse(c, action, body, connection.id);
    if (body.data.name !== undefined && body.data.name !== name) {
      return refuse(
        c,
        action,
        {
          status: 400,
          error: 'invalid_operation',
          message: 'operation.name cannot change; add a new operation instead',
        },
        connection.id,
      );
    }
    const operations = validateOperations(
      [{ ...body.data, name }],
      'operation',
      c.var.gateway.config.apiVaultProtocols,
    );
    if ('error' in operations) return refuse(c, action, operations, connection.id);
    const [operation] = operations as [RestOperation];
    const store = storeOf(c);
    if (operation.pagination?.style === 'link') {
      const outside = linkPrefixRefusal([operation], await store.listEnvironments(connection.owner, connection.id));
      if (outside) return refuse(c, action, outside, connection.id);
    }
    if (!(await store.getOperation(connection.owner, connection.id, name))) {
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such operation' }, connection.id);
    }
    if (dryRun) {
      const before = await collectionSnapshot(store, connection.owner, connection.id);
      return dryRunAnswer(c, {
        action,
        before,
        after: withOperations(before, [operation]),
        effects: ['operations_quarantined', 'approvals_voided', 'version_recorded', 'catalog_rebuilt'],
        preview: { operation: operationView(operation) },
      });
    }
    await commit(
      c,
      connection,
      [
        // A changed definition needs a fresh review, even one approved before (an edit back to it).
        ...store.forgetApprovals(connection.owner, connection.id, [operation]),
        ...store.replaceOperation(connection.owner, connection.id, operation, editorOf(c.var.principal)),
      ],
      { action, detail: { operation: name } },
      {
        sql: 'EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?)',
        params: [connection.owner, connection.id, name],
      },
    );
    return c.json({ operation: operationView(operation), ...(await rebuild(c, connection)) });
  });

  api.delete('/connections/:id/operations/:name', async (c) => {
    const action = 'gateway.api_vault.operation.remove';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const name = c.req.param('name');
    const store = storeOf(c);
    if (!(await store.getOperation(connection.owner, connection.id, name))) {
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such operation' }, connection.id);
    }
    if (dryRun) {
      const before = await collectionSnapshot(store, connection.owner, connection.id);
      return dryRunAnswer(c, {
        action,
        before,
        after: withOperations(before, [], [name]),
        effects: ['operations_stale', 'version_recorded', 'catalog_rebuilt'],
        preview: { removed: name },
      });
    }
    await commit(
      c,
      connection,
      [
        store.deleteOperation(connection.owner, connection.id, name),
        // Its operation-level rules go with it, so none decides for a later operation of that name.
        ...forgetOperationPolicy(c.var.gateway.db, { owner: connection.owner, connectionId: connection.id, name }),
        // And its approval, so an operation added back under the name is reviewed again.
        ...store.forgetApprovals(connection.owner, connection.id, [], [name]),
      ],
      { action, detail: { operation: name } },
      {
        sql: 'EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?)',
        params: [connection.owner, connection.id, name],
      },
      // The evidence row's guard reads the operation before the delete removes it.
      true,
    );
    // Its tool turns `stale`: kept for display, never callable.
    await rebuild(c, connection);
    return c.body(null, 204);
  });
}

function registerEnvironmentRoutes(api: Hono<ApiEnv>, storeOf: (c: ApiContext) => ApiVaultStore): void {
  api.get('/connections/:id/environments', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.environment.list');
    if (connection instanceof Response) return connection;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, ENVIRONMENT_FIELDS);
    if (fields instanceof Response) return fields;
    const all = await storeOf(c).listEnvironments(connection.owner, connection.id);
    const { items, nextOffset } = paginate(all, page);
    return c.json({
      items: items.map((environment) => selectFields(environmentView(environment), fields)),
      total: all.length,
      nextOffset,
    });
  });

  api.post('/connections/:id/environments', async (c) => {
    const action = 'gateway.api_vault.environment.add';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await parseBody(c, NewEnvironmentBody);
    if (!body.ok) return refuse(c, action, body, connection.id);
    const { active = false, invoke, credential: rawCredential, ...input } = body.data;
    const environment = await validateEnvironment(c, input);
    if ('error' in environment) return refuse(c, action, environment, connection.id);
    const id = crypto.randomUUID();
    // An environment given its own credential sends only that one (ADR 0034). A dry run checks it
    // the same way and seals nothing.
    if (dryRun && rawCredential !== undefined) {
      const checked = credentialRefusal(rawCredential, c.var.gateway.config.apiVaultProtocols);
      if ('error' in checked) return refuse(c, action, checked, connection.id);
    }
    const sealed =
      rawCredential === undefined || dryRun
        ? undefined
        : await sealEnvironmentCredential(c, connection, id, rawCredential);
    if (sealed && 'error' in sealed) return refuse(c, action, sealed, connection.id);
    const store = storeOf(c);
    const existing = await store.listEnvironments(connection.owner, connection.id);
    if (existing.some((other) => other.name === environment.name)) {
      return refuse(
        c,
        action,
        { status: 409, error: 'name_taken', message: `An environment named "${environment.name}" exists` },
        connection.id,
      );
    }
    const outside = linkPrefixRefusal(await store.listOperations(connection.owner, connection.id), [environment]);
    if (outside) return refuse(c, action, outside, connection.id);
    if (existing.length >= API_VAULT_LIMITS.maxEnvironmentsPerConnection) {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'limit_reached',
          message: `A REST connection holds at most ${API_VAULT_LIMITS.maxEnvironmentsPerConnection} environments`,
        },
        connection.id,
      );
    }
    if (dryRun) {
      const operations = await store.listOperations(connection.owner, connection.id);
      const before = snapshotOf(operations, existing);
      return dryRunAnswer(c, {
        action,
        before,
        after: withEnvironment(before, {
          ...environment,
          active,
          ownCredential: rawCredential !== undefined,
        }),
        effects: [
          ...(rawCredential !== undefined ? (['credential_sealed'] as const) : []),
          ...(invoke && invoke !== 'inherit' ? (['policy_changed'] as const) : []),
          ...(active
            ? (['environment_activated', 'operations_quarantined', 'catalog_rebuilt'] as const)
            : ([] as const)),
          'version_recorded',
        ],
        preview: {
          environment: {
            name: environment.name,
            baseUrl: environment.baseUrl,
            variables: environment.variables,
            credentialQuery: environment.credentialQuery,
            active,
            invoke: invoke ?? 'inherit',
            hasCredential: rawCredential !== undefined,
            needsCredential:
              rawCredential === undefined &&
              keyElsewhere({
                baseUrl: environment.baseUrl,
                hasCredential: false,
                ...(await store.connectionKeyOrigins(connection.owner, connection.id)),
              }),
          },
        },
      });
    }
    const statements = store.insertEnvironment(
      connection.owner,
      connection.id,
      { id, ...environment, active, ...(sealed ? { credential: sealed.sealed } : {}) },
      editorOf(c.var.principal),
    );
    // The environment's call policy is its environment-level policy row (ADR 0036).
    if (invoke && invoke !== 'inherit') {
      statements.push(...environmentInvokeStatements(c, connection, id, invoke));
    }
    if (active) {
      statements.push(
        store.connectionUrl(connection.owner, connection.id, environment.baseUrl),
        ...store.markEdited(connection.owner, connection.id, editorOf(c.var.principal), [
          `environment:${environment.name}`,
        ]),
        // Every operation is retargeted, so no approval of the environment left behind may come
        // back when it is activated again (ADR 0034).
        store.forgetEnvironmentApprovals(connection.owner, connection.id),
      );
    }
    await commit(c, connection, statements, {
      action,
      detail: {
        environment: id,
        active,
        ...(invoke ? { invoke } : {}),
        ...(sealed ? { ownCredential: true, authType: sealed.authType } : {}),
      },
    });
    const stored = await store.getEnvironment(connection.owner, connection.id, id);
    if (!stored) return apiError(c, 409, 'name_taken', 'The environment could not be added; list them and retry');
    // Activating another environment retargets every operation: each is quarantined for review.
    const rebuilt = active ? await rebuild(c, connection) : {};
    return c.json({ environment: environmentView(stored), ...rebuilt }, 201);
  });

  api.get('/connections/:id/environments/:envId', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.environment.get');
    if (connection instanceof Response) return connection;
    const fields = fieldsParam(c, ENVIRONMENT_FIELDS);
    if (fields instanceof Response) return fields;
    const environment = await storeOf(c).getEnvironment(connection.owner, connection.id, c.req.param('envId'));
    if (!environment) return apiError(c, 404, 'not_found', 'No such environment');
    return c.json({ environment: selectFields(environmentView(environment), fields) });
  });

  api.patch('/connections/:id/environments/:envId', async (c) => {
    const action = 'gateway.api_vault.environment.update';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const envId = c.req.param('envId');
    const body = await parseBody(c, EnvironmentPatch);
    if (!body.ok) return refuse(c, action, body, connection.id);
    const store = storeOf(c);
    const current = await store.getEnvironment(connection.owner, connection.id, envId);
    if (!current)
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such environment' }, connection.id);
    const patch: Partial<Pick<RestEnvironment, 'baseUrl' | 'variables' | 'credentialQuery'>> = {};
    const invoke = body.data.invoke;
    try {
      if (body.data.baseUrl !== undefined) {
        patch.baseUrl = normalizeBaseUrl(body.data.baseUrl);
        const refusal = await destinationRefusal(c, patch.baseUrl);
        if (refusal) return refuse(c, action, refusal, connection.id);
        const outside = linkPrefixRefusal(await store.listOperations(connection.owner, connection.id), [
          { name: current.name, baseUrl: patch.baseUrl },
        ]);
        if (outside) return refuse(c, action, outside, connection.id);
      }
      if (body.data.variables !== undefined) patch.variables = validateVariables(body.data.variables);
      if (body.data.credentialQuery !== undefined) {
        patch.credentialQuery = validateCredentialQuery(body.data.credentialQuery);
      }
    } catch (error) {
      const refusal = definitionRefusal(error);
      if (refusal) return refuse(c, action, refusal, connection.id);
      throw error;
    }
    const activates = body.data.active === true && !current.active;
    // Whether the write changes what this environment binds into a fingerprint (the same values
    // written again change nothing), and whether that moves the fingerprints of the active one.
    const rebinds = environmentBindingChanged(current, null, { ...current, ...patch }, null);
    const activeRebound = activates || (current.active && rebinds);
    const statements: SqlStatement[] = [];
    if (Object.keys(patch).length > 0)
      statements.push(store.updateEnvironment(connection.owner, connection.id, envId, patch));
    // The catalog approvals are those of the active environment: a change of its binding (or of
    // which environment is active) forgets them in this batch, so going back to the earlier values
    // needs a fresh review rather than reactivating them (ADR 0034). A manager's hold is kept.
    if (activeRebound) statements.push(store.forgetEnvironmentApprovals(connection.owner, connection.id));
    // A call approval is bound to its environment's fingerprint: any change of that binding, active
    // environment or not, voids the usable ones, so a change back cannot revive one either.
    if (rebinds) statements.push(store.voidApprovals(connection.owner, connection.id));
    if (invoke !== undefined) statements.push(...environmentInvokeStatements(c, connection, envId, invoke));
    if (activates) statements.push(...store.activateEnvironment(connection.owner, connection.id, envId));
    const activeAfter = current.active || activates;
    if (activeAfter) {
      statements.push(store.connectionUrl(connection.owner, connection.id, patch.baseUrl ?? current.baseUrl));
    }
    // What the operations send changed (in this environment, or which one is active): the editor is
    // recorded, so the same client cannot approve the fingerprints this change gives them.
    if (activates || rebinds) {
      statements.push(
        ...store.markEdited(connection.owner, connection.id, editorOf(c.var.principal), [
          `environment:${current.name}`,
        ]),
      );
    }
    if (dryRun) {
      const before = await collectionSnapshot(store, connection.owner, connection.id);
      const changed = { ...current, ...patch, active: activeAfter };
      return dryRunAnswer(c, {
        action,
        before,
        after: withEnvironment(before, {
          name: changed.name,
          baseUrl: changed.baseUrl,
          variables: changed.variables,
          credentialQuery: changed.credentialQuery,
          active: changed.active,
          ownCredential: changed.secretRef.startsWith('environment:'),
        }),
        effects: [
          ...(invoke !== undefined ? (['policy_changed'] as const) : []),
          ...(activates ? (['environment_activated'] as const) : []),
          ...(rebinds ? (['approvals_voided'] as const) : []),
          ...(activeRebound
            ? (['operations_quarantined', 'catalog_rebuilt'] as const)
            : activeAfter &&
                (patch.baseUrl !== undefined || patch.variables !== undefined || patch.credentialQuery !== undefined)
              ? (['catalog_rebuilt'] as const)
              : []),
          ...(statements.length > 0 ? (['version_recorded'] as const) : []),
        ],
        preview: {
          environment: {
            ...environmentView({ ...current, ...patch }),
            active: activeAfter,
            ...(invoke !== undefined ? { invoke } : {}),
          },
        },
      });
    }
    if (statements.length > 0) {
      // What to forget was decided on whether this environment is active: the batch commits only
      // while it still is (or is not), so a concurrent activation makes this write a conflict.
      const decidedOn: DecidedOn = {
        statement: store.expectEnvironmentActive(connection.owner, connection.id, envId, current.active),
        holds: async () =>
          (await store.getEnvironment(connection.owner, connection.id, envId))?.active === current.active,
      };
      try {
        await commit(
          c,
          connection,
          statements,
          {
            action,
            detail: {
              environment: envId,
              ...(patch.baseUrl !== undefined
                ? { baseUrlChanged: true, hostChanged: !sameHost(patch.baseUrl, current.baseUrl) }
                : {}),
              ...(patch.variables !== undefined ? { variablesChanged: true } : {}),
              ...(patch.credentialQuery !== undefined ? { credentialPlacementChanged: true } : {}),
              ...(invoke !== undefined ? { invoke } : {}),
              ...(activates ? { activated: true } : {}),
            },
          },
          {
            sql: 'EXISTS (SELECT 1 FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ?)',
            params: [connection.owner, connection.id, envId],
          },
          false,
          undefined,
          decidedOn,
        );
      } catch (error) {
        if (error instanceof StaleCollection) return refuse(c, action, ENVIRONMENT_CHANGED, connection.id);
        throw error;
      }
    }
    const stored = await store.getEnvironment(connection.owner, connection.id, envId);
    if (!stored) return apiError(c, 404, 'not_found', 'No such environment');
    // A change to the active environment retargets its operations: the rebuild quarantines each one.
    const rebuilt = activeAfter && statements.length > 0 ? await rebuild(c, connection) : {};
    return c.json({ environment: environmentView(stored), ...rebuilt });
  });

  api.delete('/connections/:id/environments/:envId', async (c) => {
    const action = 'gateway.api_vault.environment.remove';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const envId = c.req.param('envId');
    const store = storeOf(c);
    const current = await store.getEnvironment(connection.owner, connection.id, envId);
    if (!current)
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such environment' }, connection.id);
    if (current.active) {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'environment_active',
          message: 'The active environment cannot be deleted; activate another one first',
        },
        connection.id,
      );
    }
    if (dryRun) {
      const before = await collectionSnapshot(store, connection.owner, connection.id);
      return dryRunAnswer(c, {
        action,
        before,
        after: withEnvironment(before, null, current.name),
        effects: ['approvals_voided', 'version_recorded'],
        preview: { removed: current.name },
      });
    }
    await commit(
      c,
      connection,
      // Approvals decided for calls in it can never be used for another environment; voided with it.
      [
        store.deleteEnvironment(connection.owner, connection.id, envId),
        store.voidApprovals(connection.owner, connection.id),
      ],
      { action, detail: { environment: envId } },
      {
        sql: 'EXISTS (SELECT 1 FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ? AND active = 0)',
        params: [connection.owner, connection.id, envId],
      },
      true,
    );
    return c.body(null, 204);
  });
}

/**
 * Parse a credential for an environment's own slot and seal it under the owner, connection and
 * environment. The refusal names the problem, never a value.
 */
export async function sealEnvironmentCredential(
  c: ApiContext,
  connection: UpstreamConnection,
  environmentId: string,
  raw: unknown,
): Promise<
  | {
      sealed: Awaited<ReturnType<ApiContext['var']['gateway']['vault']['encrypt']>>;
      authType: string;
      placement: CredentialPlacement | null;
    }
  | Refusal
> {
  let credential: UpstreamCredential;
  try {
    credential = parseRestCredential(raw, c.var.gateway.config.apiVaultProtocols);
  } catch (error) {
    if (error instanceof CredentialError) return { status: 400, error: error.code, message: error.message };
    throw error;
  }
  if (credential.type === 'none') {
    return {
      status: 400,
      error: 'invalid_credential',
      message: 'An environment credential must be a bearer, basic, api_key or protocol credential; remove it instead',
    };
  }
  const sealed = await c.var.gateway.vault.encrypt(
    credential,
    environmentCredentialBinding(connection.owner, connection.id, environmentId),
  );
  return { sealed, authType: credential.type, placement: credentialPlacement(credential) };
}

/** A credential an environment's slot would accept, checked without sealing it (a dry run). */
function credentialRefusal(
  raw: unknown,
  protocols: readonly ApiProtocol[],
): { authType: string; placement: CredentialPlacement | null } | Refusal {
  try {
    const credential = parseRestCredential(raw, protocols);
    if (credential.type === 'none') {
      return {
        status: 400,
        error: 'invalid_credential',
        message: 'An environment credential must be a bearer, basic, api_key or protocol credential; remove it instead',
      };
    }
    return { authType: credential.type, placement: credentialPlacement(credential) };
  } catch (error) {
    if (error instanceof CredentialError) return { status: 400, error: error.code, message: error.message };
    throw error;
  }
}

/** Whether an environment's own key at `placement` changes what its operations' fingerprints show. */
export async function keyRebinds(
  c: ApiContext,
  store: ApiVaultStore,
  connection: UpstreamConnection,
  environment: RestEnvironment,
  placement: CredentialPlacement | null,
): Promise<boolean> {
  const before = await activePlacement(c.var.gateway, store, connection, environment);
  const after = { ...environment, secretRef: environmentSecretRef(environment.id) };
  return environmentBindingChanged(environment, before, after, placement);
}

/**
 * What filling or emptying an environment's own slot (to `placement`) also writes when that changes
 * its binding: a first credential, a removal, or another type or header names (ADR 0034). The editor
 * is recorded and, in the active environment, the catalog approvals of the connection are forgotten. A value replaced in place changes no fingerprint and
 * keeps them; a credential that cannot be read now counts as changed. Another environment's slot
 * binds no catalog approval, so it forgets none.
 */
async function ifRebound(
  c: ApiContext,
  store: ApiVaultStore,
  connection: UpstreamConnection,
  environment: RestEnvironment,
  placement: CredentialPlacement | null,
): Promise<SqlStatement[]> {
  if (!(await keyRebinds(c, store, connection, environment, placement))) return [];
  const { owner, id } = connection;
  return [
    ...store.markEdited(owner, id, editorOf(c.var.principal), [`key:${environment.name}`]),
    ...(environment.active ? [store.forgetEnvironmentApprovals(owner, id)] : []),
  ];
}

/**
 * Whether replacing a REST connection's own credential with `credential` moves the credential
 * placement of the active environment: only when that environment sends the connection's
 * credential, and its type or header names change (a value replaced in place moves nothing; a
 * stored credential that cannot be read counts as moved). The caller then forgets the catalog
 * approvals in its batch (ADR 0034), and pins `decidedOn` in that batch. `active` is the environment read:
 * the credential is entered for its host.
 */
export async function connectionPlacementMoves(
  gateway: ApiContext['var']['gateway'],
  store: ApiVaultStore,
  connection: UpstreamConnection,
  credential: UpstreamCredential,
): Promise<{ moves: boolean; edits: boolean; decidedOn: DecidedOn; active: RestEnvironment | null }> {
  // Read first: the write commits only while the active environment, its secret reference and the
  // sealing it sends are what this decision read.
  const decidedOn = await decidedOnEnvironment(store, connection, 'active');
  const active = await store.activeEnvironment(connection.owner, connection.id);
  // Another environment may still send it, and is reviewed once it is active.
  if (!active || active.secretRef !== connectionSecretRef(connection.id)) {
    return { moves: false, edits: true, decidedOn, active };
  }
  const before = await activePlacement(gateway, store, connection, active);
  const moves = environmentBindingChanged(active, before, active, credentialPlacement(credential));
  return { moves, edits: moves, decidedOn, active };
}

/** The dry run of setting (`set`) or emptying an environment's own credential. */
function credentialDryRun(
  c: ApiContext,
  action: string,
  connection: UpstreamConnection,
  environment: RestEnvironment,
  set: boolean,
  keepsApprovals = false,
): Response {
  // A first credential or a removal moves the placement every fingerprint of the active environment
  // holds, as does a new secret reference; replacing one may (another header or type) or may not.
  const quarantines =
    !keepsApprovals &&
    environment.active &&
    (environment.secretRef !== environmentSecretRef(environment.id) || holdsOwnKey(environment) !== set);
  return dryRunAnswer(c, {
    action,
    effects: [
      set ? 'credential_sealed' : 'credential_removed',
      'approvals_voided',
      ...(quarantines ? (['operations_quarantined'] as const) : []),
      ...(environment.active ? (['catalog_rebuilt'] as const) : []),
    ],
    preview: {
      connectionId: connection.id,
      environment: environment.name,
      hasCredential: set,
      secretRef: environmentSecretRef(environment.id),
    },
  });
}

/**
 * An environment's own credential (ADR 0034): set (or replace) it, or remove it. Either way every
 * approval of the connection still usable is voided in the same batch, since it was decided for a
 * call sent with the old secret. Setting the first one points the environment's secret reference
 * at its slot, which changes the fingerprint of every operation in it; removing it keeps that
 * reference, so the environment then sends nothing until a new credential is set.
 */
function registerEnvironmentCredentialRoutes(api: Hono<ApiEnv>, storeOf: (c: ApiContext) => ApiVaultStore): void {
  // A write reads the state it decides on first (`decidedOn`), before the environment itself, so
  // a change between the two reads is a conflict rather than a decision on a stale environment.
  const environmentOf = async (c: ApiContext, action: string, dryRun: boolean) => {
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const envId = c.req.param('envId') ?? '';
    const decidedOn = dryRun ? null : await decidedOnEnvironment(storeOf(c), connection, { id: envId });
    const environment = await storeOf(c).getEnvironment(connection.owner, connection.id, envId);
    if (!environment) {
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such environment' }, connection.id);
    }
    return { connection, environment, decidedOn };
  };
  /** Commit an environment credential write, or the conflict when its decision went stale. */
  const commitDecided = async (
    c: ApiContext,
    action: string,
    connection: UpstreamConnection,
    statements: SqlStatement[],
    detail: Record<string, string | number | boolean | null>,
    envId: string,
    decidedOn: DecidedOn | null,
  ): Promise<Response | null> => {
    try {
      await commit(
        c,
        connection,
        statements,
        { action, detail },
        guardOn(connection, envId),
        false,
        undefined,
        decidedOn ?? undefined,
      );
      return null;
    } catch (error) {
      if (error instanceof StaleCollection) return refuse(c, action, ENVIRONMENT_CHANGED, connection.id);
      throw error;
    }
  };
  const guardOn = (connection: UpstreamConnection, envId: string) => ({
    sql: 'EXISTS (SELECT 1 FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ?)',
    params: [connection.owner, connection.id, envId],
  });

  api.put('/connections/:id/environments/:envId/credential', async (c) => {
    const action = 'gateway.api_vault.environment.credential.set';
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const found = await environmentOf(c, action, dryRun);
    if (found instanceof Response) return found;
    const { connection, environment, decidedOn } = found;
    const body = await parseBody(c, EnvironmentCredentialBody);
    if (!body.ok) return refuse(c, action, body, connection.id);
    const { baseUrl } = body.data;
    if (baseUrl !== undefined && !sameHost(baseUrl, environment.baseUrl)) {
      return refuse(c, action, HOST_CHANGED, connection.id);
    }
    if (dryRun) {
      const refused = credentialRefusal(body.data.credential, c.var.gateway.config.apiVaultProtocols);
      if ('error' in refused) return refuse(c, action, refused, connection.id);
      const kept = await approvedWithFirstCredential(
        c.var.gateway,
        c.var.principal,
        storeOf(c),
        connection,
        environment,
        refused.placement,
      );
      // Outside Automatic mode only the reads are kept, so the writes still show as quarantined.
      const running = await c.var.gateway.db
        .prepare(
          `SELECT COUNT(*) AS n FROM catalog_tools
           WHERE owner = ? AND connection_id = ? AND state = 'active' AND approved_fingerprint = fingerprint`,
        )
        .bind(connection.owner, connection.id)
        .first<{ n: number }>();
      return credentialDryRun(c, action, connection, environment, true, kept.size > 0 && kept.size === running?.n);
    }
    const sealed = await sealEnvironmentCredential(c, connection, environment.id, body.data.credential);
    if ('error' in sealed) return refuse(c, action, sealed, connection.id);
    const store = storeOf(c);
    const approves = await approvedWithFirstCredential(
      c.var.gateway,
      c.var.principal,
      store,
      connection,
      environment,
      sealed.placement,
    );
    const conflict = await commitDecided(
      c,
      action,
      connection,
      [
        store.setEnvironmentCredential(connection.owner, connection.id, environment.id, {
          sealed: sealed.sealed,
          baseUrl: environment.baseUrl,
        }),
        store.voidApprovals(connection.owner, connection.id),
        ...(await ifRebound(c, store, connection, environment, sealed.placement)),
      ],
      {
        environment: environment.id,
        authType: sealed.authType,
        replaced: environment.hasCredential,
        ...(approves.size > 0 ? { keptApproved: approves.size } : {}),
      },
      environment.id,
      decidedOn,
    );
    if (conflict) return conflict;
    const stored = await store.getEnvironment(connection.owner, connection.id, environment.id);
    if (!stored) return apiError(c, 404, 'not_found', 'No such environment');
    // The active environment's credential placement joins every fingerprint, so its catalog is
    // rebuilt: a first credential, a removal or a new header or type quarantines the operations
    // until they are approved again, instead of leaving every call refused as `stale_definition`. In
    // Automatic mode those that ran without a credential keep running with a first one (ADR 0056).
    return c.json({
      environment: environmentView(stored),
      ...(environment.active ? await rebuild(c, connection, approves) : {}),
    });
  });

  api.delete('/connections/:id/environments/:envId/credential', async (c) => {
    const action = 'gateway.api_vault.environment.credential.remove';
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const found = await environmentOf(c, action, dryRun);
    if (found instanceof Response) return found;
    const { connection, environment, decidedOn } = found;
    if (dryRun) return credentialDryRun(c, action, connection, environment, false);
    const store = storeOf(c);
    const conflict = await commitDecided(
      c,
      action,
      connection,
      [
        store.setEnvironmentCredential(connection.owner, connection.id, environment.id, null),
        store.voidApprovals(connection.owner, connection.id),
        ...(await ifRebound(c, store, connection, environment, null)),
      ],
      { environment: environment.id, removed: environment.hasCredential },
      environment.id,
      decidedOn,
    );
    if (conflict) return conflict;
    const stored = await store.getEnvironment(connection.owner, connection.id, environment.id);
    if (!stored) return apiError(c, 404, 'not_found', 'No such environment');
    // The active environment's credential placement joins every fingerprint, so its catalog is
    // rebuilt: a first credential, a removal or a new header or type quarantines the operations
    // until they are approved again, instead of leaving every call refused as `stale_definition`.
    return c.json({
      environment: environmentView(stored),
      ...(environment.active ? await rebuild(c, connection) : {}),
    });
  });
}

/** Fixed values or variables as exported: any that looks like a secret is `[redacted]`, and listed. */
function exportable(values: Record<string, string>, at: string, omissions: Omission[]): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => {
      const exported = exportableValue(name, value);
      if (exported !== value) {
        omissions.push({
          code: 'redacted_value',
          at: `${at}/${name}`,
          message: `${at}/${name} looks like a secret and was redacted`,
        });
      }
      return [name, exported];
    }),
  );
}

/** Version tag of the exported collection document. */
export const COLLECTION_FORMAT = 'agentkit.api-collection/v1';

/**
 * The connection as a secret-free collection document (ADR 0034): its operations and environments
 * as their managers see them. An environment names its secret reference and whether its own slot
 * holds a credential, never a value; the connection's credential type is all that is said of it.
 */
export async function collectionDocument(store: ApiVaultStore, connection: UpstreamConnection) {
  const [operations, environments] = await Promise.all([
    store.listOperations(connection.owner, connection.id),
    store.listEnvironments(connection.owner, connection.id),
  ]);
  const omissions: Omission[] = [];
  return {
    format: COLLECTION_FORMAT,
    name: connection.name,
    authType: connection.authType,
    // A value that looks like a secret (stored before such values were refused) is never exported.
    operations: operations.map((operation) => ({
      ...operationView(operation),
      headers: exportable(operation.headers, `operations/${operation.name}/headers`, omissions),
      query: exportable(operation.query, `operations/${operation.name}/query`, omissions),
    })),
    environments: environments.map(({ id: _id, createdAt: _c, updatedAt: _u, ...environment }) => ({
      name: environment.name,
      baseUrl: environment.baseUrl,
      variables: exportable(environment.variables, `environments/${environment.name}/variables`, omissions),
      credentialQuery: environment.credentialQuery,
      secretRef: environment.secretRef,
      hasCredential: holdsOwnKey(environment),
      needsCredential: keyElsewhere(environment),
      invoke: environment.invoke,
      active: environment.active,
    })),
    omissions,
  };
}

/** The REST connection routes; mounted only with `API_VAULT_ENABLED`. */
export function registerApiVaultRoutes(api: Hono<ApiEnv>): void {
  const storeOf = (c: ApiContext) => createApiVaultStore(c.var.gateway.db, c.var.gateway.now);
  registerOperationRoutes(api, storeOf);
  registerEnvironmentRoutes(api, storeOf);
  registerEnvironmentCredentialRoutes(api, storeOf);
  api.get('/connections/:id/export', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.export');
    if (connection instanceof Response) return connection;
    const format = c.req.query('format') ?? 'collection';
    if (format === 'openapi') {
      const store = storeOf(c);
      const [operations, environments, version] = await Promise.all([
        store.listOperations(connection.owner, connection.id),
        store.listEnvironments(connection.owner, connection.id),
        createVersionStore(c.var.gateway.db, c.var.gateway.now).head(connection.owner, connection.id),
      ]);
      const { document } = collectionOpenApi({
        name: connection.name,
        authType: connection.authType,
        operations,
        environments,
        version,
      });
      return c.json(document);
    }
    if (format !== 'collection') {
      return apiError(c, 400, 'invalid_request', 'format must be "collection" or "openapi"');
    }
    return c.json(await collectionDocument(storeOf(c), connection));
  });
}
