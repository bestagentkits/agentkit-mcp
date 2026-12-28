import * as z from 'zod/v4';
import {
  DeclaredTool,
  FUNCTION_LIMITS,
  FunctionVersionBody,
  VERSION_ORIGINS,
  VERSION_STATUSES,
} from '../../functions/model.js';
import { FUNCTION_LANGUAGES } from '../../functions/runtime.js';
import { BREAK_CODES } from '../../functions/schema-compat.js';

/**
 * Request and answer schemas of the reusable function routes (ADR 0043), shared by the routes, the
 * MCP tools and the OpenAPI document.
 */

const timestamp = () => z.number().int().describe('Unix time in milliseconds');
const Schema = z.record(z.string(), z.unknown());

export const DryStubBody = z
  .object({
    server: z.string().min(1).max(128),
    tool: z.string().min(1).max(128),
    result: z
      .object({ structuredContent: z.unknown().optional(), content: z.array(z.unknown()).max(16).optional() })
      .strict()
      .optional()
      .describe('The answer the call gets'),
    error: z
      .object({ code: z.string().regex(/^[a-z_]{1,64}$/), message: z.string().max(256).optional() })
      .strict()
      .optional()
      .describe('Or the error it gets'),
  })
  .strict();

const testFields = {
  input: z.record(z.string(), z.unknown()).default({}).describe('The input to test with'),
  stubs: z
    .array(DryStubBody)
    .max(FUNCTION_LIMITS.maxToolCalls)
    .default([])
    .describe('Answers for the tool calls, in order per server and tool; a call without one answers dry_run'),
};

/** A test run of a saved version. */
export const FunctionTestBody = z.object(testFields).strict();
/** A test run of an unsaved definition. */
export const FunctionDraftTestBody = FunctionVersionBody.omit({ breaking: true, expectedLatest: true })
  .safeExtend(testFields)
  .strict();
export const FunctionDecisionBody = z
  .object({ digest: z.string().min(1).max(80).describe('The digest of the version you reviewed') })
  .strict();
export const FunctionRestoreBody = z
  .object({
    breaking: z.boolean().optional().describe('Start a new major when the restored version is not compatible'),
    expectedLatest: z.number().int().min(0).optional(),
  })
  .strict();
export const FunctionRollbackBody = z
  .object({ version: z.number().int().min(1).describe('An approved version to make current again') })
  .strict();

const SchemaBreakView = z.object({ path: z.string(), code: z.enum(BREAK_CODES) });
export const CompatibilityView = z
  .object({
    input: z.array(SchemaBreakView).describe('Inputs the earlier version accepted that this one may refuse'),
    output: z.array(SchemaBreakView).describe('Outputs this version may return that the earlier one never did'),
    breaking: z.boolean(),
  })
  .describe('Compared with the latest approved version');

export const FunctionVersionView = z.object({
  functionId: z.string(),
  version: z.number().int(),
  major: z.number().int().describe('Versions of one major stay compatible'),
  status: z.enum(VERSION_STATUSES),
  origin: z.enum(VERSION_ORIGINS).describe('agent: proposed over MCP by an invoking token'),
  language: z.enum(FUNCTION_LANGUAGES),
  description: z.string(),
  digest: z.string().describe('`sha256:` digest of the whole definition; approve with it'),
  inputSchema: Schema,
  outputSchema: Schema,
  signature: z.string().describe('TypeScript declaration of the typed interface'),
  tools: z.array(DeclaredTool),
  timeoutMs: z.number().int(),
  maxToolCalls: z.number().int(),
  sourceBytes: z.number().int(),
  restoredFrom: z.number().int().nullable(),
  authorClientId: z.string().describe('The client that saved it; it can never approve it'),
  createdAt: timestamp(),
  decidedAt: timestamp().nullable(),
  decidedByClientId: z.string().nullable(),
  approval: z
    .enum(['automatic', 'person'])
    .nullable()
    .describe('Of an approved version: saved in Automatic mode, or approved by a person; null otherwise'),
  source: z.string().optional().describe('Only when one version is read'),
});

export const FunctionView = z.object({
  id: z.string(),
  name: z.string(),
  latestVersion: z.number().int(),
  current: z
    .object({
      version: z.number().int(),
      major: z.number().int(),
      description: z.string(),
      inputSchema: Schema,
      outputSchema: Schema,
      signature: z.string(),
    })
    .nullable()
    .describe('The latest approved version, which an unpinned call runs; null before the first approval'),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});

const page = { total: z.number().int(), nextOffset: z.number().int().nullable() };
export const FunctionList = z.object({ items: z.array(FunctionView), ...page });
export const FunctionEnvelope = z.object({ function: FunctionView });
export const FunctionVersionList = z.object({ items: z.array(FunctionVersionView), ...page });
export const FunctionVersionEnvelope = z.object({ version: FunctionVersionView });
export const FunctionSaveResult = z.object({
  function: FunctionView,
  version: FunctionVersionView,
  compatibility: CompatibilityView.nullable(),
  review: z
    .object({
      approve: z.string().describe('The route a person on another client approves it with'),
      digest: z.string(),
    })
    .nullable()
    .describe('Null when the version is callable already, in Automatic mode'),
});
export const FunctionDiff = z.object({
  from: z.number().int(),
  to: z.number().int(),
  changes: z.array(z.string()).describe('Definition fields that differ'),
  source: z.object({
    added: z.number().int(),
    removed: z.number().int(),
    lines: z.array(z.string()).optional().describe('`+ `, `- `, `  ` lines and `@@` for omitted unchanged lines'),
    truncated: z.boolean(),
  }),
  compatibility: CompatibilityView,
});
const CallReportView = z.object({
  server: z.string(),
  tool: z.string(),
  status: z.enum(['ok', 'error', 'approval_required', 'refused', 'dry']),
  code: z.string().optional(),
  invocationId: z.string().optional(),
  approvalId: z.string().optional(),
  argsDigest: z.string().optional(),
});
export const FunctionTestResult = z.object({
  status: z.enum(['completed', 'failed']),
  runtime: z.string(),
  output: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  calls: z.array(CallReportView).describe('Each call the code made; nothing was sent'),
  durationMs: z.number().int(),
});
export const FunctionRollbackResult = z.object({
  current: z.number().int().nullable().describe('Null when no version is callable any more'),
  withdrawn: z.array(z.number().int()),
  dryRun: z.boolean(),
  effects: z.array(z.string()),
});
export const FunctionDryRunResult = z.object({
  dryRun: z.literal(true),
  action: z.string(),
  diff: z.object({ changes: z.array(z.string()), against: z.number().int().nullable() }).nullable(),
  effects: z.array(z.string()),
  preview: z.record(z.string(), z.unknown()),
});
