import type { CollectionDiff } from '../../apivault/diff.js';
import { parseImport } from '../../apivault/import/index.js';
import { ImportError, type ImportFormat, type Omission } from '../../apivault/import/types.js';
import {
  type CurrentCollection,
  type ImportPreview,
  type PreparedImport,
  prepareImport,
  previewOf,
} from '../../apivault/import-plan.js';
import type { OperationInput, RestOperation } from '../../apivault/model.js';
import type { ApiProtocol } from '../../apivault/protocols/protocol-flags.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { SYNC_LIMITS } from '../../apivault/sync/source-model.js';
import type { Suggestion } from '../../apivault/sync/suggest.js';
import {
  createSyncStore,
  type ProposalContent,
  type ProposalOrigin,
  proposalClients,
  proposalState,
  type SourceOutcome,
  type SyncProposal,
  type SyncSource,
} from '../../apivault/sync/sync-store.js';
import { createVersionStore } from '../../apivault/versions.js';
import { recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import { SafeFetchError } from '../../net/errors.js';
import type { SqlStatement } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { operationCheckFor, operationInput } from './api-draft-service.js';
import type { GatewayContext } from './context.js';
import { affectedProfiles, readOwnerProfiles, SKILL_DEPENDENCIES } from './monitoring-impact.js';
import { BUILTIN_DEFAULT_PROFILE } from './profile-store.js';
import { operationView } from './rest-api-vault.js';

/**
 * Sync and suggested fixes of REST collections (ADR 0045), shared by the management routes, the MCP
 * tool and the scheduled run. Three producers make **proposals**: a source check (an OpenAPI URL or a
 * Git raw file, fetched through the SSRF guard with no redirect, a size cap and conditional
 * validators), a sanitized HAR or network log, and call history. A proposal is an import preview
 * (operations only: a remote document never sets an environment, a base URL or a credential), its
 * diff and digest, the suggestions behind it and the dependency impact of what it removes or breaks,
 * bound to the collection version it was computed against. Nothing here applies it: the apply is the
 * import apply path, by a person on another client (`rest-api-sync.ts`).
 */

/** The client a source's proposals are attributed to: the document, never the client that asked. */
export const SYNC_CLIENT_ID = 'agentkit-mcp-sync';

/** Who proposed: the caller for evidence and history, the sync client for a source. */
export interface Proposer {
  subject: string;
  clientId: string;
}

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

/** A refusal of the service: an HTTP status, a code and a message without values. */
export interface SyncRefusal {
  status: 400 | 403 | 404 | 409 | 413 | 422;
  error: string;
  message: string;
}

export async function currentCollection(
  ctx: GatewayContext,
  connection: UpstreamConnection,
): Promise<CurrentCollection> {
  const store = createApiVaultStore(ctx.db, ctx.now);
  const [operations, environments] = await Promise.all([
    store.listOperations(connection.owner, connection.id),
    store.listEnvironments(connection.owner, connection.id),
  ]);
  return { operations, environments };
}

/**
 * The prepared import of stored definitions: operations only, validated again under this instance's
 * protocols. A proposal's digest is computed from this same reconstruction, so the apply, which
 * repeats it, gives the same digest unless the collection moved.
 */
export function preparedOf(
  format: ImportFormat,
  title: string | null,
  operations: readonly OperationInput[],
  omissions: readonly Omission[],
  protocols: readonly ApiProtocol[],
): PreparedImport {
  return prepareImport(
    {
      format,
      ...(title ? { title } : {}),
      operations: [...operations],
      environments: [],
      auth: null,
      omissions: [...omissions],
    },
    operationCheckFor(protocols),
  );
}

/** The prepared import a stored proposal applies. */
export function proposalImport(proposal: SyncProposal, protocols: readonly ApiProtocol[]): PreparedImport {
  const { content } = proposal;
  return preparedOf(
    content.format as ImportFormat,
    content.title,
    (content.operations as unknown as RestOperation[]).map(operationInput),
    content.omissions as unknown as Omission[],
    protocols,
  );
}

const changesOperations = (diff: CollectionDiff) =>
  diff.operations.added.length + diff.operations.removed.length + diff.operations.changed.length > 0;

/**
 * What the proposal would break, with what depends on it (ADR 0031): each removed operation and
 * each one with a breaking change, its recent use from the catalog, and the exposure profiles that
 * pin, list or expose it. Null when it breaks nothing. Two bounded reads.
 */
export async function proposalImpact(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  diff: CollectionDiff,
): Promise<Record<string, unknown> | null> {
  const breaking = new Map<string, string[]>();
  for (const name of diff.operations.removed) breaking.set(name, ['operation_removed']);
  for (const change of diff.operations.changed) {
    if (change.breaking.length > 0) breaking.set(change.name, [...new Set(change.breaking.map((entry) => entry.code))]);
  }
  if (breaking.size === 0) return null;
  const names = [...breaking.keys()].sort().slice(0, 100);
  const { results } = await ctx.db
    .prepare(
      `SELECT name, use_count, last_used_at FROM catalog_tools WHERE owner = ? AND connection_id = ?
       AND name IN (${names.map(() => '?').join(', ')})`,
    )
    .bind(connection.owner, connection.id, ...names)
    .all<{ name: string; use_count: number | null; last_used_at: number | null }>();
  const used = new Map(results.map((row) => [row.name, row]));
  const profiles = affectedProfiles(
    await readOwnerProfiles(ctx.profiles, connection.owner),
    BUILTIN_DEFAULT_PROFILE,
    connection.id,
    names,
  );
  return {
    operations: names.map((name) => ({
      name,
      breaking: breaking.get(name) ?? [],
      useCount: used.get(name)?.use_count ?? 0,
      lastUsedAt: used.get(name)?.last_used_at ?? null,
    })),
    truncated: breaking.size > names.length,
    profiles,
    skills: SKILL_DEPENDENCIES,
    // The monitoring view of the connection (ADR 0031), served with GATEWAY_MONITORING_ENABLED.
    monitoringPath: ctx.config.gatewayMonitoringEnabled ? `/api/v1/connections/${connection.id}/impact` : null,
  };
}

export interface PlannedProposal {
  proposal: SyncProposal;
  statements: SqlStatement[];
  preview: ImportPreview;
}

/**
 * Plan a proposal of `prepared` against the collection as it stands: null when it would change no
 * operation (the collection is in sync), a refusal when it is too large to keep.
 */
export async function planProposal(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  prepared: PreparedImport,
  meta: {
    origin: ProposalOrigin;
    sourceId: string | null;
    proposer: Proposer;
    /** The client that added the source (source proposals only). */
    sourceClient?: string | null;
    /** The client whose request produced the proposal; absent for a scheduled check. */
    requestedByClient?: string | null;
    /** Computed from opted-in payload history: only a person may read it. */
    personOnly?: boolean;
    suggestions: readonly Suggestion[];
    suggestionsTotal: number;
    evidence: Record<string, unknown>;
  },
): Promise<PlannedProposal | null | SyncRefusal> {
  const current = await currentCollection(ctx, connection);
  const baseVersion = await createVersionStore(ctx.db, ctx.now).head(connection.owner, connection.id);
  const preview = await previewOf(prepared, current);
  if (!changesOperations(preview.diff)) return null;
  const content: ProposalContent = {
    format: prepared.format,
    title: prepared.title ?? null,
    operations: prepared.operations as unknown as Record<string, unknown>[],
    diff: preview.diff as unknown as Record<string, unknown>,
    conflicts: preview.conflicts as unknown as Record<string, unknown>[],
    omissions: prepared.omissions as unknown as Record<string, unknown>[],
    suggestions: meta.suggestions as unknown as Record<string, unknown>[],
    suggestionsTotal: meta.suggestionsTotal,
    evidence: meta.evidence,
    impact: await proposalImpact(ctx, connection, preview.diff),
  };
  if (new TextEncoder().encode(JSON.stringify(content)).byteLength > SYNC_LIMITS.maxStoredBytes) {
    return {
      status: 413,
      error: 'proposal_too_large',
      message: `The proposal exceeds ${SYNC_LIMITS.maxStoredBytes} bytes; narrow the source or the log`,
    };
  }
  const proposal = {
    id: crypto.randomUUID(),
    owner: connection.owner,
    connectionId: connection.id,
    origin: meta.origin,
    sourceId: meta.sourceId,
    proposedBy: meta.proposer,
    sourceClient: meta.sourceClient ?? null,
    requestedByClient: meta.requestedByClient ?? null,
    personOnly: meta.personOnly === true,
    baseVersion,
    digest: preview.digest,
    content,
  };
  const { statements, createdAt, expiresAt } = createSyncStore(ctx.db, ctx.now).insertProposal(proposal);
  return {
    proposal: {
      ...proposal,
      status: 'pending',
      createdAt,
      expiresAt,
      decidedAt: null,
      decidedByClient: null,
    },
    statements,
    preview,
  };
}

/** A proposal as its reviewer reads it, with the request that applies it. */
export function proposalView(proposal: SyncProposal, now: number, headVersion: number | null) {
  const { content } = proposal;
  const state = proposalState(proposal, now);
  return {
    proposalId: proposal.id,
    origin: proposal.origin,
    sourceId: proposal.sourceId,
    status: state,
    proposedByClient: proposal.proposedBy.clientId,
    sourceClient: proposal.sourceClient,
    requestedByClient: proposal.requestedByClient,
    personOnly: proposal.personOnly,
    baseVersion: proposal.baseVersion,
    stale: headVersion === null ? null : headVersion !== proposal.baseVersion,
    digest: proposal.digest,
    createdAt: proposal.createdAt,
    expiresAt: proposal.expiresAt,
    decidedAt: proposal.decidedAt,
    format: content.format,
    title: content.title,
    operations: (content.operations as unknown as RestOperation[]).map(operationView),
    diff: content.diff,
    conflicts: content.conflicts,
    omissions: content.omissions,
    suggestions: content.suggestions,
    suggestionsTotal: content.suggestionsTotal,
    evidence: content.evidence,
    impact: content.impact,
    apply: {
      method: 'POST',
      path: `/api/v1/connections/${proposal.connectionId}/sync/proposals/${proposal.id}/apply`,
      body: { digest: proposal.digest },
      who: `A person, signed in directly, on a management client other than ${proposalClients(proposal).join(', ')} (which proposed it, added its source or asked for it); every operation it writes starts quarantined until a person approves it from a client other than the one that applied it.`,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Source checks
// ---------------------------------------------------------------------------------------------

/** What one source check did. */
export interface CheckResult {
  status: SourceOutcome['status'];
  errorCode: string | null;
  /** The upstream's HTTP status, when it answered. */
  httpStatus: number | null;
  proposal: SyncProposal | null;
  diff: CollectionDiff | null;
}

const ACCEPT = 'application/json, application/yaml, application/x-yaml, text/yaml, text/plain;q=0.8, */*;q=0.1';
const SOURCE_FORMATS: readonly ImportFormat[] = ['openapi', 'postman', 'collection'];

/** The fetch failure of a source as a stable code; never the upstream's text. */
function fetchFailure(error: unknown): string {
  if (error instanceof SafeFetchError) {
    if (error.code === 'too_many_redirects' || error.code === 'cross_origin_redirect') return 'source_redirected';
    if (error.code === 'response_too_large') return 'source_too_large';
    if (error.code === 'blocked_destination' || error.code === 'insecure_scheme') return 'blocked_destination';
    return 'source_unreachable';
  }
  return 'source_unreachable';
}

/**
 * Check one source: one conditional GET (no redirect, the import's size cap), and when the document
 * changed, parse it within the import bounds and propose the difference. An unreachable source, an
 * unexpected status, or a document that does not parse records an error and changes nothing; the
 * collection is never written here. `force` skips the validators and proposes even an unchanged
 * document when it differs from the collection.
 */
export async function checkSource(
  ctx: GatewayContext,
  source: SyncSource,
  options: {
    force?: boolean;
    principal: Principal;
    auditAlways: boolean;
    /** The client that asked for this check on demand; absent for a scheduled check. */
    requestedByClient?: string;
  },
): Promise<CheckResult> {
  const store = createSyncStore(ctx.db, ctx.now);
  const headers: Record<string, string> = { accept: ACCEPT };
  if (!options.force && source.etag) headers['if-none-match'] = source.etag;
  if (!options.force && source.lastModified) headers['if-modified-since'] = source.lastModified;
  const finish = async (
    outcome: SourceOutcome,
    httpStatus: number | null,
    planned: PlannedProposal | null = null,
  ): Promise<CheckResult> => {
    const statements = [...(planned?.statements ?? []), store.recordCheck(source, outcome, planned?.proposal.id)];
    const event = {
      action: 'gateway.api_vault.sync.check',
      outcome: outcome.status === 'error' ? ('error' as const) : ('success' as const),
      target: source.connectionId,
      detail: {
        source: source.id,
        status: outcome.status,
        ...(outcome.errorCode ? { reason: outcome.errorCode } : {}),
        ...(planned ? { proposal: planned.proposal.id, digest: planned.proposal.digest } : {}),
      },
    };
    let results: unknown[];
    if (options.auditAlways || planned) {
      results = await recordWithChange(ctx.db, ctx.audit, options.principal, { statements, event });
    } else {
      results = await ctx.db.batch(statements);
    }
    const stored = planned ? store.insertedAt(results, planned.statements.length - 1) : false;
    if (planned && !stored) {
      return {
        status: 'error',
        errorCode: 'limit_reached',
        httpStatus,
        proposal: null,
        diff: planned.preview.diff,
      };
    }
    return {
      status: outcome.status,
      errorCode: outcome.errorCode,
      httpStatus,
      proposal: planned?.proposal ?? null,
      diff: planned?.preview.diff ?? null,
    };
  };
  const failed = (code: string, httpStatus: number | null = null) =>
    finish({ status: 'error', errorCode: code, changed: false }, httpStatus);

  let response: Response;
  try {
    response = await ctx.upstreamFetch([], {
      maxRedirects: 0,
      maxResponseBytes: SYNC_LIMITS.maxDocumentBytes,
      timeoutMs: SYNC_LIMITS.fetchTimeoutMs,
    })(source.url, { method: 'GET', headers });
  } catch (error) {
    return failed(fetchFailure(error));
  }
  const etag = response.headers.get('etag');
  const lastModified = response.headers.get('last-modified');
  const validators = {
    etag: etag && etag.length <= 256 ? etag : null,
    lastModified: lastModified && lastModified.length <= 64 ? lastModified : null,
  };
  if (response.status === 304) {
    await response.body?.cancel().catch(() => undefined);
    return finish(
      { status: 'unchanged', errorCode: null, changed: false, ...validators, contentDigest: source.contentDigest },
      304,
    );
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return failed('source_status', response.status);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return failed(fetchFailure(error), 200);
  }
  const contentDigest = await sha256(text);
  if (!options.force && contentDigest === source.contentDigest) {
    return finish({ status: 'unchanged', errorCode: null, changed: false, ...validators, contentDigest }, 200);
  }
  let prepared: PreparedImport;
  try {
    const parsed = parseImport(source.format, text);
    if (!SOURCE_FORMATS.includes(parsed.format)) return failed('source_format', 200);
    const first = prepareImport(
      { ...parsed, environments: [], auth: null },
      operationCheckFor(ctx.config.apiVaultProtocols),
    );
    // Computed from the stored form, as the apply will be.
    prepared = preparedOf(
      first.format,
      first.title ?? null,
      first.operations.map(operationInput),
      first.omissions,
      ctx.config.apiVaultProtocols,
    );
  } catch (error) {
    if (error instanceof ImportError) return failed(error.code, 200);
    throw error;
  }
  const connection = await ctx.connections.get(source.owner, source.connectionId);
  if (connection?.kind !== 'rest') return failed('not_found', 200);
  const planned = await planProposal(ctx, connection, prepared, {
    origin: 'source',
    sourceId: source.id,
    proposer: { subject: source.owner, clientId: SYNC_CLIENT_ID },
    // The client that chose the document, and the one that asked for this check, never apply it.
    sourceClient: source.createdByClient,
    requestedByClient: options.requestedByClient ?? null,
    suggestions: [],
    suggestionsTotal: 0,
    evidence: {
      source: { id: source.id, kind: source.kind, url: source.url },
      contentDigest,
      operations: prepared.operations.length,
    },
  });
  if (planned === null) {
    return finish({ status: 'in_sync', errorCode: null, changed: true, ...validators, contentDigest }, 200);
  }
  if ('error' in planned) return failed(planned.error, 200);
  return finish({ status: 'changed', errorCode: null, changed: true, ...validators, contentDigest }, 200, planned);
}
