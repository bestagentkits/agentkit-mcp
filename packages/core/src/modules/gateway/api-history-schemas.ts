import * as z from 'zod/v4';
import { HISTORY_CALLERS, HISTORY_OUTCOMES } from '../../apivault/history.js';
import { POLICY_MODES } from '../../apivault/policy.js';

/**
 * Request and response shapes of REST call history and collection policy (ADR 0036), shared by the
 * management routes, the MCP tools and the OpenAPI document. Nothing here holds a credential value;
 * payloads appear only on a single entry, redacted, and only for a person signed in directly.
 */

const timestamp = () => z.number().int().describe('Unix time in milliseconds');
const id = z.string().min(1).max(128);

/** History search filters; every one is optional and they combine with AND. */
export const HistorySearchQuery = z
  .object({
    connection: id.optional().describe('Collection (REST connection) id'),
    operation: z.string().min(1).max(128).optional().describe('Operation (tool) name'),
    environment: z.string().min(1).max(64).optional().describe('Environment name'),
    outcome: z.enum(HISTORY_OUTCOMES).optional(),
    status: z.coerce.number().int().min(100).max(599).optional().describe('HTTP status the upstream answered'),
    agent: z.string().min(1).max(256).optional().describe('OAuth client id the call came through'),
    caller: z
      .enum(HISTORY_CALLERS as unknown as ['user', 'agent', 'service'])
      .optional()
      .describe('`user` (a person, directly), `agent` (a delegated actor) or `service` (a machine principal)'),
    traceId: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional()
      .describe('W3C trace id of the call'),
    replayOf: id.optional().describe('Only replays of this entry'),
    from: z.coerce.number().int().min(0).optional().describe('Unix ms, inclusive'),
    to: z.coerce.number().int().min(0).optional().describe('Unix ms, exclusive'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    fields: z
      .string()
      .max(1024)
      .optional()
      .describe('Comma-separated entry fields to answer with (all by default), such as id,operation,outcome'),
  })
  .strict();
export type HistorySearchQuery = z.infer<typeof HistorySearchQuery>;

export const HistoryEntry = z
  .object({
    id: z.string(),
    at: timestamp(),
    connectionId: z.string(),
    operation: z.string(),
    environmentId: z.string().nullable(),
    environment: z.string().nullable(),
    fingerprint: z.string().nullable().describe('Catalog fingerprint of the operation when it was called'),
    argsDigest: z.string().nullable().describe('Digest of the arguments and call controls; never their values'),
    outcome: z.enum(HISTORY_OUTCOMES),
    reason: z.string().nullable().describe('Policy reason or refusal code'),
    errorCode: z.string().nullable(),
    status: z.number().int().nullable().describe('HTTP status the upstream answered, when it answered'),
    durationMs: z.number().int().nullable(),
    bytes: z.number().int().nullable().describe('Response bytes read from the upstream'),
    pages: z.number().int().nullable().describe('Upstream requests answered (pages)'),
    outcomeUnknown: z.boolean(),
    invocationId: z.string().nullable(),
    traceId: z.string().nullable(),
    agentId: z.string().nullable().describe('OAuth client id of the caller'),
    sessionId: z.string().nullable().describe('MCP session id, when the client had one'),
    caller: z.enum(['user', 'agent', 'service']),
    principalKind: z.string().nullable(),
    actors: z.array(z.string()).nullable().describe('Delegation chain, nearest actor first'),
    approvalId: z.string().nullable(),
    replayOf: z.string().nullable(),
    hasPayload: z.boolean().describe('Whether a sealed, redacted payload is kept for this entry'),
    workspaceId: z
      .string()
      .nullable()
      .describe('For a workspace member’s call of a shared collection: the workspace (ADR 0039)'),
    callerSubject: z.string().nullable().describe('For a workspace member’s call: the member’s subject'),
    spanId: z.string().nullable().describe('The span the call ran as (16 hex), for call-chain correlation (ADR 0046)'),
    parentSpanId: z
      .string()
      .nullable()
      .describe('The span of the chain the call was made in, or of the request that carried it'),
    chain: z
      .object({
        kind: z.enum(['batch', 'code_run', 'function_call', 'workflow_run', 'replay']),
        id: z.string().describe('The batch, run, function call, workflow run or replayed entry id'),
      })
      .nullable()
      .describe('The batch, Code Mode run, function call, workflow run or replay the call was made in'),
    route: z.enum(['cloud', 'device']).nullable().describe('The route the call took, once it was prepared'),
  })
  .describe('One REST call as recorded in the history: metadata only');

export const HistoryPage = z.object({ items: z.array(HistoryEntry), nextOffset: z.number().int().nullable() });

const PayloadPart = z.unknown().describe('Redacted JSON, at most 16 KiB serialized; `{withheld}` or `{truncated}`');
export const HistoryPayloadView = z
  .object({ request: PayloadPart, response: PayloadPart })
  .nullable()
  .describe('The redacted request (`arguments`, `controls`) and answer, when kept and readable by the caller');

export const HistoryEntryEnvelope = z.object({
  entry: HistoryEntry,
  payload: HistoryPayloadView,
  payloadReadable: z
    .boolean()
    .describe(
      'Whether this caller may read payloads (a person signed in directly, never a service or delegated actor)',
    ),
});

export const HistoryCompareQuery = z.object({ a: id, b: id }).strict();

export const HistoryComparison = z.object({
  a: HistoryEntry,
  b: HistoryEntry,
  metadata: z.array(z.object({ field: z.string(), a: z.unknown(), b: z.unknown() })),
  payload: z
    .object({
      differences: z.array(
        z.object({
          path: z.string(),
          kind: z.enum(['added', 'removed', 'changed']),
          a: z.unknown().optional(),
          b: z.unknown().optional(),
        }),
      ),
      total: z.number().int(),
    })
    .nullable()
    .describe('Payload differences, when both entries kept a payload the caller may read'),
});

export const HistorySettingsBody = z
  .object({ payloads: z.boolean().describe('Keep bounded, redacted, sealed payloads of calls in this collection') })
  .strict();

export const HistorySettings = z.object({
  connectionId: z.string(),
  payloads: z.boolean(),
  retentionDays: z.number().int().describe('Days history rows and payloads are kept'),
});

export const CollectionModeBody = z
  .object({
    mode: z.enum(POLICY_MODES).describe('`auto` (allow), `ask` (approve), `deny`, or `inherit` (remove the rule)'),
    operation: z.string().min(1).max(128).optional().describe('Set the mode of this operation (endpoint)'),
    environment: id.optional().describe('Set the mode of this environment (by id)'),
  })
  .strict();

const Mode = z.enum(POLICY_MODES);
export const CollectionPolicy = z
  .object({
    connectionId: z.string(),
    collection: Mode.describe('Mode of the collection as a whole'),
    environments: z.array(z.object({ id: z.string(), name: z.string(), mode: Mode })),
    operations: z.array(
      z.object({
        name: z.string(),
        risk: z
          .string()
          .describe(
            'Declared risk; with every level `inherit`, a `read` runs and the permission mode of the account decides the rest',
          ),
        mode: Mode,
        imported: z.boolean().describe('The mode is an Ask an earlier version gave an imported operation'),
      }),
    ),
  })
  .describe(
    'Auto/Ask/Deny of a REST collection at each level. Levels combine as the policy lattice: any Deny wins, then any Ask, then any Auto, then the permission mode of the account (a member calling a shared collection always gets the risk default); user-level and instance rules apply too',
  );

export const ReplayInput = z
  .object({
    id: id.describe('History entry'),
    acceptCurrentDefinition: z
      .boolean()
      .optional()
      .describe('Even if the operation changed since\n\nIt runs with its current definition.'),
    approvalId: z.string().max(64).optional().describe('From approval_required'),
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('A new key replays again\n\nNames this replay, so repeating it sends it once.'),
  })
  .strict();
