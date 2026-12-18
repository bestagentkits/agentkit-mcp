import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { type CollectionSnapshot, canonicalJson, diffCollections } from '../../apivault/diff.js';
import { snapshotEnvironment } from '../../apivault/import-plan.js';
import { API_VAULT_LIMITS } from '../../apivault/model.js';
import { defaultImportedPolicy, forgetOperationPolicy } from '../../apivault/policy.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { type CollectionVersion, createVersionStore } from '../../apivault/versions.js';
import { forgetToolApprovalsStatement } from '../../catalog/catalog-store.js';
import { dryRunAnswer, dryRunParam, snapshotOf } from './api-vault-dry-run.js';
import { VersionSummary } from './api-vault-schemas.js';
import {
  commit,
  draftingClientRefusal,
  editorOf,
  linkPrefixRefusal,
  operationView,
  rebuild,
  refuse,
  restConnection,
  StaleCollection,
  validateEnvironment,
} from './rest-api-vault.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  fieldsParam,
  pageParams,
  paginate,
  parseBody,
  selectFields,
} from './rest-helpers.js';

/**
 * Versions of a REST collection (ADR 0035): list, read, diff and roll back. A rollback restores the
 * operations of a version (adding, replacing and removing operations so the set matches it) and
 * re-creates an environment the version had that is gone since; it never touches an existing
 * environment, so current credentials, secret references, variables and call policy bindings stay
 * as they are. Outside the definitions only call policy follows the operations: an operation it
 * brings back starts at Ask as an import does (ADR 0036; a person's rule on it wins), and one it
 * removes takes its operation-level rules with it. Cache rules and profile pins are not changed. It
 * is an edit like any other: committed with its audit record and a new version, planned against the
 * latest version and committed only while that is still the latest. Every operation it adds or
 * replaces is quarantined until a person approves it from another client than the one that rolled
 * back, even when the restored definition was approved before: the rollback forgets the catalog's
 * approval of each one in the same batch, so the rebuild never reactivates a remembered fingerprint.
 * A client that holds a live API draft (ADR 0037 §7) cannot roll back, as it cannot register an
 * operation by any other route.
 */

const VERSION_STALE = {
  status: 409 as const,
  error: 'version_stale',
  message: 'The collection changed since the version you saw; list the versions and try again',
};

export const RollbackBody = z
  .object({
    expectedVersion: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('The latest version the caller saw; the rollback is refused when another change came since'),
  })
  .strict();

function versionNumber(raw: string | undefined): number | null {
  return raw !== undefined && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
}

/** A version as listed: what changed it and when, its size and digest, never its definitions. */
export function versionSummary(version: CollectionVersion) {
  return {
    version: version.version,
    createdAt: version.createdAt,
    createdBy: version.createdBy,
    reason: version.reason,
    digest: version.digest,
    operations: version.snapshot.operations.length,
    environments: version.snapshot.environments.length,
  };
}

function versionDetail(version: CollectionVersion) {
  return {
    ...versionSummary(version),
    operations: version.snapshot.operations.map(operationView),
    environments: version.snapshot.environments,
  };
}

const EMPTY: CollectionSnapshot = { operations: [], environments: [] };

/** The fields `fields=` may select from a version, listed or read. */
export const VERSION_FIELDS = Object.keys(VersionSummary.shape);

export function registerVersionRoutes(api: Hono<ApiEnv>): void {
  const stores = (c: ApiContext) => ({
    store: createApiVaultStore(c.var.gateway.db, c.var.gateway.now),
    versions: createVersionStore(c.var.gateway.db, c.var.gateway.now),
  });

  api.get('/connections/:id/versions', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.version.list');
    if (connection instanceof Response) return connection;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, VERSION_FIELDS);
    if (fields instanceof Response) return fields;
    const all = await stores(c).versions.list(connection.owner, connection.id);
    const { items, nextOffset } = paginate(all, page);
    return c.json({
      items: items.map((version) => selectFields(versionSummary(version), fields)),
      total: all.length,
      nextOffset,
    });
  });

  api.get('/connections/:id/versions/:version', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.version.get');
    if (connection instanceof Response) return connection;
    const fields = fieldsParam(c, VERSION_FIELDS);
    if (fields instanceof Response) return fields;
    const number = versionNumber(c.req.param('version'));
    const version = number === null ? null : await stores(c).versions.get(connection.owner, connection.id, number);
    if (!version) return apiError(c, 404, 'not_found', 'No such version');
    return c.json({ version: selectFields(versionDetail(version), fields) });
  });

  api.get('/connections/:id/versions/:version/diff', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.version.diff');
    if (connection instanceof Response) return connection;
    const { versions } = stores(c);
    const number = versionNumber(c.req.param('version'));
    const to = number === null ? null : await versions.get(connection.owner, connection.id, number);
    if (!to) return apiError(c, 404, 'not_found', 'No such version');
    const fromParam = c.req.query('from');
    let from: CollectionVersion | null;
    if (fromParam === undefined) from = await versions.previous(connection.owner, connection.id, to.version);
    else {
      const fromNumber = versionNumber(fromParam);
      from = fromNumber === null ? null : await versions.get(connection.owner, connection.id, fromNumber);
      if (!from) return apiError(c, 404, 'not_found', 'No such version to compare from');
    }
    return c.json({
      from: from?.version ?? null,
      to: to.version,
      diff: diffCollections(from?.snapshot ?? EMPTY, to.snapshot),
    });
  });

  api.post('/connections/:id/versions/:version/rollback', async (c) => {
    const action = 'gateway.api_vault.version.rollback';
    const { gateway } = c.var;
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await parseBody(c, RollbackBody);
    if (!body.ok) return refuse(c, action, body, connection.id);
    const { store, versions } = stores(c);
    const owner = connection.owner;
    const number = versionNumber(c.req.param('version'));
    const target = number === null ? null : await versions.get(owner, connection.id, number);
    if (!target)
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such version' }, connection.id);
    // The rollback is planned against this version and commits only while it is still the latest.
    const head = await versions.head(owner, connection.id);
    if (body.data.expectedVersion !== undefined && body.data.expectedVersion !== head) {
      return refuse(c, action, VERSION_STALE, connection.id);
    }
    const [operations, environments] = await Promise.all([
      store.listOperations(owner, connection.id),
      store.listEnvironments(owner, connection.id),
    ]);
    const stored = new Map(operations.map((operation) => [operation.name, operation]));
    const wanted = new Map(target.snapshot.operations.map((operation) => [operation.name, operation]));
    const insert = target.snapshot.operations.filter((operation) => !stored.has(operation.name));
    const replace = target.snapshot.operations.filter((operation) => {
      const current = stored.get(operation.name);
      return current !== undefined && canonicalJson(current) !== canonicalJson(operation);
    });
    const remove = operations.filter((operation) => !wanted.has(operation.name)).map((operation) => operation.name);
    const storedEnvs = new Set(environments.map((environment) => environment.name));
    const recreate = target.snapshot.environments.filter((environment) => !storedEnvs.has(environment.name));
    const recreated = recreate.slice(
      0,
      Math.max(0, API_VAULT_LIMITS.maxEnvironmentsPerConnection - environments.length),
    );
    const destinations = [
      ...environments.map((environment) => ({ name: environment.name, baseUrl: environment.baseUrl })),
      ...recreated.map((environment) => ({ name: environment.name, baseUrl: environment.baseUrl })),
    ];
    const outside = linkPrefixRefusal(target.snapshot.operations, destinations);
    if (outside) return refuse(c, action, outside, connection.id);
    for (const environment of recreated) {
      const checked = await validateEnvironment(c, {
        name: environment.name,
        baseUrl: environment.baseUrl,
        variables: environment.variables,
        credentialQuery: environment.credentialQuery,
      });
      if ('error' in checked) return refuse(c, action, checked, connection.id);
    }
    const kept = environments
      .filter((environment) => {
        const then = target.snapshot.environments.find((entry) => entry.name === environment.name);
        return !then || canonicalJson(then) !== canonicalJson(snapshotEnvironment(environment));
      })
      .map((environment) => environment.name);
    const result = {
      restoredFrom: target.version,
      operations: {
        added: insert.map((operation) => operation.name),
        replaced: replace.map((operation) => operation.name),
        removed: remove,
      },
      environments: {
        added: recreated.map((environment) => environment.name),
        // Environments that differ from the version keep their current definition, credential and binding.
        kept,
        // Environments of the version that could not come back: the connection holds the most allowed.
        skipped: recreate.slice(recreated.length).map((environment) => environment.name),
      },
    };
    const changed = insert.length + replace.length + remove.length + recreated.length > 0;
    if (insert.length + replace.length > 0) {
      const drafting = await draftingClientRefusal(c);
      if (drafting) return refuse(c, action, drafting, connection.id);
    }
    if (dryRun) {
      // What the rollback would leave: the version's operations, and the re-created environments
      // beside the current ones (which it never changes).
      const before = snapshotOf(operations, environments);
      return dryRunAnswer(c, {
        action,
        before,
        after: {
          operations: [...target.snapshot.operations].sort((a, b) => a.name.localeCompare(b.name)),
          environments: [
            ...before.environments,
            ...recreated.map((environment) => ({ ...environment, active: false })),
          ].sort((a, b) => a.name.localeCompare(b.name)),
        },
        effects: changed
          ? [
              ...(insert.length + replace.length > 0 ? (['operations_quarantined'] as const) : []),
              ...(remove.length > 0 ? (['operations_stale'] as const) : []),
              'version_recorded',
              'catalog_rebuilt',
            ]
          : [],
        preview: { ...result, changed, version: head },
      });
    }
    if (!changed) {
      return c.json({ ...result, changed: false, version: head });
    }
    const editor = editorOf(c.var.principal);
    const statements = [
      ...store.insertOperations(owner, connection.id, insert, editor),
      ...replace.map((operation) => store.replaceOperation(owner, connection.id, operation, editor)),
      ...remove.flatMap((name) => [
        store.deleteOperation(owner, connection.id, name),
        ...forgetOperationPolicy(gateway.db, { owner, connectionId: connection.id, name }),
      ]),
      ...store.forgetApprovals(owner, connection.id, [], remove),
      ...recreated.flatMap((environment) =>
        store.insertEnvironment(owner, connection.id, {
          id: crypto.randomUUID(),
          name: environment.name,
          baseUrl: environment.baseUrl,
          variables: environment.variables,
          credentialQuery: environment.credentialQuery,
          active: false,
          // An environment that sent its own credential comes back waiting for a new one.
          ownSlot: environment.ownCredential,
        }),
      ),
      // An operation the rollback brings back starts at Ask like any import (a person's rule wins).
      ...defaultImportedPolicy(gateway.db, {
        owner,
        connectionId: connection.id,
        operations: [...insert, ...replace].map((operation) => operation.name),
        origin: 'import',
        now: gateway.now(),
      }),
      // Every operation it brings back waits for a fresh review, even at a fingerprint approved before.
      ...(insert.length + replace.length > 0
        ? [
            forgetToolApprovalsStatement(
              gateway.db,
              owner,
              connection.id,
              [...insert, ...replace].map((operation) => operation.name),
            ),
          ]
        : []),
      store.markEdited(owner, connection.id, editor),
    ];
    const detail = {
      restoredFrom: target.version,
      added: insert.length,
      replaced: replace.length,
      removed: remove.length,
      environmentsAdded: recreated.length,
    };
    try {
      await commit(c, connection, statements, { action, detail }, undefined, false, head);
    } catch (error) {
      if (error instanceof StaleCollection) return refuse(c, action, VERSION_STALE, connection.id);
      throw error;
    }
    const rebuilt = await rebuild(c, connection);
    return c.json({ ...result, changed: true, version: await versions.head(owner, connection.id), ...rebuilt });
  });
}
