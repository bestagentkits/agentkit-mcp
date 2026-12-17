import {
  type CollectionDiff,
  type CollectionSnapshot,
  canonicalJson,
  diffCollections,
  type SnapshotEnvironment,
} from './diff.js';
import type { ImportedAuth, ImportedCollection, ImportFormat, Omission } from './import/types.js';
import { Omissions } from './import/types.js';
import {
  API_VAULT_LIMITS,
  DefinitionError,
  ENVIRONMENT_NAME,
  normalizeBaseUrl,
  OPERATION_NAME,
  type OperationInput,
  type RestEnvironment,
  type RestOperation,
  validateCredentialQuery,
  validateVariables,
} from './model.js';

/**
 * From a parsed import document to a plan (ADR 0035). `prepareImport` validates every imported
 * operation and environment the way the management routes would (an invalid one becomes an
 * omission instead of failing the whole import); `previewOf` compares the result with the
 * collection as it stands (a diff, conflicts and a digest that binds an apply to both); `planImport`
 * turns a preview and a selection (which items, which conflict strategy, which removals) into the
 * exact inserts, replacements, removals and environment changes an apply commits. Nothing here
 * touches storage or a credential.
 */

export interface PreparedEnvironment {
  name: string;
  /** Normalized; null when the document names none and the collection has no such environment. */
  baseUrl: string | null;
  variables: Record<string, string>;
  credentialQuery: string | null;
  /** The API declares a credential: an environment created from it waits for one. */
  needsCredential: boolean;
}

export interface PreparedImport {
  format: ImportFormat;
  title?: string;
  operations: RestOperation[];
  environments: PreparedEnvironment[];
  auth: ImportedAuth | null;
  omissions: Omission[];
}

export interface EnvironmentOverride {
  name?: string | undefined;
  baseUrl?: string | undefined;
}

/** Validate an imported operation (the route's own validation, so the same rules apply). */
export type OperationCheck = (input: OperationInput, field: string) => RestOperation | { message: string };

export function prepareImport(
  parsed: ImportedCollection,
  check: OperationCheck,
  override: EnvironmentOverride = {},
): PreparedImport {
  const omissions = new Omissions();
  for (const omission of parsed.omissions) omissions.add(omission.code, omission.at, omission.message);
  const operations: RestOperation[] = [];
  const names = new Set<string>();
  parsed.operations.forEach((input, index) => {
    const field = `operations.${index}`;
    if (typeof input.name === 'string' && names.has(input.name)) {
      omissions.add('duplicate_name', field, `${field} repeats the name "${input.name}" and was dropped`);
      return;
    }
    const result = check(input, field);
    if ('message' in result) {
      omissions.add('invalid_operation', field, result.message);
      return;
    }
    names.add(result.name);
    operations.push(result);
  });

  const imported = [...parsed.environments];
  if (imported.length === 0 && override.baseUrl !== undefined) {
    imported.push({ name: override.name ?? 'default', baseUrl: override.baseUrl, variables: {} });
  } else if (imported.length === 1 && override.name !== undefined) {
    imported[0] = { ...(imported[0] as (typeof imported)[number]), name: override.name };
  }
  const environments: PreparedEnvironment[] = [];
  const envNames = new Set<string>();
  imported.forEach((environment, index) => {
    const field = `environments.${index}`;
    if (!ENVIRONMENT_NAME.test(environment.name) || envNames.has(environment.name)) {
      omissions.add('invalid_environment', field, `${field}.name must be unique and match ${ENVIRONMENT_NAME.source}`);
      return;
    }
    envNames.add(environment.name);
    let baseUrl: string | null = null;
    const raw = environment.baseUrl ?? override.baseUrl;
    if (raw !== undefined) {
      try {
        baseUrl = normalizeBaseUrl(raw, `${field}.baseUrl`);
      } catch (error) {
        if (!(error instanceof DefinitionError)) throw error;
        omissions.add('invalid_environment', field, error.message);
      }
    }
    const variables: Record<string, string> = {};
    for (const [name, value] of Object.entries(environment.variables)) {
      if (Object.keys(variables).length >= API_VAULT_LIMITS.maxVariables) {
        omissions.add(
          'invalid_variable',
          field,
          `${field}.variables.${name} was dropped: at most ${API_VAULT_LIMITS.maxVariables} variables`,
        );
        continue;
      }
      try {
        Object.assign(variables, validateVariables({ [name]: value }, `${field}.variables`));
      } catch (error) {
        if (!(error instanceof DefinitionError)) throw error;
        omissions.add('invalid_variable', field, `${error.message}; the variable was dropped`);
      }
    }
    let credentialQuery: string | null = null;
    const query = environment.credentialQuery ?? (parsed.auth?.in === 'query' ? parsed.auth.name : undefined);
    if (query !== undefined) {
      try {
        credentialQuery = validateCredentialQuery(query);
      } catch (error) {
        if (!(error instanceof DefinitionError)) throw error;
        omissions.add('invalid_environment', field, `${field}: ${error.message}`);
      }
    }
    environments.push({
      name: environment.name,
      baseUrl,
      variables,
      credentialQuery,
      needsCredential: parsed.auth !== null,
    });
  });
  return {
    format: parsed.format,
    ...(parsed.title !== undefined ? { title: parsed.title } : {}),
    operations,
    environments,
    auth: parsed.auth,
    omissions: omissions.done(),
  };
}

/** A stored environment as a version (and the diff) sees it. */
export function snapshotEnvironment(environment: RestEnvironment): SnapshotEnvironment {
  return {
    name: environment.name,
    baseUrl: environment.baseUrl,
    variables: environment.variables,
    credentialQuery: environment.credentialQuery,
    active: environment.active,
    ownCredential: environment.secretRef.startsWith('environment:'),
  };
}

export interface CurrentCollection {
  operations: RestOperation[];
  environments: RestEnvironment[];
}

export function currentSnapshot(current: CurrentCollection): CollectionSnapshot {
  return { operations: current.operations, environments: current.environments.map(snapshotEnvironment) };
}

/**
 * The environment an imported one becomes when it replaces the stored one of the same name: the
 * base URL and credential placement the document names, its variables set over the stored ones.
 */
function mergedEnvironment(imported: PreparedEnvironment, stored: RestEnvironment | undefined): SnapshotEnvironment {
  return {
    name: imported.name,
    baseUrl: imported.baseUrl ?? stored?.baseUrl ?? '',
    variables: { ...(stored?.variables ?? {}), ...imported.variables },
    credentialQuery: imported.credentialQuery ?? stored?.credentialQuery ?? null,
    active: stored?.active ?? false,
    ownCredential: stored ? stored.secretRef.startsWith('environment:') : imported.needsCredential,
  };
}

export interface ImportConflict {
  kind: 'operation' | 'environment';
  name: string;
  /** Fields that differ from the stored definition. */
  fields: string[];
  /** Breaking changes a replacement would make (operations only). */
  breaking: string[];
}

export interface ImportPreview {
  diff: CollectionDiff;
  conflicts: ImportConflict[];
  digest: string;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Compare a prepared import with the collection as it stands. The diff reads as a resync: what
 * would change if the document replaced the collection (removed entries are only removed when an
 * apply names them; environments are never removed). The digest covers the prepared import and the
 * current definitions, so an apply made after either changed is refused.
 */
export async function previewOf(prepared: PreparedImport, current: CurrentCollection): Promise<ImportPreview> {
  const stored = new Map(current.environments.map((environment) => [environment.name, environment]));
  const before = currentSnapshot(current);
  const imported = new Set(prepared.environments.map((environment) => environment.name));
  const after: CollectionSnapshot = {
    // An environment file (no operations) leaves the operations alone rather than removing them all.
    operations:
      prepared.format === 'dotenv' || prepared.format === 'postman_environment'
        ? current.operations
        : prepared.operations,
    // Environments are never removed by an import: those the document does not name stay as they are.
    environments: [
      ...before.environments.filter((environment) => !imported.has(environment.name)),
      ...prepared.environments.map((environment) => mergedEnvironment(environment, stored.get(environment.name))),
    ],
  };
  const diff = diffCollections(before, after);
  const conflicts: ImportConflict[] = [
    ...diff.operations.changed.map((change) => ({
      kind: 'operation' as const,
      name: change.name,
      fields: change.fields,
      breaking: change.breaking.map((entry) => `${entry.code}:${entry.at}`),
    })),
    ...diff.environments.changed.map((change) => ({
      kind: 'environment' as const,
      name: change.name,
      fields: change.fields,
      breaking: [],
    })),
  ];
  const digest = await sha256(canonicalJson({ prepared: { ...prepared, omissions: undefined }, current: before }));
  return { diff, conflicts, digest };
}

export const CONFLICT_STRATEGIES = ['keep', 'replace', 'rename'] as const;
export type ConflictStrategy = (typeof CONFLICT_STRATEGIES)[number];

export interface ImportSelection {
  include?: { operations?: string[] | undefined; environments?: string[] | undefined } | undefined;
  conflicts?:
    | {
        operations?: Record<string, { strategy: ConflictStrategy; name?: string | undefined }> | undefined;
        environments?: Record<string, { strategy: ConflictStrategy; name?: string | undefined }> | undefined;
      }
    | undefined;
  remove?: string[] | undefined;
}

export interface EnvironmentUpdate {
  stored: RestEnvironment;
  patch: Partial<Pick<RestEnvironment, 'baseUrl' | 'variables' | 'credentialQuery'>>;
}

export interface ImportPlan {
  insert: RestOperation[];
  replace: RestOperation[];
  remove: string[];
  renamed: { from: string; to: string }[];
  kept: string[];
  unchanged: number;
  newEnvironments: PreparedEnvironment[];
  updateEnvironments: EnvironmentUpdate[];
  keptEnvironments: string[];
  /** Environments included as they are (their credential may still be set). */
  unchangedEnvironments: RestEnvironment[];
}

/** A selection the import cannot apply; the message names the item, never a value. */
export class ImportPlanError extends Error {
  override name = 'ImportPlanError';
  constructor(
    readonly code: 'invalid_import' | 'limit_reached',
    message: string,
  ) {
    super(message);
  }
}

/** Turn a preview and a selection into the changes an apply commits. */
export function planImport(
  prepared: PreparedImport,
  current: CurrentCollection,
  preview: ImportPreview,
  selection: ImportSelection,
): ImportPlan {
  const fail = (message: string): never => {
    throw new ImportPlanError('invalid_import', message);
  };
  const importedOps = new Map(prepared.operations.map((operation) => [operation.name, operation]));
  const storedOps = new Map(current.operations.map((operation) => [operation.name, operation]));
  const includeOps = selection.include?.operations ?? [...importedOps.keys()];
  for (const name of includeOps)
    if (!importedOps.has(name)) fail(`include.operations names "${name}", which the document does not hold`);
  const opConflicts = selection.conflicts?.operations ?? {};
  const changed = new Set(preview.diff.operations.changed.map((change) => change.name));
  for (const name of Object.keys(opConflicts)) {
    if (!includeOps.includes(name) || !changed.has(name))
      fail(`conflicts.operations names "${name}", which is not an included conflict`);
  }
  const plan: ImportPlan = {
    insert: [],
    replace: [],
    remove: [],
    renamed: [],
    kept: [],
    unchanged: 0,
    newEnvironments: [],
    updateEnvironments: [],
    keptEnvironments: [],
    unchangedEnvironments: [],
  };
  const taken = new Set([...storedOps.keys(), ...importedOps.keys()]);
  for (const name of includeOps) {
    const operation = importedOps.get(name) as RestOperation;
    if (!storedOps.has(name)) {
      plan.insert.push(operation);
      continue;
    }
    if (!changed.has(name)) {
      plan.unchanged++;
      continue;
    }
    const resolution = opConflicts[name] ?? { strategy: 'keep' as const };
    if (resolution.strategy === 'keep') plan.kept.push(name);
    else if (resolution.strategy === 'replace') plan.replace.push(operation);
    else {
      const to = resolution.name;
      if (to === undefined || !OPERATION_NAME.test(to))
        fail(`conflicts.operations.${name}.name must match ${OPERATION_NAME.source}`);
      if (taken.has(to as string)) fail(`conflicts.operations.${name}.name "${to}" is taken`);
      taken.add(to as string);
      plan.insert.push({ ...operation, name: to as string });
      plan.renamed.push({ from: name, to: to as string });
    }
  }
  const removable = new Set(preview.diff.operations.removed);
  for (const name of selection.remove ?? []) {
    if (!removable.has(name)) fail(`remove names "${name}", which is not an operation the document no longer holds`);
    plan.remove.push(name);
  }
  if (
    current.operations.length + plan.insert.length - plan.remove.length >
    API_VAULT_LIMITS.maxOperationsPerConnection
  ) {
    throw new ImportPlanError(
      'limit_reached',
      `A REST connection holds at most ${API_VAULT_LIMITS.maxOperationsPerConnection} operations`,
    );
  }

  const importedEnvs = new Map(prepared.environments.map((environment) => [environment.name, environment]));
  const storedEnvs = new Map(current.environments.map((environment) => [environment.name, environment]));
  const includeEnvs = selection.include?.environments ?? [...importedEnvs.keys()];
  for (const name of includeEnvs)
    if (!importedEnvs.has(name)) fail(`include.environments names "${name}", which the document does not hold`);
  const envConflicts = selection.conflicts?.environments ?? {};
  const changedEnvs = new Set(preview.diff.environments.changed.map((change) => change.name));
  for (const name of Object.keys(envConflicts)) {
    if (!includeEnvs.includes(name) || !changedEnvs.has(name))
      fail(`conflicts.environments names "${name}", which is not an included conflict`);
  }
  const takenEnvs = new Set([...storedEnvs.keys(), ...importedEnvs.keys()]);
  for (const name of includeEnvs) {
    const environment = importedEnvs.get(name) as PreparedEnvironment;
    const stored = storedEnvs.get(name);
    if (!stored) {
      if (environment.baseUrl === null)
        fail(`environment "${name}" has no base URL; give environment.baseUrl or leave it out`);
      plan.newEnvironments.push(environment);
      continue;
    }
    if (!changedEnvs.has(name)) {
      plan.unchangedEnvironments.push(stored);
      continue;
    }
    const resolution = envConflicts[name] ?? { strategy: 'keep' as const };
    if (resolution.strategy === 'keep') plan.keptEnvironments.push(name);
    else if (resolution.strategy === 'replace') {
      const patch: EnvironmentUpdate['patch'] = {};
      if (environment.baseUrl !== null && environment.baseUrl !== stored.baseUrl) patch.baseUrl = environment.baseUrl;
      const variables = { ...stored.variables, ...environment.variables };
      if (canonicalJson(variables) !== canonicalJson(stored.variables)) {
        if (Object.keys(variables).length > API_VAULT_LIMITS.maxVariables) {
          fail(`environment "${name}" would hold more than ${API_VAULT_LIMITS.maxVariables} variables`);
        }
        patch.variables = variables;
      }
      if (environment.credentialQuery !== null && environment.credentialQuery !== stored.credentialQuery) {
        patch.credentialQuery = environment.credentialQuery;
      }
      plan.updateEnvironments.push({ stored, patch });
    } else {
      const to = resolution.name;
      if (to === undefined || !ENVIRONMENT_NAME.test(to))
        fail(`conflicts.environments.${name}.name must match ${ENVIRONMENT_NAME.source}`);
      if (takenEnvs.has(to as string)) fail(`conflicts.environments.${name}.name "${to}" is taken`);
      if (environment.baseUrl === null) fail(`environment "${name}" has no base URL to create "${to}" with`);
      takenEnvs.add(to as string);
      plan.newEnvironments.push({ ...environment, name: to as string });
    }
  }
  if (current.environments.length + plan.newEnvironments.length > API_VAULT_LIMITS.maxEnvironmentsPerConnection) {
    throw new ImportPlanError(
      'limit_reached',
      `A REST connection holds at most ${API_VAULT_LIMITS.maxEnvironmentsPerConnection} environments`,
    );
  }
  return plan;
}

/** Whether a plan changes nothing. */
export function emptyPlan(plan: ImportPlan): boolean {
  return (
    plan.insert.length + plan.replace.length + plan.remove.length + plan.newEnvironments.length === 0 &&
    plan.updateEnvironments.every((update) => Object.keys(update.patch).length === 0)
  );
}
