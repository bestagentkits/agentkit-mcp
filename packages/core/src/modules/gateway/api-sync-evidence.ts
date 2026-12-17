import { openHistoryPayload, payloadsEnabled } from '../../apivault/history.js';
import type { OperationInput, RestOperation } from '../../apivault/model.js';
import { EvidenceError, type LogFormat, sanitizeLog } from '../../apivault/sync/evidence-log.js';
import { type InferContext, inferSchema, type JsonSchema, typesOf } from '../../apivault/sync/infer-schema.js';
import {
  type Sample,
  type StatusCount,
  type SuggestResult,
  samplesOfLog,
  suggest,
} from '../../apivault/sync/suggest.js';
import { canDecideApprovals, type Principal } from '../../auth/principal.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { operationInput } from './api-draft-service.js';
import {
  currentCollection,
  type PlannedProposal,
  planProposal,
  preparedOf,
  type SyncRefusal,
} from './api-sync-service.js';
import type { GatewayContext } from './context.js';

/**
 * The evidence producers of the sync suggestions (ADR 0045): a sanitized HAR or network log, and
 * call history. Both read the collection as it stands, infer types only, and plan a proposal of the
 * fixes a definition can express; informational suggestions (an undeclared status, an inferred
 * response schema) are answered even when nothing is proposed. Nothing is stored but the proposal.
 */

/** Payload rows one history suggestion opens at most. */
export const MAX_HISTORY_PAYLOADS = 200;
/** Aggregated history metadata rows one suggestion reads at most. */
const MAX_STATUS_ROWS = 2000;
/** The default history window: the default history retention. */
const DEFAULT_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface SuggestionOutcome {
  planned: PlannedProposal | null;
  result: SuggestResult;
  evidence: Record<string, unknown>;
}

async function plan(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  result: SuggestResult,
  origin: 'log' | 'history',
  proposer: Principal,
  evidence: Record<string, unknown>,
  personOnly = false,
): Promise<SuggestionOutcome | SyncRefusal> {
  if (result.changed.length === 0) return { planned: null, result, evidence };
  const prepared = preparedOf('collection', null, result.operations, [], ctx.config.apiVaultProtocols);
  const planned = await planProposal(ctx, connection, prepared, {
    origin,
    sourceId: null,
    proposer: { subject: proposer.subject, clientId: proposer.clientId },
    requestedByClient: proposer.clientId,
    personOnly,
    suggestions: result.suggestions,
    suggestionsTotal: result.total,
    evidence,
  });
  if (planned !== null && 'error' in planned) return planned;
  return { planned, result, evidence };
}

/** Suggestions and a proposal from an uploaded HAR file or network log, sanitized and never stored. */
export async function suggestFromLog(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  principal: Principal,
  input: { format: LogFormat; log: string; minEvidence: number },
): Promise<SuggestionOutcome | SyncRefusal> {
  const current = await currentCollection(ctx, connection);
  let sanitized: ReturnType<typeof sanitizeLog>;
  try {
    sanitized = sanitizeLog(
      input.log,
      input.format,
      current.environments.map((environment) => ({ name: environment.name, baseUrl: environment.baseUrl })),
    );
  } catch (error) {
    if (!(error instanceof EvidenceError)) throw error;
    const status = error.code === 'log_too_large' ? 413 : 400;
    return { status, error: error.code, message: error.message };
  }
  const operations: OperationInput[] = current.operations.map(operationInput);
  const samples = samplesOfLog(operations, sanitized.observations);
  const result = suggest(operations, { samples, from: 'log', minEvidence: input.minEvidence });
  const evidence = {
    kind: sanitized.format,
    entries: sanitized.entries,
    read: sanitized.observations.length,
    matched: samples.filter((sample) => sample.operation !== null).length,
    skipped: sanitized.skipped,
    secretsRemoved: sanitized.secretsRemoved,
    secretsRemovedTotal: sanitized.secretsRemovedTotal,
    truncated: [...sanitized.truncated, ...result.truncated].slice(0, 100),
    minEvidence: input.minEvidence,
    stored: 'Only the suggestions, counts and inferred types are kept; the log itself was not stored.',
  };
  return plan(ctx, connection, result, 'log', principal, evidence);
}

interface PayloadRow {
  id: string;
  owner: string;
  connection_id: string;
  operation: string;
  status: number | null;
  payload: string | null;
}

/** A history payload as a sample: argument names with their types, body and answer as types only. */
function sampleOfPayload(
  operations: ReadonlyMap<string, OperationInput>,
  row: PayloadRow,
  payload: { request: unknown; response: unknown },
): Sample | null {
  const operation = operations.get(row.operation);
  if (!operation) return null;
  let refused = false;
  const context: InferContext = {
    onSecretName: () => {
      refused = true;
    },
    onTruncated: () => undefined,
  };
  const request = payload.request as { arguments?: unknown } | null;
  const args = request && typeof request === 'object' ? request.arguments : undefined;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const located = new Map((operation.parameters ?? []).map((parameter) => [parameter.name, parameter.in]));
  const params: Sample['params'] = {};
  let body: JsonSchema | null = null;
  for (const [name, value] of Object.entries(args as Record<string, unknown>)) {
    if (name === 'body' && operation.body !== undefined) {
      body = inferSchema(value, context);
      continue;
    }
    const schema = inferSchema(value, context);
    const types = typesOf(schema);
    Object.defineProperty(params, name, {
      value: { in: located.get(name) ?? null, type: types.length === 1 ? types[0] : 'string', fromText: false },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const response = payload.response as { status?: unknown; body?: unknown } | null;
  const status =
    response && typeof response === 'object' && typeof response.status === 'number' ? response.status : row.status;
  const answer = response && typeof response === 'object' ? response.body : undefined;
  const responseBody =
    answer !== undefined && answer !== null && typeof answer === 'object' ? inferSchema(answer, context) : null;
  // A redacted payload whose keys still look like credentials is left out rather than read.
  if (refused) return null;
  return { operation: operation.name, method: operation.method, path: null, params, body, status, responseBody };
}

/**
 * Suggestions and a proposal from call history: statuses per operation from the metadata (always),
 * and, only when the owner opted in to payload history and the caller is a person signed in
 * directly (who could read those payloads anyway), the redacted payloads of up to
 * {@link MAX_HISTORY_PAYLOADS} recent calls, read for their types.
 */
export async function suggestFromHistory(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  principal: Principal,
  input: { since?: number | undefined; minEvidence: number },
): Promise<SuggestionOutcome | SyncRefusal> {
  const owner = connection.owner;
  const since = input.since ?? ctx.now() - DEFAULT_HISTORY_WINDOW_MS;
  const current = await currentCollection(ctx, connection);
  const operations: OperationInput[] = current.operations.map((operation: RestOperation) => operationInput(operation));
  const byName = new Map(operations.map((operation) => [operation.name, operation]));
  const { results: statusRows } = await ctx.db
    .prepare(
      `SELECT operation, status, outcome, COUNT(*) AS n FROM api_call_history
       WHERE owner = ? AND connection_id = ? AND at >= ? GROUP BY operation, status, outcome LIMIT ?`,
    )
    .bind(owner, connection.id, since, MAX_STATUS_ROWS)
    .all<{ operation: string; status: number | null; outcome: string; n: number }>();
  const statuses: StatusCount[] = statusRows.map((row) => ({
    operation: row.operation,
    status: row.status,
    outcome: row.outcome,
    count: row.n,
  }));
  const usePayloads = canDecideApprovals(principal) && (await payloadsEnabled(ctx.db, owner, connection.id));
  const samples: Sample[] = [];
  let payloadsRead = 0;
  if (usePayloads) {
    const { results } = await ctx.db
      .prepare(
        `SELECT id, owner, connection_id, operation, status, payload FROM api_call_history
         WHERE owner = ? AND connection_id = ? AND at >= ? AND payload IS NOT NULL ORDER BY at DESC LIMIT ?`,
      )
      .bind(owner, connection.id, since, MAX_HISTORY_PAYLOADS)
      .all<PayloadRow>();
    for (const row of results) {
      const payload = await openHistoryPayload(ctx.vault, row);
      if (!payload) continue;
      payloadsRead++;
      const sample = sampleOfPayload(byName, row, payload);
      if (sample) samples.push(sample);
    }
  }
  const result = suggest(operations, { samples, statuses, from: 'history', minEvidence: input.minEvidence });
  const evidence = {
    kind: 'history',
    since,
    calls: statuses.reduce((sum, row) => sum + row.count, 0),
    payloads: usePayloads ? 'read' : canDecideApprovals(principal) ? 'not_opted_in' : 'person_only',
    payloadsRead,
    truncated: result.truncated,
    minEvidence: input.minEvidence,
    stored: usePayloads
      ? 'Only the suggestions, counts and inferred types are kept; no payload or value is. Names read from payloads make the proposal readable by a person only.'
      : 'Only the suggestions, counts and inferred types are kept; no payload or value is.',
  };
  // Property names read from payloads are as private as the payloads: only a person reads them.
  return plan(ctx, connection, result, 'history', principal, evidence, usePayloads);
}
