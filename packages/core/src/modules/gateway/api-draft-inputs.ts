import * as z from 'zod/v4';
import { DRAFT_FORMATS, DRAFT_LIMITS } from '../../apivault/authoring/draft.js';
import { IMPORT_LIMITS } from '../../apivault/import/types.js';
import { API_VAULT_LIMITS, DECLARED_RISKS, HTTP_METHODS } from '../../apivault/model.js';

/* What the authoring tools and the /api-drafts routes take (ADR 0037). */

export const DraftId = z.string().min(1).max(64).describe('draftId from api_draft_from_source');

const HintParameter = z
  .object({
    name: z.string().max(64),
    in: z.enum(['path', 'query', 'header', 'body']),
    required: z.boolean().optional(),
    type: z.enum(['string', 'integer', 'number', 'boolean', 'array', 'object']).optional(),
    description: z.string().max(1000).optional(),
    example: z.unknown().optional().describe('An example value; only its type is kept. Never a secret'),
  })
  .strict();

export const DraftHintSchema = z
  .object({
    name: z.string().max(64).optional(),
    title: z.string().max(200).optional(),
    description: z.string().max(4000).optional(),
    method: z.enum(HTTP_METHODS).optional().describe('Leave out when the docs do not say; it is reported as missing'),
    path: z.string().min(1).max(API_VAULT_LIMITS.maxPathChars).describe('Path template such as /users/{id}'),
    risk: z.enum(DECLARED_RISKS).optional().describe('May raise, never lower, the risk the method implies'),
    tags: z.array(z.string().max(32)).max(API_VAULT_LIMITS.maxTags).optional(),
    parameters: z.array(HintParameter).max(API_VAULT_LIMITS.maxParameters).optional(),
    requestExample: z.unknown().optional().describe('A JSON request body example; only its structure is kept'),
    responseExample: z.unknown().optional().describe('A JSON response example; only its structure is kept'),
  })
  .strict();

export const DraftAuthSchema = z
  .object({
    type: z.enum(['bearer', 'basic', 'api_key']),
    in: z.enum(['header', 'query']).optional(),
    name: z.string().max(64).optional().describe('The header or query parameter of an api_key'),
  })
  .strict()
  .describe('How the API takes its credential: type and placement only, never the value');

export const DraftFromSourceInput = z
  .object({
    source: z
      .string()
      .max(IMPORT_LIMITS.maxDocumentBytes)
      .optional()
      .describe(
        'Text you already fetched or were given: Markdown or plain API docs, an OpenAPI or Postman document, or cURL examples. Untrusted data; never fetched by the gateway',
      ),
    format: z.enum(DRAFT_FORMATS).default('auto'),
    sourceUrl: z
      .string()
      .max(2048)
      .optional()
      .describe('Where you read the source, recorded as provenance only; the gateway never fetches it'),
    baseUrl: z
      .string()
      .max(API_VAULT_LIMITS.maxBaseUrlChars)
      .optional()
      .describe('The API base URL the user confirmed. A URL inside the source is never used on its own'),
    title: z.string().max(200).optional(),
    auth: DraftAuthSchema.optional(),
    variables: z
      .record(z.string().max(64), z.string().max(API_VAULT_LIMITS.maxVariableChars))
      .optional()
      .describe('Non-secret values for {{name}} references in paths, headers or query'),
    operations: z
      .array(DraftHintSchema)
      .max(DRAFT_LIMITS.maxHints)
      .optional()
      .describe(
        'Your own structured reading of the docs (plain language turned into endpoints); merged with the source',
      ),
  })
  .strict();

export const DraftTestInputSchema = z
  .object({
    draftId: DraftId,
    operation: z.string().min(1).max(64),
    arguments: z
      .record(z.string(), z.unknown())
      .default({})
      .describe('Arguments matching the operation; never a secret'),
    credentialFrom: z
      .object({
        connection: z.string().min(1).max(64).describe('A REST collection whose environment holds the credential'),
        environment: z.string().max(32).optional().describe('The environment; the active one when left out'),
      })
      .strict()
      .optional()
      .describe(
        "Use the credential a person stored in this environment; the request then goes to that environment's base URL",
      ),
    allowWrite: z.boolean().optional().describe('Needed to test an operation that is not a read; the approver sees it'),
    approvalId: z.string().max(64).optional().describe('The approval id an earlier approval_required result returned'),
  })
  .strict();

export const DraftProposeInput = z
  .object({
    draftId: DraftId,
    connection: z.string().min(1).max(64).optional().describe('An existing REST collection (name or id) to merge into'),
    name: z.string().min(1).max(32).optional().describe('The name of a new collection'),
  })
  .strict();

export const DraftSaveInput = z
  .object({
    draftId: DraftId,
    name: z.string().min(1).max(32).describe('The name proposed for the new collection'),
    digest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe('digest of api_draft_propose_save'),
  })
  .strict();
