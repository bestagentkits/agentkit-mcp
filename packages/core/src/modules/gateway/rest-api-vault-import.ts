import type { Hono } from 'hono';
import * as z from 'zod/v4';
import type { CollectionSnapshot } from '../../apivault/diff.js';
import type { Editor, EditScope } from '../../apivault/edit-log.js';
import { parseImport } from '../../apivault/import/index.js';
import { assertJsonDepth } from '../../apivault/import/structured.js';
import { IMPORT_FORMATS, IMPORT_LIMITS, ImportError } from '../../apivault/import/types.js';
import {
  CONFLICT_STRATEGIES,
  type CurrentCollection,
  emptyPlan,
  type ImportPlan,
  ImportPlanError,
  type ImportPreview,
  type PreparedEnvironment,
  type PreparedImport,
  planImport,
  prepareImport,
  previewOf,
  snapshotEnvironment,
} from '../../apivault/import-plan.js';
import { API_VAULT_LIMITS, type OperationInput, type RestEnvironment } from '../../apivault/model.js';
import { forgetOperationPolicy } from '../../apivault/policy.js';
import type { ApiProtocol } from '../../apivault/protocols/protocol-flags.js';
import { type CredentialPlacement, environmentBindingChanged } from '../../apivault/rest-catalog.js';
import { activePlacement } from '../../apivault/rest-connection-ops.js';
import { parseRestCredential } from '../../apivault/rest-credential.js';
import {
  type ApiVaultStore,
  createApiVaultStore,
  environmentSecretRef,
  restConnectionGuard,
} from '../../apivault/store.js';
import { SourceError, SYNC_LIMITS, sourceUrl } from '../../apivault/sync/source-model.js';
import { createVersionStore } from '../../apivault/versions.js';
import { recordWithChange } from '../../audit/audit.js';
import { mayCallHost } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { SafeFetchError } from '../../net/errors.js';
import type { SqlStatement } from '../../store/sql.js';
import { CONNECTION_NAME, ConnectionStoreError, type UpstreamConnection } from '../../upstream/connection-model.js';
import { CredentialError } from '../../upstream/credential.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { fingerprintsOf, lowRiskApprovals, lowRiskOf } from './api-automatic.js';
import {
  dryRunAnswer,
  dryRunParam,
  EMPTY_SNAPSHOT,
  snapshotOf,
  withEnvironment,
  withOperations,
} from './api-vault-dry-run.js';
import { countConnections, MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import {
  checkOperation,
  commit,
  type DecidedOn,
  draftingClientRefusal,
  editorOf,
  keyRebinds,
  linkPrefixRefusal,
  operationView,
  type Refusal,
  rebuild,
  refuse,
  restConnection,
  StaleCollection,
  sealEnvironmentCredential,
  validateEnvironment,
} from './rest-api-vault.js';
import { registerVersionRoutes } from './rest-api-vault-versions.js';
import { type ApiContext, type ApiEnv, readCappedText, validateBody } from './rest-helpers.js';
import { budgetScope, capHolder } from './service-tenants.js';

/**
 * Import of REST collections (ADR 0035), mounted only with `API_VAULT_ENABLED` behind the management
 * gate. Every import is a read-only preview first (`.../import/preview`: the proposed operations
 * and environments, the diff against the collection as it stands, conflicts, omissions and a
 * digest; nothing is written), then an apply that recomputes the preview from the same document,
 * refuses it when the digest changed (the document or the collection moved since), and commits the
 * selected changes (which items, a per-conflict `keep`, `replace` or `rename`, and removals named
 * one by one) in one batch with its audit record and a new version. A parse failure writes nothing
 * and deletes nothing. Imported definitions never hold a secret; a credential reaches an
 * environment only through the request's separate `credentials` field, sealed like any other.
 * Every changed operation is quarantined by the rebuild and recorded as edited by the importing
 * client, so that client can never approve it.
 */

const Document = z.union([
  z.string().max(IMPORT_LIMITS.maxRequestBytes),
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
]);
const Override = z
  .object({
    name: z.string().max(32).optional(),
    baseUrl: z.string().max(API_VAULT_LIMITS.maxBaseUrlChars).optional(),
  })
  .strict();
const Resolution = z.object({ strategy: z.enum(CONFLICT_STRATEGIES), name: z.string().max(64).optional() }).strict();

const InlineImport = z
  .object({
    format: z.enum([...IMPORT_FORMATS, 'auto']).default('auto'),
    document: Document.describe(
      'Inline OpenAPI 3.x (JSON or YAML), Postman v2.1 collection or environment, cURL, dotenv or agentkit.api-collection/v1',
    ),
    environment: Override.optional().describe(
      'Name or base URL for the imported environment when the document lacks one (a relative server, a dotenv file)',
    ),
  })
  .strict();

const OpenApiUrlImport = z.strictObject({
  openapiUrl: z
    .string()
    .max(SYNC_LIMITS.maxUrlChars)
    .describe(
      'Public HTTPS OpenAPI 3.x document. Preview and apply fetch it independently, without credentials or redirects.',
    ),
  environment: InlineImport.shape.environment,
});

export const ImportPreviewBody = z.union([InlineImport, OpenApiUrlImport]);

const Selection = {
  digest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe('The digest the preview returned; a changed document or collection refuses the apply'),
  include: z
    .object({
      operations: z.array(z.string().max(64)).max(API_VAULT_LIMITS.maxOperationsPerConnection).optional(),
      environments: z.array(z.string().max(32)).max(API_VAULT_LIMITS.maxEnvironmentsPerConnection).optional(),
    })
    .strict()
    .optional()
    .describe('The operations and environments to apply, by name; all of them when absent'),
  // Validated by parseRestCredential, per environment; opaque here so schema errors never echo values.
  credentials: z
    .record(z.string().max(32), z.unknown())
    .optional()
    .describe('Credentials to seal into the named imported environments. Never taken from the document'),
};

const ApplySelection = {
  ...Selection,
  conflicts: z
    .object({
      operations: z.record(z.string().max(64), Resolution).optional(),
      environments: z.record(z.string().max(32), Resolution).optional(),
    })
    .strict()
    .optional()
    .describe('Per conflicting item: `keep` (default), `replace`, or `rename` with a new `name`'),
  remove: z
    .array(z.string().max(64))
    .max(API_VAULT_LIMITS.maxOperationsPerConnection)
    .optional()
    .describe('Operations to delete, each one the document no longer holds (the preview lists them as removed)'),
};

const CreateSelection = {
  ...Selection,
  name: z.string().max(32),
  active: z.string().max(32).optional().describe('The environment to make active; the first one when absent'),
};

export const ImportApplyBody = z.union([InlineImport.extend(ApplySelection), OpenApiUrlImport.extend(ApplySelection)]);
export const ImportCreateBody = z.union([
  InlineImport.extend(CreateSelection),
  OpenApiUrlImport.extend(CreateSelection),
]);

/** Read an import request: a bigger cap than other bodies, the JSON nesting bounded before parsing. */
export async function readImportBody<T extends z.ZodType>(
  c: ApiContext,
  schema: T,
): Promise<{ ok: true; data: z.infer<T> } | ({ ok: false } & Refusal)> {
  const text = await readCappedText(c.req.raw, IMPORT_LIMITS.maxRequestBytes);
  if (text === null) {
    return {
      ok: false,
      status: 413,
      error: 'import_too_large',
      message: `The import request exceeds ${IMPORT_LIMITS.maxRequestBytes} bytes`,
    };
  }
  let raw: unknown;
  try {
    assertJsonDepth(text, IMPORT_LIMITS.maxDepth + 8);
    raw = text.length === 0 ? {} : JSON.parse(text);
  } catch (error) {
    if (error instanceof ImportError) return { ok: false, status: 400, error: error.code, message: error.message };
    return { ok: false, status: 400, error: 'invalid_request', message: 'Request body must be JSON' };
  }
  return validateBody(schema, raw);
}

const IMPORT_STALE: Refusal = {
  status: 409,
  error: 'import_stale',
  message: 'The document or the collection changed since the preview; preview again and apply its digest',
};

function importRefusal(error: unknown): Refusal | null {
  if (error instanceof ImportError) {
    return { status: error.code === 'import_too_large' ? 413 : 400, error: error.code, message: error.message };
  }
  if (error instanceof ImportPlanError) {
    return { status: error.code === 'limit_reached' ? 409 : 400, error: error.code, message: error.message };
  }
  return null;
}

export const operationCheckFor = (protocols: readonly ApiProtocol[]) => (input: OperationInput, field: string) => {
  const result = checkOperation(input, field, protocols);
  return 'error' in result ? { message: result.message } : result;
};

/** Fetch only the explicitly supplied public document. Never follow references or send caller headers. */
async function fetchOpenApi(c: ApiContext, raw: string): Promise<string> {
  const { gateway, principal } = c.var;
  try {
    const url = sourceUrl(raw, 'openapiUrl');
    if (!mayCallHost(principal, url)) throw new ImportError('invalid_import', 'This document host is not allowed.');
    const response = await gateway.upstreamFetch([], {
      publicOnly: true,
      maxRedirects: 0,
      maxResponseBytes: SYNC_LIMITS.maxDocumentBytes,
      timeoutMs: SYNC_LIMITS.fetchTimeoutMs,
    })(url.href, { method: 'GET', headers: { accept: 'application/json, application/yaml, text/yaml, text/plain' } });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new ImportError(
        'invalid_import',
        `The document server returned HTTP ${response.status}. Use a direct public OpenAPI URL.`,
      );
    }
    return await response.text();
  } catch (error) {
    if (error instanceof ImportError) throw error;
    if (error instanceof SourceError) throw new ImportError('invalid_import', error.message);
    if (error instanceof SafeFetchError && error.code === 'response_too_large') {
      throw new ImportError('import_too_large', `The document exceeds ${SYNC_LIMITS.maxDocumentBytes} bytes.`);
    }
    throw new ImportError(
      'invalid_import',
      'Could not fetch the OpenAPI document. Use a direct public HTTPS URL without redirects or paste the document.',
    );
  }
}

/** Resolve the source afresh so the digest covers the exact definitions about to be saved. */
async function prepare(c: ApiContext, body: z.infer<typeof ImportPreviewBody>): Promise<PreparedImport> {
  const input =
    'openapiUrl' in body ? { format: 'openapi' as const, document: await fetchOpenApi(c, body.openapiUrl) } : body;
  const parsed = parseImport(input.format, input.document, {
    ...(body.environment?.name !== undefined ? { environmentName: body.environment.name } : {}),
  });
  return prepareImport(parsed, operationCheckFor(c.var.gateway.config.apiVaultProtocols), body.environment ?? {});
}

function preparedEnvironmentView(environment: PreparedEnvironment, prepared: PreparedImport) {
  return {
    name: environment.name,
    baseUrl: environment.baseUrl,
    variables: environment.variables,
    credentialQuery: environment.credentialQuery,
    auth: prepared.auth,
    needsCredential: environment.needsCredential,
  };
}

/** The preview answer: nothing in it is a secret (imported definitions never hold one). */
export function previewView(prepared: PreparedImport, preview: ImportPreview) {
  return {
    format: prepared.format,
    title: prepared.title ?? null,
    digest: preview.digest,
    operations: prepared.operations.map(operationView),
    environments: prepared.environments.map((environment) => preparedEnvironmentView(environment, prepared)),
    auth: prepared.auth,
    diff: preview.diff,
    conflicts: preview.conflicts,
    omissions: prepared.omissions,
  };
}

export async function currentOf(c: ApiContext, connection: UpstreamConnection | null): Promise<CurrentCollection> {
  if (!connection) return { operations: [], environments: [] };
  const store = createApiVaultStore(c.var.gateway.db, c.var.gateway.now);
  const [operations, environments] = await Promise.all([
    store.listOperations(connection.owner, connection.id),
    store.listEnvironments(connection.owner, connection.id),
  ]);
  return { operations, environments };
}

/** Parse each supplied credential (before anything is written), keyed by environment name. */
function parseCredentials(raw: Record<string, unknown> | undefined, allowed: Set<string>): Refusal | null {
  for (const [name, value] of Object.entries(raw ?? {})) {
    if (!allowed.has(name)) {
      return {
        status: 400,
        error: 'invalid_import',
        message: `credentials names "${name}", which is not an environment this import applies`,
      };
    }
    try {
      const credential = parseRestCredential(value);
      if (credential.type === 'none') {
        return {
          status: 400,
          error: 'invalid_credential',
          message: `credentials.${name} must be a bearer, basic or api_key credential`,
        };
      }
    } catch (error) {
      if (error instanceof CredentialError)
        return { status: 400, error: error.code, message: `credentials.${name}: ${error.message}` };
      throw error;
    }
  }
  return null;
}

interface PlannedEnvironment {
  id: string;
  environment: PreparedEnvironment & { baseUrl: string };
  sealed?: EncryptedCredential;
}

/** Check new environments' destinations now (DNS included), as an added environment would be. */
async function checkDestinations(c: ApiContext, environments: readonly { name: string; baseUrl: string }[]) {
  for (const environment of environments) {
    const checked = await validateEnvironment(c, { name: environment.name, baseUrl: environment.baseUrl });
    if ('error' in checked) return checked;
  }
  return null;
}

/** Counts and names of what an apply did. */
function appliedView(plan: ImportPlan, credentials: number) {
  return {
    added: plan.insert
      .filter((operation) => !plan.renamed.some((entry) => entry.to === operation.name))
      .map((operation) => operation.name)
      .sort(),
    replaced: plan.replace.map((operation) => operation.name),
    renamed: plan.renamed,
    removed: plan.remove,
    kept: plan.kept,
    unchanged: plan.unchanged,
    environments: {
      added: plan.newEnvironments.map((environment) => environment.name),
      updated: plan.updateEnvironments
        .filter((update) => Object.keys(update.patch).length > 0)
        .map((update) => update.stored.name),
      kept: plan.keptEnvironments,
    },
    credentialsSet: credentials,
  };
}

async function previewRoute(c: ApiContext, connection: UpstreamConnection | null, action: string): Promise<Response> {
  const body = await readImportBody(c, ImportPreviewBody);
  if (!body.ok) return refuse(c, action, body, connection?.id);
  try {
    const prepared = await prepare(c, body.data);
    const preview = await previewOf(prepared, await currentOf(c, connection));
    // An invoking token chooses what the gateway fetches here, so the owner can see that it did.
    if (hasScope(c.var.principal, SCOPES.mcpInvoke)) {
      await c.var.gateway.audit.record(c.var.principal, {
        action,
        outcome: 'success',
        detail: { import: prepared.format, operations: prepared.operations.length },
      });
    }
    return c.json(previewView(prepared, preview));
  } catch (error) {
    const refusal = importRefusal(error);
    if (refusal) return refuse(c, action, refusal, connection?.id);
    throw error;
  }
}

/** What an apply takes besides the document: the preview digest and the selection. */
export type ImportApplySelection = Pick<
  z.infer<typeof ImportApplyBody>,
  'digest' | 'include' | 'conflicts' | 'remove' | 'credentials'
>;
/** What a create takes besides the document. */
export type ImportCreateSelection = Pick<
  z.infer<typeof ImportCreateBody>,
  'digest' | 'include' | 'credentials' | 'name' | 'active'
>;

/**
 * Who an apply is attributed to and what its audit record adds. `editor` (default: the caller)
 * becomes an editor of everything the apply writes, a client that cannot approve it; a saved draft
 * names the client that drafted it.
 */
export interface ImportApplyOptions {
  editor?: Editor;
  detail?: Record<string, string | number | boolean | null>;
  /** A new collection only: its operations are approved as they are saved (ADR 0056). */
  approved?: boolean;
  /** A person reviews every operation, reads too (a draft whose source read like an instruction). */
  review?: boolean;
  /** Check everything and answer what the apply would do, writing nothing (`?dryRun=true`). */
  dryRun?: boolean;
  /**
   * What else the apply's batch records, decided on a state it pins (a sync proposal closed as
   * applied, only while it is still pending): `statements` join the commit, `decidedOn` fails the
   * batch unless its state still holds, and then the apply is refused with `refusal`. Nothing is
   * recorded when the apply writes nothing.
   */
  closes?: { statements: SqlStatement[]; decidedOn: DecidedOn; refusal: Refusal };
}

/** Apply an import to an existing REST connection. */
async function applyRoute(c: ApiContext): Promise<Response> {
  const action = 'gateway.api_vault.import.apply';
  const connection = await restConnection(c, action);
  if (connection instanceof Response) return connection;
  const drafting = await draftingClientRefusal(c);
  if (drafting) return refuse(c, action, drafting, connection.id);
  const dryRun = dryRunParam(c);
  if (dryRun instanceof Response) return dryRun;
  const body = await readImportBody(c, ImportApplyBody);
  if (!body.ok) return refuse(c, action, body, connection.id);
  return applyImport(c, connection, body.data, () => prepare(c, body.data), {
    dryRun,
  });
}

/**
 * Apply a prepared import to an existing REST connection: the preview is computed again from
 * `prepareImport` and must give `selection.digest`, then the selected changes commit in one batch
 * with their audit record and a new version, and the catalog is rebuilt (every changed operation
 * quarantined).
 */
/** Whether an import apply changes the binding of the connection's active environment. */
async function activeRebound(
  c: ApiContext,
  store: ApiVaultStore,
  connection: UpstreamConnection,
  environments: readonly RestEnvironment[],
  updates: readonly { stored: RestEnvironment; patch: Partial<RestEnvironment> }[],
  credentials: readonly { environment: RestEnvironment; placement: CredentialPlacement | null }[],
): Promise<boolean> {
  const active = environments.find((environment) => environment.active);
  if (!active) return false;
  const patch = updates.find((update) => update.stored.id === active.id)?.patch ?? {};
  const credential = credentials.find((entry) => entry.environment.id === active.id);
  if (!credential) return environmentBindingChanged(active, null, { ...active, ...patch }, null);
  const before = await activePlacement(c.var.gateway, store, connection, active);
  const after = { ...active, ...patch, secretRef: environmentSecretRef(active.id) };
  return environmentBindingChanged(active, before, after, credential.placement);
}

export async function applyImport(
  c: ApiContext,
  connection: UpstreamConnection,
  selection: ImportApplySelection,
  prepareImport: () => PreparedImport | Promise<PreparedImport>,
  options: ImportApplyOptions = {},
): Promise<Response> {
  const action = 'gateway.api_vault.import.apply';
  const body = { data: selection };
  const { gateway, principal } = c.var;
  const owner = connection.owner;
  const store = createApiVaultStore(gateway.db, gateway.now);
  let prepared: PreparedImport;
  let plan: ImportPlan;
  let current: CurrentCollection;
  // The version the plan is computed against, read first: the commit applies only while it is
  // still the latest, so an edit that lands while the apply awaits sealing or DNS is never overwritten.
  const seen = await createVersionStore(gateway.db, gateway.now).head(owner, connection.id);
  try {
    prepared = await prepareImport();
    current = await currentOf(c, connection);
    const preview = await previewOf(prepared, current);
    if (preview.digest !== body.data.digest) return refuse(c, action, IMPORT_STALE, connection.id);
    plan = planImport(prepared, current, preview, body.data);
  } catch (error) {
    const refusal = importRefusal(error);
    if (refusal) return refuse(c, action, refusal, connection.id);
    throw error;
  }
  const storedByName = new Map(current.environments.map((environment) => [environment.name, environment]));
  const credentialTargets = new Set([
    ...plan.newEnvironments.map((environment) => environment.name),
    ...plan.updateEnvironments.map((update) => update.stored.name),
    ...plan.unchangedEnvironments.map((environment) => environment.name),
    ...plan.keptEnvironments,
  ]);
  const badCredential = parseCredentials(body.data.credentials, credentialTargets);
  if (badCredential) return refuse(c, action, badCredential, connection.id);
  const destinations = await checkDestinations(c, [
    ...plan.newEnvironments.map((environment) => ({ name: environment.name, baseUrl: environment.baseUrl as string })),
    ...plan.updateEnvironments
      .filter((update) => update.patch.baseUrl !== undefined)
      .map((update) => ({ name: update.stored.name, baseUrl: update.patch.baseUrl as string })),
  ]);
  if (destinations) return refuse(c, action, destinations, connection.id);

  // The collection as the apply leaves it, for the link prefix check of every operation and environment.
  const removed = new Set(plan.remove);
  const replaced = new Map(plan.replace.map((operation) => [operation.name, operation]));
  const finalOperations = [
    ...current.operations
      .filter((operation) => !removed.has(operation.name))
      .map((operation) => replaced.get(operation.name) ?? operation),
    ...plan.insert,
  ];
  const finalEnvironments = [
    ...current.environments.map((environment) => ({
      name: environment.name,
      baseUrl:
        plan.updateEnvironments.find((update) => update.stored.id === environment.id)?.patch.baseUrl ??
        environment.baseUrl,
    })),
    ...plan.newEnvironments.map((environment) => ({ name: environment.name, baseUrl: environment.baseUrl as string })),
  ];
  const outside = linkPrefixRefusal(finalOperations, finalEnvironments);
  if (outside) return refuse(c, action, outside, connection.id);
  // Read before the commit (ADR 0084). A proposal from a sync source is somebody else's change, so it
  // waits like any other.
  const approves =
    options.review || options.closes
      ? undefined
      : await lowRiskApprovals(c.var.gateway, c.var.principal, store, connection, plan.insert);
  const waiting = plan.replace.length + plan.insert.length - (approves?.size ?? 0);
  if (options.dryRun) {
    const reads = approves?.size ?? 0;
    return applyDryRun(c, action, prepared, plan, current, { waiting, reads }, body.data.credentials);
  }

  const credentials = body.data.credentials ?? {};
  const planned: PlannedEnvironment[] = [];
  for (const environment of plan.newEnvironments) {
    const id = crypto.randomUUID();
    const raw = credentials[environment.name];
    let sealed: EncryptedCredential | undefined;
    if (raw !== undefined) {
      const result = await sealEnvironmentCredential(c, connection, id, raw);
      if ('error' in result) return refuse(c, action, result, connection.id);
      sealed = result.sealed;
    }
    planned.push({ id, environment: environment as PlannedEnvironment['environment'], ...(sealed ? { sealed } : {}) });
  }
  const existingCredentials: {
    environment: RestEnvironment;
    sealed: EncryptedCredential;
    placement: CredentialPlacement | null;
  }[] = [];
  for (const [name, raw] of Object.entries(credentials)) {
    const stored = storedByName.get(name);
    if (!stored) continue;
    const result = await sealEnvironmentCredential(c, connection, stored.id, raw);
    if ('error' in result) return refuse(c, action, result, connection.id);
    existingCredentials.push({ environment: stored, sealed: result.sealed, placement: result.placement });
  }

  if (emptyPlan(plan) && existingCredentials.length === 0) {
    return c.json({ applied: appliedView(plan, 0), omissions: prepared.omissions, changed: false });
  }
  const editor = options.editor ?? editorOf(principal);
  const statements = [
    // Before the writes, so no operation it adds or changes inherits an approval given earlier.
    ...store.forgetApprovals(owner, connection.id, [...plan.insert, ...plan.replace]),
    ...store.insertOperations(owner, connection.id, plan.insert, editor),
    ...plan.replace.flatMap((operation) => store.replaceOperation(owner, connection.id, operation, editor)),
    ...plan.remove.flatMap((name) => [
      store.deleteOperation(owner, connection.id, name),
      ...forgetOperationPolicy(gateway.db, { owner, connectionId: connection.id, name }),
    ]),
    ...store.forgetApprovals(owner, connection.id, [], plan.remove),
    ...planned.flatMap(({ id, environment, sealed }) =>
      store.insertEnvironment(
        owner,
        connection.id,
        {
          id,
          name: environment.name,
          baseUrl: environment.baseUrl,
          variables: environment.variables,
          credentialQuery: environment.credentialQuery,
          active: false,
          ...(sealed ? { credential: sealed } : { ownSlot: environment.needsCredential }),
        },
        editor,
      ),
    ),
    ...plan.updateEnvironments
      .filter((update) => Object.keys(update.patch).length > 0)
      .map((update) => store.updateEnvironment(owner, connection.id, update.stored.id, update.patch)),
    ...existingCredentials.map(({ environment, sealed }) =>
      store.setEnvironmentCredential(owner, connection.id, environment.id, {
        sealed,
        // The host the applied document gives it.
        baseUrl:
          plan.updateEnvironments.find((update) => update.stored.id === environment.id)?.patch.baseUrl ??
          environment.baseUrl,
      }),
    ),
  ];
  const activeRetargeted = plan.updateEnvironments.some(
    (update) => update.stored.active && Object.keys(update.patch).length > 0,
  );
  const activeBaseUrl = plan.updateEnvironments.find((update) => update.stored.active)?.patch.baseUrl;
  if (activeBaseUrl !== undefined) statements.push(store.connectionUrl(owner, connection.id, activeBaseUrl));
  // A replaced secret voids every approval still usable, as setting it through its own route does,
  // and so does a changed environment binding (a call approval is bound to its environment's).
  const rebinds = plan.updateEnvironments.some((update) => Object.keys(update.patch).length > 0);
  if (existingCredentials.length > 0 || rebinds) statements.push(store.voidApprovals(owner, connection.id));
  // The active environment's binding changed (destination, variables, credential query parameter,
  // or the credential placement its own slot now holds): its catalog approvals are forgotten in
  // the batch, as the environment routes do, so no later change back reactivates them (ADR 0034).
  if (await activeRebound(c, store, connection, current.environments, plan.updateEnvironments, existingCredentials)) {
    statements.push(store.forgetEnvironmentApprovals(owner, connection.id));
  }
  // An environment it changed is what the operations send, so the importing client cannot approve
  // the fingerprints that gives them; each operation it wrote is recorded with its write.
  const changed: EditScope[] = plan.updateEnvironments
    .filter(({ stored, patch }) => environmentBindingChanged(stored, null, { ...stored, ...patch }, null))
    .map(({ stored }) => `environment:${stored.name}` as const);
  for (const { environment, placement } of existingCredentials) {
    if (await keyRebinds(c, store, connection, environment, placement)) changed.push(`key:${environment.name}`);
  }
  statements.push(...store.markEdited(owner, connection.id, editor, changed));
  if (options.closes) statements.push(...options.closes.statements);
  const applied = appliedView(plan, existingCredentials.length + planned.filter((entry) => entry.sealed).length);
  const detail = {
    format: prepared.format,
    added: plan.insert.length,
    approvedReads: approves?.size ?? 0,
    replaced: plan.replace.length,
    renamed: plan.renamed.length,
    removed: plan.remove.length,
    kept: plan.kept.length,
    environmentsAdded: plan.newEnvironments.length,
    environmentsUpdated: applied.environments.updated.length,
    sealed: applied.credentialsSet,
    omissions: prepared.omissions.length,
    ...options.detail,
  };
  try {
    await commit(c, connection, statements, { action, detail }, undefined, false, seen, options.closes?.decidedOn);
  } catch (error) {
    if (error instanceof StaleCollection) {
      const closed = options.closes && !(await options.closes.decidedOn.holds());
      return refuse(c, action, closed && options.closes ? options.closes.refusal : IMPORT_STALE, connection.id);
    }
    throw error;
  }
  const changesOperations = plan.insert.length + plan.replace.length + plan.remove.length > 0;
  const rebuilt =
    changesOperations || activeRetargeted || existingCredentials.length > 0
      ? await rebuild(c, connection, approves)
      : {};
  const version = await createVersionStore(gateway.db, gateway.now).head(owner, connection.id);
  return c.json({ applied, omissions: prepared.omissions, changed: true, version, ...rebuilt });
}

/** Create a REST connection from an import (`POST /connections/rest-import/apply`). */
async function createRoute(c: ApiContext): Promise<Response> {
  const drafting = await draftingClientRefusal(c);
  if (drafting) return refuse(c, 'gateway.connection.add', drafting);
  const dryRun = dryRunParam(c);
  if (dryRun instanceof Response) return dryRun;
  const body = await readImportBody(c, ImportCreateBody);
  if (!body.ok) return refuse(c, 'gateway.connection.add', body);
  return createFromImport(c, body.data, () => prepare(c, body.data), { dryRun });
}

/** Create a REST connection from a prepared import, bound to its preview digest like the route. */
export async function createFromImport(
  c: ApiContext,
  selection: ImportCreateSelection,
  prepareImport: () => PreparedImport | Promise<PreparedImport>,
  options: ImportApplyOptions = {},
): Promise<Response> {
  const action = 'gateway.connection.add';
  const body = { data: selection };
  const { gateway, principal } = c.var;
  if (body.data.credentials !== undefined && hasScope(principal, SCOPES.mcpInvoke)) {
    return refuse(c, action, {
      status: 403,
      error: 'separation_of_duties',
      message: `A token that holds ${SCOPES.mcpInvoke} cannot set credentials; the owner sets them in the console`,
    });
  }
  if (!CONNECTION_NAME.test(body.data.name)) {
    return refuse(c, action, {
      status: 400,
      error: 'invalid_request',
      message: `name must match ${CONNECTION_NAME.source}`,
    });
  }
  const scope = budgetScope(principal);
  if ((await countConnections(gateway.db, scope)) >= MAX_CONNECTIONS_PER_OWNER) {
    return refuse(c, action, {
      status: 409,
      error: 'limit_reached',
      message: `${capHolder(principal)} ${MAX_CONNECTIONS_PER_OWNER} connections, the most allowed; delete one first`,
    });
  }
  const empty: CurrentCollection = { operations: [], environments: [] };
  let prepared: PreparedImport;
  let plan: ImportPlan;
  try {
    prepared = await prepareImport();
    const preview = await previewOf(prepared, empty);
    if (preview.digest !== body.data.digest) {
      return refuse(c, action, {
        status: 409,
        error: 'import_stale',
        message: 'The document changed since the preview; preview again and apply its digest',
      });
    }
    plan = planImport(prepared, empty, preview, body.data);
  } catch (error) {
    const refusal = importRefusal(error);
    if (refusal) return refuse(c, action, refusal);
    throw error;
  }
  // Approval of an operation covers it in every environment a call may pick, and the owner reviews
  // the active one: an invoking token may not slip a second host in beside it.
  if (plan.newEnvironments.length > 1 && hasScope(principal, SCOPES.mcpInvoke)) {
    return refuse(c, action, {
      status: 403,
      error: 'separation_of_duties',
      message: `A token that holds ${SCOPES.mcpInvoke} may create one environment only; name it in include.environments`,
    });
  }
  if (plan.newEnvironments.length === 0) {
    return refuse(c, action, {
      status: 400,
      error: 'invalid_import',
      message: 'A new collection needs an environment with a base URL; give environment.baseUrl',
    });
  }
  const activeName = body.data.active ?? (plan.newEnvironments[0] as PreparedEnvironment).name;
  if (!plan.newEnvironments.some((environment) => environment.name === activeName)) {
    return refuse(c, action, {
      status: 400,
      error: 'invalid_import',
      message: 'active names an environment this import does not create',
    });
  }
  const badCredential = parseCredentials(
    body.data.credentials,
    new Set(plan.newEnvironments.map((environment) => environment.name)),
  );
  if (badCredential) return refuse(c, action, badCredential);
  const destinations = await checkDestinations(
    c,
    plan.newEnvironments.map((environment) => ({ name: environment.name, baseUrl: environment.baseUrl as string })),
  );
  if (destinations) return refuse(c, action, destinations);
  const outside = linkPrefixRefusal(
    plan.insert,
    plan.newEnvironments.map((environment) => ({ name: environment.name, baseUrl: environment.baseUrl as string })),
  );
  if (outside) return refuse(c, action, outside);

  const active = plan.newEnvironments.find((environment) => environment.name === activeName) as PreparedEnvironment;
  if (options.dryRun) {
    if (await gateway.connections.getByName(principal.subject, body.data.name)) {
      return refuse(c, action, {
        status: 409,
        error: 'name_taken',
        message: `A connection named "${body.data.name}" exists`,
      });
    }
    const sealedNames = new Set(Object.keys(body.data.credentials ?? {}));
    const after = withPreparedEnvironments(withOperations(EMPTY_SNAPSHOT, plan.insert), plan, sealedNames, activeName);
    const reads = options.review ? 0 : lowRiskOf(principal, plan.insert).length;
    return dryRunAnswer(c, {
      action,
      after,
      effects: [
        'connection_created',
        ...(sealedNames.size > 0 ? (['credential_sealed'] as const) : []),
        ...(reads < plan.insert.length ? (['operations_quarantined'] as const) : []),
        ...(reads > 0 ? (['reads_enabled'] as const) : []),
        ...(plan.insert.length > 0 ? (['policy_changed'] as const) : []),
        'version_recorded',
        'catalog_rebuilt',
      ],
      preview: {
        name: body.data.name,
        active: activeName,
        applied: appliedView(plan, sealedNames.size),
        omissions: prepared.omissions,
        changed: true,
      },
    });
  }
  let created: UpstreamConnection;
  try {
    created = await gateway.connections.add(
      principal.subject,
      { name: body.data.name, url: active.baseUrl as string, credential: { type: 'none' }, kind: 'rest' },
      scope,
    );
  } catch (error) {
    if (error instanceof ConnectionStoreError) {
      const status = error.code === 'name_taken' || error.code === 'limit_reached' ? 409 : 400;
      return refuse(c, action, { status, error: error.code, message: error.message });
    }
    throw error;
  }
  const owner = principal.subject;
  const store = createApiVaultStore(gateway.db, gateway.now);
  const editor = options.editor ?? editorOf(principal);
  let sealedCount = 0;
  try {
    const credentials = body.data.credentials ?? {};
    const environments: SqlStatementList = [];
    for (const environment of plan.newEnvironments) {
      const id = crypto.randomUUID();
      const raw = credentials[environment.name];
      let sealed: EncryptedCredential | undefined;
      if (raw !== undefined) {
        const result = await sealEnvironmentCredential(c, created, id, raw);
        if ('error' in result) throw new SealRefusal(result);
        sealed = result.sealed;
        sealedCount++;
      }
      environments.push(
        ...store.insertEnvironment(
          owner,
          created.id,
          {
            id,
            name: environment.name,
            baseUrl: environment.baseUrl as string,
            variables: environment.variables,
            credentialQuery: environment.credentialQuery,
            active: environment.name === activeName,
            ...(sealed ? { credential: sealed } : { ownSlot: environment.needsCredential }),
          },
          editor,
        ),
      );
    }
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        ...environments,
        ...store.insertOperations(owner, created.id, plan.insert, editor),
        ...createVersionStore(gateway.db, gateway.now).record(owner, created.id, editor, action),
      ],
      guard: restConnectionGuard(owner, created.id),
      event: {
        action,
        outcome: 'success',
        target: created.id,
        detail: {
          kind: 'rest',
          import: prepared.format,
          operations: plan.insert.length,
          environments: plan.newEnvironments.length,
          sealed: sealedCount,
          omissions: prepared.omissions.length,
          ...(options.approved
            ? { approval: 'automatic' }
            : { approvedReads: options.review ? 0 : lowRiskOf(principal, plan.insert).length }),
          ...options.detail,
        },
      },
    });
  } catch (error) {
    // Nothing of the connection may stay half made.
    await gateway.connections.remove(owner, created.id).catch(() => undefined);
    if (error instanceof SealRefusal) return refuse(c, action, error.refusal);
    throw error;
  }
  // Approved is what this request wrote, not what the collection holds by now: an environment changed
  // since the commit gives other fingerprints, and its operations wait for a person.
  const written = plan.newEnvironments.find((environment) => environment.name === activeName);
  const runs = options.approved ? plan.insert : options.review ? [] : lowRiskOf(principal, plan.insert);
  const environment = runs.length > 0 && written ? await store.activeEnvironment(owner, created.id) : null;
  const approves =
    environment && written
      ? await fingerprintsOf(
          runs,
          {
            ...environment,
            baseUrl: written.baseUrl as string,
            variables: written.variables,
            credentialQuery: written.credentialQuery,
          },
          // Without a slot of its own the environment sends the connection's credential, which is `none`.
          written.needsCredential ? null : { type: 'none', headers: [] },
        )
      : undefined;
  const rebuilt = await rebuild(c, created, approves);
  return c.json(
    {
      applied: appliedView(plan, sealedCount),
      omissions: prepared.omissions,
      changed: true,
      version: 1,
      ...rebuilt,
    },
    201,
  );
}

/** `snapshot` with the import's new environments added (inactive unless named `activeName`). */
function withPreparedEnvironments(
  snapshot: CollectionSnapshot,
  plan: ImportPlan,
  sealedNames: ReadonlySet<string>,
  activeName?: string,
): CollectionSnapshot {
  let after = snapshot;
  for (const environment of plan.newEnvironments) {
    after = withEnvironment(after, {
      name: environment.name,
      baseUrl: environment.baseUrl as string,
      variables: environment.variables,
      credentialQuery: environment.credentialQuery,
      active: environment.name === activeName,
      ownCredential: environment.needsCredential || sealedNames.has(environment.name),
    });
  }
  return after;
}

/** The dry run of an apply into an existing collection: everything checked, nothing sealed or written. */
function applyDryRun(
  c: ApiContext,
  action: string,
  prepared: PreparedImport,
  plan: ImportPlan,
  current: CurrentCollection,
  { waiting, reads }: { waiting: number; reads: number },
  supplied: Record<string, unknown> | undefined,
): Response {
  const sealedNames = new Set(Object.keys(supplied ?? {}));
  const before = snapshotOf(current.operations, current.environments);
  let after = withOperations(before, [...plan.insert, ...plan.replace], plan.remove);
  for (const update of plan.updateEnvironments) {
    after = withEnvironment(after, {
      ...snapshotEnvironment(update.stored),
      ...update.patch,
      ownCredential: update.stored.secretRef.startsWith('environment:') || sealedNames.has(update.stored.name),
    });
  }
  after = withPreparedEnvironments(after, plan, sealedNames);
  const empty = emptyPlan(plan) && sealedNames.size === 0;
  const writesOperations = plan.insert.length + plan.replace.length > 0;
  return dryRunAnswer(c, {
    action,
    before,
    after,
    effects: empty
      ? []
      : [
          ...(waiting > 0 ? (['operations_quarantined'] as const) : []),
          ...(reads > 0 ? (['reads_enabled'] as const) : []),
          ...(writesOperations ? (['policy_changed'] as const) : []),
          ...(plan.remove.length > 0 ? (['operations_stale'] as const) : []),
          ...(sealedNames.size > 0 ? (['credential_sealed'] as const) : []),
          ...(current.environments.some((environment) => sealedNames.has(environment.name))
            ? (['approvals_voided'] as const)
            : []),
          'version_recorded',
          'catalog_rebuilt',
        ],
    preview: { applied: appliedView(plan, sealedNames.size), omissions: prepared.omissions, changed: !empty },
  });
}

type SqlStatementList = ReturnType<ReturnType<typeof createApiVaultStore>['insertEnvironment']>;

class SealRefusal extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.message);
  }
}

/** The import, export-format and version routes of REST collections; mounted only with `API_VAULT_ENABLED`. */
export function registerImportVersionRoutes(api: Hono<ApiEnv>): void {
  api.post('/connections/rest-import/preview', (c) => previewRoute(c, null, 'gateway.api_vault.import.preview'));
  api.post('/connections/rest-import/apply', (c) => createRoute(c));
  api.post('/connections/:id/import/preview', async (c) => {
    const action = 'gateway.api_vault.import.preview';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    return previewRoute(c, connection, action);
  });
  api.post('/connections/:id/import/apply', (c) => applyRoute(c));
  registerVersionRoutes(api);
}
