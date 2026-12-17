import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { assertJsonDepth } from '../../apivault/import/structured.js';
import { CONFLICT_STRATEGIES } from '../../apivault/import-plan.js';
import { API_VAULT_LIMITS } from '../../apivault/model.js';
import { LOG_FORMATS, LOG_LIMITS } from '../../apivault/sync/evidence-log.js';
import { SourceError, SourceInput, SYNC_LIMITS, validateSource } from '../../apivault/sync/source-model.js';
import { SUGGEST_LIMITS } from '../../apivault/sync/suggest.js';
import {
  createSyncStore,
  PROPOSAL_STATES,
  type ProposalState,
  proposalClients,
  proposalState,
  type SyncProposal,
  type SyncSource,
} from '../../apivault/sync/sync-store.js';
import { createVersionStore } from '../../apivault/versions.js';
import { recordWithChange } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import { batchChanges } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { type SuggestionOutcome, suggestFromHistory, suggestFromLog } from './api-sync-evidence.js';
import { checkSource, proposalImport, proposalView, type SyncRefusal } from './api-sync-service.js';
import { dryRunAnswer, dryRunParam } from './api-vault-dry-run.js';
import { draftingClientRefusal, type Refusal, refuse, restConnection } from './rest-api-vault.js';
import { applyImport } from './rest-api-vault-import.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  fieldsParam,
  pageParams,
  readBody,
  readCappedText,
  selectFields,
  validateBody,
} from './rest-helpers.js';

/**
 * Sync sources, evidence and proposals of REST collections (ADR 0045), mounted only with
 * `API_VAULT_SYNC_ENABLED` behind the management gate (`mcp:manage`; a change also needs a token
 * without `mcp:invoke`). Every producer only **proposes**: a source check, an uploaded HAR or network
 * log, or call history yields a stored, expiring, secret-free proposal bound to the collection
 * version it was computed against. The registry changes only through `.../apply`, which is the import
 * apply path (digest-bound, one batch with its audit record, a version and the proposal's closing,
 * every written operation quarantined and recorded as edited by the applying client). Apply and
 * dismiss are a person's act (`person_only`); apply is refused from the client the proposal is
 * attributed to, the one that added its source and the one that asked for it
 * (`separation_of_duties`), for a stale (`version_stale`, `import_stale`) or expired proposal, and
 * from a client holding an API draft. A proposal computed from opted-in payload history is read by a
 * person only.
 */

const SOURCE_ACTION = 'gateway.api_vault.sync.source';
const APPLY_ACTION = 'gateway.api_vault.sync.apply';

export const SourceCheckBody = z
  .object({
    force: z
      .boolean()
      .optional()
      .describe(
        'Fetch without the stored validators and propose even an unchanged document that differs from the collection',
      ),
  })
  .strict();

const MinEvidence = z
  .number()
  .int()
  .min(1)
  .max(SUGGEST_LIMITS.maxMinEvidence)
  .optional()
  .describe(`Observations a suggestion needs (default ${SUGGEST_LIMITS.defaultMinEvidence})`);

export const EvidenceBody = z
  .object({
    format: z.enum(LOG_FORMATS).default('auto'),
    log: z
      .union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
      .describe(
        'A HAR 1.2 file, or a network log (a JSON array or JSON lines of {method, url, status, requestBody, responseBody, requestContentType, responseContentType}). Sanitized and never stored',
      ),
    minEvidence: MinEvidence,
  })
  .strict();

export const SuggestionsBody = z
  .object({
    since: z.number().int().min(0).optional().describe('Read calls from this time (ms); the last 30 days by default'),
    minEvidence: MinEvidence,
  })
  .strict();

const Resolution = z.object({ strategy: z.enum(CONFLICT_STRATEGIES), name: z.string().max(64).optional() }).strict();

export const ProposalApplyBody = z
  .object({
    digest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe('The digest the proposal answered; a changed proposal or collection refuses the apply'),
    include: z
      .object({
        operations: z.array(z.string().max(64)).max(API_VAULT_LIMITS.maxOperationsPerConnection).optional(),
      })
      .strict()
      .optional()
      .describe('The operations to apply, by name; all of them when absent'),
    conflicts: z
      .object({ operations: z.record(z.string().max(64), Resolution).optional() })
      .strict()
      .optional()
      .describe('Per changed operation: `keep` (default), `replace`, or `rename` with a new `name`'),
    remove: z
      .array(z.string().max(64))
      .max(API_VAULT_LIMITS.maxOperationsPerConnection)
      .optional()
      .describe('Operations to delete, each one the proposal lists as removed'),
  })
  .strict();

/** A source as listed: its URL and schedule, never a validator value. */
export function sourceView(source: SyncSource) {
  return {
    sourceId: source.id,
    kind: source.kind,
    url: source.url,
    git: source.git,
    format: source.format,
    intervalMinutes: source.intervalMinutes,
    enabled: source.enabled,
    status: source.status,
    errorCode: source.errorCode,
    failures: source.failures,
    conditional: source.etag !== null || source.lastModified !== null,
    checkedAt: source.checkedAt,
    changedAt: source.changedAt,
    nextCheckAt: source.nextCheckAt,
    createdAt: source.createdAt,
  };
}

const SOURCE_FIELDS = Object.keys(
  sourceView({
    id: '',
    owner: '',
    connectionId: '',
    kind: 'openapi_url',
    url: '',
    format: 'auto',
    git: null,
    intervalMinutes: 0,
    enabled: true,
    etag: null,
    lastModified: null,
    contentDigest: null,
    status: 'unchecked',
    errorCode: null,
    failures: 0,
    checkedAt: null,
    changedAt: null,
    nextCheckAt: 0,
    createdByClient: '',
    createdAt: 0,
    updatedAt: 0,
  }),
);

const PROPOSAL_SUMMARY_FIELDS = [
  'proposalId',
  'origin',
  'sourceId',
  'status',
  'proposedByClient',
  'personOnly',
  'baseVersion',
  'digest',
  'createdAt',
  'expiresAt',
  'decidedAt',
  'added',
  'removed',
  'changed',
  'breaking',
  'suggestions',
] as const;

const failed = (refusal: SyncRefusal | Refusal): Refusal => ({
  status: refusal.status,
  error: refusal.error,
  message: refusal.message,
});

/** Read a log upload: its own size cap, the JSON nesting bounded before parsing. */
async function readEvidenceBody(c: ApiContext): Promise<z.infer<typeof EvidenceBody> | Refusal> {
  const text = await readCappedText(c.req.raw, LOG_LIMITS.maxLogBytes + 64 * 1024);
  if (text === null) {
    return { status: 413, error: 'log_too_large', message: `The upload exceeds ${LOG_LIMITS.maxLogBytes} bytes` };
  }
  let raw: unknown;
  try {
    // A JSON body's nesting is bounded before it is parsed (a nested log is checked again inside).
    assertJsonDepth(text, LOG_LIMITS.maxDepth + 8);
  } catch {
    return { status: 400, error: 'log_too_complex', message: 'The upload nests too deeply' };
  }
  try {
    raw = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    return { status: 400, error: 'invalid_request', message: 'Request body must be JSON' };
  }
  const body = validateBody(EvidenceBody, raw);
  if (!body.ok) return { status: body.status, error: body.error, message: body.message };
  return body.data;
}

async function headOf(c: ApiContext, connection: UpstreamConnection): Promise<number> {
  return createVersionStore(c.var.gateway.db, c.var.gateway.now).head(connection.owner, connection.id);
}

/** Answer a suggestion run: store its proposal (when it has fixes) with the audit record, or preview it. */
async function answerSuggestions(
  c: ApiContext,
  connection: UpstreamConnection,
  outcome: SuggestionOutcome,
  dryRun: boolean,
  action: string,
): Promise<Response> {
  const { gateway, principal } = c.var;
  const { planned, result, evidence } = outcome;
  const now = gateway.now();
  const head = planned ? planned.proposal.baseVersion : null;
  const body = {
    proposal: planned ? proposalView(planned.proposal, now, head) : null,
    suggestions: result.suggestions,
    suggestionsTotal: result.total,
    evidence,
  };
  if (dryRun) {
    return dryRunAnswer(c, { action, effects: planned ? ['proposal_recorded'] : [], preview: body });
  }
  if (!planned) {
    await gateway.audit.record(principal, {
      action,
      outcome: 'success',
      target: connection.id,
      detail: { proposal: null, suggestions: result.total },
    });
    return c.json(body, 200);
  }
  const results = await recordWithChange(gateway.db, gateway.audit, principal, {
    statements: planned.statements,
    event: {
      action,
      outcome: 'success',
      target: connection.id,
      detail: {
        proposal: planned.proposal.id,
        digest: planned.proposal.digest,
        origin: planned.proposal.origin,
        suggestions: result.total,
        removedValues: typeof evidence.secretsRemovedTotal === 'number' ? evidence.secretsRemovedTotal : 0,
      },
    },
  });
  if (!createSyncStore(gateway.db, gateway.now).insertedAt(results, planned.statements.length - 1)) {
    return refuse(c, action, LIMIT, connection.id);
  }
  return c.json(body, 201);
}

/** Applying or dismissing a proposal is a person's act; so is reading one made from payloads. */
const PERSON_ONLY: Refusal = {
  status: 403,
  error: 'person_only',
  message:
    'A person signed in directly applies or dismisses a proposal, and reads one computed from payload history; a delegated or service token cannot',
};

/** Whether the caller may read `proposal`: one computed from opted-in payloads is a person's only. */
const readable = (c: ApiContext, proposal: SyncProposal) => !proposal.personOnly || canDecideApprovals(c.var.principal);

const LIMIT: Refusal = {
  status: 409,
  error: 'limit_reached',
  message: 'The collection holds the most pending proposals; apply or dismiss one first',
};

/** The sync routes of REST collections; mounted only with `API_VAULT_SYNC_ENABLED`. */
export function registerApiSyncRoutes(api: Hono<ApiEnv>): void {
  api.get('/connections/:id/sync/sources', async (c) => {
    const connection = await restConnection(c, `${SOURCE_ACTION}.list`);
    if (connection instanceof Response) return connection;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, SOURCE_FIELDS);
    if (fields instanceof Response) return fields;
    const all = await createSyncStore(c.var.gateway.db, c.var.gateway.now).listSources(connection.owner, connection.id);
    const items = all.slice(page.offset, page.offset + page.limit);
    return c.json({
      items: items.map((source) => selectFields(sourceView(source), fields)),
      total: all.length,
      nextOffset: page.offset + page.limit < all.length ? page.offset + page.limit : null,
    });
  });

  api.post('/connections/:id/sync/sources', async (c) => {
    const action = `${SOURCE_ACTION}.add`;
    const { gateway, principal } = c.var;
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await readBody(c, SourceInput);
    if (body instanceof Response) return body;
    let config: ReturnType<typeof validateSource>;
    try {
      config = validateSource(body);
      await assertPublicDestination(config.url, gateway.destinationPolicy);
    } catch (error) {
      if (error instanceof SourceError || error instanceof SafeFetchError) {
        return refuse(c, action, { status: 400, error: error.code, message: error.message }, connection.id);
      }
      throw error;
    }
    const store = createSyncStore(gateway.db, gateway.now);
    const counts = await store.countSources(connection.owner, connection.id);
    if (counts.connection >= SYNC_LIMITS.maxSourcesPerConnection || counts.owner >= SYNC_LIMITS.maxSourcesPerOwner) {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'limit_reached',
          message: `The collection (${SYNC_LIMITS.maxSourcesPerConnection}) or the owner (${SYNC_LIMITS.maxSourcesPerOwner}) already follows the most sources; remove one first`,
        },
        connection.id,
      );
    }
    const id = crypto.randomUUID();
    const preview = {
      source: {
        ...sourceView({ ...placeholder(connection, id, principal.clientId, gateway.now()), ...flatten(config) }),
      },
    };
    if (dryRun) return dryRunAnswer(c, { action, effects: ['sync_source_added'], preview });
    const [inserted] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [store.insertSource(connection.owner, connection.id, id, config, principal.clientId)],
      event: {
        action,
        outcome: 'success',
        target: connection.id,
        detail: { source: id, kind: config.kind, interval: config.intervalMinutes },
      },
      applied: (results) => batchChanges(results[0]) > 0,
    });
    if (batchChanges(inserted) === 0) {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'limit_reached',
          message: 'The collection or the owner already follows the most sources',
        },
        connection.id,
      );
    }
    const stored = await store.getSource(connection.owner, connection.id, id);
    return c.json({ source: stored ? sourceView(stored) : preview.source }, 201);
  });

  api.get('/connections/:id/sync/sources/:source', async (c) => {
    const connection = await restConnection(c, `${SOURCE_ACTION}.get`);
    if (connection instanceof Response) return connection;
    const source = await createSyncStore(c.var.gateway.db, c.var.gateway.now).getSource(
      connection.owner,
      connection.id,
      c.req.param('source'),
    );
    if (!source) return apiError(c, 404, 'not_found', 'No such source');
    return c.json({ source: sourceView(source) });
  });

  api.delete('/connections/:id/sync/sources/:source', async (c) => {
    const action = `${SOURCE_ACTION}.remove`;
    const { gateway, principal } = c.var;
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const store = createSyncStore(gateway.db, gateway.now);
    const id = c.req.param('source');
    const source = await store.getSource(connection.owner, connection.id, id);
    if (!source)
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such source' }, connection.id);
    if (dryRun)
      return dryRunAnswer(c, { action, effects: ['sync_source_removed'], preview: { source: sourceView(source) } });
    const [removed] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [store.removeSource(connection.owner, connection.id, id)],
      event: { action, outcome: 'success', target: connection.id, detail: { source: id } },
      applied: (results) => batchChanges(results[0]) > 0,
    });
    if (batchChanges(removed) === 0) return apiError(c, 404, 'not_found', 'No such source');
    return c.body(null, 204);
  });

  api.post('/connections/:id/sync/sources/:source/check', async (c) => {
    const action = 'gateway.api_vault.sync.check';
    const { gateway, principal } = c.var;
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const body = await readBody(c, SourceCheckBody);
    if (body instanceof Response) return body;
    const store = createSyncStore(gateway.db, gateway.now);
    const source = await store.getSource(connection.owner, connection.id, c.req.param('source'));
    if (!source)
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such source' }, connection.id);
    const result = await checkSource(gateway, source, {
      force: body.force === true,
      principal,
      auditAlways: true,
      requestedByClient: principal.clientId,
    });
    const after = (await store.getSource(connection.owner, connection.id, source.id)) ?? source;
    const now = gateway.now();
    return c.json({
      source: sourceView(after),
      check: { status: result.status, errorCode: result.errorCode, httpStatus: result.httpStatus },
      proposal: result.proposal ? proposalView(result.proposal, now, result.proposal.baseVersion) : null,
    });
  });

  api.post('/connections/:id/sync/evidence', async (c) => {
    const action = 'gateway.api_vault.sync.evidence';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await readEvidenceBody(c);
    if ('error' in body) return refuse(c, action, body, connection.id);
    const log = typeof body.log === 'string' ? body.log : JSON.stringify(body.log);
    const outcome = await suggestFromLog(c.var.gateway, connection, c.var.principal, {
      format: body.format,
      log,
      minEvidence: body.minEvidence ?? SUGGEST_LIMITS.defaultMinEvidence,
    });
    if ('error' in outcome) return refuse(c, action, failed(outcome), connection.id);
    return answerSuggestions(c, connection, outcome, dryRun, action);
  });

  api.post('/connections/:id/sync/suggestions', async (c) => {
    const action = 'gateway.api_vault.sync.suggest';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await readBody(c, SuggestionsBody);
    if (body instanceof Response) return body;
    const outcome = await suggestFromHistory(c.var.gateway, connection, c.var.principal, {
      since: body.since,
      minEvidence: body.minEvidence ?? SUGGEST_LIMITS.defaultMinEvidence,
    });
    if ('error' in outcome) return refuse(c, action, failed(outcome), connection.id);
    return answerSuggestions(c, connection, outcome, dryRun, action);
  });

  api.get('/connections/:id/sync/proposals', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.sync.proposals');
    if (connection instanceof Response) return connection;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, PROPOSAL_SUMMARY_FIELDS);
    if (fields instanceof Response) return fields;
    const status = c.req.query('status');
    if (status !== undefined && !(PROPOSAL_STATES as readonly string[]).includes(status)) {
      return apiError(c, 400, 'invalid_request', `status must be one of: ${PROPOSAL_STATES.join(', ')}`);
    }
    const { gateway } = c.var;
    const listed = await createSyncStore(gateway.db, gateway.now).listProposals(
      connection.owner,
      connection.id,
      (status as ProposalState | undefined) ?? null,
      page,
    );
    const now = gateway.now();
    return c.json({
      items: listed.items.map((proposal) => {
        const diff = proposal.content.diff as {
          operations?: { added?: unknown[]; removed?: unknown[]; changed?: unknown[] };
          breaking?: unknown[];
        };
        return selectFields(
          {
            proposalId: proposal.id,
            origin: proposal.origin,
            sourceId: proposal.sourceId,
            status: proposalState(proposal, now),
            proposedByClient: proposal.proposedBy.clientId,
            personOnly: proposal.personOnly,
            baseVersion: proposal.baseVersion,
            digest: proposal.digest,
            createdAt: proposal.createdAt,
            expiresAt: proposal.expiresAt,
            decidedAt: proposal.decidedAt,
            added: diff.operations?.added?.length ?? 0,
            removed: diff.operations?.removed?.length ?? 0,
            changed: diff.operations?.changed?.length ?? 0,
            breaking: diff.breaking?.length ?? 0,
            suggestions: proposal.content.suggestionsTotal,
          },
          fields,
        );
      }),
      total: listed.total,
      nextOffset: page.offset + page.limit < listed.total ? page.offset + page.limit : null,
    });
  });

  api.get('/connections/:id/sync/proposals/:proposal', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.sync.proposal');
    if (connection instanceof Response) return connection;
    const { gateway } = c.var;
    const proposal = await createSyncStore(gateway.db, gateway.now).getProposal(
      connection.owner,
      connection.id,
      c.req.param('proposal'),
    );
    if (!proposal) return apiError(c, 404, 'not_found', 'No such proposal');
    if (!readable(c, proposal)) return refuse(c, 'gateway.api_vault.sync.proposal', PERSON_ONLY, connection.id);
    return c.json({ proposal: proposalView(proposal, gateway.now(), await headOf(c, connection)) });
  });

  api.post('/connections/:id/sync/proposals/:proposal/apply', async (c) => {
    const { gateway, principal } = c.var;
    const connection = await restConnection(c, APPLY_ACTION);
    if (connection instanceof Response) return connection;
    // A person reviews what an untrusted document, log or history would change, removals included.
    if (!canDecideApprovals(principal)) return refuse(c, APPLY_ACTION, PERSON_ONLY, connection.id);
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await readBody(c, ProposalApplyBody);
    if (body instanceof Response) return body;
    const store = createSyncStore(gateway.db, gateway.now);
    const proposal = await store.getProposal(connection.owner, connection.id, c.req.param('proposal'));
    if (!proposal) {
      return refuse(c, APPLY_ACTION, { status: 404, error: 'not_found', message: 'No such proposal' }, connection.id);
    }
    const state = proposalState(proposal, gateway.now());
    if (state !== 'pending') {
      return refuse(
        c,
        APPLY_ACTION,
        state === 'expired'
          ? {
              status: 409,
              error: 'proposal_expired',
              message: 'The proposal expired; check the source or suggest again',
            }
          : {
              status: 409,
              error: 'proposal_closed',
              message: `The proposal was ${state}; it can no longer be applied`,
            },
        connection.id,
      );
    }
    // Whoever chose or supplied the untrusted evidence never registers it: the client the proposal is
    // attributed to, the one that added its source and the one that asked for it are all refused.
    if (proposalClients(proposal).includes(principal.clientId)) {
      return refuse(
        c,
        APPLY_ACTION,
        {
          status: 403,
          error: 'separation_of_duties',
          message:
            'The client that proposed this, added its source or asked for it cannot apply it; a person applies it from another management client, such as the console',
        },
        connection.id,
      );
    }
    const drafting = await draftingClientRefusal(c);
    if (drafting) return refuse(c, APPLY_ACTION, drafting, connection.id);
    if (body.digest !== proposal.digest) {
      return refuse(
        c,
        APPLY_ACTION,
        { status: 409, error: 'import_stale', message: "The digest is not the proposal's; read the proposal again" },
        connection.id,
      );
    }
    if ((await headOf(c, connection)) !== proposal.baseVersion) {
      return refuse(
        c,
        APPLY_ACTION,
        {
          status: 409,
          error: 'version_stale',
          message: 'The collection changed since the proposal was computed; check the source or suggest again',
        },
        connection.id,
      );
    }
    // The proposal is closed as applied in the apply's own batch, and only while it is still pending:
    // an apply that writes nothing leaves it pending, and one that expires meanwhile writes nothing.
    return applyImport(
      c,
      connection,
      { digest: body.digest, include: body.include, conflicts: body.conflicts, remove: body.remove },
      () => proposalImport(proposal, gateway.config.apiVaultProtocols),
      {
        dryRun,
        detail: { proposal: proposal.id, origin: proposal.origin },
        closes: {
          statements: [store.decide(connection.owner, connection.id, proposal.id, 'applied', principal.clientId)],
          decidedOn: {
            statement: store.expectPending(connection.owner, connection.id, proposal.id),
            holds: () => store.isPending(connection.owner, connection.id, proposal.id),
          },
          refusal: {
            status: 409,
            error: 'proposal_closed',
            message: 'The proposal expired or was closed while it was applied; nothing was written',
          },
        },
      },
    );
  });

  api.post('/connections/:id/sync/proposals/:proposal/dismiss', async (c) => {
    const action = 'gateway.api_vault.sync.dismiss';
    const { gateway, principal } = c.var;
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    if (!canDecideApprovals(principal)) return refuse(c, action, PERSON_ONLY, connection.id);
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const store = createSyncStore(gateway.db, gateway.now);
    const proposal = await store.getProposal(connection.owner, connection.id, c.req.param('proposal'));
    if (!proposal)
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No such proposal' }, connection.id);
    const state = proposalState(proposal, gateway.now());
    if (state !== 'pending') {
      return refuse(
        c,
        action,
        { status: 409, error: 'proposal_closed', message: `The proposal is ${state}; only a pending one is dismissed` },
        connection.id,
      );
    }
    if (dryRun)
      return dryRunAnswer(c, { action, effects: ['proposal_dismissed'], preview: { proposalId: proposal.id } });
    const [decided] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [store.decide(connection.owner, connection.id, proposal.id, 'dismissed', principal.clientId)],
      event: { action, outcome: 'success', target: connection.id, detail: { proposal: proposal.id } },
      applied: (results) => batchChanges(results[0]) > 0,
    });
    if (batchChanges(decided) === 0) {
      return refuse(
        c,
        action,
        { status: 409, error: 'proposal_closed', message: 'The proposal is no longer pending' },
        connection.id,
      );
    }
    return c.json({ proposalId: proposal.id, status: 'dismissed' });
  });
}

/** The fields of a source not yet stored, for a dry run's preview. */
function placeholder(connection: UpstreamConnection, id: string, clientId: string, now: number): SyncSource {
  return {
    id,
    owner: connection.owner,
    connectionId: connection.id,
    kind: 'openapi_url',
    url: '',
    format: 'auto',
    git: null,
    intervalMinutes: 0,
    enabled: true,
    etag: null,
    lastModified: null,
    contentDigest: null,
    status: 'unchecked',
    errorCode: null,
    failures: 0,
    checkedAt: null,
    changedAt: null,
    nextCheckAt: now,
    createdByClient: clientId,
    createdAt: now,
    updatedAt: now,
  };
}

function flatten(config: ReturnType<typeof validateSource>): Partial<SyncSource> {
  return {
    kind: config.kind,
    url: config.url,
    format: config.format,
    git: config.git,
    intervalMinutes: config.intervalMinutes,
    enabled: config.enabled,
  };
}
