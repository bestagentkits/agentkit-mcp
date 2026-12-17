import * as z from 'zod/v4';
import { CONFLICT_CODES, DRAFT_FORMATS, MISSING_INPUT_CODES } from '../../apivault/authoring/draft.js';
import { SECRET_KINDS, SUSPICIOUS_KINDS } from '../../apivault/authoring/untrusted.js';
import { CollectionDiffView, ImportedAuth, Omission, OperationView } from './api-vault-schemas.js';

/* Agent authoring drafts (ADR 0037): response shapes of the /api-drafts routes. */

const Finding = (message: string) =>
  z.object({
    at: z.string().describe('`line N` of the source, or a draft field'),
    message: z.string().describe(message),
  });

export const DraftView = z
  .object({
    draftId: z.string(),
    digest: z.string().describe('SHA-256 of the stored draft; a proposal and a test are bound to it'),
    createdAt: z.string(),
    expiresAt: z.string().describe('Drafts are kept for a day, then deleted'),
    format: z.enum([...DRAFT_FORMATS.filter((format) => format !== 'auto'), 'hints']),
    title: z.string().nullable(),
    sourceUrl: z.string().nullable().describe('Provenance only (origin and path); the gateway never fetches it'),
    sourceDigest: z.string().nullable().describe('SHA-256 of the source text'),
    baseUrl: z.string().nullable().describe("Only ever the caller's explicit baseUrl; never read from the source"),
    variables: z.record(z.string(), z.string()),
    auth: ImportedAuth,
    operations: z.array(OperationView).describe('Operations as they would be stored'),
    missingInputs: z.array(
      Finding('What a person must supply').extend({
        code: z.enum(MISSING_INPUT_CODES),
        candidates: z.array(z.string()).optional().describe('Unverified choices the source suggests'),
      }),
    ),
    conflicts: z.array(Finding('How the source contradicts itself').extend({ code: z.enum(CONFLICT_CODES) })),
    omissions: z.array(Omission),
    secretsRemoved: z
      .array(z.object({ at: z.string(), kind: z.enum(SECRET_KINDS) }))
      .describe('Credential-looking literals found in the source and not kept; never a value'),
    suspiciousInstructions: z
      .array(
        z.object({
          at: z.string(),
          kind: z.enum(SUSPICIOUS_KINDS),
          excerpt: z.string().describe('The flagged text, one line, credential-looking values scrubbed'),
        }),
      )
      .describe('Text in the source that reads like an instruction; flagged, never followed'),
    counts: z.object({ secretsRemoved: z.number().int(), suspiciousInstructions: z.number().int() }),
    notice: z.string(),
  })
  .describe('A reviewable draft built from an untrusted document; nothing was fetched, followed or saved');

export const DraftSummary = z.object({
  draftId: z.string(),
  digest: z.string(),
  title: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  baseUrl: z.string().nullable(),
  operations: z.number().int(),
  missingInputs: z.number().int(),
  suspiciousInstructions: z.number().int(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

export const DraftList = z.object({
  items: z.array(DraftSummary),
  total: z.number().int(),
  nextOffset: z.number().int().nullable(),
});

export const DraftProposal = z
  .object({
    draftId: z.string(),
    draftDigest: z.string(),
    target: z.union([
      z.object({ kind: z.literal('new'), name: z.string() }),
      z.object({ kind: z.literal('existing'), connectionId: z.string(), name: z.string() }),
    ]),
    digest: z.string().describe('The import preview digest the save must name'),
    operations: z.array(OperationView),
    environments: z.array(
      z.object({
        name: z.string(),
        baseUrl: z.string().nullable(),
        variables: z.record(z.string(), z.string()),
        credentialQuery: z.string().nullable(),
        needsCredential: z.boolean(),
      }),
    ),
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
    missingInputs: z.array(z.object({ code: z.enum(MISSING_INPUT_CODES), at: z.string(), message: z.string() })),
    save: z.object({
      method: z.literal('POST'),
      path: z.string(),
      body: z.record(z.string(), z.string()),
      who: z.string(),
    }),
    afterSave: z.string(),
  })
  .describe('What saving the draft would write; nothing was written');
