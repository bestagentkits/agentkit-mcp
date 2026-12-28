import type { StoredDraft } from '../../apivault/authoring/draft-store.js';
import { createDeviceStore } from '../../apivault/device/device-store.js';
import { holdsOwnKey } from '../../apivault/key-host.js';
import type { RestEnvironment, RestOperation } from '../../apivault/model.js';
import { type CredentialPlacement, operationFingerprint } from '../../apivault/rest-catalog.js';
import { activePlacement } from '../../apivault/rest-connection-ops.js';
import { type createApiVaultStore, environmentSecretRef } from '../../apivault/store.js';
import type { Principal } from '../../auth/principal.js';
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
 * the key, which the person just gave to that destination. None outside Automatic mode, for a collection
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
  if (!(await worksAutomatically(ctx, principal))) return none;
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
    operations.filter((operation) => kept.has(operation.name)),
    { ...environment, secretRef: environmentSecretRef(environment.id) },
    placement,
  );
}
