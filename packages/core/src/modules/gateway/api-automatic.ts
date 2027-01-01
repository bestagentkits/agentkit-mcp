import type { StoredDraft } from '../../apivault/authoring/draft-store.js';
import { createDeviceStore } from '../../apivault/device/device-store.js';
import { holdsOwnKey } from '../../apivault/key-host.js';
import type { RestEnvironment, RestOperation } from '../../apivault/model.js';
import { type CredentialPlacement, operationFingerprint } from '../../apivault/rest-catalog.js';
import { activePlacement } from '../../apivault/rest-connection-ops.js';
import { type createApiVaultStore, environmentSecretRef } from '../../apivault/store.js';
import type { Principal } from '../../auth/principal.js';
import { holdOf } from '../../catalog/catalog-model.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import type { GatewayContext } from './context.js';
import { worksAutomatically } from './permission-service.js';

/**
 * What needs no review of its own in Automatic mode when an agent adds an API (ADR 0056): the operations
 * of a draft saved as a new collection, and the same operations once a person enters the first key.
 */

/**
 * Whether a draft saved as a new collection runs at once, whichever client saves it. Never one whose
 * source held text that reads like an instruction: a person looks at that first. Nor for a service
 * client or an organization's client, which act with less than the account's own rights.
 */
export async function draftRunsAtOnce(ctx: GatewayContext, principal: Principal, draft: StoredDraft): Promise<boolean> {
  return (
    (principal.kind === 'user' || principal.kind === 'delegated') &&
    draft.content.counts.suspiciousInstructions === 0 &&
    (await worksAutomatically(ctx, principal))
  );
}

/** Ways a server lets a GET act as another method; such an operation is not a plain read. */
const METHOD_OVERRIDES = new Set(['x-http-method-override', 'x-http-method', 'x-method-override', '_method']);

const overridesMethod = (operation: RestOperation): boolean =>
  [
    ...Object.keys(operation.headers),
    ...Object.keys(operation.query),
    ...operation.parameters.map((parameter) => parameter.name),
  ].some((name) => METHOD_OVERRIDES.has(name.toLowerCase()));

/** One endpoint, whatever its operation and placeholders are called. */
const endpointOf = (operation: RestOperation): string =>
  `${operation.method} ${operation.path.replace(/\{[^}]*\}/g, '{}').toLowerCase()}`;

/**
 * The operations of `operations`, just added, that run without a review: the reads (ADR 0084). None
 * for a service or organization client, which acts with less than the account's own rights.
 */
export function lowRiskOf(principal: Principal, operations: readonly RestOperation[]): RestOperation[] {
  if (principal.kind !== 'user' && principal.kind !== 'delegated') return [];
  return operations.filter((operation) => operation.risk === 'read' && !overridesMethod(operation));
}

/** {@link lowRiskOf} of a collection just created, in its active environment. */
export async function newCollectionApprovals(
  ctx: GatewayContext,
  principal: Principal,
  store: ReturnType<typeof createApiVaultStore>,
  connection: UpstreamConnection,
  operations: readonly RestOperation[],
): Promise<Map<string, string> | undefined> {
  const reads = lowRiskOf(principal, operations);
  if (reads.length === 0) return undefined;
  const environment = await store.activeEnvironment(connection.owner, connection.id);
  if (!environment) return undefined;
  return fingerprintsOf(reads, environment, await activePlacement(ctx, store, connection, environment));
}

/**
 * What a refresh is to approve once `operations` are added to an existing collection. Call it before
 * the commit, so it reads what was there and an environment changed meanwhile gives other
 * fingerprints, which wait. Only names the catalog never held and endpoints no operation had, so
 * nothing switched off, held or deleted comes back under a new name. None while anything is held by a
 * manager, or for a collection shared with a workspace (its approvers decide) or routed to a device.
 */
export async function lowRiskApprovals(
  ctx: GatewayContext,
  principal: Principal,
  store: ReturnType<typeof createApiVaultStore>,
  connection: UpstreamConnection,
  operations: readonly RestOperation[],
): Promise<Map<string, string> | undefined> {
  const reads = lowRiskOf(principal, operations);
  if (reads.length === 0) return undefined;
  const { owner, id } = connection;
  const [catalog, existing, environment, shared, route] = await Promise.all([
    ctx.db
      .prepare('SELECT name, approved_fingerprint FROM catalog_tools WHERE owner = ? AND connection_id = ?')
      .bind(owner, id)
      .all<{ name: string; approved_fingerprint: string | null }>(),
    store.listOperations(owner, id),
    store.activeEnvironment(owner, id),
    ctx.db.prepare('SELECT 1 AS x FROM api_workspace_shares WHERE connection_id = ? LIMIT 1').bind(id).first(),
    createDeviceStore(ctx.db).getRoute(owner, id),
  ]);
  if (!environment || shared || route) return undefined;
  if (catalog.results.some((tool) => holdOf(tool.approved_fingerprint) !== null)) return undefined;
  const names = new Set(catalog.results.map((tool) => tool.name));
  const endpoints = new Set(existing.map(endpointOf));
  return fingerprintsOf(
    reads.filter((operation) => !names.has(operation.name) && !endpoints.has(endpointOf(operation))),
    environment,
    await activePlacement(ctx, store, connection, environment),
  );
}

/** The fingerprint of each operation in `environment`, by name: what a refresh is to approve. */
export async function fingerprintsOf(
  operations: readonly RestOperation[],
  environment: RestEnvironment,
  credential: CredentialPlacement | null,
): Promise<Map<string, string>> {
  return new Map(
    await Promise.all(
      operations.map(
        async (operation): Promise<[string, string]> => [
          operation.name,
          await operationFingerprint(operation, environment, credential),
        ],
      ),
    ),
  );
}

/**
 * The operations that stay approved when a person sets the first credential of the active environment
 * for the host it goes to (a key kept for another host is not sent there, ADR 0034), with their fingerprint under it: those that run now exactly as stored, so nothing about them changes but
 * the key, which the person just gave to that destination. Outside Automatic mode reads only; none for a collection
 * shared with a workspace (its approvers decide) or one routed to a device.
 */
export async function approvedWithFirstCredential(
  ctx: GatewayContext,
  principal: Principal,
  store: ReturnType<typeof createApiVaultStore>,
  connection: UpstreamConnection,
  environment: RestEnvironment,
  placement: CredentialPlacement | null,
): Promise<Map<string, string>> {
  const { owner, id } = connection;
  const none = new Map<string, string>();
  if (principal.kind !== 'user' || !environment.active || holdsOwnKey(environment) || placement === null) return none;
  const before = await activePlacement(ctx, store, connection, environment);
  if (before !== null && before.type !== 'none') return none;
  // Outside Automatic mode only the reads, which ran without a review, keep running (ADR 0084).
  const automatic = await worksAutomatically(ctx, principal);
  const [shared, route, operations, running] = await Promise.all([
    ctx.db.prepare('SELECT 1 AS x FROM api_workspace_shares WHERE connection_id = ? LIMIT 1').bind(id).first(),
    createDeviceStore(ctx.db).getRoute(owner, id),
    store.listOperations(owner, id),
    ctx.db
      .prepare(
        `SELECT name, fingerprint FROM catalog_tools
         WHERE owner = ? AND connection_id = ? AND state = 'active' AND approved_fingerprint = fingerprint`,
      )
      .bind(owner, id)
      .all<{ name: string; fingerprint: string }>(),
  ]);
  if (shared || route) return none;
  const now = await fingerprintsOf(operations, environment, before);
  const kept = new Set(
    running.results.filter((tool) => now.get(tool.name) === tool.fingerprint).map((tool) => tool.name),
  );
  return fingerprintsOf(
    operations.filter((operation) => kept.has(operation.name) && (automatic || operation.risk === 'read')),
    { ...environment, secretRef: environmentSecretRef(environment.id) },
    placement,
  );
}
