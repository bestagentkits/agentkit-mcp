import * as z from 'zod/v4';
import { scrubCredentialText } from '../audit/audit.js';
import { validateArguments } from '../modules/gateway/schema-validate.js';
import { argsDigest } from '../policy/approvals.js';
import { FUNCTION_LANGUAGES, type FunctionLanguage } from './runtime.js';
import { subsetRefusal } from './schema-compat.js';

/**
 * Reusable functions (ADR 0043): the definition format, its bounds and the save-time checks. A
 * function is a named, owner-scoped series of immutable versions; each version holds JS or TS
 * source, its typed interface (input and output JSON Schemas in the subset of `schema-compat.ts`),
 * the tools its code may call, and its run limits. Nothing here runs code.
 */

export const FUNCTION_LIMITS = Object.freeze({
  maxFunctionsPerOwner: 100,
  maxVersionsPerFunction: 100,
  /** Versions proposed through MCP and not yet decided, per owner. */
  maxPendingProposalsPerOwner: 20,
  maxSourceBytes: 32 * 1024,
  maxSchemaBytes: 16 * 1024,
  maxDescriptionChars: 1024,
  maxDeclaredTools: 20,
  minTimeoutMs: 100,
  defaultTimeoutMs: 30_000,
  /** Over {@link FUNCTION_LIMITS.defaultTimeoutMs} the call goes on in the background (ADR 0067). */
  maxTimeoutMs: 600_000,
  defaultMaxToolCalls: 10,
  maxToolCalls: 25,
  maxOutputBytes: 256 * 1024,
  /** Approval ids one call may hand to its nested calls. */
  maxCallApprovals: 10,
});

/** Function names follow the gateway's tool naming style: lowercase, digits and `_`. */
export const FUNCTION_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** The source must declare the entry point every runtime calls. */
const ENTRY_POINT = /\b(?:async\s+)?function\s+main\s*[(<]|\b(?:const|let|var)\s+main\b/;

export const VERSION_STATUSES = ['proposed', 'approved', 'rejected', 'withdrawn'] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];
/** `management`: saved with a management token; `agent`: proposed by an invoking agent over MCP. */
export const VERSION_ORIGINS = ['management', 'agent'] as const;
export type VersionOrigin = (typeof VERSION_ORIGINS)[number];

export const DeclaredTool = z
  .object({
    server: z.string().min(1).max(128).describe('Server name the code passes to tools.call (as in mcp_list_servers)'),
    tool: z.string().min(1).max(128).describe('Tool name on that server'),
  })
  .strict();

const definitionShape = {
  description: z
    .string()
    .max(FUNCTION_LIMITS.maxDescriptionChars)
    .default('')
    .describe('What the function does, shown to agents'),
  language: z.enum(FUNCTION_LANGUAGES).default('javascript'),
  source: z
    .string()
    .min(1)
    .max(FUNCTION_LIMITS.maxSourceBytes)
    .describe(
      `JS or TS source declaring \`async function main(input, tools)\`; \`await tools.call(server, tool, args)\` resolves to {ok, structuredContent?, content?} or {ok: false, error}. At most ${FUNCTION_LIMITS.maxSourceBytes} bytes`,
    ),
  inputSchema: z
    .record(z.string(), z.unknown())
    .describe('JSON Schema of the input: {"type": "object", ...} in the function schema subset'),
  outputSchema: z
    .record(z.string(), z.unknown())
    .describe('JSON Schema of the output: {"type": "object", ...} in the function schema subset'),
  tools: z
    .array(DeclaredTool)
    .max(FUNCTION_LIMITS.maxDeclaredTools)
    .default([])
    .describe('The only tools the code may call; any other call is refused with tool_not_declared'),
  timeoutMs: z
    .number()
    .int()
    .min(FUNCTION_LIMITS.minTimeoutMs)
    .max(FUNCTION_LIMITS.maxTimeoutMs)
    .optional()
    .describe(
      `Longest one call may take; over ${FUNCTION_LIMITS.defaultTimeoutMs} it goes on in the background; a gateway without one stops it at 120000\n\nDefault: ${FUNCTION_LIMITS.defaultTimeoutMs}.`,
    ),
  maxToolCalls: z.number().int().min(0).max(FUNCTION_LIMITS.maxToolCalls).optional(),
};

const Breaking = z
  .boolean()
  .optional()
  .describe('Accept a change that is not compatible with the latest approved version by starting a new major version');

/** The body that creates a function with its first version. */
export const FunctionCreateBody = z
  .object({
    name: z.string().min(1).max(64).describe('Function name: a-z first, then a-z, 0-9 or _'),
    ...definitionShape,
  })
  .strict();
/** The body that saves a new version of a function. */
export const FunctionVersionBody = z
  .object({
    ...definitionShape,
    breaking: Breaking,
    expectedLatest: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('The latest version number you read; refused with conflict when another version was saved since'),
  })
  .strict();
export type FunctionDefinitionInput = z.infer<typeof FunctionVersionBody>;

/** A checked definition, as stored with a version. */
export interface FunctionDefinition {
  description: string;
  language: FunctionLanguage;
  source: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  tools: { server: string; tool: string }[];
  timeoutMs: number;
  maxToolCalls: number;
}

export interface DefinitionRefusal {
  ok: false;
  code: 'invalid_name' | 'invalid_function' | 'invalid_schema' | 'credential_in_definition';
  message: string;
}

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const credentialText = (text: string) => scrubCredentialText(text, []) !== text;

function schemaRefusal(schema: Record<string, unknown>, where: string): string | null {
  const text = JSON.stringify(schema);
  if (bytes(text) > FUNCTION_LIMITS.maxSchemaBytes)
    return `${where}: larger than ${FUNCTION_LIMITS.maxSchemaBytes} bytes`;
  const subset = subsetRefusal(schema, where);
  if (subset) return subset;
  // The bounded validator must accept it too (patterns, sizes), or no call could be checked.
  const prepared = validateArguments(schema, {});
  return !prepared.ok && prepared.code === 'schema_unsupported' ? `${where}: ${prepared.message}` : null;
}

/** Check a function name; messages never echo it. */
export function nameRefusal(name: string): DefinitionRefusal | null {
  return FUNCTION_NAME.test(name)
    ? null
    : { ok: false, code: 'invalid_name', message: 'name: a-z first, then a-z, 0-9 or _ (at most 64)' };
}

/**
 * Every save-time check that needs no database: source size and entry point, the two schemas (the
 * subset, size and the bounded validator), unique declared tools, and no credential-shaped text in
 * the source, the description or the schemas. Messages name fields, never submitted values.
 */
export function checkDefinition(
  input: Omit<FunctionDefinitionInput, 'breaking' | 'expectedLatest'>,
): { ok: true; definition: FunctionDefinition } | DefinitionRefusal {
  if (bytes(input.source) > FUNCTION_LIMITS.maxSourceBytes) {
    return {
      ok: false,
      code: 'invalid_function',
      message: `source: larger than ${FUNCTION_LIMITS.maxSourceBytes} bytes`,
    };
  }
  if (!ENTRY_POINT.test(input.source)) {
    return { ok: false, code: 'invalid_function', message: 'source: must declare async function main(input, tools)' };
  }
  for (const [schema, where] of [
    [input.inputSchema, 'inputSchema'],
    [input.outputSchema, 'outputSchema'],
  ] as const) {
    const refused = schemaRefusal(schema, where);
    if (refused) return { ok: false, code: 'invalid_schema', message: refused };
  }
  const tools = input.tools ?? [];
  const seen = new Set<string>();
  for (const [index, entry] of tools.entries()) {
    const key = `${entry.server}\u0000${entry.tool}`;
    if (seen.has(key)) return { ok: false, code: 'invalid_function', message: `tools[${index}]: declared twice` };
    seen.add(key);
  }
  const texts: [string, string][] = [
    [input.source, 'source'],
    [input.description ?? '', 'description'],
    [JSON.stringify(input.inputSchema), 'inputSchema'],
    [JSON.stringify(input.outputSchema), 'outputSchema'],
  ];
  for (const [text, where] of texts) {
    if (credentialText(text)) {
      return {
        ok: false,
        code: 'credential_in_definition',
        message: `${where}: holds text that looks like a credential; a function gets secrets only from its connections' sealed credentials`,
      };
    }
  }
  return {
    ok: true,
    definition: {
      description: input.description ?? '',
      language: input.language ?? 'javascript',
      source: input.source,
      inputSchema: input.inputSchema,
      outputSchema: input.outputSchema,
      tools: tools.map((entry) => ({ server: entry.server, tool: entry.tool })),
      timeoutMs: input.timeoutMs ?? FUNCTION_LIMITS.defaultTimeoutMs,
      maxToolCalls: input.maxToolCalls ?? FUNCTION_LIMITS.defaultMaxToolCalls,
    },
  };
}

/** `sha256:` digest of a version's whole definition: what a reviewer approves. */
export function definitionDigest(definition: FunctionDefinition): Promise<string> {
  return argsDigest(definition);
}

/** Whether a version declared the tool its code asks to call. */
export function declares(definition: Pick<FunctionDefinition, 'tools'>, server: string, tool: string): boolean {
  return definition.tools.some((entry) => entry.server === server && entry.tool === tool);
}
