import type { CollectionDiff, CollectionSnapshot, SnapshotEnvironment } from '../../apivault/diff.js';
import { diffCollections } from '../../apivault/diff.js';
import { snapshotEnvironment } from '../../apivault/import-plan.js';
import type { RestEnvironment, RestOperation } from '../../apivault/model.js';
import type { ApiVaultStore } from '../../apivault/store.js';
import { type ApiContext, apiError } from './rest-helpers.js';

/**
 * Dry runs of API Vault changes: `?dryRun=true` on a management route (and `dryRun: true` on the MCP
 * management tools, which reach the same routes) runs every check the change would run (body,
 * definitions, destinations with DNS, names, limits, conflicts, stale previews and versions) and
 * then answers what it would do instead of doing it. Nothing is written, sealed, rebuilt, voided or
 * audited as a success; a refusal is the same refusal the change would get. The answer:
 *
 * ```json
 * {"dryRun": true, "action": "gateway.api_vault.operation.add", "diff": {...}, "effects": [...], "preview": {...}}
 * ```
 *
 * `diff` compares the collection's definitions now with what the change leaves (null when the change
 * touches no definition), `effects` names the side effects the change would have, and `preview`
 * holds the views the change would answer with.
 */

/** A collection with no definitions: what a new one is diffed against. */
export const EMPTY_SNAPSHOT: CollectionSnapshot = { operations: [], environments: [] };

/** Side effects a change may have, named in a dry run's `effects`. */
export const DRY_RUN_EFFECTS = [
  'connection_created',
  'connection_updated',
  'connection_removed',
  'operations_quarantined',
  'operations_stale',
  'approvals_voided',
  'credential_sealed',
  'credential_removed',
  'environment_activated',
  'version_recorded',
  'catalog_rebuilt',
  'policy_changed',
  'history_settings_changed',
] as const;
export type DryRunEffect = (typeof DRY_RUN_EFFECTS)[number];

/** `dryRun` of the query: true, false (absent), or a 400 Response for anything but true/false/1/0. */
export function dryRunParam(c: ApiContext): boolean | Response {
  const raw = c.req.query('dryRun');
  if (raw === undefined || raw === 'false' || raw === '0') return false;
  if (raw === 'true' || raw === '1') return true;
  return apiError(c, 400, 'invalid_request', 'dryRun must be true or false');
}

/** A collection's definitions as a version would record them. */
export async function collectionSnapshot(
  store: ApiVaultStore,
  owner: string,
  connectionId: string,
): Promise<CollectionSnapshot> {
  const [operations, environments] = await Promise.all([
    store.listOperations(owner, connectionId),
    store.listEnvironments(owner, connectionId),
  ]);
  return snapshotOf(operations, environments);
}

/** Definitions as a version records them, from stored rows. */
export function snapshotOf(
  operations: readonly RestOperation[],
  environments: readonly RestEnvironment[],
): CollectionSnapshot {
  return {
    operations: [...operations].sort((a, b) => a.name.localeCompare(b.name)),
    environments: environments.map(snapshotEnvironment).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** `snapshot` with `operations` put in by name (added or replaced) and `remove` taken out. */
export function withOperations(
  snapshot: CollectionSnapshot,
  operations: readonly RestOperation[],
  remove: readonly string[] = [],
): CollectionSnapshot {
  const byName = new Map(snapshot.operations.map((operation) => [operation.name, operation]));
  for (const name of remove) byName.delete(name);
  for (const operation of operations) byName.set(operation.name, operation);
  return { ...snapshot, operations: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

/** `snapshot` with `environment` put in by name (added or replaced), or `remove` taken out. */
export function withEnvironment(
  snapshot: CollectionSnapshot,
  environment: SnapshotEnvironment | null,
  remove?: string,
): CollectionSnapshot {
  const others = snapshot.environments.filter(
    (entry) => entry.name !== remove && (environment === null || entry.name !== environment.name),
  );
  const activated = environment?.active === true;
  const environments = [
    ...others.map((entry) => (activated ? { ...entry, active: false } : entry)),
    ...(environment ? [environment] : []),
  ].sort((a, b) => a.name.localeCompare(b.name));
  return { ...snapshot, environments };
}

export interface DryRunPlan {
  action: string;
  before?: CollectionSnapshot;
  after?: CollectionSnapshot;
  effects: readonly DryRunEffect[];
  preview?: Record<string, unknown>;
}

/** The body of a dry run's answer. */
export function dryRunBody(plan: DryRunPlan) {
  const diff: CollectionDiff | null =
    plan.before && plan.after
      ? diffCollections(plan.before, plan.after)
      : plan.after
        ? diffCollections(EMPTY_SNAPSHOT, plan.after)
        : null;
  // A change that leaves the definitions as they were records no version.
  const changesDefinitions =
    diff !== null &&
    diff.operations.added.length +
      diff.operations.removed.length +
      diff.operations.changed.length +
      diff.environments.added.length +
      diff.environments.removed.length +
      diff.environments.changed.length >
      0;
  const effects = [...new Set(plan.effects)].filter(
    (effect) => effect !== 'version_recorded' || changesDefinitions || plan.before === undefined,
  );
  return { dryRun: true as const, action: plan.action, diff, effects, preview: plan.preview ?? {} };
}

/** Answer a dry run (200): what the change would do, with nothing done. */
export function dryRunAnswer(c: ApiContext, plan: DryRunPlan): Response {
  return c.json(dryRunBody(plan), 200);
}
