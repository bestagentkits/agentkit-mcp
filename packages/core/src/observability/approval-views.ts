import * as z from 'zod/v4';
import { DIAGNOSTICS_SCHEMA } from './envelope.js';

/**
 * Approval cards: a read-only view of the caller's own approvals with what a person decides on,
 * without the call's arguments. The arguments stay on the approval page, which reads them with a
 * management token and audits each read. Shared by the REST routes, the MCP tools and the OpenAPI
 * contract. Every time is RFC 3339 in UTC.
 */

/** The statuses a card can carry; `expired` is computed on read for a pending or approved row past its expiry. */
export const APPROVAL_CARD_STATUSES = ['pending', 'approved', 'denied', 'consumed', 'expired'] as const;
/** Default and largest page of approval cards. */
export const DEFAULT_APPROVAL_CARDS = 10;
export const MAX_APPROVAL_CARDS = 25;

const Schema = z.literal(DIAGNOSTICS_SCHEMA);
const ApprovalId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const ApprovalCardId = ApprovalId.describe('Approval id from an approval_required answer or a card');

export const ApprovalCardQuery = z
  .object({
    status: z
      .enum([...APPROVAL_CARD_STATUSES, 'all'])
      .optional()
      .describe('`pending` (default), one other status, or `all`'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_APPROVAL_CARDS)
      .optional()
      .describe(`Page size (default ${DEFAULT_APPROVAL_CARDS})`),
    offset: z.number().int().min(0).optional().describe('nextOffset of the previous page'),
  })
  .strict();
export type ApprovalCardQuery = z.infer<typeof ApprovalCardQuery>;

export const ApprovalCard = z.object({
  id: z.string(),
  status: z.enum(APPROVAL_CARD_STATUSES),
  target: z
    .object({
      connectionId: z.string(),
      connectionName: z.string().nullable().describe('null when the connection was removed'),
      tool: z.string(),
      toolTitle: z.string().nullable(),
    })
    .describe('The connection and tool the approval is bound to'),
  binding: z
    .object({
      fingerprint: z.string().describe('Fingerprint of the tool definition the approval is bound to'),
      argsDigest: z
        .string()
        .describe(
          'sha256 of the canonical JSON of the exact arguments, joined with the idempotency key when the call has one',
        ),
    })
    .describe('The exact call: only a retry with this tool definition and these arguments can use the approval'),
  impact: z
    .object({
      risk: z.string().nullable().describe('Risk class of the tool now; null when it is no longer in the catalog'),
      state: z.string().nullable().describe('Catalog state of the tool now'),
      annotations: z
        .record(z.string(), z.unknown())
        .nullable()
        .describe('The upstream annotations of the tool now (untrusted hints, such as destructiveHint)'),
    })
    .describe('What the call may do, from the catalog as it is now'),
  revision: z.object({
    current: z.number().int().nullable().describe('Catalog revision of the tool now; null when it is gone'),
    boundToCurrent: z
      .boolean()
      .describe('Whether the tool still has the definition the approval is bound to; false means it cannot be used'),
  }),
  requesterClientId: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
  consumedAt: z.string().nullable(),
  approvalUrl: z
    .string()
    .nullable()
    .describe(
      'While pending: the trusted approval page where a person signed in on their own client decides; null otherwise',
    ),
});
export type ApprovalCard = z.infer<typeof ApprovalCard>;

export const ApprovalCardPage = z.object({
  schema: Schema,
  status: z.enum([...APPROVAL_CARD_STATUSES, 'all']).describe('The status filter of this page'),
  items: z.array(ApprovalCard).describe('Newest first'),
  nextOffset: z.number().int().nullable(),
});
export type ApprovalCardPage = z.infer<typeof ApprovalCardPage>;

export const ApprovalCardEnvelope = z.object({ schema: Schema, approval: ApprovalCard });
export type ApprovalCardEnvelope = z.infer<typeof ApprovalCardEnvelope>;
