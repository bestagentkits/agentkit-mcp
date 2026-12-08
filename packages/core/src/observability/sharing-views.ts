import * as z from 'zod/v4';
import { DIAGNOSTICS_SCHEMA, DiagnosticRecordSchema } from './envelope.js';
import { TraceSearchQuery, TraceSummary } from './trace-views.js';
import { AuditSearchQuery } from './views.js';

/**
 * Inputs and answers of diagnostics export and sharing, shared by the REST routes, the MCP read tools
 * and the OpenAPI contract. An export or a share holds the owner's own audit records or stored trace
 * summaries exactly as the explorers serve them (scrubbed, neutralized, `diagnostics/v1`): never
 * recorded payloads (tool arguments), results, prompts or credentials.
 */

export const EXPORT_SOURCES = ['audit', 'traces'] as const;
export type ExportSource = (typeof EXPORT_SOURCES)[number];
export const EXPORT_FORMATS = ['json', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Records an export answers inline; a larger audit window becomes an artifact through a job. */
export const EXPORT_INLINE_MAX_RECORDS = 500;
/** Records one exported artifact holds at most; more matching records set `record_limit`. */
export const EXPORT_MAX_RECORDS = 5_000;
/** Records one statement of an export job reads. */
export const EXPORT_PAGE_RECORDS = 1_000;
/** Seconds an exported artifact is kept (its download expires with it). */
export const EXPORT_ARTIFACT_TTL_S = 24 * 60 * 60;
/** `observability_query` units an export or share costs per started day of its window. */
export const EXPORT_UNITS_PER_DAY = 2;

/** Records one share's frozen snapshot holds at most. */
export const SHARE_MAX_RECORDS = 200;
/** Named recipients of one share. */
export const MAX_SHARE_RECIPIENTS = 10;
/** Shares one owner may have active (not revoked, not expired) at once. */
export const MAX_ACTIVE_SHARES_PER_OWNER = 20;
export const DEFAULT_SHARE_TTL_S = 24 * 60 * 60;
export const MIN_SHARE_TTL_S = 5 * 60;
export const MAX_SHARE_TTL_S = 7 * 24 * 60 * 60;
/** Days a revoked or expired share stays listed for its owner before it is pruned. */
export const ENDED_SHARE_RETENTION_DAYS = 7;
export const MAX_SHARE_PAGE_SIZE = 50;
export const DEFAULT_SHARE_PAGE_SIZE = 20;

export const EXPORT_PARTIAL_REASONS = ['retention', 'record_limit', 'size_limit'] as const;
export type ExportPartialReason = (typeof EXPORT_PARTIAL_REASONS)[number];

const Schema = z.literal(DIAGNOSTICS_SCHEMA);
const Window = z.object({ since: z.string(), until: z.string() });

/** Audit Explorer filters an export or share applies: the same allowlist, without paging. */
export const AuditExportFilters = AuditSearchQuery.omit({ limit: true, cursor: true, after: true });
export type AuditExportFilters = z.infer<typeof AuditExportFilters>;
/** Trace Explorer filters an export or share applies: the same allowlist, without paging. */
export const TraceExportFilters = TraceSearchQuery.omit({ limit: true, cursor: true });
export type TraceExportFilters = z.infer<typeof TraceExportFilters>;

const Format = z.enum(EXPORT_FORMATS).describe('`json` (the diagnostics snapshot document) or `csv`; default `json`');

export const DiagnosticsExportRequest = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal('audit').describe('Audit Explorer records'),
      format: Format.optional(),
      filters: AuditExportFilters.optional().describe('Window (at most 7 days) and Audit Explorer filters'),
    })
    .strict(),
  z
    .object({
      source: z.literal('traces').describe('Trace Explorer request summaries (never span attributes)'),
      format: Format.optional(),
      filters: TraceExportFilters.optional().describe('Window (at most 7 days) and Trace Explorer filters'),
    })
    .strict(),
]);
export type DiagnosticsExportRequest = z.infer<typeof DiagnosticsExportRequest>;

const exported = {
  schema: Schema,
  source: z.enum(EXPORT_SOURCES),
  format: z.enum(EXPORT_FORMATS),
  window: Window,
  recordCount: z.number().int().describe('Records (or trace summaries) the export holds'),
  partial: z.boolean(),
  partialReasons: z
    .array(z.enum(EXPORT_PARTIAL_REASONS))
    .describe(
      '`retention`: the window starts before the retention horizon; `record_limit`: more records matched than the export holds; `size_limit`: records were left out to fit the artifact size limit',
    ),
};

export const DiagnosticsExport = z.object({
  ...exported,
  delivery: z.literal('inline'),
  mediaType: z.enum(['application/json', 'text/csv']),
  filename: z.string(),
  content: z
    .string()
    .describe(
      'The sanitized export: your own records as the explorers serve them, never payloads, arguments, results or credentials. CSV cells that could start a formula are prefixed with an apostrophe',
    ),
});
export type DiagnosticsExport = z.infer<typeof DiagnosticsExport>;

export const DiagnosticsExportJob = z.object({
  schema: Schema,
  delivery: z.literal('job'),
  source: z.enum(EXPORT_SOURCES),
  format: z.enum(EXPORT_FORMATS),
  window: Window,
  jobId: z.string(),
  status: z.string(),
  poll: z
    .string()
    .describe(
      'Poll this job route; the completed job result names the artifact, and POST /api/v1/artifacts/{id}/download issues its expiring download',
    ),
  pollIntervalMs: z.number().int(),
});
export type DiagnosticsExportJob = z.infer<typeof DiagnosticsExportJob>;

/** What a completed export job returns as its result. */
export const DiagnosticsExportArtifact = z.object({
  ...exported,
  delivery: z.literal('artifact'),
  artifact: z.object({
    id: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number().int(),
    sha256: z.string().nullable(),
    expiresAt: z.string(),
  }),
  download: z.string().describe('The route that issues a short-lived download target for the artifact'),
});
export type DiagnosticsExportArtifact = z.infer<typeof DiagnosticsExportArtifact>;

/** The document a JSON export holds and a share freezes: the applied filters and the records. */
export const DiagnosticsSnapshot = z.object({
  schema: Schema,
  kind: z.literal('diagnostics_export'),
  source: z.enum(EXPORT_SOURCES),
  window: Window,
  filters: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .describe('The filters applied besides the window'),
  generatedAt: z.string(),
  recordCount: z.number().int(),
  partial: z.boolean(),
  partialReasons: z.array(z.enum(EXPORT_PARTIAL_REASONS)),
  records: z.array(DiagnosticRecordSchema).describe('Audit records, newest first (empty for a traces export)'),
  traces: z.array(TraceSummary).describe('Stored request summaries, newest first (empty for an audit export)'),
});
export type DiagnosticsSnapshot = z.infer<typeof DiagnosticsSnapshot>;

/** A person on this gateway, by token subject. */
export const ShareRecipient = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\x21-\x7e]+$/)
  .describe('Token subject of a person; not looked up, and only that person can read the share');

const ShareTtl = z
  .number()
  .int()
  .min(MIN_SHARE_TTL_S)
  .max(MAX_SHARE_TTL_S)
  .describe(
    `Seconds until the share expires, ${MIN_SHARE_TTL_S} to ${MAX_SHARE_TTL_S}; default ${DEFAULT_SHARE_TTL_S}`,
  );

const recipientsField = z
  .array(ShareRecipient)
  .min(1)
  .max(MAX_SHARE_RECIPIENTS)
  .describe(`1 to ${MAX_SHARE_RECIPIENTS} named recipients, never yourself`);

export const DiagnosticsShareRequest = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal('audit'),
      filters: AuditExportFilters.optional(),
      recipients: recipientsField,
      expiresInSeconds: ShareTtl.optional(),
    })
    .strict(),
  z
    .object({
      source: z.literal('traces'),
      filters: TraceExportFilters.optional(),
      recipients: recipientsField,
      expiresInSeconds: ShareTtl.optional(),
    })
    .strict(),
]);
export type DiagnosticsShareRequest = z.infer<typeof DiagnosticsShareRequest>;

export const SHARE_STATUSES = ['active', 'revoked', 'expired'] as const;

export const ShareView = z.object({
  id: z.string(),
  role: z.enum(['owner', 'recipient']).describe('Whether you shared it or it was shared with you'),
  sharedBy: z.string().describe('Token subject of the owner'),
  source: z.enum(EXPORT_SOURCES),
  window: Window,
  filters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  recordCount: z.number().int(),
  partial: z.boolean(),
  partialReasons: z.array(z.enum(EXPORT_PARTIAL_REASONS)),
  status: z.enum(SHARE_STATUSES),
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  recipients: z
    .array(
      z.object({
        subject: z.string(),
        accessCount: z.number().int(),
        lastAccessedAt: z.string().nullable().describe('Last read, rounded down to the minute'),
      }),
    )
    .nullable()
    .describe('Who may read it and how often they did; only the owner sees this, null for a recipient'),
});
export type ShareView = z.infer<typeof ShareView>;

export const ShareEnvelope = z.object({
  schema: Schema,
  share: ShareView,
  snapshot: DiagnosticsSnapshot.nullable().describe(
    'The frozen, read-only snapshot; null in a creation or revocation answer, and for an owner once it is no longer stored',
  ),
});
export type ShareEnvelope = z.infer<typeof ShareEnvelope>;

export const ShareListQuery = z
  .object({
    role: z
      .enum(['owned', 'received'])
      .optional()
      .describe(
        '`owned` (default): shares you created, ended ones included for a while; `received`: active shares named for you',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_SHARE_PAGE_SIZE)
      .optional()
      .describe(`Page size (default ${DEFAULT_SHARE_PAGE_SIZE})`),
    cursor: z.string().min(1).max(2048).optional().describe('nextCursor of the previous page of the same list'),
  })
  .strict();
export type ShareListQuery = z.infer<typeof ShareListQuery>;

export const SharePage = z.object({
  schema: Schema,
  role: z.enum(['owned', 'received']),
  items: z.array(ShareView).describe('Newest first'),
  nextCursor: z.string().nullable(),
});
export type SharePage = z.infer<typeof SharePage>;

/** An unguessable share id: 256 random bits, base64url. */
export const ShareId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .describe('Share id');
