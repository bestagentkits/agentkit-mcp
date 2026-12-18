import * as z from 'zod/v4';
import { SECRET_REMOVAL_KINDS } from '../../apivault/sync/evidence-log.js';
import { GIT_PROVIDERS, SYNC_SOURCE_FORMATS, SYNC_SOURCE_KINDS } from '../../apivault/sync/source-model.js';
import { SUGGESTION_KINDS } from '../../apivault/sync/suggest.js';
import { PROPOSAL_ORIGINS, PROPOSAL_STATES, SOURCE_STATUSES } from '../../apivault/sync/sync-store.js';
import { CollectionDiffView, Omission, OperationView } from './api-vault-schemas.js';

/* Sync sources, evidence and proposals of REST collections (ADR 0045): response shapes. */

const timestamp = () => z.number().int().describe('Unix time in milliseconds');

export const SyncSourceView = z
  .object({
    sourceId: z.string(),
    kind: z.enum(SYNC_SOURCE_KINDS),
    url: z.string().describe('The public HTTPS URL fetched; never holds a credential'),
    git: z
      .object({
        provider: z.enum(GIT_PROVIDERS),
        repository: z.string(),
        ref: z.string(),
        path: z.string(),
        pinned: z.boolean().describe('The ref is a commit id: the document cannot change'),
      })
      .nullable(),
    format: z.enum(SYNC_SOURCE_FORMATS),
    intervalMinutes: z.number().int(),
    enabled: z.boolean(),
    status: z.enum(SOURCE_STATUSES),
    errorCode: z.string().nullable().describe('Why the last check failed, when it did'),
    failures: z.number().int().describe('Failed checks in a row; each one backs the next check off'),
    conditional: z.boolean().describe('The next check sends the stored ETag or Last-Modified validator'),
    checkedAt: timestamp().nullable(),
    changedAt: timestamp().nullable(),
    nextCheckAt: timestamp(),
    createdAt: timestamp(),
  })
  .describe('A public document a REST collection follows');

export const SyncSourceList = z.object({
  items: z.array(SyncSourceView),
  total: z.number().int(),
  nextOffset: z.number().int().nullable(),
});
export const SyncSourceEnvelope = z.object({ source: SyncSourceView });

export const SyncSuggestion = z
  .object({
    kind: z.enum(SUGGESTION_KINDS),
    operation: z.string(),
    at: z
      .string()
      .describe('A parameter name, `body`, `body.<property>`, a status code or a method and path; never a value'),
    message: z.string(),
    evidence: z.object({
      count: z.number().int().describe('Observations that support it'),
      of: z.number().int().describe('Observations of the operation'),
      from: z.enum(['log', 'history']),
    }),
    fix: z.boolean().describe("The proposal's operations carry this fix; informational suggestions never do"),
    schema: z.record(z.string(), z.unknown()).optional().describe('Inferred types only, never a value'),
    statuses: z.record(z.string(), z.number().int()).optional(),
  })
  .describe('A suggested fix inferred from sanitized evidence');

export const SyncProposalView = z
  .object({
    proposalId: z.string(),
    origin: z.enum(PROPOSAL_ORIGINS),
    sourceId: z.string().nullable(),
    status: z.enum(PROPOSAL_STATES),
    proposedByClient: z
      .string()
      .describe('The client that proposed it (`agentkit-mcp-sync` for a source); it can never apply it'),
    sourceClient: z
      .string()
      .nullable()
      .describe('The client that added the source (source proposals); it chose the document, so it can never apply it'),
    requestedByClient: z
      .string()
      .nullable()
      .describe(
        'The client whose check, upload or history read produced it (null for a scheduled check); it can never apply it',
      ),
    personOnly: z
      .boolean()
      .describe(
        'Computed from opted-in payload history: only a person signed in directly reads it (`person_only` otherwise)',
      ),
    baseVersion: z.number().int().describe('The collection version it was computed against'),
    stale: z.boolean().nullable().describe('The collection changed since: the apply is refused with `version_stale`'),
    digest: z.string().describe('Bind the apply to this proposal'),
    createdAt: timestamp(),
    expiresAt: timestamp(),
    decidedAt: timestamp().nullable(),
    format: z.string(),
    title: z.string().nullable(),
    operations: z.array(OperationView).describe('Operations as the apply would store them'),
    diff: CollectionDiffView,
    conflicts: z.array(
      z.object({
        kind: z.enum(['operation', 'environment']),
        name: z.string(),
        fields: z.array(z.string()),
        breaking: z.array(z.string()),
      }),
    ),
    omissions: z.array(Omission),
    suggestions: z.array(SyncSuggestion),
    suggestionsTotal: z.number().int(),
    evidence: z.record(z.string(), z.unknown()).describe('Counts and provenance of the evidence; never a value'),
    impact: z
      .object({
        operations: z.array(
          z.object({
            name: z.string(),
            breaking: z.array(z.string()),
            useCount: z.number().int(),
            lastUsedAt: timestamp().nullable(),
          }),
        ),
        truncated: z.boolean(),
        profiles: z
          .array(
            z.object({
              id: z.string().nullable(),
              name: z.string(),
              isDefault: z.boolean(),
              relation: z.enum(['pinned', 'listed', 'connection']),
              tools: z.array(z.string()),
            }),
          )
          .describe('Exposure profiles, and so the agents they serve, that depend on those operations'),
        skills: z.object({ status: z.literal('unknown'), reason: z.string() }),
        monitoringPath: z.string().nullable(),
      })
      .nullable()
      .describe('The removed or breaking operations, their use, and the profiles and skills that depend on them'),
    apply: z.object({
      method: z.literal('POST'),
      path: z.string(),
      body: z.object({ digest: z.string() }),
      who: z.string(),
    }),
  })
  .describe('A reviewable, expiring proposal; nothing was applied');

export const SyncProposalSummary = z.object({
  proposalId: z.string(),
  origin: z.enum(PROPOSAL_ORIGINS),
  sourceId: z.string().nullable(),
  status: z.enum(PROPOSAL_STATES),
  proposedByClient: z.string(),
  personOnly: z.boolean(),
  baseVersion: z.number().int(),
  digest: z.string(),
  createdAt: timestamp(),
  expiresAt: timestamp(),
  decidedAt: timestamp().nullable(),
  added: z.number().int(),
  removed: z.number().int(),
  changed: z.number().int(),
  breaking: z.number().int(),
  suggestions: z.number().int(),
});

export const SyncProposalList = z.object({
  items: z.array(SyncProposalSummary),
  total: z.number().int(),
  nextOffset: z.number().int().nullable(),
});
export const SyncProposalEnvelope = z.object({ proposal: SyncProposalView });

export const SyncCheckResult = z.object({
  source: SyncSourceView,
  check: z.object({
    status: z.enum(['unchanged', 'in_sync', 'changed', 'error']),
    errorCode: z.string().nullable(),
    httpStatus: z.number().int().nullable(),
  }),
  proposal: SyncProposalView.nullable(),
});

export const SyncSuggestionResult = z
  .object({
    proposal: SyncProposalView.nullable().describe('Null when no suggestion is a fix a definition can express'),
    suggestions: z.array(SyncSuggestion),
    suggestionsTotal: z.number().int(),
    evidence: z
      .object({
        kind: z.string(),
        secretsRemoved: z
          .array(z.object({ at: z.string(), kind: z.enum(SECRET_REMOVAL_KINDS) }))
          .optional()
          .describe('Where a credential was removed from the log; never what'),
        secretsRemovedTotal: z.number().int().optional(),
      })
      .catchall(z.unknown()),
  })
  .describe('Suggestions from sanitized evidence; the log or payloads themselves are never stored');

export const SyncDismissResult = z.object({ proposalId: z.string(), status: z.literal('dismissed') });
